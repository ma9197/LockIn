// The Claude connector: a remote MCP server at /mcp plus the small OAuth server it needs.
// It reads the three feeds, manages the task list and logs LeetCode tries; nothing else.
//
// Claude never holds an API key. The user signs in here, presses Allow, and Claude gets a
// short-lived token that only /mcp accepts. A tool call is then forwarded to that user's Durable
// Object with the role "connector", whose allow-list in app.js is the read feeds, GET /api/tasks,
// task add / edit / delete and LeetCode try log / delete.
//
// Stateless Streamable HTTP: every POST is one JSON-RPC message and gets one JSON answer.

import { consentPage, connectorErrorPage } from './ui/auth.js';
import { sha256hex } from './helpers.js';
import { randomHex, sessionUser, sameOrigin } from './auth.js';

// Clients are public (no secret) and may only return to Claude, so registration has nothing to
// remember: every client gets the same id, which RFC 7591 allows. PKCE is what protects a code.
const CLIENT_ID = 'lockin-connector';
const SCOPE = 'read write';
const CLAUDE_CALLBACKS = new Set(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback']);
const redirectAllowed = uri => {
  if (CLAUDE_CALLBACKS.has(uri)) return true;
  // Claude Code listens on a random local port (RFC 8252)
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && !u.username && !u.password && !u.hash;
  } catch (e) { return false; }
};

const ACCESS_SEC = 3600, REFRESH_DAYS = 90, CODE_SEC = 300;
const sqlTime = sec => new Date(Date.now() + sec * 1000).toISOString().slice(0, 19).replace('T', ' ');
const s256 = async v => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const origin = c => new URL(c.req.url).origin;
const noStore = { 'Cache-Control': 'no-store' };

// ---------- tools ----------
// A feed tool reads GET /api/read/<feed>; every other tool says which request to make.
const since = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Only rows on or after this date, YYYY-MM-DD. Narrows total too.' };
const paging = {
  limit: { type: 'integer', minimum: 1, maximum: 200, default: 100, description: 'Newest rows to return. Never changes total or stats.' },
  offset: { type: 'integer', minimum: 0, default: 0, description: 'Rows to skip. Use nextOffset from the previous page. Later pages carry rows only, without guide and stats.' },
};
const tool = (feed, name, title, description, properties, extra = {}) => ({
  feed, name, title, description, inputSchema: { type: 'object', properties, additionalProperties: false, ...(extra.required ? { required: extra.required } : {}) },
  annotations: { title, readOnlyHint: !extra.write, destructiveHint: !!extra.destroys, idempotentHint: !extra.write || !!extra.idempotent, openWorldHint: false },
  ...(extra.req ? { req: extra.req } : {}),
});
const day = d => ({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: d });
const id = d => ({ type: 'integer', minimum: 1, description: d });
const OUTCOME = { solved: 1, slow: 2, unfinished: 0 };
const pick = (a, keys) => Object.fromEntries(keys.filter(k => a[k] !== undefined).map(k => [k, a[k]]));
const TOOLS = [
  tool('leetcode', 'get_leetcode', 'LeetCode practice log',
    'LeetCode practice from LockIn: every timed attempt, one summary per problem (tries, minutes, newest outcome), solved totals, average solve times, pace against the plan and the streak. The guide in the result defines each field and how problems are counted.',
    { since, ...paging }),
  tool('jobs', 'get_job_applications', 'Job applications',
    'Job applications tracked in LockIn: company, title, date, platform, status and posting link, plus the funnel (applied, online assessment, interview, offer, rejected), counts per platform and pace. Can be filtered by status, company, date or text. Stats always cover every application, total covers the filter.',
    { status: { type: 'string', enum: ['applied', 'oa', 'interview', 'offer', 'rejected'], description: 'Only this status. oa = online assessment.' },
      company: { type: 'string', description: 'Exact company name, any casing.' },
      q: { type: 'string', description: 'Text to find in the title or company.' },
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Only this day, YYYY-MM-DD.' },
      since, ...paging }),
  tool('progress', 'get_progress', 'Overall progress',
    'Overall LockIn progress: grind hours, streak, pace against the plan, the end-of-plan forecast, weekday patterns, time per category, records and off days. The same numbers the Progress tab shows.',
    { since }),

  tool(null, 'get_tasks', 'Tasks for a day',
    'The task list for one day (default today) or a range of up to 62 days. Each task has id, date, title, detail, status (todo, done, hold = parked in the backlog), track (a topic label: course, sql, mock, behavioral, sysdesign, other or a custom one) and pinned (true = stays on its date; false = moves forward when unfinished tasks are shifted to the next day).',
    { date: day('One day, YYYY-MM-DD. Default today in the user\'s zone.'), from: day('Start of a range, YYYY-MM-DD.'), to: day('End of a range, YYYY-MM-DD, at most 61 days after from.') },
    { req: a => ({ method: 'GET', path: '/api/tasks', query: pick(a, ['date', 'from', 'to']) }) }),
  tool(null, 'add_task', 'Add a task',
    'Adds a task to a day\'s list (default today). Returns the new task id.',
    { title: { type: 'string', maxLength: 140 }, date: day('YYYY-MM-DD. Default today.'), detail: { type: 'string', maxLength: 500, description: 'Optional longer note shown under the title.' },
      track: { type: 'string', maxLength: 20, description: 'Topic label, e.g. course, sql, mock, behavioral, sysdesign, other (default).' },
      pinned: { type: 'boolean', description: 'true = stays on this date. Default false: moves forward when unfinished.' } },
    { write: true, required: ['title'], req: a => ({ method: 'POST', path: '/api/task', body: pick(a, ['title', 'date', 'detail', 'track', 'pinned']) }) }),
  tool(null, 'update_task', 'Edit a task',
    'Changes a task: title, detail, date (moves it to another day), pinned, or status (todo, done, hold). Fields left out stay as they are. Returns the task as saved.',
    { id: id('Task id from get_tasks.'), title: { type: 'string', maxLength: 140 }, detail: { type: 'string', maxLength: 500 }, date: day('Move to this day, YYYY-MM-DD.'),
      pinned: { type: 'boolean' }, status: { type: 'string', enum: ['todo', 'done', 'hold'] } },
    { write: true, idempotent: true, required: ['id'], req: a => ({ method: 'PATCH', path: '/api/task/' + a.id, body: pick(a, ['title', 'detail', 'date', 'pinned', 'status']) }) }),
  tool(null, 'delete_task', 'Delete a task',
    'Removes a task for good. There is no undo.',
    { id: id('Task id from get_tasks.') },
    { write: true, destroys: true, idempotent: true, required: ['id'], req: a => ({ method: 'DELETE', path: '/api/task/' + a.id }) }),
  tool(null, 'log_leetcode_try', 'Log a LeetCode try',
    'Records one attempt at a LeetCode problem, like "Log an attempt" on the LeetCode page. It adds 1 to that day\'s LeetCode counter whatever the outcome. A name that matches an earlier problem in any casing, with or without its LeetCode number in front ("Two Sum" = "1 Two Sum"), joins that problem under its stored spelling (matched = true, tries = attempts so far); a new name starts a new problem. outcome: solved = clean solve, slow = solved but too slow (stays in the come-back list), unfinished = did not finish. No grind time is added.',
    { name: { type: 'string', maxLength: 120, description: 'Problem name as on LeetCode, e.g. "Coin Change".' }, difficulty: { type: 'string', enum: ['easy', 'medium', 'hard'] },
      minutes: { type: 'integer', minimum: 1, maximum: 600, description: 'Minutes this attempt took.' }, outcome: { type: 'string', enum: ['solved', 'slow', 'unfinished'] },
      date: day('Day of the attempt, YYYY-MM-DD, today or earlier. Default today.') },
    { write: true, required: ['name', 'difficulty', 'minutes', 'outcome'], req: a => ({ method: 'POST', path: '/api/lc', body: { ...pick(a, ['name', 'difficulty', 'minutes', 'date']), finished: OUTCOME[a.outcome], source: 'manual' } }) }),
  tool(null, 'rename_problem', 'Rename a LeetCode problem',
    'Renames a problem everywhere: every attempt keeps its id, date, minutes, outcome and source, and the problem note moves with it. from is matched case-insensitively on the trimmed name. If the new name already belongs to another problem the two are merged: the attempts join it, take its difficulty, and its note gets this one appended under a divider (merged = true). moved = attempts renamed.',
    { from: { type: 'string', maxLength: 120, description: 'Current name, as in get_leetcode.' }, to: { type: 'string', maxLength: 120, description: 'New name, e.g. "1 Two Sum".' } },
    { write: true, idempotent: true, required: ['from', 'to'], req: a => ({ method: 'POST', path: '/api/lc/rename', body: { from: a.from, to: a.to } }) }),
  tool(null, 'delete_leetcode_try', 'Delete a LeetCode try',
    'Removes one attempt (id from the rows of get_leetcode or from log_leetcode_try) and takes 1 off that day\'s LeetCode counter. To correct a try, delete it and log it again.',
    { id: id('Attempt id.') },
    { write: true, destroys: true, idempotent: true, required: ['id'], req: a => ({ method: 'DELETE', path: '/api/lc/' + a.id }) }),
];

// claude.ai cuts a tool result at about 150,000 characters, so a bigger one is shortened here, where
// the result can say so. Rows go first because they can be paged back.
const MAX_CHARS = 140000;
const fit = p => {
  let text = JSON.stringify(p);
  while (text.length > MAX_CHARS) {
    const list = p.rows && p.rows.length > 10 ? 'rows' : 'problems';
    const from = list === 'rows' ? p : p.stats;
    if (!from || !Array.isArray(from[list]) || from[list].length < 2) break;
    from[list] = from[list].slice(0, Math.floor(from[list].length / 2));
    p.shortened = { ...p.shortened, [list]: 'only the first ' + from[list].length + ' are included, the full list was too big' };
    if (list === 'rows') { p.returned = p.rows.length; p.nextOffset = p.meta.params.offset + p.rows.length; }
    text = JSON.stringify(p);
  }
  return text;
};

async function callTool(c, userStub, user, params) {
  const t = TOOLS.find(x => x.name === (params && params.name));
  if (!t) return null;
  const fail = text => ({ content: [{ type: 'text', text }], isError: true });
  const args = { ...(params.arguments || {}) };
  for (const k of Object.keys(args)) if (!t.inputSchema.properties[k]) return fail('unknown argument: ' + k);
  for (const k of t.inputSchema.required || []) if (args[k] === undefined || args[k] === null || args[k] === '') return fail(k + ' is required');
  if (args.id !== undefined && !(Number.isInteger(args.id) && args.id > 0)) return fail('id must be a whole number');
  if (args.outcome !== undefined && !(args.outcome in OUTCOME)) return fail('outcome must be solved, slow or unfinished');
  if (t.inputSchema.properties.limit) args.limit = Math.min(200, args.limit ?? 100);
  const rq = t.req ? t.req(args) : { method: 'GET', path: '/api/read/' + t.feed, query: args };
  const url = new URL(rq.path, c.req.url);
  url.search = '';
  for (const [k, v] of Object.entries(rq.query || {})) if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, String(v));
  const ctx = { role: 'connector', userId: user.id, handle: user.handle || '', displayName: user.display_name || '', base: '' };
  const r = await userStub(c.env, user.id).fetch(new Request(url.toString(), { method: rq.method,
    headers: { 'X-LockIn-Ctx': JSON.stringify(ctx), 'Content-Type': 'application/json' }, body: rq.body ? JSON.stringify(rq.body) : undefined }));
  const p = await r.json().catch(() => null);
  if (!r.ok || !p) return fail((p && p.error) || 'LockIn could not answer, try again');
  if (!t.feed) return { content: [{ type: 'text', text: JSON.stringify(p) }] };
  // how to pass a key in a URL is no use here, and the "no write endpoint" lines are about the read key
  delete p.guide.params;
  p.guide.notIncluded = (p.guide.notIncluded || []).filter(n => !/write endpoint/.test(n));
  if (p.rows) {
    const next = p.meta.params.offset + p.rows.length;
    p.nextOffset = next < p.total ? next : null;
    if (p.meta.params.offset) { delete p.guide; delete p.stats; }
  }
  return { content: [{ type: 'text', text: fit(p) }] };
}

// ---------- JSON-RPC ----------
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
async function rpc(c, userStub, user, m) {
  const ok = result => c.json({ jsonrpc: '2.0', id: m.id, result }, 200, noStore);
  const bad = (code, message) => c.json({ jsonrpc: '2.0', id: (m && m.id) ?? null, error: { code, message } }, 200, noStore);
  if (!m || Array.isArray(m) || m.jsonrpc !== '2.0') return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } }, 400);
  // notifications and responses need no answer
  if (m.id === undefined || m.method === undefined) return c.body(null, 202);
  if (m.method === 'initialize') {
    const asked = m.params && m.params.protocolVersion;
    return ok({
      protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'lockin', title: 'LockIn', version: '1.0.0' },
      instructions: 'One user\'s LockIn: LeetCode practice, job applications, overall progress and the daily task list. Job applications and progress are read only. Tasks can be listed, added, edited, marked done and deleted; LeetCode tries can be logged and deleted, and problems renamed. In the read results, stats are computed by the site itself, rows are the raw records, and guide explains the counting rules: use them instead of counting rows. Dates are YYYY-MM-DD in the user\'s own time zone; get_tasks returns today. Problem notes are never available.',
    });
  }
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: TOOLS.map(({ feed, req, ...t }) => t) });
  if (m.method === 'tools/call') {
    const r = await callTool(c, userStub, user, m.params);
    return r ? ok(r) : bad(-32602, 'unknown tool');
  }
  return bad(-32601, 'method not found');
}

// ---------- routes ----------
export function mountMcp(app, userStub) {
  // --- discovery (RFC 9728, RFC 8414) ---
  const resourceMeta = c => c.json({
    resource: origin(c) + '/mcp', authorization_servers: [origin(c)], scopes_supported: SCOPE.split(' '),
    bearer_methods_supported: ['header'], resource_name: 'LockIn',
  });
  app.get('/.well-known/oauth-protected-resource', resourceMeta);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMeta);
  app.get('/.well-known/oauth-authorization-server', c => c.json({
    issuer: origin(c),
    authorization_endpoint: origin(c) + '/oauth/authorize',
    token_endpoint: origin(c) + '/oauth/token',
    registration_endpoint: origin(c) + '/oauth/register',
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPE.split(' '), authorization_response_iss_parameter_supported: true,
  }));

  // --- client registration (RFC 7591) ---
  app.post('/oauth/register', async c => {
    const b = await c.req.json().catch(() => null);
    const uris = b && b.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(u => typeof u === 'string' && redirectAllowed(u))) {
      return c.json({ error: 'invalid_redirect_uri', error_description: 'only Claude can connect here' }, 400);
    }
    return c.json({
      client_id: CLIENT_ID, client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: uris,
      client_name: String(b.client_name || 'Claude').slice(0, 80), token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPE,
    }, 201, noStore);
  });

  // --- consent ---
  // Anything wrong with the client or the return address is shown here and never redirected.
  const readRequest = (c, get) => {
    const q = Object.fromEntries(['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource'].map(k => [k, String(get(k) || '')]));
    if (q.client_id !== CLIENT_ID || !redirectAllowed(q.redirect_uri)) return { page: 'This link did not come from Claude. Start again from Claude, under custom connectors.' };
    const err = q.response_type !== 'code' ? 'unsupported_response_type'
      : (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) ? 'invalid_request'
      : (q.resource && q.resource.replace(/\/$/, '') !== origin(c) + '/mcp') ? 'invalid_target' : '';
    return { q, err };
  };
  const back = (c, q, extra) => {
    const u = new URL(q.redirect_uri);
    for (const [k, v] of Object.entries({ ...extra, iss: origin(c) })) u.searchParams.set(k, v);
    if (q.state) u.searchParams.set('state', q.state);
    return new Response(null, { status: 303, headers: { Location: u.toString(), ...noStore } });
  };
  app.get('/oauth/authorize', async c => {
    const { page, q, err } = readRequest(c, k => c.req.query(k));
    if (page) return c.html(connectorErrorPage(page), 400);
    if (err) return back(c, q, { error: err });
    const user = await sessionUser(c.env.CENTRAL, c.req.raw);
    if (!user) return c.redirect('/login?next=' + encodeURIComponent('/oauth/authorize' + new URL(c.req.url).search));
    if (!user.onboarded) return c.redirect('/welcome');
    return c.html(consentPage(q, user.email, new URL(q.redirect_uri).hostname), 200, noStore);
  });
  app.post('/oauth/authorize', async c => {
    if (!sameOrigin(c.req.raw)) return c.text('bad origin', 403);
    const user = await sessionUser(c.env.CENTRAL, c.req.raw);
    if (!user || !user.onboarded) return c.redirect('/login', 303);
    const f = new URLSearchParams(await c.req.text());
    const { page, q, err } = readRequest(c, k => f.get(k));
    if (page) return c.html(connectorErrorPage(page), 400);
    if (err) return back(c, q, { error: err });
    if (f.get('decision') !== 'allow') return back(c, q, { error: 'access_denied' });
    const db = c.env.CENTRAL, code = randomHex(32);
    await db.batch([
      db.prepare("DELETE FROM oauth_codes WHERE expires_at < datetime('now')"),
      db.prepare("DELETE FROM oauth_grants WHERE refresh_expires < datetime('now')"),
      db.prepare('INSERT INTO oauth_codes (code_hash, user_id, redirect_uri, challenge, expires_at) VALUES (?,?,?,?,?)')
        .bind(await sha256hex('code:' + code), user.id, q.redirect_uri, q.code_challenge, sqlTime(CODE_SEC)),
    ]);
    return back(c, q, { code });
  });

  // --- tokens ---
  app.post('/oauth/token', async c => {
    const f = new URLSearchParams(await c.req.text());
    const db = c.env.CENTRAL;
    const no = (error, d) => c.json({ error, error_description: d }, 400, noStore);
    if (f.get('client_id') && f.get('client_id') !== CLIENT_ID) return no('invalid_client', 'unknown client');
    const access = 'lockin_at_' + randomHex(32), refresh = 'lockin_rt_' + randomHex(32);
    const ah = await sha256hex('access:' + access), rh = await sha256hex('refresh:' + refresh);
    const aExp = sqlTime(ACCESS_SEC), rExp = sqlTime(REFRESH_DAYS * 86400);

    if (f.get('grant_type') === 'authorization_code') {
      // deleting it first is what makes a code single use, even for two requests at once
      const row = await db.prepare("DELETE FROM oauth_codes WHERE code_hash=? RETURNING user_id, redirect_uri, challenge, expires_at > datetime('now') AS live")
        .bind(await sha256hex('code:' + (f.get('code') || ''))).first();
      if (!row || !row.live) return no('invalid_grant', 'code unknown, used or expired');
      if (row.redirect_uri !== f.get('redirect_uri')) return no('invalid_grant', 'redirect_uri does not match');
      const verifier = f.get('code_verifier') || '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || (await s256(verifier)) !== row.challenge) return no('invalid_grant', 'code_verifier does not match');
      await db.prepare('INSERT INTO oauth_grants (user_id, access_hash, access_expires, refresh_hash, refresh_expires) VALUES (?,?,?,?,?)')
        .bind(row.user_id, ah, aExp, rh, rExp).run();
    } else if (f.get('grant_type') === 'refresh_token') {
      const old = await sha256hex('refresh:' + (f.get('refresh_token') || ''));
      const row = await db.prepare(`UPDATE oauth_grants SET access_hash=?, access_expires=?, prev_refresh_hash=refresh_hash, refresh_hash=?, refresh_expires=?, rotated_at=datetime('now')
        WHERE refresh_hash=? AND refresh_expires > datetime('now') RETURNING id`).bind(ah, aExp, rh, rExp, old).first();
      if (!row) {
        // A used-up refresh token coming back means two holders: end the connection. The minute of
        // grace is for Claude sending the same refresh twice at once.
        await db.prepare("DELETE FROM oauth_grants WHERE prev_refresh_hash=? AND rotated_at < datetime('now','-60 seconds')").bind(old).run();
        return no('invalid_grant', 'refresh token unknown, used or expired');
      }
    } else return no('unsupported_grant_type', 'use authorization_code or refresh_token');
    return c.json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_SEC, refresh_token: refresh, scope: SCOPE }, 200, noStore);
  });

  // --- the MCP endpoint ---
  // Cookies are never read here, so a page in a signed-in browser gets the same 401 as anyone else.
  app.all('/mcp', async c => {
    const token = (c.req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
    const user = token.startsWith('lockin_at_') && await c.env.CENTRAL.prepare(`SELECT u.id, u.handle, u.display_name FROM oauth_grants g JOIN users u ON u.id=g.user_id
      WHERE g.access_hash=? AND g.access_expires > datetime('now')`).bind(await sha256hex('access:' + token)).first();
    if (!user) {
      return c.json({ error: 'unauthorized' }, 401, { ...noStore, 'WWW-Authenticate': 'Bearer ' + (token ? 'error="invalid_token", ' : '')
        + 'resource_metadata="' + origin(c) + '/.well-known/oauth-protected-resource/mcp", scope="' + SCOPE + '"' });
    }
    if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' });
    const raw = await c.req.text();
    let m; try { m = JSON.parse(raw); } catch (e) { return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400); }
    return rpc(c, userStub, user, m);
  });

  // --- Settings: is Claude connected, and disconnect it ---
  app.on(['GET', 'DELETE'], '/api/connector', async c => {
    const user = await sessionUser(c.env.CENTRAL, c.req.raw);
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const db = c.env.CENTRAL;
    if (c.req.method === 'DELETE') {
      if (!sameOrigin(c.req.raw)) return c.json({ error: 'bad origin' }, 403);
      await db.prepare('DELETE FROM oauth_grants WHERE user_id=?').bind(user.id).run();
    }
    const r = await db.prepare("SELECT COUNT(*) n, MIN(created_at) since FROM oauth_grants WHERE user_id=? AND refresh_expires > datetime('now')").bind(user.id).first();
    return c.json({ url: origin(c) + '/mcp', connections: r.n, since: r.since });
  });
}

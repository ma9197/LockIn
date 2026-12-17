// Multi-tenant isolation test. Two existing accounts, A and B; proves every surface only ever
// reaches its own user's data. Runs against local dev or production.
//
//   node scripts/isolation-test.mjs http://localhost:8787 a@x.dev pwA b@x.dev pwB
//
// It sets a share PIN and enables booking on both accounts (leaves them like that).
// Two forms:
//   node scripts/isolation-test.mjs <base> emailA pwA emailB pwB [delete]   existing accounts
//   node scripts/isolation-test.mjs <base> fresh                             creates two throwaway
//                                                                            accounts, runs, deletes them
let [base, emailA, pwA, emailB, pwB] = process.argv.slice(2);
const FRESH = emailA === 'fresh';
if (!FRESH && !pwB) { console.error('usage: base emailA pwA emailB pwB [delete]  |  base fresh'); process.exit(2); }
if (FRESH) {
  const tag = Math.random().toString(36).slice(2, 8);
  emailA = 'iso-a-' + tag + '@example.invalid'; emailB = 'iso-b-' + tag + '@example.invalid';
  pwA = 'iso-pass-' + tag + 'AA'; pwB = 'iso-pass-' + tag + 'BB';
  const onboard = { timezone: 'UTC', clock24: true, phases: [{ name: 'P', start: '2026-01-01', end: '2026-01-31', color: '#5EA2FF', low: false }],
    layouts: { morning: [['09:00', '12:00']] }, defaultLayout: 'morning', lowLayout: 'morning',
    categories: [{ name: 'LeetCode', emoji: 'x', color: '#FF6B35', goal_wd: 1, goal_we: 0, goal_low: 0, builtin: 'leetcode' }, { name: 'Applications', emoji: 'x', color: '#5EA2FF', goal_wd: 1, goal_we: 0, goal_low: 0, builtin: 'applications' }],
    sideTasks: [], modules: { leetcode: true, jobs: true, copy: true, friends: true, clock: true }, grindTarget: 6, bookingEnabled: true, availability: [['12:00', '15:00']] };
  for (const [email, pw, h] of [[emailA, pwA, 'iso-a-' + tag], [emailB, pwB, 'iso-b-' + tag]]) {
    const r = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ email, password: pw, password2: pw }) });
    if (!r.ok) { console.error('signup failed', r.status, await r.text()); process.exit(2); }
    const ck = (r.headers.get('set-cookie') || '').split(';')[0];
    const o = await fetch(base + '/api/onboarding', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: ck }, body: JSON.stringify({ ...onboard, displayName: h, handle: h }) });
    if (!o.ok) { console.error('onboarding failed', o.status, await o.text()); process.exit(2); }
    // seed one solve and one job so the isolation assertions have something to compare
    await fetch(base + '/api/lc', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: ck }, body: JSON.stringify({ name: 'Only ' + h, difficulty: 'easy', minutes: 5, finished: 1 }) });
    await fetch(base + '/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: ck }, body: JSON.stringify({ title: 'Job of ' + h, company: h + ' Inc' }) });
  }
  process.argv[7] = 'delete';
  console.log('created ' + emailA + ' and ' + emailB);
}

let fails = 0;
const ok = (cond, label, extra = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + label + (extra ? '  ' + extra : '')); if (!cond) fails++; };
const J = { 'Content-Type': 'application/json', Origin: base };
const cookieOf = r => (r.headers.get('set-cookie') || '').split(';')[0];
const req = (path, opts = {}) => fetch(base + path, { redirect: 'manual', ...opts });

async function login(email, password) {
  const r = await req('/api/auth/login', { method: 'POST', headers: J, body: JSON.stringify({ email, password }) });
  if (!r.ok) throw new Error('login failed for ' + email + ': ' + r.status);
  return cookieOf(r);
}
const jget = async (path, cookie, extra = {}) => { const r = await req(path, { headers: { Cookie: cookie, ...extra } }); return { status: r.status, body: await r.json().catch(() => null) }; };

const A = { email: emailA, cookie: await login(emailA, pwA) };
const B = { email: emailB, cookie: await login(emailB, pwB) };
for (const U of [A, B]) {
  const s = await jget('/api/settings', U.cookie);
  Object.assign(U, { handle: s.body.user.handle, apiKey: s.body.apiKey, readKey: s.body.readKey, ics: s.body.icsUrl, share: s.body.shareUrl });
  await req('/api/settings', { method: 'POST', headers: { ...J, Cookie: U.cookie }, body: JSON.stringify({ sharePin: 'pin' + U.handle, bookingEnabled: true, availability: [['12:00', '15:00']] }) });
}
console.log('A=' + A.handle + '  B=' + B.handle);

// 1. owner APIs return own rows only
const namesA = (await jget('/api/lc/names', A.cookie)).body.names.map(x => x.name);
const namesB = (await jget('/api/lc/names', B.cookie)).body.names.map(x => x.name);
ok(!namesA.some(n => namesB.includes(n)) || namesA.length === 0 || namesB.length === 0, 'owner solve lists do not overlap', namesA.length + ' vs ' + namesB.length);
const jobsA = (await jget('/api/jobs', A.cookie)).body, jobsB = (await jget('/api/jobs', B.cookie)).body;
const compA = jobsA.jobs.map(j => j.company), compB = jobsB.jobs.map(j => j.company);
ok(!compA.some(x => compB.includes(x)) || !compA.length || !compB.length, 'job lists do not overlap', jobsA.count + ' vs ' + jobsB.count);

// 2. owner cookie cannot reach another user's private routes under /u/
for (const p of ['/api/day', '/api/settings', '/api/jobs', '/api/lc/names']) {
  const r = await req('/u/' + B.handle + p, { headers: { Cookie: A.cookie } });
  ok(r.status === 404, 'A cookie on /u/' + B.handle + p + ' -> 404', String(r.status));
}

// 3. share: PIN login is per user and path-scoped
const sl = await req('/u/' + B.handle + '/api/share/login', { method: 'POST', headers: J, body: JSON.stringify({ pin: 'pin' + B.handle }) });
const shareB = cookieOf(sl);
ok(sl.ok && shareB.startsWith('lockin_share='), 'share login on B', String(sl.status));
ok((sl.headers.get('set-cookie') || '').includes('Path=/u/' + B.handle), 'share cookie scoped to /u/' + B.handle);
const sp = await req('/u/' + B.handle + '/api/share/progress', { headers: { Cookie: shareB } });
ok(sp.status === 200, 'B share cookie reads B shared progress', String(sp.status));
const spA = await req('/u/' + A.handle + '/api/share/progress', { headers: { Cookie: shareB } });
ok(spA.status === 401, 'B share cookie on A shared progress -> 401', String(spA.status));
const spOwner = await req('/u/' + B.handle + '/api/share/progress', { headers: { Cookie: A.cookie } });
ok(spOwner.status === 401, 'A owner cookie on B shared progress -> 401', String(spOwner.status));
const wrongPin = await req('/u/' + B.handle + '/api/share/login', { method: 'POST', headers: J, body: JSON.stringify({ pin: 'nope' }) });
ok(wrongPin.status === 401, 'wrong share PIN -> 401', String(wrongPin.status));

// 4. booking lands in the right database
const slots = await (await req('/u/' + A.handle + '/api/book/slots')).json();
const win = (slots.days || []).flatMap(d => d.windows.map(w => ({ ...w, date: d.date }))).find(Boolean);
if (win) {
  const dev = [...crypto.getRandomValues(new Uint8Array(12))].map(x => x.toString(16).padStart(2, '0')).join('');
  const bk = await req('/u/' + A.handle + '/api/book', { method: 'POST', headers: { ...J, Cookie: 'lockin_dev=' + dev }, body: JSON.stringify({ date: win.date, start: win.start, end: win.end, name: 'Iso' + dev.slice(0, 6), duration: 60, activity: 'other' }) });
  ok(bk.ok, 'booking on A accepted', String(bk.status));
  const sesA = (await jget('/api/sessions', A.cookie)).body.sessions.some(s => (s.names || '').includes('Iso' + dev.slice(0, 6)));
  const sesB = (await jget('/api/sessions', B.cookie)).body.sessions.some(s => (s.names || '').includes('Iso' + dev.slice(0, 6)));
  ok(sesA && !sesB, 'booking visible to A only', 'A=' + sesA + ' B=' + sesB);
} else console.log('SKIP booking (no free window on A)');

// 5. keys
const bearer = k => ({ Authorization: 'Bearer ' + k });
ok((await req('/api/jobs', { headers: bearer(A.apiKey) })).status === 200, 'A agent key lists jobs');
const agentJobs = await (await req('/api/jobs', { headers: bearer(A.apiKey) })).json();
ok(agentJobs.count === jobsA.count, 'agent key sees exactly A rows', agentJobs.count + ' vs ' + jobsA.count);
ok((await req('/api/read/jobs', { headers: bearer(A.apiKey) })).status === 401, 'agent key on read endpoint -> 401');
ok((await req('/api/read/leetcode?key=' + A.readKey)).status === 200, 'A read key via ?key= works');
ok((await req('/api/read/leetcode', { headers: bearer(A.readKey) })).status === 200, 'A read key via Bearer works');
ok((await req('/api/jobs', { method: 'POST', headers: { ...J, ...bearer(A.readKey) }, body: '{}' })).status === 401, 'read key cannot write jobs');
ok((await req('/api/day', { headers: bearer(A.readKey) })).status === 401, 'read key cannot read /api/day');
ok((await req('/api/lc/note?name=x', { headers: bearer(A.readKey) })).status === 401, 'read key cannot read notes');
const flipped = A.readKey.slice(0, -1) + (A.readKey.endsWith('a') ? 'b' : 'a');
ok((await req('/api/read/leetcode?key=' + flipped)).status === 401, 'flipped key -> 401');
ok((await req('/api/jobs?key=' + A.apiKey)).status === 401, 'api key in URL on jobs -> 401 (query keys only on read routes)');
const readA = await (await req('/api/read/leetcode?key=' + A.readKey)).json();
ok(readA.stats && readA.rows.every(r => !namesB.includes(r.name) || namesA.includes(r.name)), 'read key rows are A rows');

// 6. ICS
const icsPath = A.ics.replace(/^https?:\/\/[^/]+/, '');
ok((await req(icsPath)).status === 200, 'ICS with token -> 200');
ok((await req(icsPath.replace(/token=.*/, 'token=nope'))).status === 403, 'ICS wrong token -> 403');
ok((await req('/u/' + A.handle + '/share')).headers.get('x-robots-tag') === 'noindex, nofollow', 'noindex on /u/ pages');

// 6b. desktop overlay pairing: a code becomes a token that reaches one GET and nothing else
const codeR = await (await req('/api/overlay/code', { method: 'POST', headers: { ...J, Cookie: A.cookie }, body: '{}' })).json();
const pairR = await (await req('/api/overlay/pair', { method: 'POST', headers: J, body: JSON.stringify({ code: codeR.code }) })).json();
ok(!!pairR.token, 'overlay pairing code -> token');
ok((await req('/api/overlay/state', { headers: bearer(pairR.token) })).status === 200, 'overlay token reads /api/overlay/state');
ok((await req('/api/read/leetcode', { headers: bearer(pairR.token) })).status === 403, 'overlay token cannot read /api/read');
ok((await req('/api/jobs', { headers: bearer(pairR.token) })).status === 403, 'overlay token cannot read jobs');
ok((await req('/api/overlay/pair', { method: 'POST', headers: J, body: JSON.stringify({ code: codeR.code }) })).status === 404, 'pairing code is single use');
await req('/api/overlay/key', { method: 'DELETE', headers: { ...J, Cookie: A.cookie } });
ok((await req('/api/overlay/state', { headers: bearer(pairR.token) })).status === 401, 'unpaired overlay token -> 401');

// 6c. Claude connector: sign-in, consent, tokens, and the three tools
{
  const cb = 'https://claude.ai/api/mcp/auth_callback';
  const b64 = b => Buffer.from(b).toString('base64url');
  const s256 = async v => b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));
  const form = o => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
  const mcp = (token, body, extra = {}) => req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? bearer(token) : {}), ...extra }, body: JSON.stringify(body) });
  const call = async (token, name, args = {}) => (await (await mcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()).result;
  const refused = async (p, label, want = 400) => { const r = await p; ok(r.status === want, label, String(r.status)); };

  const un = await req('/mcp', { method: 'POST', headers: J, body: '{}' });
  ok(un.status === 401 && /resource_metadata="/.test(un.headers.get('www-authenticate') || ''), 'mcp without a token -> 401 with metadata link');
  ok((await mcp(null, {}, { Cookie: A.cookie })).status === 401, 'a session cookie does not open /mcp');
  ok((await mcp(A.readKey, {})).status === 401, 'the read key does not open /mcp');
  const prm = await (await req('/.well-known/oauth-protected-resource/mcp')).json();
  ok(prm.resource.endsWith('/mcp') && prm.authorization_servers.length === 1, 'resource metadata');
  const reg = async uri => req('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 't', redirect_uris: [uri] }) });
  for (const bad of ['https://evil.example/cb', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://localhost@evil.example/', 'javascript:alert(1)']) await refused(reg(bad), 'register refuses ' + bad);
  const client = await (await reg(cb)).json();
  ok(!!client.client_id && (await reg('http://localhost:3118/callback')).status === 201, 'register accepts Claude and Claude Code');

  const authQ = async (verifier, over = {}) => ({ response_type: 'code', client_id: client.client_id, redirect_uri: cb, code_challenge: await s256(verifier), code_challenge_method: 'S256', state: 's"<1', resource: prm.resource, ...over });
  const consent = async (cookie, q, decision = 'allow', origin = base) => req('/oauth/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin, Cookie: cookie }, body: new URLSearchParams({ ...q, decision }) });
  const v = b64(crypto.getRandomValues(new Uint8Array(32))), q = await authQ(v);
  const anon = await req('/oauth/authorize?' + new URLSearchParams(q));
  const loc = anon.headers.get('location') || '';
  ok(anon.status === 302 && loc.includes('/login?next='), 'authorize without a session -> login');
  const nextOf = async (email, password, next) => (await (await req('/api/auth/login', { method: 'POST', headers: J, body: JSON.stringify({ email, password, next }) })).json()).next;
  ok((await nextOf(A.email, pwA, '/oauth/authorize?x=1')) === '/oauth/authorize?x=1', 'login returns to the consent page');
  ok((await nextOf(A.email, pwA, '//evil.example/oauth/authorize?')) === '/', 'login next is not an open redirect');
  const page = await req('/oauth/authorize?' + new URLSearchParams(q), { headers: { Cookie: A.cookie } });
  const html = await page.text();
  ok(page.status === 200 && html.includes('Connect Claude?') && !html.includes('s"<1'), 'consent page renders, state is escaped');
  await refused(req('/oauth/authorize?' + new URLSearchParams({ ...q, redirect_uri: 'https://evil.example/' }), { headers: { Cookie: A.cookie } }), 'authorize never redirects to an unknown address');
  await refused(consent(A.cookie, q, 'allow', 'https://evil.example'), 'cross-site consent refused', 403);
  ok(((await consent(A.cookie, q, 'deny')).headers.get('location') || '').includes('error=access_denied'), 'cancel -> access_denied');
  ok(((await consent(A.cookie, { ...q, code_challenge_method: 'plain' })).headers.get('location') || '').includes('error=invalid_request'), 'PKCE S256 is required');

  const codeFor = async (cookie, query) => { const u = new URL((await consent(cookie, query)).headers.get('location')); return { code: u.searchParams.get('code'), state: u.searchParams.get('state') }; };
  const swap = (code, verifier, over = {}) => req('/oauth/token', form({ grant_type: 'authorization_code', client_id: client.client_id, code, redirect_uri: cb, code_verifier: verifier, ...over }));
  await refused(swap((await codeFor(A.cookie, q)).code, b64(crypto.getRandomValues(new Uint8Array(32)))), 'wrong PKCE verifier refused');
  await refused(swap((await codeFor(A.cookie, q)).code, v, { redirect_uri: 'http://localhost:1/cb' }), 'wrong redirect_uri refused');
  const got = await codeFor(A.cookie, q);
  ok(got.state === 's"<1', 'state comes back unchanged');
  const tA = await (await swap(got.code, v)).json();
  ok(!!tA.access_token && !!tA.refresh_token, 'code -> tokens');
  await refused(swap(got.code, v), 'a code works once');
  const tB = await (await swap((await codeFor(B.cookie, q)).code, v)).json();

  const init = await (await mcp(tA.access_token, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json();
  ok(init.result.protocolVersion === '2025-06-18' && !!init.result.capabilities.tools, 'initialize');
  ok((await mcp(tA.access_token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status === 202, 'notification -> 202');
  const tools = (await (await mcp(tA.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result.tools;
  const ro = tools.filter(t => t.annotations.readOnlyHint).map(t => t.name).sort().join(' ');
  ok(tools.length === 10 && tools.every(t => t.title) && ro === 'get_job_applications get_leetcode get_progress get_tasks', 'ten tools, four read-only', ro);
  ok(tools.filter(t => t.annotations.destructiveHint).map(t => t.name).sort().join(' ') === 'delete_leetcode_try delete_task', 'deletes are marked destructive');
  const J1 = r => JSON.parse(r.content[0].text);
  // tasks: add, list, edit, complete, delete
  const added = J1(await call(tA.access_token, 'add_task', { title: 'Claude task', detail: 'from chat', track: 'sql' }));
  const listed = J1(await call(tA.access_token, 'get_tasks', {}));
  ok(listed.tasks.some(t => t.id === added.id && t.title === 'Claude task' && t.pinned === false), 'add_task then get_tasks shows it');
  const fut = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  const upd = J1(await call(tA.access_token, 'update_task', { id: added.id, status: 'done', date: fut, pinned: true }));
  ok(upd.task.status === 'done' && upd.task.date === fut && upd.task.shiftable === 0, 'update_task: done, moved, pinned');
  ok(J1(await call(tA.access_token, 'get_tasks', { from: listed.today, to: fut })).tasks.some(t => t.id === added.id && t.date === fut), 'get_tasks over a range');
  ok((await call(tA.access_token, 'update_task', { id: added.id, status: 'nope' })).isError, 'bad status refused');
  ok((await call(tB.access_token, 'update_task', { id: added.id, title: 'hijack' })).isError, 'B cannot edit A task by id');
  ok(J1(await call(tB.access_token, 'delete_task', { id: added.id })).deleted === false, 'B cannot delete A task by id');
  ok(J1(await call(tA.access_token, 'delete_task', { id: added.id })).deleted === true, 'delete_task');
  ok(!J1(await call(tA.access_token, 'get_tasks', { from: listed.today, to: fut })).tasks.some(t => t.id === added.id), 'deleted task is gone');
  // LeetCode tries: log moves the counter, delete moves it back
  const counter = async () => J1(await call(tA.access_token, 'get_leetcode', {})).total;
  const before = await counter();
  const lg = J1(await call(tA.access_token, 'log_leetcode_try', { name: 'claude test problem', difficulty: 'medium', minutes: 25, outcome: 'slow' }));
  ok(lg.ok && lg.finished === 2 && (await counter()) === before + 1, 'log_leetcode_try adds an attempt', 'tries ' + lg.tries);
  ok((await call(tA.access_token, 'log_leetcode_try', { name: 'x', difficulty: 'easy', minutes: 5, outcome: 'solved', date: '2999-01-01' })).isError, 'future try refused');
  ok((await call(tA.access_token, 'log_leetcode_try', { name: 'x', difficulty: 'easy', minutes: 5 })).isError, 'outcome is required');
  ok(J1(await call(tB.access_token, 'delete_leetcode_try', { id: lg.id })).deleted === false, 'B cannot delete A try');
  // rename keeps the attempt, and the number-less name still finds the problem afterwards
  const rn = J1(await call(tA.access_token, 'rename_problem', { from: 'CLAUDE TEST PROBLEM', to: '999 Claude Test Problem' }));
  ok(rn.ok && rn.moved === 1 && !rn.merged, 'rename_problem renames in place');
  const row = J1(await call(tA.access_token, 'get_leetcode', {})).rows.find(r => r.id === lg.id);
  ok(row && row.name === '999 Claude Test Problem' && row.minutes === 25 && row.finished === 2, 'renamed attempt keeps id, minutes and outcome');
  const lg2 = J1(await call(tA.access_token, 'log_leetcode_try', { name: 'claude test problem', difficulty: 'medium', minutes: 9, outcome: 'solved' }));
  ok(lg2.matched && lg2.name === '999 Claude Test Problem' && lg2.tries === 2, '"Claude Test Problem" joins "999 Claude Test Problem"');
  const lg3 = J1(await call(tA.access_token, 'log_leetcode_try', { name: '5 claude test problem', difficulty: 'medium', minutes: 9, outcome: 'solved' }));
  ok(!lg3.matched, 'a different number stays a different problem');
  for (const x of [lg2, lg3]) await call(tA.access_token, 'delete_leetcode_try', { id: x.id });
  ok(J1(await call(tA.access_token, 'delete_leetcode_try', { id: lg.id })).deleted === true && (await counter()) === before, 'delete_leetcode_try undoes it');
  for (const [name, path] of [['get_leetcode', 'leetcode'], ['get_job_applications', 'jobs'], ['get_progress', 'progress']]) {
    const r = await call(tA.access_token, name), d = JSON.parse(r.content[0].text);
    const feed = await (await req('/api/read/' + path, { headers: bearer(A.readKey) })).json();
    ok(d.total === feed.total && (d.shortened || JSON.stringify(d.stats) === JSON.stringify(feed.stats)), name + ' matches the read API', 'total ' + d.total + ', ' + r.content[0].text.length + ' chars');
    ok(!r.content[0].text.includes(A.readKey) && !r.content[0].text.includes(A.apiKey), name + ' leaks no key');
  }
  const jA = JSON.parse((await call(tA.access_token, 'get_job_applications')).content[0].text).rows.map(r => r.company);
  const jB = JSON.parse((await call(tB.access_token, 'get_job_applications')).content[0].text).rows.map(r => r.company);
  ok(!jA.some(x => jB.includes(x)), 'connector rows do not overlap between A and B', jA.length + ' vs ' + jB.length);
  ok((await call(tA.access_token, 'get_job_applications', { limit: 'abc' })).isError && (await call(tA.access_token, 'get_leetcode', { key: 'x' })).isError, 'bad arguments come back as tool errors');
  ok(JSON.parse((await call(tA.access_token, 'get_job_applications', { q: 'no-such-company-xyz' })).content[0].text).total === 0, 'job filters reach the feed');
  for (const p of ['/api/jobs', '/api/day', '/api/read/jobs', '/api/tasks']) await refused(req(p, { headers: bearer(tA.access_token) }), 'connector token on ' + p + ' -> 401', 401);

  const refresh = t => req('/oauth/token', form({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: t }));
  const t2 = await (await refresh(tA.refresh_token)).json();
  ok(!!t2.access_token && (await mcp(t2.access_token, { jsonrpc: '2.0', id: 3, method: 'ping' })).status === 200, 'refresh gives a working token');
  ok((await mcp(tA.access_token, { jsonrpc: '2.0', id: 3, method: 'ping' })).status === 401, 'the old access token stops');
  const replay = await refresh(tA.refresh_token);
  ok(replay.status === 400 && (await replay.json()).error === 'invalid_grant', 'a used refresh token -> invalid_grant');
  const off = await (await req('/api/connector', { method: 'DELETE', headers: { ...J, Cookie: A.cookie } })).json();
  ok(off.connections === 0 && (await mcp(t2.access_token, {})).status === 401, 'Disconnect in Settings stops Claude');
  ok((await refresh(t2.refresh_token)).status === 400, 'and its refresh token');
  ok((await mcp(tB.access_token, { jsonrpc: '2.0', id: 3, method: 'ping' })).status === 200, 'B stays connected');
}

// 7. sessions
ok((await req('/api/day', { headers: { Cookie: 'lockin_sess=' + '0'.repeat(64) } })).status === 401, 'forged session cookie -> 401');
ok((await req('/u/nobody-here/share')).status === 404, 'unknown handle -> 404');

// optional 6th argument "delete": remove both accounts afterwards (for throwaway accounts on production)
if (process.argv[7] === 'delete') {
  for (const [U, pw] of [[A, pwA], [B, pwB]]) {
    const r = await req('/api/auth/delete', { method: 'POST', headers: { ...J, Cookie: U.cookie }, body: JSON.stringify({ password: pw }) });
    ok(r.ok, 'deleted ' + U.email, String(r.status));
  }
  ok((await req('/u/' + A.handle + '/share')).status === 404, 'deleted handle -> 404');
}
console.log(fails ? fails + ' FAILED' : 'ALL PASSED');
process.exit(fails ? 1 : 0);

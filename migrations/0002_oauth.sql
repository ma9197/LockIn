-- Claude connector (the remote MCP server at /mcp). Same rule as every other credential here:
-- only hashes are stored, and nothing in these tables is user data.

-- One-time codes handed to Claude after the user presses Allow. Deleted on first use.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash    TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  redirect_uri TEXT NOT NULL,
  challenge    TEXT NOT NULL,                     -- PKCE S256, base64url
  expires_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_codes_user ON oauth_codes(user_id);

-- One row per connection. Both tokens rotate in place on every refresh.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           TEXT NOT NULL REFERENCES users(id),
  access_hash       TEXT NOT NULL UNIQUE,
  access_expires    TEXT NOT NULL,
  refresh_hash      TEXT NOT NULL UNIQUE,
  refresh_expires   TEXT NOT NULL,
  prev_refresh_hash TEXT,                         -- a replay of this one means a stolen token
  rotated_at        TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_user ON oauth_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_prev ON oauth_grants(prev_refresh_hash);

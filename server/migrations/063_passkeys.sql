-- Keys for signing in with the fingerprint / face / screen lock of a device (WebAuthn passkeys).
CREATE TABLE IF NOT EXISTS passkeys (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cred_id    TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,          -- JWK as JSON
  alg        INTEGER NOT NULL,       -- -7 (ES256) or -257 (RS256)
  counter    INTEGER NOT NULL DEFAULT 0,
  name       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);

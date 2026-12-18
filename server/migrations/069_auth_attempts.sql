-- Attempts at the sign-in doors (password, administrator console, codes), kept on disk so that a restart of the server
-- (the watchdog does restart it) does not give a guesser a fresh allowance.
CREATE TABLE auth_attempts (
  key TEXT NOT NULL,
  at  INTEGER NOT NULL
);
CREATE INDEX idx_auth_attempts_key ON auth_attempts (key, at);

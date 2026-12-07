-- Making the built-in translation and speech-to-text better over time:
--  a person's own corrections (kept only when they agreed to it), and a glossary of fixes the administrators apply after the model.
ALTER TABLE users ADD COLUMN ai_help INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS ai_corrections (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('translate','transcribe')),
  lang       TEXT NOT NULL DEFAULT '',     -- target language (translate) or spoken language (transcribe)
  source     TEXT NOT NULL DEFAULT '',     -- the original text (translate); empty for speech (the recording is the source)
  model_text TEXT NOT NULL,                -- what the model wrote
  fixed_text TEXT NOT NULL,                -- what the person says it should be
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_corr_kind ON ai_corrections(kind, id);

CREATE TABLE IF NOT EXISTS ai_glossary (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('translate','transcribe')),
  lang       TEXT NOT NULL DEFAULT '',     -- applies to this target / spoken language ('' = any)
  term_from  TEXT NOT NULL,
  term_to    TEXT NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (kind, lang, term_from)
);

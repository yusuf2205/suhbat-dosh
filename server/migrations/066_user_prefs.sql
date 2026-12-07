-- The settings of a person, the same on every device: { key: { v: value, at: time of the last change } }, merged key by key (the newer change wins).
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data    TEXT NOT NULL DEFAULT '{}'
);

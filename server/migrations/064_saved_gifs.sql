-- The GIFs a person keeps for later (saved from a message, or picked from the search).
CREATE TABLE IF NOT EXISTS saved_gifs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_gifs_user ON saved_gifs(user_id, id);

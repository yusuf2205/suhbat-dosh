-- A link that hands a folder (its group chats and channels) to other people.
CREATE TABLE IF NOT EXISTS folder_links (
  code       TEXT PRIMARY KEY,
  folder_id  INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_folder_links_folder ON folder_links(folder_id);

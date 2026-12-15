-- A message deleted by a person is kept for a while where only the administrator can see it, and can be put back.
CREATE TABLE trash (
  id          INTEGER PRIMARY KEY,           -- the id the message had
  chat_id     INTEGER NOT NULL,
  sender_id   INTEGER,
  deleted_at  INTEGER NOT NULL,
  deleted_by  INTEGER,
  row_json    TEXT NOT NULL,                 -- the whole row of the message
  file_id     TEXT,                          -- the file is kept too (taken out of the quota meanwhile)
  file_chat   INTEGER,                       -- the chat the file belonged to
  purge_at    INTEGER NOT NULL
);
CREATE INDEX idx_trash_chat ON trash(chat_id, deleted_at DESC);
CREATE INDEX idx_trash_purge ON trash(purge_at);

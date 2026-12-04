-- Work features: "Жду ответа" on one's own message, "Ознакомлен" (read-and-confirm) on an announcement, approvals in turn.

-- "Жду ответа": a private mark on my own message; a reminder at due_at if nobody has answered by then.
CREATE TABLE IF NOT EXISTS awaits (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  due_at      INTEGER NOT NULL,
  since       INTEGER NOT NULL,            -- answers from this moment on count (a mark set again starts over)
  answered_at INTEGER,
  created_at  INTEGER NOT NULL,
  UNIQUE (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_awaits_user ON awaits(user_id, answered_at);

-- "Ознакомлен": a message whose readers are asked to confirm it.
ALTER TABLE messages ADD COLUMN need_ack INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS message_acks (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at         INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);

-- Approvals: a request card; the approvers decide one after another.
CREATE TABLE IF NOT EXISTS approvals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id  INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  creator_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  amount      TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected
  reason      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approvals_chat ON approvals(chat_id);
CREATE TABLE IF NOT EXISTS approval_steps (
  approval_id INTEGER NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  pos         INTEGER NOT NULL,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decision    TEXT,                               -- NULL (not yet) | approved | rejected
  at          INTEGER,
  PRIMARY KEY (approval_id, pos)
);
CREATE INDEX IF NOT EXISTS idx_approval_steps_user ON approval_steps(user_id, decision);

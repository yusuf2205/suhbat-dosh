-- Slow mode, unread reactions, emoji status, sending as the chat itself.
ALTER TABLE chats ADD COLUMN slow_seconds INTEGER NOT NULL DEFAULT 0;           -- members may write once per N seconds (admins are free)
ALTER TABLE members ADD COLUMN react_seen INTEGER NOT NULL DEFAULT 0;           -- reactions with a rowid up to this one have been seen
UPDATE members SET react_seen = COALESCE((SELECT MAX(rowid) FROM reactions), 0);
ALTER TABLE users ADD COLUMN emoji_status TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN as_chat INTEGER NOT NULL DEFAULT 0;             -- an admin wrote in the name of the chat

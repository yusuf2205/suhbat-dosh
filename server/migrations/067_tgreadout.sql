-- How far the other side of a mirrored chat has read what we sent (the number of the last of OUR messages they read, here); drawn as the two ticks.
ALTER TABLE tg_chats ADD COLUMN out_read INTEGER NOT NULL DEFAULT 0;

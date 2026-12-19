-- An incoming webhook of a chat: a bot account that belongs to one chat; a script posts to /hook/<token> and the text appears there.
ALTER TABLE users ADD COLUMN hook_chat_id INTEGER;

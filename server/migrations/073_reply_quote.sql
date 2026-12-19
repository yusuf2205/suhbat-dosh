-- A reply to a part of a message: the fragment that was chosen (it must be a part of the text that is answered)
ALTER TABLE messages ADD COLUMN reply_quote TEXT;

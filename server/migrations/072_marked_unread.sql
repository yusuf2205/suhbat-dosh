-- 'Mark as unread': a chat the person wants to come back to shows a dot, as if it had something new, until it is opened or read
ALTER TABLE members ADD COLUMN marked_unread INTEGER NOT NULL DEFAULT 0;

-- How a session was started: after a sign-in with a mailed code a new password may be set without the forgotten one.
ALTER TABLE sessions ADD COLUMN via TEXT NOT NULL DEFAULT '';

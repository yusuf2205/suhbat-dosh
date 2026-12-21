-- Who may see that a message came from this person when somebody forwards it: everyone, or nobody (it is shown as 'a hidden author')
ALTER TABLE users ADD COLUMN privacy_forward TEXT NOT NULL DEFAULT 'everyone';

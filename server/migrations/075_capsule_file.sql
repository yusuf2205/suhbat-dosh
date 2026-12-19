-- A time capsule can hold a photo, a video or a recording: the file waits (already stored) until the day the message is sent
ALTER TABLE scheduled ADD COLUMN file_id TEXT;
ALTER TABLE scheduled ADD COLUMN file_kind TEXT;
ALTER TABLE scheduled ADD COLUMN file_duration INTEGER;

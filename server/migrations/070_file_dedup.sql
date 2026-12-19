-- One copy of a file that lies in many chats: the same bytes are kept once on the disk (hard links, see dedup.js). sha256 is filled in the
-- background, only for files that share their size with another one (a file with a size of its own cannot have a twin).
ALTER TABLE files ADD COLUMN sha256 TEXT;
CREATE INDEX IF NOT EXISTS idx_files_size ON files(size);
CREATE INDEX IF NOT EXISTS idx_files_sha ON files(sha256) WHERE sha256 IS NOT NULL;

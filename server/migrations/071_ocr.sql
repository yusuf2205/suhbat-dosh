-- The text read from a picture (on the device of the person who asked: the picture never leaves it) is kept per file, so the next tap is instant,
-- and it is part of what the search finds in the message (both indexes).
CREATE TABLE IF NOT EXISTS ocr_texts (
  file_id    TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  lang       TEXT NOT NULL DEFAULT '',
  by_user    INTEGER,
  created_at INTEGER NOT NULL
);

DROP TRIGGER IF EXISTS msg_fts_au;
DROP TRIGGER IF EXISTS msg_fts_tr;
DROP TRIGGER IF EXISTS msg_fts_tu;
DROP TRIGGER IF EXISTS msg_nfts_au;
DROP TRIGGER IF EXISTS msg_nfts_tr;
DROP TRIGGER IF EXISTS msg_nfts_tu;

CREATE TRIGGER msg_fts_au AFTER UPDATE OF text ON messages WHEN NEW.kind NOT IN ('secret', 'call') BEGIN
  DELETE FROM msg_fts WHERE rowid = NEW.id;
  INSERT INTO msg_fts (rowid, body)
    VALUES (NEW.id, TRIM(COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT text FROM transcripts WHERE message_id = NEW.id AND status = 'done'), '')
      || ' ' || COALESCE((SELECT name FROM files WHERE id = NEW.file_id), '') || ' ' || COALESCE((SELECT text FROM ocr_texts WHERE file_id = NEW.file_id), '')));
END;
CREATE TRIGGER msg_fts_tr AFTER INSERT ON transcripts WHEN NEW.status = 'done' BEGIN
  DELETE FROM msg_fts WHERE rowid = NEW.message_id;
  INSERT INTO msg_fts (rowid, body)
    SELECT m.id, TRIM(COALESCE(m.text, '') || ' ' || COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '')
      || ' ' || COALESCE((SELECT text FROM ocr_texts WHERE file_id = m.file_id), ''))
    FROM messages m WHERE m.id = NEW.message_id;
END;
CREATE TRIGGER msg_fts_tu AFTER UPDATE OF text, status ON transcripts WHEN NEW.status = 'done' BEGIN
  DELETE FROM msg_fts WHERE rowid = NEW.message_id;
  INSERT INTO msg_fts (rowid, body)
    SELECT m.id, TRIM(COALESCE(m.text, '') || ' ' || COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '')
      || ' ' || COALESCE((SELECT text FROM ocr_texts WHERE file_id = m.file_id), ''))
    FROM messages m WHERE m.id = NEW.message_id;
END;

CREATE TRIGGER msg_nfts_au AFTER UPDATE OF text ON messages WHEN NEW.kind NOT IN ('secret', 'call') BEGIN
  DELETE FROM msg_nfts WHERE rowid = NEW.id;
  INSERT INTO msg_nfts (rowid, body)
    VALUES (NEW.id, nrm(TRIM(COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT text FROM transcripts WHERE message_id = NEW.id AND status = 'done'), '')
      || ' ' || COALESCE((SELECT name FROM files WHERE id = NEW.file_id), '') || ' ' || COALESCE((SELECT text FROM ocr_texts WHERE file_id = NEW.file_id), ''))));
END;
CREATE TRIGGER msg_nfts_tr AFTER INSERT ON transcripts WHEN NEW.status = 'done' BEGIN
  DELETE FROM msg_nfts WHERE rowid = NEW.message_id;
  INSERT INTO msg_nfts (rowid, body)
    SELECT m.id, nrm(TRIM(COALESCE(m.text, '') || ' ' || COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '')
      || ' ' || COALESCE((SELECT text FROM ocr_texts WHERE file_id = m.file_id), '')))
    FROM messages m WHERE m.id = NEW.message_id;
END;
CREATE TRIGGER msg_nfts_tu AFTER UPDATE OF text, status ON transcripts WHEN NEW.status = 'done' BEGIN
  DELETE FROM msg_nfts WHERE rowid = NEW.message_id;
  INSERT INTO msg_nfts (rowid, body)
    SELECT m.id, nrm(TRIM(COALESCE(m.text, '') || ' ' || COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '')
      || ' ' || COALESCE((SELECT text FROM ocr_texts WHERE file_id = m.file_id), '')))
    FROM messages m WHERE m.id = NEW.message_id;
END;

-- the text of a picture arrives (or is read again): the messages with that picture are indexed anew
CREATE TRIGGER msg_fts_ocr_i AFTER INSERT ON ocr_texts BEGIN
  DELETE FROM msg_fts WHERE rowid IN (SELECT id FROM messages WHERE file_id = NEW.file_id AND kind NOT IN ('secret', 'call'));
  INSERT INTO msg_fts (rowid, body)
    SELECT m.id, TRIM(COALESCE(m.text, '') || ' ' || COALESCE((SELECT text FROM transcripts WHERE message_id = m.id AND status = 'done'), '')
      || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '') || ' ' || NEW.text)
    FROM messages m WHERE m.file_id = NEW.file_id AND m.kind NOT IN ('secret', 'call');
END;
CREATE TRIGGER msg_fts_ocr_u AFTER UPDATE OF text ON ocr_texts BEGIN
  DELETE FROM msg_fts WHERE rowid IN (SELECT id FROM messages WHERE file_id = NEW.file_id AND kind NOT IN ('secret', 'call'));
  INSERT INTO msg_fts (rowid, body)
    SELECT m.id, TRIM(COALESCE(m.text, '') || ' ' || COALESCE((SELECT text FROM transcripts WHERE message_id = m.id AND status = 'done'), '')
      || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '') || ' ' || NEW.text)
    FROM messages m WHERE m.file_id = NEW.file_id AND m.kind NOT IN ('secret', 'call');
END;
CREATE TRIGGER msg_nfts_ocr_i AFTER INSERT ON ocr_texts BEGIN
  DELETE FROM msg_nfts WHERE rowid IN (SELECT id FROM messages WHERE file_id = NEW.file_id AND kind NOT IN ('secret', 'call'));
  INSERT INTO msg_nfts (rowid, body)
    SELECT m.id, nrm(TRIM(COALESCE(m.text, '') || ' ' || COALESCE((SELECT text FROM transcripts WHERE message_id = m.id AND status = 'done'), '')
      || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '') || ' ' || NEW.text))
    FROM messages m WHERE m.file_id = NEW.file_id AND m.kind NOT IN ('secret', 'call');
END;
CREATE TRIGGER msg_nfts_ocr_u AFTER UPDATE OF text ON ocr_texts BEGIN
  DELETE FROM msg_nfts WHERE rowid IN (SELECT id FROM messages WHERE file_id = NEW.file_id AND kind NOT IN ('secret', 'call'));
  INSERT INTO msg_nfts (rowid, body)
    SELECT m.id, nrm(TRIM(COALESCE(m.text, '') || ' ' || COALESCE((SELECT text FROM transcripts WHERE message_id = m.id AND status = 'done'), '')
      || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '') || ' ' || NEW.text))
    FROM messages m WHERE m.file_id = NEW.file_id AND m.kind NOT IN ('secret', 'call');
END;

-- Search in one alphabet: the same texts as in msg_fts, but written in the simple Cyrillic form of shared/search-norm.js (Sharif = Шариф = Sharif),
-- so that one query finds both. nrm() is a function of the server (db.js). The old messages are copied in small pieces in the background
-- (searchnorm.js): until that is done the old index answers for them.
CREATE VIRTUAL TABLE IF NOT EXISTS msg_nfts USING fts5(body, tokenize = 'trigram case_sensitive 0');

CREATE TRIGGER IF NOT EXISTS msg_nfts_ai AFTER INSERT ON messages WHEN NEW.kind NOT IN ('secret', 'call') BEGIN
  INSERT INTO msg_nfts (rowid, body)
    VALUES (NEW.id, nrm(TRIM(COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT name FROM files WHERE id = NEW.file_id), ''))));
END;
CREATE TRIGGER IF NOT EXISTS msg_nfts_au AFTER UPDATE OF text ON messages WHEN NEW.kind NOT IN ('secret', 'call') BEGIN
  DELETE FROM msg_nfts WHERE rowid = NEW.id;
  INSERT INTO msg_nfts (rowid, body)
    VALUES (NEW.id, nrm(TRIM(COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT text FROM transcripts WHERE message_id = NEW.id AND status = 'done'), '')
      || ' ' || COALESCE((SELECT name FROM files WHERE id = NEW.file_id), ''))));
END;
CREATE TRIGGER IF NOT EXISTS msg_nfts_ad AFTER DELETE ON messages BEGIN
  DELETE FROM msg_nfts WHERE rowid = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS msg_nfts_tr AFTER INSERT ON transcripts WHEN NEW.status = 'done' BEGIN
  DELETE FROM msg_nfts WHERE rowid = NEW.message_id;
  INSERT INTO msg_nfts (rowid, body)
    SELECT m.id, nrm(TRIM(COALESCE(m.text, '') || ' ' || COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '')))
    FROM messages m WHERE m.id = NEW.message_id;
END;
CREATE TRIGGER IF NOT EXISTS msg_nfts_tu AFTER UPDATE OF text, status ON transcripts WHEN NEW.status = 'done' BEGIN
  DELETE FROM msg_nfts WHERE rowid = NEW.message_id;
  INSERT INTO msg_nfts (rowid, body)
    SELECT m.id, nrm(TRIM(COALESCE(m.text, '') || ' ' || COALESCE(NEW.text, '') || ' ' || COALESCE((SELECT name FROM files WHERE id = m.file_id), '')))
    FROM messages m WHERE m.id = NEW.message_id;
END;

-- the messages after this number reach the new index through the triggers; the ones up to it are copied in the background
INSERT OR IGNORE INTO settings (key, value) SELECT 'nfts_base', CAST(COALESCE(MAX(id), 0) AS TEXT) FROM messages;

// One-time move of the vectors of the search by meaning out of the main database (about 5 GB of its 8) into embeddings.db.
// The copy and the removal run in a worker thread while the messenger goes on; only the last catch-up pauses the indexer.
import { config } from './config.js';
import { emb, embMoved, q, setEmbMoved } from './db.js';
import { runDbJob } from './dbjob.js';
import { setSetting } from './access.js';
import { log } from './util.js';

let running = false;

export async function moveEmbeddings() {
  if (running) return;
  running = true;
  try {
    if (!embMoved()) {
      const total = q.get('SELECT COUNT(*) AS n FROM main.embeddings').n;
      log('info', 'moving the vectors of the search by meaning to their own file', { rows: total });
      const t0 = Date.now();
      await runDbJob('embcopy', { live: config.dbFile, emb: config.embFile, last: 0 });
      // the catch-up: whatever the indexer added meanwhile; it writes nothing while this runs
      emb.frozen = true;
      try {
        await runDbJob('embcopy', { live: config.dbFile, emb: config.embFile, last: 0, catchup: true });
        setSetting('emb_moved', '1');
        setEmbMoved();
      } finally { emb.frozen = false; }
      log('info', 'vectors moved', { seconds: Math.round((Date.now() - t0) / 1000) });
    }
    // the old table goes (its pages are free for the main database again; the copies of it are already smaller)
    const left = q.get("SELECT 1 AS n FROM main.sqlite_master WHERE type = 'table' AND name = 'embeddings'");
    if (left) {
      await runDbJob('embdrop', { live: config.dbFile });
      log('info', 'the old table of vectors dropped');
    }
  } catch (e) {
    log('error', 'moving the vectors failed (it is tried again at the next start)', { err: String(e.message).slice(0, 160) });
  } finally { running = false; }
}

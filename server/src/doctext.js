// The text of documents (PDF and Word .docx) sent in chats, so that the search finds a word that is written inside a file, not only in its name.
// It is read on the server, once per file, in the background, and kept next to the text read from pictures (table ocr_texts, lang 'doc'): the existing
// triggers put it into both word indexes, and the search by meaning takes the beginning of it. Files of secret and encrypted chats are never read.
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { q } from './db.js';
import { log, now } from './util.js';
import { filePath } from './files.js';

const inflateRaw = promisify(zlib.inflateRaw);
const run = promisify(execFile);
const MAX_FILE = 30 * 1024 * 1024;     // bigger documents are not read
const MAX_TEXT = 60_000;               // characters kept per document
const MAX_XML = 40 * 1024 * 1024;      // a packed part may not grow beyond this (a "zip bomb")

const decode = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&amp;/g, '&');

/** One file out of a zip archive (the central directory is read, the packed data is unpacked). null when it is not there. */
export async function zipPart(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; n += 1) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (name === wanted) {
      if (buf.readUInt32LE(local) !== 0x04034b50) return null;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      if (method === 0) return data;
      if (method === 8) return inflateRaw(data, { maxOutputLength: MAX_XML });
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** The text of a Word document: the paragraphs of word/document.xml. */
export async function docxText(buf) {
  const xml = (await zipPart(buf, 'word/document.xml'))?.toString('utf8');
  if (!xml) return '';
  const out = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:t\b[^>]*>([^<]*)<\/w:t>|<[^>]+>/g, (m, t) => (t === undefined ? '' : t));
  return decode(out);
}

let noPdf = false;   // pdftotext is not installed in this environment
/** The text of a PDF (first 100 pages) through poppler's pdftotext; '' for a scan with no text, null when the tool is missing. */
export async function pdfText(file) {
  if (noPdf) return null;
  try {
    const { stdout } = await run('pdftotext', ['-q', '-l', '100', '-enc', 'UTF-8', file, '-'], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    if (e.code === 'ENOENT') { noPdf = true; log('warn', 'pdftotext is not installed: PDF text is not read'); return null; }
    return '';   // a damaged or locked file: nothing to read, do not try again
  }
}

const clean = (s) => String(s).replace(/\u0000/g, ' ').replace(/[ \t\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim().slice(0, MAX_TEXT);

/** The next few documents that have not been read yet (the newest first); only files of readable chats. */
export function pendingDocs(limit = 3, withPdf = !noPdf) {
  return q.all(
    `SELECT f.id, f.name FROM files f JOIN messages m ON m.file_id = f.id AND m.kind = 'file' JOIN chats c ON c.id = m.chat_id
     WHERE (lower(f.name) LIKE '%.docx'${withPdf ? " OR lower(f.name) LIKE '%.pdf'" : ''}) AND f.size <= ? AND m.once = 0 AND c.e2e = 0
       AND NOT EXISTS (SELECT 1 FROM secret_chats s WHERE s.chat_id = m.chat_id)
       AND NOT EXISTS (SELECT 1 FROM ocr_texts o WHERE o.file_id = f.id)
     GROUP BY f.id ORDER BY MAX(m.id) DESC LIMIT ?`, MAX_FILE, limit,
  );
}

/** Read one document and keep its text. Returns true when it was stored (an empty text is stored too: "read, nothing in it"). */
export async function readDoc(f) {
  const path = filePath(f.id);
  if (!fs.existsSync(path)) { q.run("INSERT OR IGNORE INTO ocr_texts (file_id, text, lang, created_at) VALUES (?, '', 'doc', ?)", f.id, now()); return true; }
  let text;
  if (/\.pdf$/i.test(f.name)) text = await pdfText(path);
  else { try { text = await docxText(await fs.promises.readFile(path)); } catch { text = ''; } }
  if (text === null) return false;
  q.run('INSERT OR IGNORE INTO ocr_texts (file_id, text, lang, created_at) VALUES (?, ?, ?, ?)', f.id, clean(text), 'doc', now());
  return true;
}

let busy = false;
export function startDocIndexer() {
  const tick = async () => {
    if (busy) return;
    if (os.loadavg()[0] / (os.cpus().length || 1) > 0.75) return;
    busy = true;
    try {
      for (const f of pendingDocs()) { if (!(await readDoc(f))) break; }
    } catch (e) { log('warn', 'document text failed', { err: String(e.message).slice(0, 100) }); }
    busy = false;
  };
  setInterval(tick, Number(process.env.DOCTEXT_TICK_MS) || 30_000).unref();
  setTimeout(tick, 5000).unref();
}

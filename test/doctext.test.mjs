// The text inside PDF and Word files is found by the search (not only the file name).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { docxText } from '../server/src/doctext.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22022;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let me; let chat;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(cookie, method, url, body, raw) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}) }, body: raw ? body : body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };

const crc32 = (b) => { let c; let crc = 0xffffffff; for (let n = 0; n < b.length; n++) { c = (crc ^ b[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; };
/** A minimal zip with one deflated part, like a .docx. */
function zipOf(name, content) {
  const data = Buffer.from(content, 'utf8'); const packed = zlib.deflateRawSync(data); const nm = Buffer.from(name);
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(packed.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
  const local = Buffer.concat([lh, nm, packed]);
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(packed.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(0, 42);
  const central = Buffer.concat([ch, nm]);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}
const docx = (paras) => zipOf('word/document.xml', `<?xml version="1.0"?><w:document><w:body>${paras.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`);

before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', EMBED_URL: '', DOCTEXT_TICK_MS: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-dt-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await sleep(100); }
  me = await login('+998900120001', 'Я');
  const other = await login('+998900120002', 'Друг');
  chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
});
after(() => { server?.kill(); });

test('the text of a Word file: paragraphs, entities, other letters', async () => {
  const t = await docxText(docx(['Договор поставки № 17', 'Сумма &amp; срок: 30 дней', 'Yetkazib berish — 5 kun']));
  assert.match(t, /Договор поставки № 17\nСумма & срок: 30 дней\nYetkazib berish/);
  assert.equal(await docxText(Buffer.from('not a zip at all')), '');
});

test('a word that is written only inside a Word file is found in the chat search', async () => {
  const up = await call(me.cookie, 'POST', `/api/chats/${chat.id}/files?name=${encodeURIComponent('договор.docx')}`, docx(['Предоплата составляет пятьдесят процентов, штраф за просрочку один процент в день']), true);
  assert.equal(up.status, 201);
  assert.equal(up.data.message.kind, 'file');
  const find = async (w) => (await call(me.cookie, 'GET', '/api/search/global?q=' + encodeURIComponent(w))).data.results || [];
  let hit = false;
  for (let i = 0; i < 30 && !hit; i++) { await sleep(400); hit = (await find('просрочку')).some((x) => x.message.id === up.data.message.id); }
  assert.ok(hit, 'found by a word from inside the file');
});

const havePdf = spawnSync('pdftotext', ['-v']).error === undefined;
test('a word inside a PDF is found (needs pdftotext)', { skip: !havePdf }, async () => {
  const body = 'BT /F1 18 Tf 72 720 Td (Warranty twelve months) Tj ET';
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${body.length} >>\nstream\n${body}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let pdf = '%PDF-1.4\n'; const off = [];
  objs.forEach((o, i) => { off.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = pdf.length; pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  const up = await call(me.cookie, 'POST', `/api/chats/${chat.id}/files?name=guarantee.pdf`, Buffer.from(pdf), true);
  assert.equal(up.status, 201);
  let hit = false;
  for (let i = 0; i < 30 && !hit; i++) { await sleep(400); hit = ((await call(me.cookie, 'GET', '/api/search/global?q=twelve')).data.results || []).some((x) => x.message.id === up.data.message.id); }
  assert.ok(hit);
});

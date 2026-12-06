// A copy of the database outside the NAS: gzip, then encryption (AES-256-GCM in frames), then an upload to any S3-compatible storage
// (Cloudflare R2, Backblaze B2, Wasabi, MinIO ...) in parts, so a 5 GB file never sits in memory. No dependencies.
// The format of the file: "SDB1" + salt (16) + frames; a frame is [length of the data, 4 bytes][tag, 16 bytes][data]; a frame of length 0 ends the file.
// The key is made from the pass phrase with scrypt; the nonce of a frame is its number, so it never repeats under one key (the salt is new for each file).
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAGIC = Buffer.from('SDB1');
const FRAME = 4 * 1024 * 1024;
const nonce = (n) => { const b = Buffer.alloc(12); b.writeBigUInt64BE(BigInt(n), 4); return b; };
const keyOf = (pass, salt) => crypto.scryptSync(pass, salt, 32);

/** A Transform that turns a stream of bytes into encrypted frames. */
export function encryptor(pass) {
  const salt = crypto.randomBytes(16); const key = keyOf(pass, salt);
  let buf = Buffer.alloc(0); let n = 0; let started = false;
  const frame = (data) => {
    const c = crypto.createCipheriv('aes-256-gcm', key, nonce(n++));
    const enc = Buffer.concat([c.update(data), c.final()]);
    const head = Buffer.alloc(4); head.writeUInt32BE(enc.length);
    return Buffer.concat([head, c.getAuthTag(), enc]);
  };
  return new Transform({
    transform(chunk, _e, cb) {
      if (!started) { started = true; this.push(Buffer.concat([MAGIC, salt])); }
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= FRAME) { this.push(frame(buf.subarray(0, FRAME))); buf = buf.subarray(FRAME); }
      cb();
    },
    flush(cb) {
      if (!started) this.push(Buffer.concat([MAGIC, salt]));
      if (buf.length) this.push(frame(buf));
      const end = Buffer.alloc(4 + 16); this.push(end);   // the end frame: length 0
      cb();
    },
  });
}

/** The reverse: encrypted frames in, bytes out. A file that is cut short or changed is refused. */
export function decryptor(pass) {
  let buf = Buffer.alloc(0); let key = null; let n = 0; let ended = false;
  return new Transform({
    transform(chunk, _e, cb) {
      try {
        buf = Buffer.concat([buf, chunk]);
        if (!key) {
          if (buf.length < 20) return cb();
          if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error('not an SDB1 file');
          key = keyOf(pass, buf.subarray(4, 20)); buf = buf.subarray(20);
        }
        for (;;) {
          if (buf.length < 20) break;
          const len = buf.readUInt32BE(0);
          if (len === 0) { ended = true; buf = Buffer.alloc(0); break; }
          if (len > FRAME + 64) throw new Error('bad frame');
          if (buf.length < 20 + len) break;
          const d = crypto.createDecipheriv('aes-256-gcm', key, nonce(n++));
          d.setAuthTag(buf.subarray(4, 20));
          this.push(Buffer.concat([d.update(buf.subarray(20, 20 + len)), d.final()]));
          buf = buf.subarray(20 + len);
        }
        cb();
      } catch (e) { cb(new Error(`decryption failed: ${e.message}`)); }
    },
    flush(cb) { cb(ended ? null : new Error('the file is cut short')); },
  });
}

export const decryptFile = (from, to, pass) => pipeline(fs.createReadStream(from), decryptor(pass), zlib.createGunzip(), fs.createWriteStream(to));

// ---- AWS Signature V4 for the few calls that are needed
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
function signed(cfg, method, key, query, body) {
  const u = new URL(`${cfg.endpoint.replace(/\/+$/, '')}/${cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`);
  const qs = Object.entries(query || {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  u.search = qs;
  const t = new Date(); const amz = t.toISOString().replace(/[:-]|\.\d{3}/g, ''); const day = amz.slice(0, 8);
  const payload = sha(body || '');
  const headers = { host: u.host, 'x-amz-content-sha256': payload, 'x-amz-date': amz };
  const names = Object.keys(headers).sort();
  const canon = [method, u.pathname, qs, ...names.map((h) => `${h}:${headers[h]}`), '', names.join(';'), payload].join('\n');
  const region = cfg.region || 'auto'; const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha(canon)].join('\n');
  const k = hmac(hmac(hmac(hmac(`AWS4${cfg.secret}`, day), region), 's3'), 'aws4_request');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${cfg.key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${crypto.createHmac('sha256', k).update(toSign).digest('hex')}`;
  return { url: u.toString(), headers };
}
async function call(cfg, method, key, query, body) {
  const s = signed(cfg, method, key, query, body);
  const r = await fetch(s.url, { method, headers: s.headers, body: body || undefined, signal: AbortSignal.timeout(10 * 60_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`storage answered ${r.status}: ${text.replace(/<[^>]+>/g, ' ').trim().slice(0, 160)}`);
  return { text, headers: r.headers };
}

/** Uploads a file: compressed, encrypted, in parts. Returns the sizes. */
export async function uploadFile(cfg, file, key, { partSize = 32 * 1024 * 1024 } = {}) {
  const init = await call(cfg, 'POST', key, { uploads: '' });
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.text)?.[1];
  if (!uploadId) throw new Error('the storage did not give an upload id');
  const etags = []; let sent = 0; let part = 1; let pending = [];
  let pendingLen = 0;
  const sendPart = async (body) => {
    const r = await call(cfg, 'PUT', key, { partNumber: String(part), uploadId }, body);
    etags.push({ n: part, tag: r.headers.get('etag') }); part += 1; sent += body.length;
  };
  // storages such as R2 want every part but the last one to be exactly the same size
  const flushParts = async (last) => {
    let buf = Buffer.concat(pending); pending = []; pendingLen = 0;
    while (buf.length >= partSize) { await sendPart(buf.subarray(0, partSize)); buf = buf.subarray(partSize); }
    if (last) { if (buf.length) await sendPart(buf); } else if (buf.length) { pending = [buf]; pendingLen = buf.length; }
  };
  try {
    const src = fs.createReadStream(file);
    const enc = encryptor(cfg.pass);
    const stream = src.pipe(zlib.createGzip({ level: 6 })).pipe(enc);
    src.on('error', (e) => enc.destroy(e));
    for await (const chunk of stream) {
      pending.push(chunk); pendingLen += chunk.length;
      if (pendingLen >= partSize) await flushParts(false);
    }
    await flushParts(true);
    const xml = `<CompleteMultipartUpload>${etags.map((e) => `<Part><PartNumber>${e.n}</PartNumber><ETag>${e.tag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    await call(cfg, 'POST', key, { uploadId }, Buffer.from(xml));
  } catch (e) {
    await call(cfg, 'DELETE', key, { uploadId }).catch(() => {});
    throw e;
  }
  return { bytes: fs.statSync(file).size, sent };
}
export const deleteObject = (cfg, key) => call(cfg, 'DELETE', key);

/** The stored object as a stream of bytes (for checking a copy, or restoring it). */
export async function getStream(cfg, key) {
  const s = signed(cfg, 'GET', key, {}, '');
  const r = await fetch(s.url, { headers: s.headers });
  if (!r.ok) throw new Error(`storage answered ${r.status}`);
  const { Readable } = await import('node:stream');
  return Readable.fromWeb(r.body);
}

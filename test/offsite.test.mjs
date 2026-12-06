// The copy outside the NAS: compressed, encrypted, uploaded in parts, and it comes back byte for byte; a wrong key or a changed byte is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { decryptFile, uploadFile } from '../deploy/netfailover/offsite.mjs';

test('upload in parts, then decrypt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-'));
  const src = path.join(dir, 'db.db');
  fs.writeFileSync(src, Buffer.concat([crypto.randomBytes(9_000_000), Buffer.alloc(3_000_000, 'abc'), crypto.randomBytes(500_000)]));
  const store = new Map(); const seen = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = []; req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      seen.push(`${req.method} ${u.search}`);
      if (!/^AWS4-HMAC-SHA256 Credential=KEY\//.test(req.headers.authorization || '') || !req.headers['x-amz-content-sha256']) { res.statusCode = 403; return res.end('no signature'); }
      const body = Buffer.concat(chunks);
      if (req.method === 'POST' && u.searchParams.has('uploads')) return res.end('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>');
      if (req.method === 'PUT') { store.set(Number(u.searchParams.get('partNumber')), body); res.setHeader('etag', `"p${u.searchParams.get('partNumber')}"`); return res.end(); }
      if (req.method === 'POST') { store.set('done', true); return res.end('<ok/>'); }
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cfg = { endpoint: `http://127.0.0.1:${server.address().port}`, bucket: 'b', key: 'KEY', secret: 'SECRET', region: 'auto', pass: 'correct horse' };
  const r = await uploadFile(cfg, src, 'suhbat/db.db.gz.enc', { partSize: 1_000_000 });
  assert.ok(store.get('done'));
  const parts = [...store.keys()].filter((k) => typeof k === 'number').sort((a, b) => a - b);
  assert.ok(parts.length >= 2, 'several parts');
  const sizes = parts.map((k) => store.get(k).length);
  assert.ok(sizes.slice(0, -1).every((n) => n === sizes[0]), 'every part but the last has the same size');
  assert.ok(sizes.at(-1) <= sizes[0]);
  assert.ok(r.sent < r.bytes, 'it is compressed');
  const enc = path.join(dir, 'x.enc'); fs.writeFileSync(enc, Buffer.concat(parts.map((k) => store.get(k))));
  const out = path.join(dir, 'out.db');
  await decryptFile(enc, out, 'correct horse');
  assert.ok(fs.readFileSync(src).equals(fs.readFileSync(out)));
  await assert.rejects(decryptFile(enc, path.join(dir, 'bad.db'), 'wrong'), /decryption failed/);
  const cut = Buffer.from(fs.readFileSync(enc)); fs.writeFileSync(enc + '.cut', cut.subarray(0, cut.length - 30));
  await assert.rejects(decryptFile(enc + '.cut', path.join(dir, 'cut.db'), 'correct horse'));
  const bad = Buffer.from(cut); bad[100] ^= 1; fs.writeFileSync(enc + '.bad', bad);
  await assert.rejects(decryptFile(enc + '.bad', path.join(dir, 'bad2.db'), 'correct horse'));
  server.close();
});

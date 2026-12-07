// Passkeys (WebAuthn): sign in with the fingerprint, the face or the screen lock of a device, no code and no password.
// Written on top of node:crypto only. Attestation is not asked for ("none"): what matters is the public key of the device.
import crypto from 'node:crypto';
import express from 'express';
import { q } from './db.js';
import { config } from './config.js';
import { HttpError, now, rateLimit, rid } from './util.js';

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s ?? ''), 'base64url');
const MAX_KEYS = 10;

// ------------------------------------------------------------------ a small CBOR reader (what WebAuthn uses)
function cbor(buf, at = 0) {
  const b = buf[at];
  const major = b >> 5;
  let info = b & 31;
  let p = at + 1;
  const readLen = () => {
    if (info < 24) return info;
    if (info === 24) { const v = buf[p]; p += 1; return v; }
    if (info === 25) { const v = buf.readUInt16BE(p); p += 2; return v; }
    if (info === 26) { const v = buf.readUInt32BE(p); p += 4; return v; }
    throw new HttpError(400, 'invalid_input');
  };
  if (major === 0) return [readLen(), p];
  if (major === 1) return [-1 - readLen(), p];
  if (major === 2 || major === 3) {
    const n = readLen();
    const raw = buf.subarray(p, p + n);
    return [major === 2 ? Buffer.from(raw) : raw.toString('utf8'), p + n];
  }
  if (major === 4) {
    const n = readLen(); const out = [];
    for (let i = 0; i < n; i++) { const [v, np] = cbor(buf, p); out.push(v); p = np; }
    return [out, p];
  }
  if (major === 5) {
    const n = readLen(); const out = new Map();
    for (let i = 0; i < n; i++) { const [k, kp] = cbor(buf, p); const [v, vp] = cbor(buf, kp); out.set(k, v); p = vp; }
    return [out, p];
  }
  if (major === 7) return [info === 20 ? false : info === 21 ? true : null, p];
  throw new HttpError(400, 'invalid_input');
}

/** A COSE public key (what the device made) as a JWK, for ES256 and RS256. */
function coseToJwk(m) {
  const kty = m.get(1); const alg = m.get(3);
  if (kty === 2 && m.get(-1) === 1) return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: b64u(m.get(-2)), y: b64u(m.get(-3)) } };
  if (kty === 3 && (alg === -257 || alg === undefined)) return { alg: -257, jwk: { kty: 'RSA', n: b64u(m.get(-1)), e: b64u(m.get(-2)) } };
  throw new HttpError(400, 'unsupported_key');
}

// ------------------------------------------------------------------ challenges and addresses
const challenges = new Map();   // challenge -> { exp, kind, userId }
function newChallenge(kind, userId = null) {
  for (const [k, v] of challenges) if (v.exp < now()) challenges.delete(k);
  const c = rid(32);
  challenges.set(c, { exp: now() + 5 * 60_000, kind, userId });
  return c;
}
function takeChallenge(c, kind, userId = null) {
  const e = challenges.get(c);
  challenges.delete(c);
  if (!e || e.exp < now() || e.kind !== kind || e.userId !== userId) throw new HttpError(400, 'invalid_challenge');
}
function site(req) {
  if (config.publicUrl) { const u = new URL(config.publicUrl); return { rpId: u.hostname, origin: u.origin }; }
  return { rpId: req.hostname, origin: `${req.protocol}://${req.get('host')}` };
}

function checkClientData(req, raw, type, kind, userId) {
  let cd;
  try { cd = JSON.parse(fromB64u(raw).toString('utf8')); } catch { throw new HttpError(400, 'invalid_input'); }
  if (cd.type !== type) throw new HttpError(400, 'invalid_input');
  takeChallenge(cd.challenge, kind, userId);
  if (cd.origin !== site(req).origin) throw new HttpError(400, 'wrong_origin');
  return fromB64u(raw);
}

function parseAuthData(req, ad, needKey) {
  if (ad.length < 37) throw new HttpError(400, 'invalid_input');
  if (!ad.subarray(0, 32).equals(sha256(site(req).rpId))) throw new HttpError(400, 'wrong_origin');
  const flags = ad[32];
  if (!(flags & 0x01) || !(flags & 0x04)) throw new HttpError(400, 'not_verified');   // the person was present and the device checked who it is
  const counter = ad.readUInt32BE(33);
  if (!needKey) return { counter };
  if (!(flags & 0x40)) throw new HttpError(400, 'invalid_input');
  const idLen = ad.readUInt16BE(53);
  const credId = ad.subarray(55, 55 + idLen);
  const [key] = cbor(ad, 55 + idLen);
  return { counter, credId, ...coseToJwk(key) };
}

const out = (r) => ({ id: r.id, name: r.name, created_at: r.created_at, last_used: r.last_used });

/**
 * host: { startSession(req, res, user, via), selfUser(user), getUser(id) }.
 * Returns { pub } (before the session check: sign in) and { authed } (the person's own keys).
 */
export function makePasskeys(host) {
  const pub = express.Router();
  const authed = express.Router();

  pub.post('/auth/passkey/options', (req, res) => {
    if (!rateLimit(`pk-opt:${req.ip}`, 60, 600_000)) throw new HttpError(429, 'too_many_requests');
    res.json({ challenge: newChallenge('login'), rpId: site(req).rpId, userVerification: 'required', timeout: 120000 });
  });

  pub.post('/auth/passkey/verify', (req, res) => {
    if (!rateLimit(`pk-ver:${req.ip}`, 30, 600_000)) throw new HttpError(429, 'too_many_requests');
    const r = req.body?.response || {};
    const row = q.get('SELECT * FROM passkeys WHERE cred_id = ?', b64u(fromB64u(req.body?.id)));
    if (!row) throw new HttpError(401, 'unknown_key');
    const clientData = checkClientData(req, r.clientDataJSON, 'webauthn.get', 'login', null);
    const ad = fromB64u(r.authenticatorData);
    const { counter } = parseAuthData(req, ad, false);
    const key = crypto.createPublicKey({ key: JSON.parse(row.public_key), format: 'jwk' });
    const data = Buffer.concat([ad, sha256(clientData)]);
    const ok = crypto.verify('sha256', data, key, fromB64u(r.signature));
    if (!ok) throw new HttpError(401, 'bad_signature');
    if ((counter || row.counter) && counter <= row.counter) throw new HttpError(401, 'cloned_key');   // a key that went back in time is a copy
    q.run('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?', counter, now(), row.id);
    const user = host.getUser(row.user_id);
    if (!user) throw new HttpError(401, 'unknown_key');
    host.startSession(req, res, user, 'passkey');
    res.json({ user: host.selfUser(user) });
  });

  authed.get('/passkeys', (req, res) => {
    res.json({ keys: q.all('SELECT id, name, created_at, last_used FROM passkeys WHERE user_id = ? ORDER BY id', req.user.id).map(out) });
  });

  authed.post('/passkeys/options', (req, res) => {
    const have = q.all('SELECT cred_id FROM passkeys WHERE user_id = ?', req.user.id);
    if (have.length >= MAX_KEYS) throw new HttpError(400, 'too_many_keys');
    res.json({
      challenge: newChallenge('register', req.user.id),
      rp: { id: site(req).rpId, name: 'Suhbat-dosh' },
      user: { id: b64u(`u${req.user.id}`), name: req.user.username || req.user.phone || `user${req.user.id}`, displayName: req.user.name },
      exclude: have.map((k) => k.cred_id),
      timeout: 120000,
    });
  });

  authed.post('/passkeys/verify', (req, res) => {
    const r = req.body?.response || {};
    checkClientData(req, r.clientDataJSON, 'webauthn.create', 'register', req.user.id);
    const [att] = cbor(fromB64u(r.attestationObject));
    const ad = att instanceof Map ? att.get('authData') : null;
    if (!Buffer.isBuffer(ad)) throw new HttpError(400, 'invalid_input');
    const { counter, credId, alg, jwk } = parseAuthData(req, ad, true);
    const id = b64u(credId);
    if (q.get('SELECT 1 AS x FROM passkeys WHERE cred_id = ?', id)) throw new HttpError(409, 'key_exists');
    const name = String(req.body?.name || '').trim().slice(0, 60) || 'Ключ';
    const row = q.run('INSERT INTO passkeys (user_id, cred_id, public_key, alg, counter, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      req.user.id, id, JSON.stringify(jwk), alg, counter, name, now());
    res.status(201).json({ key: out({ id: Number(row.lastInsertRowid), name, created_at: now(), last_used: null }) });
  });

  authed.delete('/passkeys/:id', (req, res) => {
    q.run('DELETE FROM passkeys WHERE id = ? AND user_id = ?', Number(req.params.id) || 0, req.user.id);
    res.json({ ok: true });
  });

  return { pub, authed };
}

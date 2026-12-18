import crypto from 'node:crypto';
import { promisify } from 'node:util';

const N = 16384;
const KEYLEN = 64;
// async: scrypt runs in libuv's thread pool, so a burst of sign-in attempts does not freeze every other request
const scrypt = promisify(crypto.scrypt);

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, KEYLEN, { N });
  return `scrypt$${N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

let dummy;
const DUMMY = () => (dummy ||= hashPassword('not-a-real-password'));

/** Constant-ish time: an unknown login is compared against a dummy hash too. */
export async function verifyPassword(pw, stored) {
  const [, n, saltB64, keyB64] = String(stored || (await DUMMY())).split('$');
  try {
    const key = await scrypt(pw, Buffer.from(saltB64, 'base64'), KEYLEN, { N: Number(n) || N });
    const want = Buffer.from(keyB64, 'base64');
    return stored ? key.length === want.length && crypto.timingSafeEqual(key, want) : false;
  } catch { return false; }
}

// the passwords every guessing attack tries first
const COMMON = new Set([
  '12345678', '123456789', '1234567890', '87654321', '11111111', '00000000', 'password', 'password1', 'qwertyui', 'qwerty123',
  'qwertyuiop', 'iloveyou', 'abc12345', 'asdfghjk', '1q2w3e4r', '1qaz2wsx', 'zxcvbnm1', 'admin123', 'letmein1', 'welcome1',
  'qazwsxedc', '12341234', '123123123', '147258369', '01234567', '88888888', '99999999', 'uzbekistan', 'toshkent1', 'suhbat123',
  'suhbatdosh', 'йцукенгшщ', 'парольпароль',
]);

/** null when the password is acceptable, otherwise the reason. `personal`: strings it must not contain (login, name). */
export function weakReason(pw, ...personal) {
  const p = String(pw).toLowerCase();
  if (COMMON.has(p)) return 'common';
  if (/^(.)\1+$/u.test(p)) return 'repeated';
  for (const w of personal) {
    const s = String(w || '').toLowerCase().replace(/^@/, '');
    if (s.length >= 4 && p.includes(s)) return 'personal';
  }
  return null;
}

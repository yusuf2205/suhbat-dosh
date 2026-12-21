// Device-side cache for opened images (Cache Storage) with automatic and manual clean-up.
// Videos are streamed with HTTP Range requests and left to the browser's own cache.
const NAME = 'suhbat-media-v1';
const INDEX = 'suhbat.mediaIndex';
const DAY = 24 * 3600 * 1000;
const PREFS = 'suhbat.mediaPrefs';
/** Like the "Data and storage" of Telegram, kept on this device: how long unopened media stays (per kind of chat), how big the cache may grow, what is fetched by itself. */
export const MEDIA_DEFAULTS = { max: 300 * 1024 * 1024, ttl: { direct: 0, group: 30, channel: 30 } };
export function mediaPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS) || '{}');
    return { max: Number.isFinite(p.max) ? p.max : MEDIA_DEFAULTS.max, ttl: { ...MEDIA_DEFAULTS.ttl, ...(p.ttl || {}) } };
  } catch { return structuredClone(MEDIA_DEFAULTS); }
}
export function setMediaPrefs(p) {
  try { localStorage.setItem(PREFS, JSON.stringify(p)); } catch { /* private mode */ }
  prune().catch(() => {});
}
const kindOf = (k) => (k === 'group' || k === 'channel' ? k : 'direct');
const MAX_ITEM = 40 * 1024 * 1024;

const supported = () => typeof caches !== 'undefined';

function readIndex() {
  try { return JSON.parse(localStorage.getItem(INDEX) || '{}'); } catch { return {}; }
}
function writeIndex(i) {
  try { localStorage.setItem(INDEX, JSON.stringify(i)); } catch { /* quota / private mode */ }
}

// ---- the order of the downloads, like in Telegram: what the person opened (or stopped the screen on) goes first and gets the whole line;
// the pictures that are fetched ahead wait their turn (three at a time) and give way whenever something is wanted right now.
let wanted = 0;           // how many things the person is waiting for right now
let running = 0;          // the background downloads that are going
const waiting = [];       // the background downloads that wait for their turn
const going = new Map();  // url -> AbortController of the background downloads that are going
const MAX_BACKGROUND = 3;
function pump() {
  while (!wanted && running < MAX_BACKGROUND && waiting.length) start(waiting.shift());
}
/** Whatever the person waits for (a photo they opened, the start of a video) goes first: the background ones step aside until it is there. */
export function foreground(task) {
  wanted += 1;
  for (const c of going.values()) c.abort();   // they are put back at the front of the line and go on afterwards
  const done = () => { wanted = Math.max(0, wanted - 1); pump(); };
  Promise.resolve(task).then(done, done);
  return task;
}

/** Blob URL for an authenticated file, served from the device cache when present. */
export function cachedBlobUrl(url, opts) {
  return foreground(cachedBlobUrlNow(url, opts));
}
async function cachedBlobUrlNow(url, { signal, kind } = {}) {
  if (!supported()) return null;
  const c = await caches.open(NAME);
  let res = await c.match(url);
  if (!res) {
    const net = await fetch(url, { credentials: 'same-origin', signal });
    if (!net.ok) throw new Error(String(net.status));
    const len = Number(net.headers.get('content-length') || 0);
    if (len && len > MAX_ITEM) return null; // too big to keep: let the caller stream it
    await c.put(url, net.clone());
    res = net;
    const idx = readIndex();
    idx[url] = [Date.now(), len || 0, kindOf(kind)];
    writeIndex(idx);
    prune();
  } else {
    const idx = readIndex();
    if (idx[url]) { idx[url][0] = Date.now(); if (kind) idx[url][2] = kindOf(kind); writeIndex(idx); }
  }
  return URL.createObjectURL(await res.blob());
}

/** Fetch a file into the device cache ahead of time (nothing is shown); resolves when it is there. */
const warming = new Map();
async function download(job) {
  const { url, kind, urgent } = job;
  const c = await caches.open(NAME);
  if (await c.match(url)) return true;
  const ctrl = new AbortController();
  if (!urgent) going.set(url, ctrl);
  try {
    const net = await fetch(url, { credentials: 'same-origin', signal: ctrl.signal });
    if (!net.ok) return true;
    const len = Number(net.headers.get('content-length') || 0);
    if (len && len > MAX_ITEM) { net.body?.cancel?.(); return true; }
    await c.put(url, net.clone());
    const idx = readIndex();
    idx[url] = [Date.now(), len || 0, kindOf(kind)];
    writeIndex(idx);
    return true;
  } catch { return !ctrl.signal.aborted; }   // stepped aside for something wanted right now: false = to be done later
  finally { going.delete(url); }
}
function start(job) {
  if (!job.urgent) running += 1;
  download(job).then((ok) => { if (!ok) waiting.unshift(job); else job.done(); }, () => job.done()).finally(() => { if (!job.urgent) running -= 1; pump(); });
}
/** A picture that is fetched ahead of time (nothing is shown); resolves when it is on the device. urgent: the person tapped it, it does not wait. */
export function prefetch(url, kind, { urgent = false } = {}) {
  if (!supported() || !url) return Promise.resolve();
  const old = warming.get(url);
  if (old) {
    if (urgent && old.job && waiting.includes(old.job)) { waiting.splice(waiting.indexOf(old.job), 1); old.job.urgent = true; start(old.job); }   // it was waiting in the line: a tap sends it first
    return old.promise;
  }
  const job = { url, kind, urgent, done: () => {} };
  const promise = new Promise((resolve) => { job.done = resolve; });
  warming.set(url, { promise, job });
  promise.finally(() => setTimeout(() => warming.delete(url), 60_000));
  if (urgent) start(job); else { waiting.push(job); pump(); }
  return promise;
}

/** Drop old entries, then least-recently-used ones until under the size limit. */
export async function prune() {
  if (!supported()) return;
  const c = await caches.open(NAME);
  const idx = readIndex();
  const now = Date.now();
  const p = mediaPrefs();
  let entries = Object.entries(idx);
  // not opened for longer than the time chosen for that kind of chat: gone
  for (const [u, [ts, , kind]] of entries) {
    const days = p.ttl[kindOf(kind)];
    if (days > 0 && now - ts > days * DAY) { await c.delete(u); delete idx[u]; }
  }
  entries = Object.entries(idx).sort((a, b) => a[1][0] - b[1][0]);
  let total = entries.reduce((s, [, [, sz]]) => s + sz, 0);
  for (const [u, [, sz]] of entries) {
    if (!p.max || total <= p.max) break;
    await c.delete(u);
    delete idx[u];
    total -= sz;
  }
  writeIndex(idx);
}

export async function usage() {
  const idx = readIndex();
  const items = Object.keys(idx).length;
  const bytes = Object.values(idx).reduce((s, [, sz]) => s + sz, 0);
  let quota = null;
  try { quota = (await navigator.storage?.estimate?.()) || null; } catch { /* ignore */ }
  return { items, bytes, quota };
}

export async function clearAll() {
  if (supported()) await caches.delete(NAME);
  writeIndex({});
}

// housekeeping shortly after start
setTimeout(() => prune().catch(() => {}), 5000);

/** Is this file already on the device? */
export async function hasCached(url) {
  if (!supported()) return false;
  try { return !!(await (await caches.open(NAME)).match(url)); } catch { return false; }
}

/** The stored Blob of a cached file, or null. */
export async function getCachedBlob(url) {
  if (!supported()) return null;
  try {
    const res = await (await caches.open(NAME)).match(url);
    if (!res) return null;
    const idx = readIndex();
    if (idx[url]) { idx[url][0] = Date.now(); writeIndex(idx); }
    return await res.blob();
  } catch { return null; }
}

/** Keep a finished download (the queue assembles it from ranges). */
export async function putCachedBlob(url, blob, mime = "", kind) {
  if (!supported()) return false;
  try {
    const c = await caches.open(NAME);
    await c.put(url, new Response(blob, { headers: { "content-type": mime || blob.type || "application/octet-stream", "content-length": String(blob.size) } }));
    const idx = readIndex();
    idx[url] = [Date.now(), blob.size, kindOf(kind)];
    writeIndex(idx);
    prune();
    return true;
  } catch { return false; }
}

// The app starts from the device: the service worker of one build answers the start page from its own cache, and only when the whole build is in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function worker(build, server, stores = new Map()) {
  const key = (r) => { const u = new URL(typeof r === 'string' ? r : r.url, 'https://x'); return u.pathname + u.search; };
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    return {
      match: async (r) => m.get(key(r))?.clone(),
      put: async (r, res) => { m.set(key(r), res); },
      addAll: async (list) => { const got = await Promise.all(list.map(async (u) => [key(u), await server.fetch(u)])); if (got.some(([, r]) => !r.ok)) throw new Error('addAll'); for (const [k, r] of got) m.set(k, r); },
    };
  };
  const caches = { open, keys: async () => [...stores.keys()], delete: async (k) => stores.delete(k), match: async (r) => { for (const m of stores.values()) if (m.has(key(r))) return m.get(key(r)).clone(); return undefined; } };
  const on = {};
  const self = { addEventListener: (n, f) => { on[n] = f; }, skipWaiting: async () => {}, clients: { claim: async () => {} }, registration: {}, location: { origin: 'https://x' } };
  const src = fs.readFileSync(path.join(root, 'web/sw.js'), 'utf8').replace(/\?v=\d+/g, `?v=${build}`);
  vm.runInNewContext(src, { self, caches, location: self.location, fetch: (r) => server.fetch(r), URL, Response, console });
  const run = async (name, event) => { const waits = []; let answer; on[name]({ ...event, waitUntil: (p) => waits.push(p), respondWith: (p) => { answer = p; } }); const out = await answer; await Promise.all(waits); return out; };
  return { stores, run, get: (p, mode = 'navigate') => run('fetch', { request: { url: `https://x${p}`, method: 'GET', mode } }) };
}

function fakeServer(build) {
  const s = { build, down: false, broken: null, calls: [] };
  s.fetch = async (r) => {
    const u = new URL(typeof r === 'string' ? r : r.url, 'https://x');
    s.calls.push(u.pathname);
    if (s.down) throw new Error('offline');
    if (u.pathname === s.broken) return new Response('no', { status: 500 });
    if (u.pathname === '/') return new Response(`<script src="/js/main.js?v=${s.build}"></script>`);
    if (u.pathname === '/shell.json' && s.shell) return new Response(JSON.stringify(s.shell));
    if (u.pathname === '/shell.json') return new Response(JSON.stringify([`/js/main.js?v=${s.build}`, `/js/chat.js?v=${s.build}`]));
    return new Response(`${u.pathname} of ${s.build}`);
  };
  return s;
}

const SHELL = /suhbat-shell-v[0-9]+/.exec(fs.readFileSync(path.join(root, 'web/sw.js'), 'utf8'))[0];   // the name of the cache without the build
const A = 'aaaaaaaaaaaa';
const B = 'bbbbbbbbbbbb';

test('service worker: the start page and the files of the build come from the device without the network', async () => {
  const server = fakeServer(A);
  const sw = worker(A, server);
  await sw.run('install', {});
  server.calls.length = 0;
  server.down = true;
  assert.match(await (await sw.get('/')).text(), /main\.js\?v=aaaaaaaaaaaa/);
  assert.match(await (await sw.get(`/js/chat.js?v=${A}`, 'cors')).text(), /chat\.js of aaaa/);
  assert.equal(server.calls.length, 0, 'nothing was asked of the network');
  // a newer server: the page on the device stays whole and old until the new worker has everything
  server.down = false; server.build = B;
  assert.match(await (await sw.get('/')).text(), /aaaaaaaaaaaa/);
});

test('service worker: a build that cannot be fetched whole does not take over, and an old worker does not keep a page of a new build', async () => {
  const server = fakeServer(A);
  server.broken = '/js/chat.js';
  const sw = worker(A, server);
  await assert.rejects(sw.run('install', {}));
  assert.equal(sw.stores.get(`${SHELL}-${A}`).has('/'), false, 'no start page without the rest');
  server.broken = null; server.build = B;
  const old = worker(A, server);
  await assert.rejects(old.run('install', {}), /another build/);
  assert.match(await (await old.get('/')).text(), /bbbbbbbbbbbb/, 'nothing kept: the page comes from the network');
  assert.equal(old.stores.get(`${SHELL}-${A}`).has('/'), false);
});

test('service worker: a file whose address did not change is taken from the earlier build, only the changed ones are fetched', async () => {
  const server = fakeServer(A);
  server.shell = ['/js/main.js?v=main1', '/js/chat.js?v=chat1', '/js/list.js?v=list1'];
  const first = worker(A, server);
  await first.run('install', {});
  // a new release: main and list changed, chat did not (its address is the same)
  server.build = B;
  server.shell = ['/js/main.js?v=main2', '/js/chat.js?v=chat1', '/js/list.js?v=list2'];
  server.calls.length = 0;
  const second = worker(B, server, first.stores);
  await second.run('install', {});
  assert.ok(!server.calls.includes('/js/chat.js'), 'the file that did not change was not fetched again');
  assert.ok(server.calls.includes('/js/main.js') && server.calls.includes('/js/list.js'), 'the changed ones were');
  // the new build holds all of them, so the old cache may go
  const mine = second.stores.get(`${SHELL}-${B}`);
  assert.ok(mine.has('/js/chat.js?v=chat1') && mine.has('/js/main.js?v=main2'));
  // and a page of the new build gets the reused file from the device with no network
  server.down = true;
  assert.match(await (await second.get('/js/chat.js?v=chat1', 'cors')).text(), /chat.js of aaaa/);
});

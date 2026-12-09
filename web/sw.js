// Offline app shell. API and WebSocket traffic is never cached (private data).
// The whole app of one build is kept in its own cache and the start page is answered from it, without waiting for the network. A new build
// brings a new copy of this file (the build id below changes), which first fetches all of that build and only then takes over.
const BUILD = '/?v=1'.split('?v=')[1];
const CACHE = `suhbat-shell-v203-${BUILD}`;
const SHELL = ['/', '/styles.css?v=30', '/splash.css?v=3', '/design2.css?v=15', '/js/main.js?v=9', '/icon.svg?v=2', '/manifest.webmanifest'];

/** All of this build into the cache; the start page goes in last, so that it is never there without the rest. */
async function fill() {
  const c = await caches.open(CACHE);
  const page = await fetch('/', { cache: 'no-store' });
  if (!page.ok || !(await page.clone().text()).includes(`?v=${BUILD}`)) throw new Error('the server has another build');
  const list = await (await fetch('/shell.json', { cache: 'no-store' })).json();
  // the address of a script or a style carries the version of that very file: what an earlier build already holds under the same address is the same file,
  // so it is taken from there and only the files that changed travel through the network
  const urls = [...new Set([...SHELL.filter((u) => u !== '/'), ...list])];
  const missing = [];
  for (const u of urls) {
    const old = await caches.match(u);
    if (old && old.ok) await c.put(u, old.clone()); else missing.push(u);
  }
  if (missing.length) await c.addAll(missing);
  await c.put('/', page);
}

self.addEventListener('install', (e) => {
  e.waitUntil(fill().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// "Share" from another app (the manifest names /share-target): the files and the text are kept for the page, which asks where to send them
async function takeShare(req) {
  try {
    const fd = await req.formData();
    const c = await caches.open(CACHE);
    for (const k of await c.keys()) if (new URL(k.url).pathname.startsWith('/__share/')) await c.delete(k);
    const meta = { text: [fd.get('title'), fd.get('text'), fd.get('url')].filter((x) => typeof x === 'string' && x).join('\n'), files: [] };
    let i = 0;
    for (const f of fd.getAll('files')) {
      if (!f || typeof f === 'string') continue;
      await c.put(`/__share/${i}`, new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream' } }));
      meta.files.push({ i, name: f.name, type: f.type, size: f.size });
      i += 1;
    }
    await c.put('/__share/meta', new Response(JSON.stringify(meta), { headers: { 'content-type': 'application/json' } }));
  } catch { /* the page then simply finds nothing */ }
  return Response.redirect('/?shared=1', 303);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.origin === location.origin && url.pathname === '/share-target') { e.respondWith(takeShare(e.request)); return; }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws') || url.pathname.startsWith('/__nb/')) return; // /__nb/: files on this phone, served by the Android app
  const start = url.pathname === '/' || url.pathname === '/index.html';
  // the app opens from the device at once
  if (start && e.request.mode === 'navigate') {
    e.respondWith(caches.open(CACHE).then((c) => c.match('/')).then((hit) => {
      if (hit) return hit;
      e.waitUntil(fill().catch(() => {}));
      return fetch(e.request).catch(() => caches.match('/'));
    }));
    return;
  }
  // a file with its version in the address never changes under that address (any build may hold it)
  if (url.searchParams.get('v') === BUILD || (url.searchParams.has('v') && /[.](js|css)$/.test(url.pathname))) {
    e.respondWith(caches.open(CACHE).then(async (c) => {
      const hit = await caches.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }).catch(() => fetch(e.request)));
    return;
  }
  // everything else: network first; the cache is the offline fallback
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && !start) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('/'))),
  );
});

// ---- background notifications (Web Push): the app can be closed
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Suhbat-dosh', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    // do not bother the user when the app is open and focused: it already shows the message
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // the number on the icon of the installed app (iPhone 16.4+, Android, desktop)
    if (typeof d.badge === 'number') { try { await (d.badge > 0 ? self.navigator.setAppBadge?.(d.badge) : self.navigator.clearAppBadge?.()); } catch { /* not supported */ } }
    if (wins.some((w) => w.visibilityState === 'visible' && w.focused)) return;
    await self.registration.showNotification(d.title || 'Suhbat-dosh', {
      body: d.body || '', icon: '/icon.svg?v=2', badge: '/icon.svg?v=2', tag: d.tag || 'suhbat', renotify: true,
      ...(d.call ? { requireInteraction: true, vibrate: [300, 150, 300, 150, 300] } : {}),
      data: { chat_id: d.chat_id, message_id: d.message_id },
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const chatId = e.notification.data?.chat_id;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      await w.focus().catch(() => {});
      w.postMessage({ type: 'open-chat', chat_id: chatId });
      return;
    }
    await self.clients.openWindow(chatId ? `/?chat=${chatId}` : '/');
  })());
});

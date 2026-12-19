import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from './config.js';
import { embInit, migrate, ping, closeDatabase, q } from './db.js';
import { HttpError, log, now } from './util.js';
import { api, authenticate, listDownloads } from './api.js';
import { publicShare } from './drive.js';
import { publicPage } from './publicpage.js';
import { exportsPublic } from './exports.js';
import { resumeTranscriptions } from './transcribe.js';
import { startIndexer } from './semantic.js';
import { startDocIndexer } from './doctext.js';
import { moveEmbeddings } from './embmove.js';
import { startIntegrity } from './integrity.js';
import { startSearchNorm } from './searchnorm.js';
import { startDedup } from './dedup.js';
import { startBridge } from './bridge.js';
import { startWatchman } from './watchman.js';
import { botApi, getHost } from './bots.js';
import { makeHookIn } from './hooks.js';
import { counters, setWsCounter, startMonitors } from './ops.js';
import { startScheduler } from './features.js';
import { startSafetyJobs } from './safety.js';
import { startNetLog } from './netlog.js';
import { publicStatusCached } from './statuspage.js';
import { noteRequest, startNetWatch } from './netwatch.js';
import { handleGroupSignal, leave as leaveGroupCall } from './groupcalls.js';
import { handlePtt, pttGone } from './ptt.js';
import { handleDirect, lanGone } from './nearby.js';
import { ensureBotFather } from './botfather.js';
import { startTurn } from './turn.js';
import { attach, connectionCount, emit } from './realtime.js';
import { EVENTS } from '../../shared/contracts.js';
import { chatOut, getUser, memberIds, membership, publicUser } from './service.js';
import { startBot, stopBot } from './telegram.js';
import { createHash } from 'node:crypto';
import { BUILD_ID } from './build.js';
import { IMPORT, createModuleVersions } from './modver.js';
import { record } from './timing.js';
import { handleOffline, handleOnline, handleSignal } from './calls.js';
import { purgeTrash } from './trash.js';
import { startAutoclean } from './autoclean.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '../../web');
const sharedDir = path.resolve(here, '../../shared');
const mods = createModuleVersions({ webDir, sharedDir, buildId: BUILD_ID });

migrate();
embInit();
ensureBotFather();

// SUPERADMIN_PHONES (comma-separated, E.164) marks existing accounts as super admins at startup;
// accounts created later with those numbers are promoted at registration.
for (const p of config.superAdminPhones) q.run('UPDATE users SET is_admin = 1, admin_owner = 1 WHERE phone = ?', p);

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', true);

// ---- security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self), fullscreen=(self)');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; " +
      "style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  if (config.cookieSecure || req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});

// ---- request log: method, route, status, duration. Never bodies, queries, cookies or phone numbers.
app.use((req, res, next) => {
  const t = process.hrtime.bigint();
  // the server's own share ends when the answer starts: a big file that takes a minute to download is the road, not the server
  let headAt = 0n;
  const writeHead = res.writeHead;
  res.writeHead = function (...a) { if (!headAt) headAt = process.hrtime.bigint(); return writeHead.apply(this, a); };
  res.on('finish', () => {
    counters.requests++;
    if (res.statusCode >= 500) counters.errors++;
    if (req.path === '/healthz') return;
    const ns = process.hrtime.bigint() - t;
    noteRequest(`${req.method} ${(req.baseUrl || '') + (req.route?.path || req.path)}`.replace(/\/[A-Za-z0-9_-]{16,}/g, '/:id'), Number(ns / 1_000_000n));
    log('info', 'http', {
      m: req.method,
      p: req.path.replace(/\/bot[^/]+/g, '/bot:token').replace(/\/[A-Za-z0-9_-]{16,}/g, '/:id'),
      s: res.statusCode,
      ms: Number(ns / 1_000_000n),
    });
    // the route as written in the code (/api/chats/:id/messages), so one chat or one file is never told apart; a measure never breaks a request
    const base = req.baseUrl || '';
    // the Telegram bridge talks to the server all day: it would only fill the list
    if (req.route && base.startsWith('/api') && !base.startsWith('/api/bridge') && res.statusCode < 400) {
      try { record(`s:${req.method} ${base}${req.route.path}`, Number(((headAt || process.hrtime.bigint()) - t) / 10_000n) / 100); } catch { /* not measured */ }
    }
  });
  next();
});

const hostOf = (req) => (config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
const originOk = (req) => {
  const o = req.headers.origin;
  if (!o) return true; // non-browser clients; cookies are SameSite=Strict anyway
  try {
    return new URL(o).host === hostOf(req);
  } catch {
    return false;
  }
};

app.get('/healthz', (_req, res) => {
  try {
    ping();
    res.json({ status: 'ok', uptime: Math.round(process.uptime()) });
  } catch {
    res.status(503).json({ status: 'error' });
  }
});

// ---- the NAS network panel: a Telegram mini app of a separate container (netbot). The site only passes it through; the panel checks
// Telegram's signed data itself (bot token and allowed user), so nothing here grants access.
const NETBOT_URL = process.env.NETBOT_URL || 'http://netbot:3900';
app.use('/netctl', async (req, res) => {
  if (req.path === '/' && !req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(301, '/netctl/');
  res.removeHeader('X-Frame-Options');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
      "frame-ancestors https://web.telegram.org https://*.telegram.org https://telegram.org; base-uri 'none'; form-action 'none'",
  );
  res.setHeader('Cache-Control', 'no-store');
  try {
    let body;
    if (req.method === 'POST') {
      const parts = []; let n = 0;
      for await (const c of req) { n += c.length; if (n > 8192) return res.status(413).end(); parts.push(c); }
      body = Buffer.concat(parts);
    }
    const r = await fetch(NETBOT_URL + req.url, {
      method: req.method,
      headers: { 'x-init-data': String(req.headers['x-init-data'] || '').slice(0, 4096), ...(body ? { 'content-type': 'application/json' } : {}) },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    res.status(r.status).type(r.headers.get('content-type') || 'text/plain').send(Buffer.from(await r.arrayBuffer()));
  } catch {
    res.status(502).type('text/plain').send('Панель сети сейчас недоступна');
  }
});

app.use(botApi); // Telegram-style Bot API: /bot<token>/<method>
app.use(makeHookIn({ postMessage: (a) => getHost().postMessage(a) })); // incoming webhooks of a chat: /hook/<token>
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !originOk(req)) {
    return next(new HttpError(403, 'bad_origin'));
  }
  next();
});
app.use('/api/import', express.json({ limit: '3mb' })); // batches of imported messages
app.use('/api', express.json({ limit: '32kb' }));
app.get('/api/public-status', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(publicStatusCached()); });
app.use('/api/s', publicShare); // share links work without an account
app.use('/api', api);
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found')));

// ---- entry pages and ES modules are served with the build id appended to every module URL, so a new
// release is never mixed with modules a browser or CDN cached earlier (cache busting without a bundler).
const NO_CACHE = 'private, no-cache, max-age=0, must-revalidate';
// The modules that a page needs at its start, found by reading the static imports from its entry script. They are listed in the page as
// "modulepreload", so the browser asks for all of them at once; without it each level of imports costs one more round trip through the tunnel.
const STATIC_IMPORT = /(?:\bimport|\bexport)\s*(?:[\w$*{}\s,]+?\s*from\s*)?['"]((?:\.{1,2}\/|\/shared\/)[^'"?]+\.js)['"]/g;
function startModules(entryUrl) {
  const seen = new Set();
  const order = [];
  const walk = (url) => {
    if (seen.has(url)) return;
    seen.add(url);
    const file = url.startsWith('/shared/') ? path.join(sharedDir, url.slice(8)) : path.join(webDir, url);
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch { return; }
    order.push(url);
    for (const m of src.matchAll(STATIC_IMPORT)) walk(new URL(m[1], `http://x${url}`).pathname);
  };
  walk(entryUrl);
  return order;
}
function withPreload(html) {
  const entry = /<script[^>]*type="module"[^>]*src="(\/js\/[\w.-]+\.js)(?:\?[^"]*)?"/.exec(html);
  if (!entry) return html;
  const links = startModules(entry[1]).map((u) => `  <link rel="modulepreload" href="${u}?v=${mods.versionOf(u)}">`).join('\n');
  return html.replace('</head>', `${links}\n</head>`);
}
const versionedCache = new Map();
// a style sheet is versioned by its own text as well: a release that did not touch it does not make anybody download it again
const cssVersions = new Map();
function cssVersion(file) {
  try {
    const st = fs.statSync(file);
    const hit = cssVersions.get(file);
    if (hit && hit.m === st.mtimeMs) return hit.v;
    const v = createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    cssVersions.set(file, { m: st.mtimeMs, v });
    return v;
  } catch { return BUILD_ID; }
}
// the address of a module in the page of the moment it is served: its own version (see modver.js), not the id of the whole build
function versioned(file, kind) {
  const st = fs.statSync(file);
  const norm = (p) => p.split(path.sep).join('/');
  const url = norm(file).startsWith(norm(sharedDir)) ? `/shared/${path.basename(file)}` : `/js/${path.basename(file)}`;
  const key = `${file}:${st.mtimeMs}:${BUILD_ID}:${kind === 'js' ? mods.versionOf(url) : ''}`;
  let out = versionedCache.get(key);
  if (out === undefined) {
    let s = fs.readFileSync(file, 'utf8');
    if (kind === 'js') {
      // the imports of our own modules carry the version of the module they name; the text of a module that nobody changed stays the same byte for byte
      s = s.replace(IMPORT, (_m, a, b, c) => `${a}${b}?v=${mods.versionOf(new URL(b, `http://x${url}`).pathname)}${c}`);
    } else {
      // pages: scripts of ours by their own version, styles and pictures by the build
      s = s.replaceAll('__BUILD__', BUILD_ID);   // the page names its build (the update check reads it there, not in a module, so that no module changes with every build)
      // one pass, so that a version just written is not taken for an old number and written over
      s = s.replace(/([\w./-]*)\?v=\d+/g, (_m, p) => `${p}?v=${/^\/(?:js|shared)\/[\w.-]+\.js$/.test(p) ? mods.versionOf(p) : /^\/[\w.-]+\.css$/.test(p) ? cssVersion(path.join(webDir, p)) : BUILD_ID}`);
      if (/\/(index|admin)\.html$/.test(norm(file))) s = withPreload(s);
    }
    versionedCache.set(key, s);
    out = s;
  }
  return out;
}
// a file asked for with this build's id in its address can never change under that address: kept for a year (the pages themselves are always
// revalidated and carry the current id), which saves a round trip through the tunnel for every module on each visit
const IMMUTABLE = 'public, max-age=31536000, immutable';
const ofThisBuild = (req) => req?.query?.v === BUILD_ID;
const ofThisVersion = (req, url) => req?.query?.v === mods.versionOf(url);
const sendVersioned = (res, file, type, kind, req, url) => { res.type(type).setHeader('Cache-Control', (url ? ofThisVersion(req, url) : ofThisBuild(req)) ? IMMUTABLE : NO_CACHE); res.send(versioned(file, kind)); };
const page = (name) => (_req, res) => sendVersioned(res, path.join(webDir, name), 'text/html; charset=utf-8', 'html');
app.get(['/', '/index.html'], page('index.html'));
app.get(['/admin', '/admin.html'], page('admin.html'));
app.get('/download', page('download.html'));
app.get('/status', page('status.html'));
app.get('/s/:token', page('share.html'));
app.use(publicPage); // public channel pages and the sitemap
app.use(exportsPublic); // links to exports of messages (the administrator hands them out)
app.get('/sw.js', (_req, res) => sendVersioned(res, path.join(webDir, 'sw.js'), 'application/javascript; charset=utf-8', 'html'));
const moduleRoute = (dir, prefix) => (req, res, next) => {
  const f = path.basename(req.params.f || '');
  const file = path.join(dir, f);
  if (!f.endsWith('.js') || !fs.existsSync(file)) return next();
  return sendVersioned(res, file, 'application/javascript; charset=utf-8', 'js', req, `${prefix}/${f}`);
};
app.get('/js/:f', moduleRoute(path.join(webDir, 'js'), '/js'));
// every module of this build, so the service worker can keep the whole app for offline starts (not only the entry script)
const shellFiles = (dir, prefix) => fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => `${prefix}/${f}?v=${mods.versionOf(`${prefix}/${f}`)}`);
app.get('/shell.json', (_req, res) => {
  res.setHeader('Cache-Control', NO_CACHE);
  res.json([...shellFiles(path.join(webDir, 'js'), '/js'), ...shellFiles(sharedDir, '/shared')]);
});
app.get('/shared/:f', moduleRoute(sharedDir, '/shared'));
app.get('/downloads/:name', (req, res, next) => {
  // only files that appear in the listing (no path traversal, no stray files)
  const name = req.params.name;
  const isMeta = /^(latest(-mac|-linux)?\.yml|[\w.\- ()]+\.blockmap)$/.test(name);
  const f = isMeta ? { name } : listDownloads().find((x) => x.name === name);
  if (!f || (isMeta && !fs.existsSync(path.join(config.downloadsDir, name)))) return next();
  if (isMeta) res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.sendFile(path.join(config.downloadsDir, f.name), { dotfiles: 'deny', cacheControl: false });
});
app.use('/shared', express.static(sharedDir, { maxAge: 0, setHeaders: (res) => res.setHeader('Cache-Control', 'private, no-cache, max-age=0, must-revalidate') }));
// Libraries and images never change under the same name: the browser and Cloudflare keep them for a day
// (and may serve a stale copy while refreshing). The app's own scripts and styles are always revalidated.
const STABLE = /(\/js\/vendor\/|\.(png|ico|svg|woff2?|jpg|webp|tgs)$)/i;
app.use(express.static(webDir, {
  maxAge: 0, etag: true, index: 'index.html',
  setHeaders: (res, file) => res.setHeader('Cache-Control', file.endsWith('.css') && res.req?.query?.v === cssVersion(file) ? IMMUTABLE
    : STABLE.test(file.replaceAll('\\', '/'))
      ? 'public, max-age=86400, stale-while-revalidate=604800'
      : 'private, no-cache, max-age=0, must-revalidate'),
}));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
  if (err instanceof SyntaxError) return res.status(400).json({ error: 'invalid_json' });
  log('error', 'unhandled', { err: err?.message, stack: String(err?.stack || '').split('\n').slice(0, 4).join(' | ') });
  res.status(500).json({ error: 'internal_error' });
});

// ---- realtime
const server = http.createServer(app);

function contactIds(userId) {
  return q.all(
    `SELECT m2.user_id FROM members m1 JOIN chats c ON c.id = m1.chat_id AND c.type = 'direct'
     JOIN members m2 ON m2.chat_id = c.id AND m2.user_id != m1.user_id WHERE m1.user_id = ?`,
    userId,
  ).map((r) => r.user_id);
}

function broadcastPresence(userId) {
  const u = getUser(userId);
  if (!u) return;
  for (const viewer of contactIds(userId)) {
    emit([viewer], { type: EVENTS.PRESENCE, user: publicUser(u, viewer) });
  }
}

attach(server, {
  authenticate,
  originOk,
  onOnline(userId) {
    handleOnline(userId);
    q.run('UPDATE users SET last_seen = ? WHERE id = ?', now(), userId);
    // everything waiting for this user is now delivered
    const pending = q.all(
      `SELECT m.chat_id, c.last_message_id FROM members m JOIN chats c ON c.id = m.chat_id
       WHERE m.user_id = ? AND m.banned = 0 AND c.last_message_id IS NOT NULL AND m.last_delivered_id < c.last_message_id`,
      userId,
    );
    for (const p of pending) {
      q.run('UPDATE members SET last_delivered_id = ? WHERE chat_id = ? AND user_id = ?', p.last_message_id, p.chat_id, userId);
      emit(memberIds(p.chat_id).filter((x) => x !== userId), {
        type: EVENTS.DELIVERED, chat_id: p.chat_id, user_id: userId, message_id: p.last_message_id,
      });
    }
    broadcastPresence(userId);
  },
  onSignal(userId, m) {
    handleSignal(userId, m);
  },
  onGroupSignal(userId, m) {
    handleGroupSignal(userId, m);
  },
  onPtt(userId, m) {
    handlePtt(userId, m);
  },
  onDirect(userId, m, ws) {
    handleDirect(userId, m, ws);
  },
  onSocketClose: lanGone,
  clientIp: (req) => (config.trustProxy ? String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || '',
  onOffline(userId) {
    handleOffline(userId);
    leaveGroupCall(userId);
    pttGone(userId);
    q.run('UPDATE users SET last_seen = ? WHERE id = ?', now(), userId);
    broadcastPresence(userId);
  },
  onTyping(userId, chatId, action) {
    if (!membership(chatId, userId)) return;
    // what the person is doing: writing, recording a voice message or a round video, sending a file; "stop" ends it at once
    const act = ['voice', 'video', 'file', 'stop'].includes(action) ? action : 'typing';
    emit(memberIds(chatId).filter((x) => x !== userId), { type: EVENTS.TYPING, chat_id: chatId, user_id: userId, action: act });
  },
});

// ---- housekeeping: expired OTPs, stale sessions, orphaned uploads
function sweep() {
  const t = now();
  q.run('DELETE FROM otp_codes WHERE expires_at < ?', t);
  q.run('DELETE FROM login_tokens WHERE expires_at < ?', t - 3600_000);
  q.run('DELETE FROM email_codes WHERE expires_at < ?', t);
  q.run('DELETE FROM sessions WHERE revoked = 1 OR last_active < ?', t - config.sessionTtlMs);
  // unfinished uploads nobody continued: the partial file is dropped after UPLOAD_PARTIAL_TTL_DAYS (0 = keep for ever)
  const ttlDays = Number(process.env.UPLOAD_PARTIAL_TTL_DAYS ?? 30);
  if (ttlDays > 0) {
    for (const u of q.all('SELECT id FROM uploads WHERE updated_at < ?', t - ttlDays * 86_400_000)) {
      fs.unlink(path.join(config.filesDir, `.part-${u.id}`), () => {});
      q.run('DELETE FROM uploads WHERE id = ?', u.id);
    }
  }
  const orphans = q.all(
    `SELECT id FROM files f WHERE f.created_at < ? AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.file_id = f.id)
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u.avatar_file = f.id)
       AND NOT EXISTS (SELECT 1 FROM profile_photos p WHERE p.file_id = f.id)
       AND NOT EXISTS (SELECT 1 FROM stories st WHERE st.file_id = f.id)`,
    t - 3600_000,
  );
  // never delete anything people uploaded: an unattached file is only reported
  if (orphans.length) log('info', 'unattached uploads kept', { count: orphans.length });
  try { purgeTrash(); } catch (e) { log('warn', 'trash purge failed', { err: e.message }); }
}
// RESTORE_TEST=1: a restored copy of the database is booted only to see that it answers (scripts/restore-full.sh): nothing is started in the
// background and nothing is sent anywhere
const RESTORE_TEST = process.env.RESTORE_TEST === '1';
if (!RESTORE_TEST) {
  setTimeout(sweep, 2000).unref();   // after the start: its queries over all files must not delay it
  setInterval(sweep, 3600_000).unref();
}

server.listen(config.port, config.host, () => {
  log('info', 'suhbat started', { port: config.port, otp_mode: config.otpMode, telegram: !!config.telegramToken, production: config.production, restore_test: RESTORE_TEST });
  if (RESTORE_TEST) return;
  startBot();
  setWsCounter(connectionCount);
  startMonitors();
  startAutoclean();
  startScheduler();
  setTimeout(resumeTranscriptions, 5000).unref();
  startBridge();
  startWatchman(); // the agent that watches the server and asks before doing anything (WATCHMAN=on)
  startDedup(); // the same file in many chats is kept once on the disk (hard links), a little at a time
  startSearchNorm(); // the old messages are copied into the index of the one alphabet, piece by piece
  startIntegrity(); // the daily check that everything is recorded
  startDocIndexer(); // the text of PDF and Word files, for the search
  startIndexer(); // vectors for search by meaning (only when the embed service is configured)
  startSafetyJobs();
  startNetLog(); // switches of the NAS network in the journal of the administrators
  startNetWatch(); // a freeze of the event loop is reported to the NAS bot
  startTurn();
  setTimeout(() => { moveEmbeddings(); }, 90_000).unref();   // the vectors of the search by meaning go to their own file (once)
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  log('info', 'shutting down');
  stopBot();
  // A quick stop keeps the gap of a restart short: no new requests, the idle connections go at once, the running requests get a moment,
  // the live sockets are simply cut (the clients reconnect by themselves), and the database is closed in order.
  server.close();
  server.closeIdleConnections?.();
  const done = () => {
    try { closeDatabase(); } catch { /* ignore */ }
    process.exit(0);
  };
  setTimeout(done, 1200);
  setTimeout(() => process.exit(0), 6000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

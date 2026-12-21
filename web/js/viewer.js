import { speedRow } from './speed.js';
import { closeLayer, openLayer } from './backnav.js';
import { canOpenNative, isOffice, openDocument, openNative } from './native.js';
import { h, clear, formatBytes, longPress } from './dom.js';
import { t, errText } from './i18n.js';
import { S } from './state.js';
import { api } from './net.js';
import { icon } from './icons.js';
import { confirmDialog, fmtDay, fmtTime, modal, popMenu, toast } from './ui.js';
import { cachedBlobUrl, clearAll, foreground, prefetch, usage } from './mediacache.js';
import { autoPhotosOn } from './downloads.js';
import { canSaveToGallery, saveToGallery } from './gallery.js';
import { pdfNode } from './pdfview.js';
import { fileIcon } from './fileicons.js';
import { clamp, dimOf, fitSize, flight, isDoubleTap, panLimits, pinch, shouldDismiss, shouldSwitch, zoomAt } from './viewermath.js';

const EASE = 'cubic-bezier(.2,.8,.2,1)';
const GAP = 24;   // between the pictures while they are dragged

// In-app viewer: the chat stays exactly where it was underneath (it is an overlay, not navigation).
let viewer = null;

const isImage = (f) => /^image\//.test(f.mime);
const isVideo = (f) => /^video\//.test(f.mime);
const isAudio = (f) => /^audio\//.test(f.mime);
const isPdf = (f) => f.mime === 'application/pdf';

/** Who may delete a message: its author, or an admin of a group; never in a copy of a Telegram chat unless the person is the owner of the server. */
function canDeleteMsg(chatId, msg) {
  const c = S.chats.get(chatId);
  if (!c) return false;
  const adminLike = c.my_role === 'owner' || c.my_role === 'admin';
  const locked = c.imported === 'tgbridge' && !S.me.is_admin;
  return (msg.sender_id === S.me.id || (c.type !== 'direct' && adminLike)) && !locked;
}

async function loadItems(chatId, aroundId) {
  const out = new Map();
  for (const m of S.msgs.get(chatId)?.list || []) {
    if (m.file && !m.pending && (m.kind === 'image' || m.kind === 'video')) out.set(m.id, m);
  }
  if (out.has(aroundId) && out.size > 1) return [...out.values()].sort((a, b) => a.id - b.id);
  // not (fully) in memory: pull the shared-media list from the server
  let before;
  for (let page = 0; page < 5; page++) {
    try {
      const r = await api('GET', `/api/chats/${chatId}/media?kind=media&limit=100${before ? `&before=${before}` : ''}`);
      for (const m of r.messages) out.set(m.id, m);
      if (out.has(aroundId) || !r.has_more) break;
      before = Math.min(...r.messages.map((m) => m.id));
    } catch { break; }
  }
  return [...out.values()].sort((a, b) => a.id - b.id);
}

/** origin: the picture of the chat that was tapped; the viewer opens out of it and, when closed, flies back into it (as in Telegram). */
export async function openViewer(chatId, messageId, single = null, origin = null, opts = null) {
  if (viewer) closeViewer(false);
  const seekAt = opts?.at > 0 ? opts.at : 0;   // a time code was tapped: the video starts from that second
  const first = single || (S.msgs.get(chatId)?.list || []).find((m) => m.id === messageId);
  if (!first?.file) return;
  const mediaKind = first.kind === 'image' || first.kind === 'video';
  let items = mediaKind ? [first] : [first];
  let index = 0;

  const el = h('div', { class: 'viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': first.file.name });
  const title = h('div', { class: 'viewer-title' });
  const counter = h('span', { class: 'viewer-count' });
  const stage = h('div', { class: 'viewer-stage' });
  const status = h('div', { class: 'viewer-status', role: 'status' });
  const zoomLabel = h('span', { class: 'viewer-zoom' }, '100%');
  const prev = h('button', { class: 'viewer-nav prev', type: 'button', 'aria-label': t('viewer.prev') }, icon('back', 28));
  const next = h('button', { class: 'viewer-nav next', type: 'button', 'aria-label': t('viewer.next') }, icon('back', 28));
  const dl = h('a', { class: 'icon-btn', 'aria-label': t('viewer.download'), title: t('viewer.download') }, icon('download', 22));
  const galBtn = h('button', { class: 'icon-btn', type: 'button', hidden: true, 'aria-label': t('gal.save'), title: t('gal.save'), onclick: () => { const f = items[index]?.file; if (f) saveToGallery(f); } }, icon('image', 22));
  const editBtn = h('button', { class: 'icon-btn', type: 'button', hidden: true, 'aria-label': t('viewer.edit'), title: t('viewer.edit'), onclick: () => editCurrent() }, icon('edit', 22));
  const rotBtn = h('button', { class: 'icon-btn', type: 'button', hidden: true, 'aria-label': t('viewer.rotate'), title: t('viewer.rotate'), onclick: () => { rot = (rot + 90) % 360; apply(); } }, icon('rotate', 22));
  const ocrBtn = h('button', { class: 'icon-btn ocr-btn', type: 'button', hidden: true, 'aria-label': t('ocr.button'), title: t('ocr.button'), onclick: () => { const m = items[index]; if (m?.file) import('./ocr.js').then((o) => o.openOcr(m.file, chatId, img && img.complete && img.naturalWidth && !img.classList.contains('loading') ? img : null)); } }, 'Aa');
  const moreBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('chat.more'), 'aria-haspopup': 'menu', onclick: () => moreMenu() }, icon('more', 22));
  const bar = h('div', { class: 'viewer-bar' },
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('common.close'), onclick: () => exit() }, icon('close', 22)),
    title,
    h('span', { class: 'grow' }),
    counter,
    h('button', { class: 'icon-btn z', type: 'button', 'aria-label': t('viewer.zoom_out'), onclick: () => zoomBy(1 / 1.4, undefined, true) }, '−'),
    zoomLabel,
    h('button', { class: 'icon-btn z', type: 'button', 'aria-label': t('viewer.zoom_in'), onclick: () => zoomBy(1.4, undefined, true) }, '+'),
    h('button', { class: 'icon-btn fs-btn', type: 'button', 'aria-label': t('viewer.fullscreen'), onclick: toggleFullscreen }, '⛶'),
    ocrBtn, editBtn, rotBtn, galBtn, dl, moreBtn);
  el.append(bar, stage, prev, next, status);
  document.body.append(el);
  document.body.classList.add('viewer-open');

  // Back button / gesture closes the viewer, not the chat
  const layer = openLayer(() => closeViewer(false));

  let scale = 1;
  let rot = 0;
  let tx = 0;
  let ty = 0;
  let img = null;
  let token = 0;
  const blobs = [];

  function apply() {
    if (img) {
      img.style.transform = `translate(${tx}px, ${ty}px) rotate(${rot}deg) scale(${scale})`;
      // turned on its side the picture has to fit the other way round
      const side = rot % 180 !== 0;
      img.style.maxWidth = side ? `${stage.clientHeight}px` : '';
      img.style.maxHeight = side ? `${stage.clientWidth}px` : '';
    }
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    el.classList.toggle('zoomed', scale > 1.01);
  }
  const dur = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 260;
  const box = () => stage.getBoundingClientRect();
  const tr = (ms) => (ms ? `transform ${ms}ms ${EASE}` : 'none');
  /** the picture as it lies on the screen at scale 1 (turned on its side the sides change places) */
  function onscreen() {
    const b = box(); const f = items[index].file;
    const nw = img?.naturalWidth || f.width || origin?.naturalWidth; const nh = img?.naturalHeight || f.height || origin?.naturalHeight;
    const side = rot % 180 !== 0;
    const d = side ? fitSize(nw, nh, b.height, b.width) : fitSize(nw, nh, b.width, b.height);
    return side ? { w: d.h, h: d.w } : d;
  }
  const restRect = () => { const b = box(); const d = onscreen(); return { x: b.left + (b.width - d.w) / 2, y: b.top + (b.height - d.h) / 2, w: d.w, h: d.h }; };
  const rel = (e) => { const b = box(); return { x: e.clientX - b.left - b.width / 2, y: e.clientY - b.top - b.height / 2 }; };
  function limits() { const o = onscreen(); const b = box(); return panLimits(scale, o.w, o.h, b.width, b.height); }
  /** back inside the limits, with a glide */
  function settleView(ms = 200) {
    if (!img) return;
    scale = clamp(scale, 1, 8);
    const L = limits();
    tx = scale <= 1.01 ? 0 : clamp(tx, -L.x, L.x);
    ty = scale <= 1.01 ? 0 : clamp(ty, -L.y, L.y);
    img.style.transition = tr(ms);
    apply();
    setTimeout(() => { if (img) img.style.transition = ''; }, ms + 30);
  }
  /** zoom by a factor around a point (from the centre of the stage); the point under the finger stays where it is */
  function zoomBy(k, p = { x: 0, y: 0 }, glide = false) {
    if (!img) return;
    const s = zoomAt({ scale, tx, ty }, k, rot ? 0 : p.x, rot ? 0 : p.y);
    scale = s.scale; tx = s.tx; ty = s.ty;
    const L = limits();
    tx = scale <= 1.01 ? 0 : clamp(tx, -L.x, L.x);
    ty = scale <= 1.01 ? 0 : clamp(ty, -L.y, L.y);
    img.style.transition = glide ? tr(180) : 'none';
    apply();
  }
  function toggleZoom(p) {
    if (!img) return;
    if (scale > 1.01) { scale = 1; tx = 0; ty = 0; img.style.transition = tr(dur); apply(); setTimeout(() => { if (img) img.style.transition = ''; }, dur + 30); }
    else { const s = zoomAt({ scale, tx, ty }, 2.5, rot ? 0 : p.x, rot ? 0 : p.y); scale = s.scale; tx = s.tx; ty = s.ty; const L = limits(); tx = clamp(tx, -L.x, L.x); ty = clamp(ty, -L.y, L.y); img.style.transition = tr(dur); apply(); setTimeout(() => { if (img) img.style.transition = ''; }, dur + 30); }
  }
  // The real full screen is not there on an iPhone, in an Android app or in some browsers: the button then hides everything but itself ("immersive")
  async function toggleFullscreen() {
    if (document.fullscreenElement || document.webkitFullscreenElement) { (document.exitFullscreen || document.webkitExitFullscreen)?.call(document); return; }
    if (el.classList.contains('immersive')) { el.classList.remove('immersive'); return; }
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    try {
      if (!req) throw new Error('no fullscreen');
      await req.call(el);
    } catch { el.classList.add('immersive'); }
  }

  /** Draw on the picture or crop it, then send the result to the chat as a new photo. */
  async function editCurrent() {
    const m = items[index];
    try {
      const blob = await (await fetch(m.file.url, { credentials: 'same-origin' })).blob();
      const out = await (await import('./photoedit.js')).editImage(new File([blob], m.file.name, { type: m.file.mime }));
      if (!out) return;
      closeViewer(true);
      await (await import('./chat.js')).attachFiles(chatId, [out]);
    } catch (e) { toast(errText(e?.code)); }
  }

  /** Copy the picture itself (the clipboard takes PNG). */
  async function copyImage() {
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      const png = await new Promise((res) => c.toBlob(res, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      toast(t('msg.copied'));
    } catch { toast(t('err.generic')); }
  }

  /** The same menu as in Telegram: go to the message, copy, forward, delete, save as, all photos. */
  function moreMenu() {
    const m = items[index];
    const list = [{ icon: 'chat', label: t('media.goto'), onClick: () => { closeViewer(true); import('./chat.js').then((c) => c.jumpTo(chatId, m.id)); } }];
    if (isImage(m.file) && img && typeof ClipboardItem !== 'undefined') list.push({ icon: 'copy', label: t('msg.copy'), onClick: copyImage });
    list.push({ icon: 'forward', label: t('msg.forward'), onClick: () => import('./dialogs.js').then((d) => d.openForward(m)) });
    if (canDeleteMsg(chatId, m)) {
      list.push({ icon: 'trash', label: t('msg.delete'), danger: true, onClick: async () => {
        if (!(await confirmDialog(t('msg.delete_confirm'), { okLabel: t('msg.delete'), danger: true }))) return;
        try {
          await api('DELETE', `/api/messages/${m.id}`);
          items.splice(index, 1);
          if (!items.length) closeViewer(true); else show(Math.min(index, items.length - 1));
        } catch (e) { toast(errText(e.code)); }
      } });
    }
    list.push({ icon: 'download', label: t('msg.save'), onClick: () => dl.click() });
    if (items.length > 1 || mediaKind) list.push({ icon: 'grid', label: t('viewer.all_photos'), onClick: () => { closeViewer(true); openMediaPanel(chatId); } });
    popMenu(moreBtn, list);
  }

  function fail(m) {
    clear(stage).append(h('div', { class: 'viewer-error' },
      h('div', null, t('viewer.error')),
      h('div', { class: 'muted' }, m.file.name),
      h('div', { class: 'row', style: { justifyContent: 'center', marginTop: '12px' } },
        h('button', { class: 'btn', type: 'button', onclick: () => show(index) }, t('common.retry')),
        h('a', { class: 'btn secondary', href: `${m.file.url}?dl=1`, download: m.file.name }, t('viewer.download')))));
    status.textContent = '';
  }

  async function show(i) {
    index = Math.max(0, Math.min(items.length - 1, i));
    const my = ++token;
    const m = items[index];
    const f = m.file;
    scale = 1; tx = 0; ty = 0; rot = 0; img = null; el.classList.remove('chrome-off');
    pts.clear(); mode = null; g = null; locked = false;
    title.replaceChildren(h('b', null, f.name), h('small', null, `${fmtDay(m.created_at)} ${fmtTime(m.created_at)} · ${formatBytes(f.size)}`));
    counter.textContent = items.length > 1 ? `${index + 1} / ${items.length}` : '';
    dl.href = `${f.url}?dl=1`;
    dl.download = f.name;
    prev.hidden = index === 0;
    next.hidden = index >= items.length - 1;
    el.classList.toggle('is-image', isImage(f));
    rotBtn.hidden = !isImage(f);
    ocrBtn.hidden = !isImage(f) || /^image\/(gif|svg)/.test(f.mime || '');
    galBtn.hidden = !canSaveToGallery() || !(isImage(f) || isVideo(f));
    editBtn.hidden = !isImage(f) || !S.chats.get(chatId)?.can_post;
    clear(stage);
    status.textContent = '';

    if (isImage(f)) {
      // thumbnail first, original on top once loaded
      const im = h('img', { class: 'viewer-img', alt: f.name, draggable: false, src: f.thumb || '' });
      if (f.thumb) im.classList.add('loading');
      img = im;
      stage.append(im);
      status.textContent = t('viewer.loading');
      try {
        const blobUrl = await cachedBlobUrl(f.url, { kind: S.chats.get(chatId)?.type }).catch(() => null);
        const src = blobUrl || f.url;
        if (blobUrl) blobs.push(blobUrl);
        // decode off-screen first, so the swap is one frame with no flash
        const pre = new Image();
        pre.src = src;
        await pre.decode();
        if (my !== token) return;
        im.src = src;
        im.classList.remove('loading');
        status.textContent = '';
      } catch {
        if (my === token) fail(m);
      }
      // warm the neighbours' previews
      for (const n of [items[index + 1], items[index - 1], items[index + 2]]) {
        if (!n || !isImage(n.file)) continue;
        if (n.file.thumb) new Image().src = n.file.thumb;
        if (autoPhotosOn()) prefetch(n.file.url, S.chats.get(chatId)?.type);   // the next picture is already on the device when it is swiped to
      }
      apply();
      return;
    }

    if (isVideo(f)) {
      const v = h('video', { class: 'viewer-video', controls: true, playsInline: true, preload: 'metadata', poster: f.thumb || '', src: f.url });
      v.addEventListener('waiting', () => { status.textContent = t('viewer.buffering'); });
      v.addEventListener('playing', () => { status.textContent = ''; });
      v.addEventListener('canplay', () => { status.textContent = ''; });
      v.addEventListener('progress', () => {
        if (v.buffered.length && v.duration) {
          const pct = Math.round((v.buffered.end(v.buffered.length - 1) / v.duration) * 100);
          el.dataset.buffered = String(pct);
        }
      });
      v.addEventListener('error', () => { if (my === token) fail(m); });
      // the start of the video is what the person waits for: the pictures that are fetched ahead step aside until it plays (it is streamed, it does not wait for the whole file)
      foreground(new Promise((done) => { for (const ev of ['canplay', 'error']) v.addEventListener(ev, done, { once: true }); setTimeout(done, 8000); }));
      const rate = speedRow(v);
      rate.classList.add('viewer-spd');
      stage.append(v, rate);
      status.textContent = t('viewer.loading');
      v.addEventListener('loadedmetadata', () => { status.textContent = ''; if (seekAt && seekAt < (v.duration || Infinity)) { v.currentTime = seekAt; v.play().catch(() => {}); } }, { once: true });
      return;
    }

    if (isAudio(f)) {
      const sound = h('audio', { controls: true, src: f.url, preload: 'metadata' });
      stage.append(h('div', { class: 'viewer-doc' }, h('div', { class: 'big-ico' }, fileIcon(f.name, f.mime, 72)), h('b', null, f.name),
        sound, speedRow(sound)));
      return;
    }

    if (isPdf(f)) {
      // pdf.js draws the pages itself (same everywhere; Chrome's own viewer is blocked in sandboxed frames)
      stage.append(pdfNode(f, { fallback: () => h('div', { class: 'viewer-doc' }, h('div', { class: 'big-ico' }, fileIcon(f.name, f.mime, 72)), h('b', null, f.name),
        h('div', { class: 'row', style: { justifyContent: 'center', marginTop: '14px' } },
          canOpenNative() ? h('button', { class: 'btn', type: 'button', onclick: () => openNative(f) }, t('viewer.open')) : null,
          h('a', { class: 'btn secondary', href: `${f.url}?dl=1`, download: f.name }, t('viewer.download')))) }));
      return;
    }

    stage.append(h('div', { class: 'viewer-doc' },
      h('div', { class: 'big-ico' }, fileIcon(f.name, f.mime, 72)),
      h('b', null, f.name), h('span', { class: 'muted' }, `${f.mime} · ${formatBytes(f.size)}`),
      h('div', { class: 'row', style: { justifyContent: 'center', marginTop: '14px' } },
        canOpenNative() ? h('button', { class: 'btn', type: 'button', onclick: () => openNative(f) }, t('viewer.open')) : null,
        !canOpenNative() && isPdf(f) ? h('a', { class: 'btn', href: `${f.url}?inline=1`, target: '_blank', rel: 'noopener' }, t('viewer.open')) : null,
        !canOpenNative() && isOffice(f) ? h('button', { class: 'btn', type: 'button', onclick: () => openDocument({ url: `${f.url}?dl=1`, name: f.name, mime: f.mime }, { toast }) }, t('viewer.open')) : null,
        h('a', { class: `btn ${canOpenNative() ? 'secondary' : 'secondary'}`, href: `${f.url}?dl=1`, download: f.name, onclick: (e) => { if (canOpenNative()) { e.preventDefault(); openNative(f); } } }, t('viewer.download')))));
  }

  // ---- gestures, as in Telegram: pinch and double tap zoom into the point touched, a zoomed picture is dragged inside its edges,
  // a sideways drag turns the page with the neighbours following the finger, a drag down or up pulls the picture away and closes it,
  // a single tap hides or shows the buttons
  let lastType = 'mouse';
  let ghosts = [];
  let lastTap = null;
  let tapTimer = 0;
  let leaving = false;
  const dim = (k) => { el.style.background = k >= 1 ? '' : `rgba(8, 6, 24, ${(0.94 * k).toFixed(3)})`; bar.style.opacity = k >= 1 ? '' : String(Math.max(0, (k - 0.15) / 0.85)); };

  stage.addEventListener('wheel', (e) => {
    if (!img) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, rel(e));
  }, { passive: false });
  stage.addEventListener('dblclick', (e) => { if (img && lastType === 'mouse') toggleZoom(rel(e)); });

  function makeGhosts() {
    if (ghosts.length) return;
    for (const dir of [-1, 1]) {
      const n = items[index + dir];
      if (!n) { ghosts.push({ dir, node: null }); continue; }
      const node = h('div', { class: 'viewer-ghost' }, (n.file.thumb || isImage(n.file)) ? h('img', { class: n.file.thumb ? 'viewer-img loading' : 'viewer-img', src: n.file.thumb || n.file.url, alt: '', draggable: false }) : null);
      stage.append(node);
      ghosts.push({ dir, node });
    }
  }
  const placeGhosts = (dx, ms = 0) => {
    const W = box().width + GAP;
    for (const x of ghosts) if (x.node) { x.node.style.transition = tr(ms); x.node.style.transform = `translateX(${dx + x.dir * W}px)`; }
  };

  const pts = new Map();
  let mode = null;   // press | pan | pinch | swipe | dismiss | none
  let g = null;
  let locked = false;
  stage.addEventListener('pointerdown', (e) => {
    lastType = e.pointerType;
    if (!img || locked || leaving || e.button > 0) return;
    try { stage.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    img.style.transition = 'none';
    if (pts.size === 2) {
      if (mode === 'swipe' || mode === 'dismiss') { ghosts.forEach((x) => x.node?.remove()); ghosts = []; dim(1); apply(); }
      const [p, q] = [...pts.values()]; const bb = box();
      g = { d0: Math.hypot(p.x - q.x, p.y - q.y), mid0: { x: (p.x + q.x) / 2 - bb.left - bb.width / 2, y: (p.y + q.y) / 2 - bb.top - bb.height / 2 }, start: { scale, tx, ty } };
      mode = 'pinch';
    } else if (pts.size === 1) {
      g = { x0: e.clientX, y0: e.clientY, px: e.clientX, py: e.clientY, pt: performance.now(), vx: 0, vy: 0, moved: false };
      mode = 'press';
    }
  });
  stage.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p || !img) return;
    const ddx = e.clientX - p.x; const ddy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (mode === 'pinch' && pts.size === 2) {
      const [m, n] = [...pts.values()]; const bb = box();
      const s = pinch(g.start, g.d0, g.mid0, Math.hypot(m.x - n.x, m.y - n.y), { x: (m.x + n.x) / 2 - bb.left - bb.width / 2, y: (m.y + n.y) / 2 - bb.top - bb.height / 2 });
      scale = s.scale; tx = s.tx; ty = s.ty;
      apply();
      return;
    }
    if (pts.size !== 1 || !g) return;
    const now = performance.now();
    const dtm = Math.max(1, now - g.pt);
    g.vx = 0.6 * g.vx + 0.4 * ((e.clientX - g.px) / dtm);
    g.vy = 0.6 * g.vy + 0.4 * ((e.clientY - g.py) / dtm);
    g.px = e.clientX; g.py = e.clientY; g.pt = now;
    const dx = e.clientX - g.x0; const dy = e.clientY - g.y0;
    if (mode === 'press') {
      if (Math.hypot(dx, dy) < 8) return;
      g.moved = true;
      if (scale > 1.01) mode = 'pan';
      else if (e.pointerType === 'mouse') mode = 'none';
      else if (Math.abs(dx) > Math.abs(dy)) { mode = items.length > 1 ? 'swipe' : 'none'; if (mode === 'swipe') makeGhosts(); }
      else mode = 'dismiss';
    }
    if (mode === 'pan') {
      const L = limits();
      tx += ddx * (Math.abs(tx) > L.x && Math.sign(ddx) === Math.sign(tx) ? 0.35 : 1);
      ty += ddy * (Math.abs(ty) > L.y && Math.sign(ddy) === Math.sign(ty) ? 0.35 : 1);
      apply();
    } else if (mode === 'swipe') {
      const edge = (dx > 0 && index === 0) || (dx < 0 && index >= items.length - 1);
      const x = edge ? dx * 0.3 : dx;
      img.style.transform = `translate(${x}px, 0)`;
      placeGhosts(x);
    } else if (mode === 'dismiss') {
      const H = box().height;
      img.style.transform = `translate(${dx * 0.6}px, ${dy}px) scale(${1 - Math.min(Math.abs(dy) / H, 0.5) * 0.2})`;
      dim(dimOf(dy, H));
    }
  });
  function finishSwipe(dx, vx) {
    const W = box().width + GAP;
    const dir = dx < 0 ? 1 : -1;
    const to = index + dir;
    if (to >= 0 && to < items.length && shouldSwitch(dx, vx, W - GAP)) {
      locked = true;
      img.style.transition = tr(dur);
      img.style.transform = `translate(${-dir * W}px, 0)`;
      placeGhosts(-dir * W, dur);
      setTimeout(() => { ghosts = []; show(to); }, dur + 10);
    } else {
      img.style.transition = tr(dur);
      img.style.transform = 'translate(0px, 0px)';
      placeGhosts(0, dur);
      setTimeout(() => { ghosts.forEach((x) => x.node?.remove()); ghosts = []; if (img) { img.style.transition = ''; apply(); } }, dur + 30);
    }
  }
  function finishDismiss(dy, vy) {
    if (shouldDismiss(dy, vy, box().height)) { exit(dy); return; }
    img.style.transition = tr(dur);
    el.style.transition = `background ${dur}ms linear`;
    bar.style.transition = `opacity ${dur}ms`;
    dim(1);
    apply();
    setTimeout(() => { if (img) img.style.transition = ''; el.style.transition = ''; bar.style.transition = ''; }, dur + 30);
  }
  const up = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (mode === 'pinch') {
      if (pts.size < 2) {
        settleView();
        const r = [...pts.values()][0];
        if (r) { g = { x0: r.x, y0: r.y, px: r.x, py: r.y, pt: performance.now(), vx: 0, vy: 0, moved: true }; mode = 'press'; } else { mode = null; g = null; }
      }
      return;
    }
    if (!g || pts.size) return;
    const dx = e.clientX - g.x0; const dy = e.clientY - g.y0;
    if (mode === 'press' && !g.moved && e.type === 'pointerup' && e.pointerType !== 'mouse') {
      const now = performance.now();
      if (isDoubleTap(lastTap, now, e.clientX, e.clientY)) { clearTimeout(tapTimer); lastTap = null; toggleZoom(rel(e)); }
      else {
        lastTap = { t: now, x: e.clientX, y: e.clientY };
        clearTimeout(tapTimer);
        tapTimer = setTimeout(() => { lastTap = null; if (img) el.classList.toggle('chrome-off'); }, 280);   // only a picture hides the buttons: a document keeps its Close
      }
    } else if (mode === 'pan') settleView();
    else if (mode === 'swipe') finishSwipe(dx, g.vx);
    else if (mode === 'dismiss') finishDismiss(dy, g.vy);
    mode = null; g = null;
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('click', (e) => { if (e.target === stage && !el.classList.contains('zoomed') && lastType === 'mouse') exit(); });

  /** closes with a flight: back into the picture of the chat when it is still in sight, else the picture is pulled away and fades */
  function exit(dragDy = 0) {
    if (leaving) return;
    leaving = true;
    clearTimeout(tapTimer);
    if (!dur || !img) { closeViewer(true); return; }
    const o = origin?.isConnected && items[index]?.id === first.id && !rot ? origin.getBoundingClientRect() : null;
    const seen = o && o.width > 0 && o.height > 0 && o.bottom > 0 && o.top < innerHeight && o.right > 0 && o.left < innerWidth;
    el.style.transition = `background ${dur}ms linear`;
    el.style.background = 'rgba(8, 6, 24, 0)';
    bar.style.transition = 'opacity .15s'; bar.style.opacity = '0';
    img.style.transition = `transform ${dur}ms ${EASE}, clip-path ${dur}ms ${EASE}, opacity ${dur}ms linear`;
    if (seen && scale <= 1.01) {
      const fl = flight(o, restRect());
      img.style.clipPath = 'inset(0px)';
      void img.offsetWidth;
      img.style.transform = `translate(${fl.dx}px, ${fl.dy}px) scale(${fl.s})`;
      img.style.clipPath = `inset(${fl.cropY}px ${fl.cropX}px)`;
    } else {
      img.style.transform = `translate(${tx}px, ${dragDy ? Math.sign(dragDy) * box().height * 0.5 : ty}px) scale(${dragDy ? 0.8 : 0.94})`;
      img.style.opacity = '0';
    }
    setTimeout(() => closeViewer(true), dur + 20);
  }

  /** the opening flight: the picture grows out of the tapped one (cropped like the chat shows it) to its place in the viewer */
  function enter() {
    const f0 = first.file;
    // the server may not know the size of a picture: the thumbnail of the chat has the same proportions
    const nw = f0.width || origin?.naturalWidth; const nh = f0.height || origin?.naturalHeight;
    if (!dur || !origin?.isConnected || !img || !isImage(f0) || !(nw > 0 && nh > 0)) return;
    const o = origin.getBoundingClientRect();
    if (!(o.width > 0 && o.height > 0)) return;
    const b = box();
    const d = fitSize(nw, nh, b.width, b.height);
    const fl = flight(o, { x: b.left + (b.width - d.w) / 2, y: b.top + (b.height - d.h) / 2, w: d.w, h: d.h });
    el.style.animation = 'none';
    el.style.background = 'rgba(8, 6, 24, 0)';
    bar.style.opacity = '0';
    img.classList.remove('loading');
    img.style.width = `${d.w}px`; img.style.height = `${d.h}px`;
    img.style.transition = 'none';
    img.style.transform = `translate(${fl.dx}px, ${fl.dy}px) scale(${fl.s})`;
    img.style.clipPath = `inset(${fl.cropY}px ${fl.cropX}px)`;
    origin.style.visibility = 'hidden';
    void img.offsetWidth;
    el.style.transition = `background ${dur}ms linear`;
    el.style.background = '';
    bar.style.transition = `opacity ${dur}ms`;
    bar.style.opacity = '';
    img.style.transition = `transform ${dur}ms ${EASE}, clip-path ${dur}ms ${EASE}`;
    img.style.transform = 'translate(0px, 0px) rotate(0deg) scale(1)';
    img.style.clipPath = 'inset(0px)';
    setTimeout(() => {
      el.style.transition = ''; el.style.animation = ''; bar.style.transition = '';
      if (img) { img.style.transition = ''; img.style.clipPath = ''; img.style.width = ''; img.style.height = ''; }
    }, dur + 40);
  }

  prev.onclick = () => show(index - 1);
  next.onclick = () => show(index + 1);
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (el.classList.contains('immersive')) el.classList.remove('immersive'); else exit(); }
    else if (e.key === 'ArrowLeft') show(index - 1);
    else if (e.key === 'ArrowRight') show(index + 1);
    else if (e.key === '+' || e.key === '=') zoomBy(1.4);
    else if (e.key === '-') zoomBy(1 / 1.4);
    else if (e.key === '0') { scale = 1; tx = 0; ty = 0; if (img) img.style.transition = ''; apply(); }
    else if (e.key.toLowerCase() === 'f') toggleFullscreen();
  };
  document.addEventListener('keydown', onKey, true);

  viewer = {
    el,
    close(popHistory) {
      document.removeEventListener('keydown', onKey, true);
      closeLayer(layer);
      if (document.fullscreenElement) document.exitFullscreen?.();
      blobs.forEach((u) => URL.revokeObjectURL(u));
      clearTimeout(tapTimer);
      if (origin) origin.style.visibility = '';
      el.remove();
      document.body.classList.remove('viewer-open');
    },
  };

  const first_ = show(0);
  enter();
  await first_;
  if (mediaKind) {
    items = await loadItems(chatId, first.id);
    const i = items.findIndex((x) => x.id === first.id);
    if (i >= 0 && viewer) {
      index = i;
      counter.textContent = items.length > 1 ? `${index + 1} / ${items.length}` : '';
      prev.hidden = index === 0;
      next.hidden = index >= items.length - 1;
    }
  }
}

export function closeViewer(popHistory = true) {
  viewer?.close(popHistory);
  viewer = null;
}

// ---------------------------------------------------------------- "Media & files" panel
export function openMediaPanel(chatId) {
  let kind = 'media';
  const grid = h('div', { class: 'media-grid' });
  const more = h('button', { class: 'btn secondary', type: 'button', hidden: true }, t('chat.load_more'));
  const tabs = h('div', { class: 'tabs', style: { overflowX: 'auto', flexWrap: 'nowrap' }, role: 'tablist' });
  const selbar = h('div', { class: 'sel-bar', hidden: true });
  const m = modal({ title: t('media.title'), body: [tabs, selbar, grid, more], className: 'media-modal' });
  let before = null;
  let busy = false;
  const picked = new Map();   // message id -> message, what is selected
  const els = new Map();      // message id -> its cell
  let selecting = false;
  const canDelete = (msg) => canDeleteMsg(chatId, msg);
  const sorted = () => [...picked.values()].sort((a, b) => a.id - b.id);
  function paintSelect() {
    selecting = picked.size > 0 || selecting;
    selbar.hidden = !selecting;
    if (!selecting) return;
    const del = sorted().filter(canDelete);
    clear(selbar).append(
      h('span', { class: 'grow' }, t('sel.count', { n: picked.size })),
      h('button', { class: 'btn secondary', type: 'button', disabled: !picked.size, onclick: () => import('./dialogs.js').then((d) => d.openForward(sorted())) }, t('msg.forward')),
      h('button', { class: 'btn secondary danger-o', type: 'button', disabled: !del.length || del.length !== picked.size, onclick: () => removeMessages(del) }, t('msg.delete')),
      h('button', { class: 'btn secondary', type: 'button', onclick: () => { picked.clear(); selecting = false; els.forEach((e) => e.classList.remove('picked')); paintSelect(); } }, t('common.cancel')));
  }
  function toggle(msg) {
    if (picked.has(msg.id)) picked.delete(msg.id); else picked.set(msg.id, msg);
    els.get(msg.id)?.classList.toggle('picked', picked.has(msg.id));
    if (!picked.size) selecting = false;
    paintSelect();
  }
  async function removeMessages(list) {
    if (!list.length || !(await confirmDialog(list.length === 1 ? t('msg.delete_confirm') : t('sel.delete_confirm', { n: list.length }), { okLabel: t('msg.delete'), danger: true }))) return;
    for (const msg of list) {
      try { await api('DELETE', `/api/messages/${msg.id}`); els.get(msg.id)?.remove(); els.delete(msg.id); picked.delete(msg.id); } catch (e) { toast(errText(e.code)); }
    }
    if (!picked.size) selecting = false;
    paintSelect();
  }
  /** The menu of one entry, like in Telegram: go to the message, save, forward, delete, select. */
  function cellMenu(anchor, msg) {
    const items = [{ icon: 'chat', label: t('media.goto'), onClick: () => { m.close(); import('./chat.js').then((c) => c.jumpTo(chatId, msg.id)); } }];
    if (msg.file) {
      items.push({ icon: 'download', label: t('msg.save'), onClick: () => {
        const a = h('a', { href: `${msg.file.url}?dl=1`, download: msg.file.name });
        document.body.append(a);
        a.click();
        a.remove();
      } });
    }
    items.push({ icon: 'forward', label: t('msg.forward'), onClick: () => import('./dialogs.js').then((d) => d.openForward(msg)) });
    if (canDelete(msg)) items.push({ icon: 'trash', label: t('msg.delete'), danger: true, onClick: () => removeMessages([msg]) });
    items.push({ icon: 'selectc', label: t('msg.select'), onClick: () => { selecting = true; if (!picked.has(msg.id)) toggle(msg); else paintSelect(); } });
    popMenu(anchor, items);
  }

  const label = { media: t('media.media'), files: t('media.files'), links: t('media.links'), voice: t('media.voice'), music: t('media.music') };
  for (const k of ['media', 'files', 'links', 'voice', 'music']) {
    tabs.append(h('button', {
      class: 'tab', type: 'button', role: 'tab', dataset: { k }, 'aria-selected': String(k === kind),
      onclick: () => { kind = k; before = null; picked.clear(); els.clear(); selecting = false; paintSelect(); clear(grid); draw(); },
    }, label[k]));
  }

  function rawCell(msg) {
    const f = msg.file;
    if (kind === 'media') {
      return h('button', { class: 'media-cell', type: 'button', onclick: () => { m.close(); openViewer(chatId, msg.id, msg); } },
        h('img', { src: f.thumb || (isImage(f) ? f.url : ''), alt: f.name, loading: 'lazy' }),
        isVideo(f) ? h('span', { class: 'play' }, '▶') : null);
    }
    if (kind === 'voice') {
      return h('button', { class: 'list-item clickable', type: 'button', onclick: () => { m.close(); import('./chat.js').then((c) => c.jumpTo(chatId, msg.id)); } },
        h('span', { class: 'ficon' }, icon('mic', 28)),
        h('span', { class: 'grow' }, h('b', { style: { display: 'block' } }, `${S.users.get(msg.sender_id)?.name || msg.sender_name || ''} · ${Math.floor((msg.duration || 0) / 60)}:${String(Math.round(msg.duration || 0) % 60).padStart(2, '0')}`), h('span', { class: 'muted' }, fmtDay(msg.created_at))));
    }
    if (kind === 'files' || kind === 'music') {
      return h('button', { class: 'list-item clickable', type: 'button', onclick: () => { m.close(); openViewer(chatId, msg.id, msg); } },
        h('span', { class: 'ficon' }, fileIcon(f.name, f.mime, 40)),
        h('span', { class: 'grow' }, h('b', { class: 'ellipsis', style: { display: 'block' } }, f.name),
          h('span', { class: 'muted' }, `${formatBytes(f.size)} · ${fmtDay(msg.created_at)}`)));
    }
    return h('div', { class: 'list-item' }, h('span', { class: 'grow' },
      (msg.links || []).map((u) => h('a', { href: u, target: '_blank', rel: 'noopener noreferrer nofollow', class: 'ellipsis', style: { display: 'block' } }, u)),
      h('span', { class: 'muted' }, fmtDay(msg.created_at))));
  }

  function cell(msg) {
    const el = rawCell(msg);
    els.set(msg.id, el);
    // while something is selected a tap selects too, it does not open
    el.addEventListener('click', (e) => { if (!selecting) return; e.preventDefault(); e.stopImmediatePropagation(); toggle(msg); }, true);
    const pressed = longPress(el, () => cellMenu(el, msg), { skip: '' });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!pressed()) cellMenu(el, msg); });
    return el;
  }

  async function draw() {
    if (busy) return;
    busy = true;
    tabs.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.k === kind)));
    grid.className = kind === 'media' ? 'media-grid' : 'media-list';
    try {
      const r = await api('GET', `/api/chats/${chatId}/media?kind=${kind}${before ? `&before=${before}` : ''}`);
      if (!r.messages.length && !before) grid.append(h('div', { class: 'empty' }, t('media.empty')));
      for (const msg of r.messages) grid.append(cell(msg));
      if (r.messages.length) before = Math.min(...r.messages.map((x) => x.id));
      more.hidden = !r.has_more;
    } catch (e) { toast(errText(e.code)); }
    busy = false;
  }
  more.onclick = draw;
  draw();
}

// ---------------------------------------------------------------- storage (settings)
export function storageSection() {
  const info = h('div', { class: 'muted', role: 'status' });
  const btn = h('button', { class: 'btn secondary', type: 'button', onclick: async () => {
    await clearAll();
    toast(t('storage.cleared'));
    refresh();
  } }, t('storage.clear'));
  async function refresh() {
    const u = await usage();
    info.textContent = `${t('storage.cached')}: ${formatBytes(u.bytes)} (${u.items})${u.quota?.usage ? ` · ${t('storage.total')}: ${formatBytes(u.quota.usage)}` : ''}`;
  }
  refresh();
  return [h('h3', null, t('storage.title')), info, h('div', { class: 'muted', style: { fontSize: '.85rem', margin: '6px 0' } }, t('storage.hint')), btn];
}

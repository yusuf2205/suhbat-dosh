// Save to the gallery (the Android app): by hand from the viewer, or by itself for new photos and videos of the chats the person chose.
import { S } from './state.js';
import { t } from './i18n.js';
import { toast } from './ui.js';

const KEY = 'suhbat.gallery';
const DONE = 'suhbat.gallery.done';

export const canSaveToGallery = () => typeof window.SuhbatNative?.saveToGallery === 'function';

export function galleryPrefs() {
  try { return { direct: false, group: false, channel: false, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { direct: false, group: false, channel: false }; }
}
export function setGalleryPrefs(p) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private mode */ } }

const waiting = new Map();
window.__gallerySaved = (url, ok, reason) => { const f = waiting.get(url); if (f) { waiting.delete(url); f(!!ok, reason || ''); } };

/** Resolves with true when the picture or video is in the gallery (folder Suhbat-dosh). */
export function saveToGallery(file, { quiet = false } = {}) {
  if (!canSaveToGallery() || !file?.url) return Promise.resolve(false);
  const url = new URL(file.url, location.origin).href;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { waiting.delete(url); resolve(false); }, 180_000);
    waiting.set(url, (ok, reason) => {
      clearTimeout(timer);
      if (!quiet) toast(ok ? t('gal.saved') : reason === 'permission' ? t('gal.permission') : t('gal.failed'));
      resolve(ok);
    });
    try { window.SuhbatNative.saveToGallery(url, file.name || 'photo', file.mime || ''); } catch { waiting.delete(url); clearTimeout(timer); resolve(false); }
  });
}

function seen(id) {
  try {
    const list = JSON.parse(localStorage.getItem(DONE) || '[]');
    if (list.includes(id)) return true;
    list.push(id);
    localStorage.setItem(DONE, JSON.stringify(list.slice(-500)));
  } catch { /* ignore */ }
  return false;
}

/** A new message arrived: a photo or a video from a chat that is switched on goes to the gallery. */
export function autoSaveIncoming(m, c) {
  if (!canSaveToGallery() || !m?.file || m.sender_id === S.me?.id || m.once || c?.secret || c?.saved) return;
  if (m.kind !== 'image' && m.kind !== 'video') return;
  if (!galleryPrefs()[c.type]) return;
  if (seen(m.file.id)) return;
  saveToGallery(m.file, { quiet: true });
}

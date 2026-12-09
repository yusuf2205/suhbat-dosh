// Chats open at once: the latest messages of the chats at the top are kept on the device ahead of time, and a chat that is being tapped
// is asked for already while the finger is still down.
import { EVENTS, LIMITS } from '/shared/contracts.js';
import { S, on } from './state.js';
import { api } from './net.js';
import { snapSet } from './snap.js';
import { autoPhotosOn } from './downloads.js';

const COUNT = 30;            // chats from the top of the list
const AGAIN = 60_000;        // a chat that keeps receiving messages is fetched ahead at most once a minute
const FRESH = 4_000;         // how long an answer asked for on touch may be used
const kept = new Map();      // "user:chat" -> { last: the time of the last message that was kept, at }
const asked = new Map();     // chat -> { at, answer }

const THUMB_CHATS = 8;       // the pictures of the chats at the very top are fetched ahead as well, so that they are there when the chat opens
const THUMBS_EACH = 12;      // the newest pictures of such a chat
const thumbsAsked = new Set();

/** The small pictures of the newest messages go into the browser's own cache (they are kept for a year there), quietly and only where "Auto-download" allows photos. */
function warmThumbs(messages) {
  if (!autoPhotosOn() || !Array.isArray(messages)) return;
  let n = 0;
  for (let i = messages.length - 1; i >= 0 && n < THUMBS_EACH; i--) {
    const url = messages[i]?.file?.thumb;
    if (!url || thumbsAsked.has(url)) continue;
    if (thumbsAsked.size > 600) thumbsAsked.clear();
    thumbsAsked.add(url);
    n += 1;
    fetch(url, { credentials: 'same-origin', priority: 'low' }).then((r) => r.blob()).catch(() => {});
  }
}

const address = (id) => `/api/chats/${id}/messages?limit=${LIMITS.PAGE_SIZE}`;
const plain = (c) => !!c && !c.secret && !c.forum;   // secret chats are never kept this way; a group with topics loads one topic

export function prefetchLatest(id) {
  if (!S.me || S.active === id || !plain(S.chats.get(id))) return;
  const have = asked.get(id);
  if (have && Date.now() - have.at < FRESH) return;
  const answer = api('GET', address(id));
  answer.catch(() => { /* opening the chat asks again */ });
  asked.set(id, { at: Date.now(), answer });
}

/** The answer asked for on touch, once; null when there is none that is still fresh. */
export async function takePrefetched(id) {
  const have = asked.get(id);
  asked.delete(id);
  if (!have || Date.now() - have.at > FRESH) return null;
  try { return await have.answer; } catch { return null; }
}

// whatever happened in a chat meanwhile makes the answer old
on('ws', (ev) => {
  const chat = ev?.chat_id ?? ev?.message?.chat_id;
  if (chat !== undefined && ev.type !== EVENTS.TYPING) asked.delete(chat);
});

let running = false;
let timer = 0;

async function warm() {
  const net = navigator.connection;
  if (running || !S.me || document.visibilityState !== 'visible' || !navigator.onLine || net?.saveData || /2g/.test(net?.effectiveType || '')) return;
  running = true;
  const me = S.me.id;
  try {
    const top = [...S.chats.values()].filter((c) => plain(c) && !c.archived)
      .sort((a, b) => (b.pinned_at ? 1 : 0) - (a.pinned_at ? 1 : 0) || (b.last_message_at || 0) - (a.last_message_at || 0))
      .slice(0, COUNT);
    let rank = 0;
    for (const c of top) {
      const key = `${me}:${c.id}`;
      const have = kept.get(key);
      if (have && (have.last === c.last_message_at || Date.now() - have.at < AGAIN)) continue;
      const r = await api('GET', address(c.id));
      if (S.me?.id !== me) return;          // signed out meanwhile: nothing is written
      await snapSet(`m:${me}:${c.id}`, r.messages);
      if (rank++ < THUMB_CHATS) warmThumbs(r.messages);
      kept.set(key, { last: c.last_message_at, at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 120));   // quietly, one after the other
      if (document.visibilityState !== 'visible') return;
    }
  } catch { /* offline or busy: next time */ } finally {
    running = false;
  }
}

on('chats', () => { clearTimeout(timer); timer = setTimeout(warm, 2500); });

document.addEventListener('pointerdown', (e) => {
  const row = e.target?.closest?.('.ci[data-chat-id]');
  if (row) prefetchLatest(Number(row.dataset.chatId));
}, { passive: true, capture: true });

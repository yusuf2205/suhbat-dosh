// "Copy the text" from a picture: a receipt, a card number, an address, a screenshot. The picture is read on THIS device (Tesseract in a worker,
// everything is served by our own server: nothing goes to anybody else); only the resulting text is kept on the server, so the next tap is
// instant and the search finds the message by it.
import { h } from './dom.js';
import { t, errText } from './i18n.js';
import { S } from './state.js';
import { api } from './net.js';
import { isSecret } from './secret.js';
import { modal, toast } from './ui.js';

const BASE = '/js/vendor/ocr';
const LANGS = ['rus', 'eng', 'uzb'];   // Russian, English, Uzbek (Latin); Uzbek Cyrillic is read well enough with the Russian model
let workerPromise = null;
let progress = () => {};

/** One worker for the whole session: the language files are loaded once. */
function getWorker() {
  workerPromise ||= (async () => {
    const T = await import(`${BASE}/tesseract.esm.min.js`);
    const lib = T.default?.createWorker ? T.default : T;
    return lib.createWorker(LANGS, 1, {
      workerPath: `${BASE}/worker.min.js`, corePath: `${BASE}/core`, langPath: `${BASE}/lang`, gzip: false, workerBlobURL: false, cacheMethod: 'none',
      logger: (m) => { if (typeof m.progress === 'number') progress(m.status, m.progress); },
    });
  })().catch((e) => { workerPromise = null; throw e; });
  return workerPromise;
}

/** What the reader takes: a picture element becomes a canvas (a blob: address cannot be fetched under our security rules), an address becomes a blob. */
async function readable(source) {
  if (typeof source === 'string') return (await fetch(source)).blob();
  if (source instanceof HTMLImageElement) {
    const k = Math.min(1, 4000 / Math.max(source.naturalWidth, source.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(source.naturalWidth * k));
    cv.height = Math.max(1, Math.round(source.naturalHeight * k));
    cv.getContext('2d').drawImage(source, 0, 0, cv.width, cv.height);
    return cv;
  }
  return source;
}

/** The text of a picture (an <img>, a canvas, a blob or a URL): { text, confidence }. */
export async function readText(source, onProgress) {
  progress = onProgress || (() => {});
  const w = await getWorker();
  const r = await w.recognize(await readable(source));
  return { text: String(r.data?.text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), confidence: r.data?.confidence ?? 0 };
}

const copy = async (text, btn) => {
  try { await navigator.clipboard.writeText(text); toast(t('ocr.copied')); } catch { btn?.closest('.ocr-body')?.querySelector('textarea')?.select(); toast(t('ocr.select_copy')); }
};

/**
 * The window of the result. file: the message file ({id, url, name}); chatId: where it is, to know whether the chat is a secret one
 * (then nothing is kept on the server).
 */
export async function openOcr(file, chatId, source) {
  const secret = isSecret(S.chats.get(chatId));
  const note = h('p', { class: 'muted' }, t('ocr.reading'));
  const area = h('textarea', { class: 'input', rows: 8, readOnly: false, 'aria-label': t('ocr.title'), hidden: true });
  const copyBtn = h('button', { class: 'btn', type: 'button', hidden: true, onclick: (e) => copy(area.value, e.currentTarget) }, t('ocr.copy'));
  const body = h('div', { class: 'ocr-body' }, note, area, copyBtn);
  const win = modal({ title: t('ocr.title'), body: [body] });
  const show = (text) => {
    area.value = text;
    area.hidden = false;
    copyBtn.hidden = !text;
    note.textContent = text ? (secret ? t('ocr.secret_hint') : t('ocr.done_hint')) : t('ocr.nothing');
    note.classList.add('muted');
  };
  try {
    if (!secret) {
      const cached = await api('GET', `/api/files/${file.id}/ocr`).catch(() => null);
      if (cached?.ocr?.text) { show(cached.ocr.text); return win; }
    }
    const r = await readText(source || file.url, (status, p) => { note.textContent = `${t('ocr.reading')} ${Math.round(p * 100)}%`; void status; });
    show(r.text);
    if (r.text && !secret) api('PUT', `/api/files/${file.id}/ocr`, { text: r.text, lang: LANGS.join('+') }).catch(() => {});
  } catch (e) {
    note.textContent = e?.code ? errText(e.code) : t('ocr.failed');
  }
  return win;
}

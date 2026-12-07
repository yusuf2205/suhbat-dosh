// Corrections of the built-in translation and speech-to-text, the person's choice to share them, and the administrators' glossary.
import { h } from './dom.js';
import { t, errText } from './i18n.js';
import { api } from './net.js';
import { modal, toast } from './ui.js';

/** A small window to write the right text. onSave(text) gets the result once the server has it. */
export function fixDialog({ title, original = '', text, onSave }) {
  const box = h('textarea', { class: 'input', rows: 4, maxLength: 4000, 'aria-label': title }, text);
  const save = h('button', { class: 'btn', type: 'button', style: { width: '100%', marginTop: '10px' } }, t('aifix.save'));
  const m = modal({ title, body: [original ? h('p', { class: 'muted small aifix-orig' }, original) : null, box, h('p', { class: 'muted small' }, t('aifix.note')), save].filter(Boolean) });
  save.addEventListener('click', async () => {
    const v = box.value.trim();
    if (!v || v === text) { m.close(); return; }
    save.disabled = true;
    try { await onSave(v); m.close(); toast(t('aifix.thanks')); } catch (e) { toast(errText(e.code)); save.disabled = false; }
  });
  box.focus();
  return m;
}

export const sendCorrection = (body) => api('POST', '/api/ai/correct', body);

/** The administrators' window: the glossary and the most frequent word fixes. */
export function openAiLab() {
  let kind = 'translate';
  const m = modal({ title: t('ailab.title'), body: [] });
  const draw = async () => {
    const [g, s] = await Promise.all([api('GET', '/api/ai/admin/glossary'), api('GET', `/api/ai/admin/suggest?kind=${kind}`)]).catch((e) => { toast(errText(e.code)); return [null, null]; });
    if (!g) return;
    const add = async (from, to, lang = '') => { try { await api('POST', '/api/ai/admin/glossary', { kind, lang, from, to }); draw(); } catch (e) { toast(errText(e.code)); } };
    const from = h('input', { class: 'input', placeholder: t('ailab.from'), maxLength: 80 });
    const to = h('input', { class: 'input', placeholder: t('ailab.to'), maxLength: 80 });
    m.setBody(
      h('div', { class: 'poll-tabs' }, ['translate', 'transcribe'].map((k) => h('button', { class: `chip${kind === k ? ' on' : ''}`, type: 'button', 'aria-pressed': String(kind === k), onclick: () => { kind = k; draw(); } }, t(`ailab.${k}`)))),
      h('h4', null, t('ailab.glossary')),
      h('div', { class: 'row', style: { gap: '6px' } }, from, to, h('button', { class: 'btn', type: 'button', onclick: () => from.value.trim() && to.value.trim() && add(from.value.trim(), to.value.trim()) }, '+')),
      h('div', { class: 'ailab-list' }, g.items.filter((x) => x.kind === kind).map((x) => h('div', { class: 'ailab-row' }, h('span', null, `${x.term_from} → ${x.term_to}`, x.lang ? h('small', { class: 'muted' }, ` · ${x.lang}`) : null),
        h('button', { class: 'btn link', type: 'button', onclick: async () => { await api('DELETE', `/api/ai/admin/glossary/${x.id}`).catch(() => {}); draw(); } }, '✕'))),
      g.items.some((x) => x.kind === kind) ? null : h('p', { class: 'muted' }, t('ailab.empty'))),
      h('h4', null, t('ailab.suggest', { n: s.total })),
      h('div', { class: 'ailab-list' }, s.items.length ? s.items.map((x) => h('div', { class: 'ailab-row' }, h('span', null, `${x.from} → ${x.to}`, h('small', { class: 'muted' }, ` · ×${x.n}${x.lang ? ` · ${x.lang}` : ''}`)),
        h('button', { class: 'btn small secondary', type: 'button', onclick: () => add(x.from, x.to, x.lang) }, t('ailab.to_glossary')))) : [h('p', { class: 'muted' }, t('ailab.none'))]),
      h('a', { class: 'btn secondary', style: { width: '100%', marginTop: '10px', textAlign: 'center' }, href: `/api/ai/admin/export.jsonl?kind=${kind}`, download: '' }, t('ailab.export')));
  };
  draw();
  return m;
}

/** The settings page: agree (or not) to keep corrections as training material. */
export async function loadConsent() { try { return (await api('GET', '/api/ai/consent')).on; } catch { return false; } }
export const saveConsent = (on) => api('POST', '/api/ai/consent', { on });

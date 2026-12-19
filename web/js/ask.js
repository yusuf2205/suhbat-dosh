// "Ask": a question in plain words → the passages of the person's own chats that fit it, each one opens the original message.
import { h, clear } from './dom.js';
import { t, errText } from './i18n.js';
import { S, fire } from './state.js';
import { api } from './net.js';
import { fmtDay, fmtTime, modal, spokenPreview } from './ui.js';

export function openAsk() {
  const input = h('input', { class: 'input', type: 'search', maxLength: 300, placeholder: t('ask.placeholder'), 'aria-label': t('ask.placeholder') });
  const out = h('div', { class: 'gs-results' });
  let seq = 0;
  let win;
  const run = async () => {
    const question = input.value.trim();
    if (question.length < 3) return;
    const mine = ++seq;
    clear(out).append(h('p', { class: 'muted' }, t('list.loading')));
    try {
      const r = await api('GET', `/api/ask?q=${encodeURIComponent(question)}`);
      if (mine !== seq) return;
      clear(out);
      if (!r.semantic) out.append(h('p', { class: 'muted' }, t('ask.words_only')));
      if (!r.sources.length) { out.append(h('p', { class: 'muted' }, t('ask.nothing'))); return; }
      out.append(h('p', { class: 'muted' }, `${t('ask.found')}: ${r.sources.length}`));
      r.sources.forEach((x, i) => out.append(h('button', {
        class: 'ci', type: 'button',
        onclick: () => { win.close(); fire('open-chat', x.message.chat_id); setTimeout(() => fire('jump', { chatId: x.message.chat_id, msgId: x.message.id }), 80); },
      }, h('span', { class: 'ci-main' },
        h('span', { class: 'ci-top' },
          h('span', { class: 'ci-title ellipsis' }, `[${i + 1}] ${x.chat_title}${x.sender_name && x.chat_type !== 'direct' ? ` \u00b7 ${x.sender_name}` : ''}`),
          h('span', { class: 'ci-time' }, `${fmtDay(x.message.created_at)} ${fmtTime(x.message.created_at)}`)),
        h('span', { class: 'ci-last' }, spokenPreview(x.message)),
        h('small', { class: 'muted' }, x.via.map((v) => t(`ask.via_${v}`)).join(' + '))))));
    } catch (e) { if (mine === seq) clear(out).append(h('p', { class: 'err' }, errText(e.code))); }
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  win = modal({
    title: t('ask.title'), className: 'gsearch',
    body: [h('p', { class: 'muted' }, t('ask.hint')), h('div', { class: 'row', style: { gap: '8px' } }, input, h('button', { class: 'btn', type: 'button', onclick: run }, t('ask.go'))), out],
  });
  setTimeout(() => input.focus(), 50);
  void S;
}

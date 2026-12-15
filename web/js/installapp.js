// Putting the messenger on the home screen from inside the messenger: Chrome / Edge / Android offer their own install window,
// an iPhone has no such window, so it is shown how (Share → Add to Home Screen).
import { h } from './dom.js';
import { t } from './i18n.js';
import { modal, toast } from './ui.js';

let promptEvent = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); promptEvent = e; });
window.addEventListener('appinstalled', () => { promptEvent = null; });

const standalone = () => !!navigator.standalone || matchMedia('(display-mode: standalone)').matches;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const inShell = () => !!window.SuhbatNative;   // the Android app of its own: nothing to install

/** 'prompt' (the browser can install it now), 'ios' (show how), or null (already installed, or not possible here). */
export function installKind() {
  if (standalone() || inShell()) return null;
  if (promptEvent) return 'prompt';
  if (isIos()) return 'ios';
  return null;
}

export async function installApp() {
  const kind = installKind();
  if (kind === 'prompt') {
    promptEvent.prompt();
    try { const r = await promptEvent.userChoice; if (r.outcome === 'accepted') toast(t('inst.done')); } catch { /* closed */ }
    promptEvent = null;
    return;
  }
  const m = modal({
    title: t('inst.title'),
    body: [h('p', { class: 'muted' }, t('inst.why')),
      h('ol', { class: 'inst-steps' }, h('li', null, t('inst.s1')), h('li', null, t('inst.s2')), h('li', null, t('inst.s3'))),
      h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, t('inst.ok'))],
  });
}

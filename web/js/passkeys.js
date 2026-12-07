// Passkeys on this device: sign in with the fingerprint, face or screen lock instead of typing the login and password.
import { api } from './net.js';
import { h } from './dom.js';
import { t } from './i18n.js';
import { errText } from './i18n.js';

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const unb64u = (s) => { const p = s.replaceAll('-', '+').replaceAll('_', '/'); return Uint8Array.from(atob(p + '='.repeat((4 - p.length % 4) % 4)), (c) => c.charCodeAt(0)); };

export const passkeysSupported = () => !!(window.PublicKeyCredential && navigator.credentials?.create && window.isSecureContext);

/** Sign in: the device shows the keys it has for this site and checks who the person is. Resolves with the user. */
export async function loginWithPasskey() {
  const o = await api('POST', '/api/auth/passkey/options', {});
  const cred = await navigator.credentials.get({
    publicKey: { challenge: unb64u(o.challenge), rpId: o.rpId, userVerification: 'required', timeout: o.timeout },
  });
  const r = cred.response;
  return api('POST', '/api/auth/passkey/verify', {
    id: cred.id,
    response: { clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature) },
  });
}

/** Adds a key for this device to the signed-in account. */
export async function addPasskey(name) {
  const o = await api('POST', '/api/passkeys/options', {});
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: unb64u(o.challenge), rp: o.rp,
      user: { id: unb64u(o.user.id), name: o.user.name, displayName: o.user.displayName },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: unb64u(id) })),
      attestation: 'none', timeout: o.timeout,
    },
  });
  return api('POST', '/api/passkeys/verify', {
    name,
    response: { clientDataJSON: b64u(cred.response.clientDataJSON), attestationObject: b64u(cred.response.attestationObject) },
  });
}

export const listPasskeys = () => api('GET', '/api/passkeys');
export const removePasskey = (id) => api('DELETE', `/api/passkeys/${id}`);

/** The button under the sign-in form. */
export function passkeyButton(onLoggedIn, errBox) {
  if (!passkeysSupported()) return null;
  const btn = h('button', { class: 'btn secondary', type: 'button', style: { width: '100%', marginTop: '10px' } }, `🔑 ${t('pk.signin')}`);
  btn.addEventListener('click', async () => {
    errBox.textContent = '';
    btn.disabled = true;
    try {
      const r = await loginWithPasskey();
      onLoggedIn(r.user);
    } catch (ex) {
      // the person closed the system window: nothing to say
      if (ex?.name !== 'NotAllowedError' && ex?.name !== 'AbortError') errBox.textContent = ex?.code ? errText(ex.code) : t('pk.failed');
      else if (ex?.name === 'NotAllowedError') errBox.textContent = t('pk.none');
      btn.disabled = false;
    }
  });
  return btn;
}

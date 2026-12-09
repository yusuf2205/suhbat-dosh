// The version of every script module of the app, written into its address (/js/chat.js?v=...).
// It is made of the module itself and of everything it imports, so a module whose text and whose imports did not change keeps the same address
// and the same bytes after a release: the browser and the service worker keep what they have, and only the changed files travel through the tunnel.
// (Before, one id for the whole build changed every address at once, and each release meant downloading the whole app again.)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// static and dynamic imports of our own modules: ./x.js, ../x.js, /shared/x.js
export const IMPORT = /((?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"])((?:\.{1,2}\/|\/shared\/)[^'"?]+\.js)(['"])/g;
const sha = (...parts) => { const h = crypto.createHash('sha1'); for (const p of parts) h.update(p); return h.digest('hex').slice(0, 10); };

function walk(dir, prefix, out) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    if (e.isDirectory()) walk(path.join(dir, e.name), `${prefix}/${e.name}`, out);
    else if (e.name.endsWith('.js')) out.push(`${prefix}/${e.name}`);
  }
  return out;
}

export function createModuleVersions({ webDir, sharedDir, buildId }) {
  const fileOf = (url) => (url.startsWith('/shared/') ? path.join(sharedDir, url.slice(8)) : path.join(webDir, url));
  let snap = null;
  let checkedAt = 0;

  /** A cheap signature of the files: when it does not change, the versions are not worked out again. */
  function signature(urls) {
    let s = '';
    for (const u of urls) { try { const st = fs.statSync(fileOf(u)); s += `${u}:${st.mtimeMs}:${st.size};`; } catch { /* gone */ } }
    return s;
  }

  function compute(urls) {
    const text = new Map();
    const deps = new Map();
    const known = new Set(urls);
    for (const u of urls) {
      let s = '';
      try { s = fs.readFileSync(fileOf(u), 'utf8'); } catch { /* gone */ }
      text.set(u, s);
      const out = new Set();
      for (const m of s.matchAll(IMPORT)) {
        const target = new URL(m[2], `http://x${u}`).pathname;
        if (known.has(target) && target !== u) out.add(target);
      }
      deps.set(u, [...out].sort());
    }
    // Tarjan: modules that import each other (a cycle) get one version together; dependencies come out before their importers
    const index = new Map(); const low = new Map(); const onStack = new Set(); const stack = []; let n = 0;
    const comps = [];
    const visit = (v) => {
      index.set(v, n); low.set(v, n); n += 1; stack.push(v); onStack.add(v);
      for (const w of deps.get(v)) {
        if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); } else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      }
      if (low.get(v) === index.get(v)) {
        const comp = [];
        let w;
        do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
        comps.push(comp.sort());
      }
    };
    for (const u of [...urls].sort()) if (!index.has(u)) visit(u);
    const version = new Map();
    for (const comp of comps) {
      const members = new Set(comp);
      const outside = new Set();
      for (const u of comp) for (const d of deps.get(u)) if (!members.has(d)) outside.add(version.get(d));
      // a module that carries the id of the build (the update check) changes with every build, and so do its importers
      const own = comp.map((u) => `${u}\n${text.get(u)}${text.get(u).includes('__BUILD__') ? buildId : ''}`);
      const v = sha(...own, ...[...outside].sort());
      for (const u of comp) version.set(u, v);
    }
    return version;
  }

  function current() {
    const now = Date.now();
    if (snap && now - checkedAt < 1500) return snap;
    checkedAt = now;
    const urls = [...walk(path.join(webDir, 'js'), '/js', []), ...walk(sharedDir, '/shared', [])];
    const sig = signature(urls);
    if (!snap || snap.sig !== sig) snap = { sig, version: compute(urls), urls };
    return snap;
  }

  return {
    /** The version of the module at this address ("/js/chat.js"), or the build id for anything that is not one of ours. */
    versionOf: (url) => current().version.get(url) || buildId,
    /** Every module that the app can load, with its version. */
    all: () => { const c = current(); return c.urls.map((u) => [u, c.version.get(u)]); },
  };
}

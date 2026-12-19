// Uzbek writes in two alphabets, often in one chat: "salom" and "салом" are the same word. translit(text) turns a text written in one alphabet into the other:
// mostly Cyrillic → Latin, mostly Latin → Cyrillic (the modern Uzbek rules: sh ch o' g' ng, q, h, x). Only letters change; digits, signs, links and @names stay.

const C2L = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: "'", ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ў: "o'", қ: 'q', ғ: "g'", ҳ: 'h',
};
const L2C_DI = [['sh', 'ш'], ['ch', 'ч'], ["o'", 'ў'], ["g'", 'ғ'], ['yo', 'ё'], ['yu', 'ю'], ['ya', 'я'], ['ye', 'е'], ['ts', 'ц']];
const L2C = {
  a: 'а', b: 'б', c: 'с', d: 'д', e: 'е', f: 'ф', g: 'г', h: 'ҳ', i: 'и', j: 'ж', k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п', q: 'қ', r: 'р', s: 'с', t: 'т',
  u: 'у', v: 'в', w: 'в', x: 'х', y: 'й', z: 'з',
};
const APOS = /[\u2018\u2019\u00b4\u02bb\u02bc`]/g;

const isCyr = (ch) => /[\u0400-\u04ff]/.test(ch);
const isLat = (ch) => /[a-z]/i.test(ch);
const keepCase = (src, out) => (src !== src.toLowerCase() && src === src.toUpperCase() ? out.toUpperCase() : out);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** Which alphabet the letters of the text are mostly in: 'cyr', 'lat' or '' (no letters). */
export function scriptOf(text) {
  let c = 0; let l = 0;
  for (const ch of String(text ?? '')) { if (isCyr(ch)) c += 1; else if (isLat(ch)) l += 1; }
  return c === 0 && l === 0 ? '' : c >= l ? 'cyr' : 'lat';
}

/** The text of the other alphabet. Links and @names are left as they are. */
export function translit(text) {
  const src = String(text ?? '');
  const to = scriptOf(src.replace(/https?:\/\/\S+|@\w+/g, ' ')) === 'cyr' ? 'lat' : 'cyr';   // links and names do not vote
  return src.split(/(https?:\/\/\S+|@\w+)/g).map((part, i) => (i % 2 ? part : convert(part, to))).join('');
}

function convert(s, to) {
  if (to === 'lat') {
    let out = '';
    for (const ch of s) {
      const low = ch.toLowerCase();
      const m = C2L[low];
      if (m === undefined) { out += ch; continue; }
      if (ch === low) out += m;
      else out += m.length > 1 ? cap(m) : m.toUpperCase();   // "Ш" -> "Sh", "Я" -> "Ya", "А" -> "A"
    }
    return out;
  }
  const t = s.replace(APOS, "'");
  let out = '';
  for (let i = 0; i < t.length;) {
    const two = t.slice(i, i + 2);
    const di = L2C_DI.find(([k]) => k === two.toLowerCase());
    if (di) { out += keepCase(two, two[0] === two[0].toLowerCase() ? di[1] : di[1].toUpperCase()); i += 2; continue; }
    const ch = t[i];
    const low = ch.toLowerCase();
    if (low === "'") { out += 'ъ'; i += 1; continue; }
    const m = L2C[low];
    out += m === undefined ? ch : (ch === low ? m : m.toUpperCase());
    i += 1;
  }
  return out;
}

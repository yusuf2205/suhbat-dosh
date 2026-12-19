// One alphabet for the search: Russian, Uzbek Latin and Uzbek Cyrillic are brought to one simple Cyrillic form, and a word typed with the
// wrong keyboard layout ("Ifhba" instead of "Шариф") is tried as well. The same file is used by the server (the index and the query)
// and by the pages (what to light up in a found text), so both sides always agree.

const LAT = 'qwertyuiop[]asdfghjkl;\'zxcvbnm,.';
const CYR = 'йцукенгшщзхъфывапролджэячсмитьбю';
const LAT_TO_CYR = new Map([...LAT].map((c, i) => [c, CYR[i]]));
const CYR_TO_LAT = new Map([...CYR].map((c, i) => [c, LAT[i]]));

/** The same keys, the other layout: "Ifhba" → "шариф", "ыфдщь" → "salom". Capitals are kept as small ones. */
export function swapLayout(str) {
  let out = '';
  for (const ch of String(str ?? '').toLowerCase()) out += LAT_TO_CYR.get(ch) ?? CYR_TO_LAT.get(ch) ?? ch;
  return out;
}

const APOS = /[\u2018\u2019\u00b4\u02bb\u02bc\u02b9\u0060\u2032]/g;
const DIGRAPHS = [['sh', 'ш'], ['ch', 'ч'], ["o'", 'у'], ["g'", 'г'], ['yo', 'е'], ['yu', 'ю'], ['ya', 'я'], ['ye', 'е'], ['ts', 'ц'], ['zh', 'ж']];
const LETTER = {
  a: 'а', b: 'б', c: 'к', d: 'д', e: 'е', f: 'ф', g: 'г', h: 'х', i: 'и', j: 'ж', k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п', q: 'к', r: 'р',
  s: 'с', t: 'т', u: 'у', v: 'в', w: 'в', x: 'х', y: 'й', z: 'з',
  ё: 'е', э: 'е', ы: 'и', щ: 'ш', ҳ: 'х', қ: 'к', ғ: 'г', ў: 'у', ъ: '', ь: '', ј: 'й',
};

/** The form the index keeps and the query is turned into: small letters, one simple Cyrillic alphabet, words split by single spaces. */
export function normalizeForSearch(str) {
  let s = String(str ?? '').toLowerCase().replace(APOS, "'");
  for (const [lat, cyr] of DIGRAPHS) s = s.split(lat).join(cyr);
  let out = '';
  for (const ch of s) {
    if (ch === "'") continue;   // the sign inside "a'lo", "ma'no" is no letter and no gap
    out += ch in LETTER ? LETTER[ch] : ch;
  }
  return out.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

const quoted = (w) => `"${w.replace(/"/g, '""')}"`;

/** The ways a typed query can be read: as written, and as if the layout were wrong. Each is normalized; the same ones are kept once. */
export function queryVariants(raw) {
  const set = new Set();
  for (const v of [normalizeForSearch(raw), normalizeForSearch(swapLayout(raw))]) if (v) set.add(v);
  return [...set];
}

/**
 * A safe FTS5 query: every word in quotes (so  - : " * ( )  typed by a person cannot break it), the words of one reading joined by AND,
 * the readings joined by OR. The index is a trigram one, so a part of a word is found without a star; words shorter than three letters
 * cannot be in it and are left out here (the caller checks them against the text itself). '' when nothing is left to look for.
 */
export function buildFtsQuery(raw) {
  const parts = [];
  for (const v of queryVariants(raw)) {
    const long = v.split(' ').filter((w) => [...w].length >= 3).slice(0, 8).map(quoted);
    if (long.length) parts.push(`(${long.join(' AND ')})`);
  }
  return parts.join(' OR ');
}

/** Which words of a text to light up for a query: [{start, end}] in the ORIGINAL text, a word is lit when its normal form starts with a query word. */
export function highlightRanges(text, raw) {
  const words = new Set();
  for (const v of queryVariants(raw)) for (const w of v.split(' ')) if (w) words.add(w);
  if (!words.size) return [];
  const out = [];
  const re = /[\p{L}\p{N}'\u2018\u2019\u00b4\u02bb\u02bc`]+/gu;
  const src = String(text ?? '');
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const n = normalizeForSearch(m[0]);
    if (n && [...words].some((w) => n.startsWith(w))) out.push({ start: m.index, end: m.index + m[0].length });
  }
  return out;
}

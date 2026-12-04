// A due time found in plain words (Russian and Uzbek): "завтра до обеда", "в пятницу в 15:00", "через 2 часа", "ertaga kechqurun".
// guessDue(text, now) -> { at: ms, rest: the text without those words } or null when the text names no time.
// It only proposes: the person sees the time in the form and can change it.

/** A whole word (or words): not a piece of a longer one, so "завтрак" is not "завтра" and "среди" is not "среда". */
const W = (src) => new RegExp(String.raw`(?<![а-яёa-zʻ'\d])(?:${src})(?![а-яёa-zʻ'])`, 'i');
const WEEK = [
  ['воскресень[ея]|воскресенье', 0], ['понедельник[ау]?', 1], ['вторник[ау]?', 2], ['сред[ауы]', 3], ['четверг[ау]?', 4], ['пятниц[ауы]', 5], ['суббот[ауы]', 6],
  ['yakshanba(?:gacha|ga)?', 0], ['dushanba(?:gacha|ga)?', 1], ['seshanba(?:gacha|ga)?', 2], ['chorshanba(?:gacha|ga)?', 3], ['payshanba(?:gacha|ga)?', 4], ['juma(?:gacha|ga)?', 5], ['shanba(?:gacha|ga)?', 6],
].map(([src, wd]) => [W(String.raw`(?:(?:в|во|до|к|на)\s+)?(?:${src})(?:\s+kuni)?`), wd]);
const PARTS = [
  [W(String.raw`(?:до|к|перед)\s+обед[ау]?|tushlik(?:ka)?(?:cha)?`), 12],
  [W(String.raw`(?:до|к)\s+(?:конца\s+дня|вечер[ау]?)|вечером|kechqurun(?:gacha)?|kechgacha`), 18],
  [W(String.raw`утром|с\s+утра|ertalab`), 10], [W(String.raw`дн[её]м|kunduzi`), 14],
];
const NUM = { один: 1, одну: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, полчаса: 0.5 };

function atHour(d, hour, min = 0) { const x = new Date(d); x.setHours(hour, min, 0, 0); return x; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }

export function guessDue(text, now = new Date()) {
  let s = ` ${String(text || '').replace(/\s+/g, ' ')} `;
  const cut = (re) => { const m = s.match(re); if (!m) return null; s = s.replace(m[0], ' '); return m; };
  let day = null;          // a Date at midnight, or null
  let hour = null; let min = 0;
  let exact = null;        // "через 2 часа": a moment, not a day

  let m;
  if ((m = cut(/через\s+(\d+|[а-яё]+)?\s*(час(?:а|ов)?|полчаса|минут[уы]?)/i))) {
    const n = m[2].startsWith('полчас') ? 0.5 : Number(m[1]) || NUM[String(m[1] || '').toLowerCase()] || 1;
    exact = new Date(now.getTime() + n * (m[2].startsWith('минут') ? 60_000 : 3600_000));
  } else if ((m = cut(/(\d+)\s*soat(?:dan)?\s*keyin/i))) {
    exact = new Date(now.getTime() + Number(m[1]) * 3600_000);
  }
  if (!exact) {
    if (cut(W('послезавтра|indinga'))) day = addDays(now, 2);
    else if (cut(W('завтра|ertaga'))) day = addDays(now, 1);
    else if (cut(W('сегодня|bugun'))) day = new Date(now);
    else if ((m = cut(/через\s+(\d+|[а-яё]+)?\s*(дн(?:я|ей)|день|недел[юи])/i))) {
      const n = Number(m[1]) || NUM[String(m[1] || '').toLowerCase()] || 1;
      day = addDays(now, m[2].startsWith('недел') ? 7 * n : n);
    } else if (cut(/(?:до|к)\s+конц[ау]\s+недели|hafta\s+oxiri(?:gacha)?/i)) { day = addDays(now, (5 - now.getDay() + 7) % 7 || 7); hour = 18; }
    else {
      for (const [re, wd] of WEEK) if (cut(re)) { day = addDays(now, ((wd - now.getDay() + 7) % 7) || 7); break; }
    }
    if ((m = cut(/(?:в|к|до|soat)\s+(\d{1,2})[:.](\d{2})|(\d{1,2})[:.](\d{2})/i))) {
      hour = Number(m[1] ?? m[3]); min = Number(m[2] ?? m[4]);
    } else if ((m = cut(/(?:в|к|до)\s+(\d{1,2})\s*(?:час(?:а|ов)?)?\s*(утра|дня|вечера)?(?=[\s,.!?])|soat\s+(\d{1,2})/i))) {
      hour = Number(m[1] ?? m[3]);
      if ((m[2] === 'вечера' || m[2] === 'дня') && hour < 12) hour += 12;
      else if (!m[2] && hour >= 1 && hour <= 7) hour += 12;   // "к 5" during the working day means 17:00
    }
    if (hour === null) for (const [re, hr] of PARTS) if (cut(re)) { hour = hr; break; }
  }
  if (hour !== null && (hour > 23 || min > 59)) return null;
  let at = exact;
  if (!at && day) at = atHour(day, hour ?? 10, hour === null ? 0 : min);
  if (!at && hour !== null) { at = atHour(now, hour, min); if (at <= now) at = addDays(at, 1); }
  if (!at) return null;
  if (at <= now) at = new Date(now.getTime() + 3600_000);   // "сегодня утром" said in the evening: an hour from now
  let rest = s.replace(/\s+/g, ' ').replace(/\s+([,.!?])/g, '$1').trim().replace(/^[,.;:!?-]+\s*/, '').replace(/[.!]+$/, '').trim();
  rest = rest.charAt(0).toUpperCase() + rest.slice(1);
  return { at: at.getTime(), rest };
}

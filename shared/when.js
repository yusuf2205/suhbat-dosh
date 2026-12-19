// "Friday at 18:00", "завтра в 9 утра", "ertaga soat 15:30": finds the time a message talks about, so it can become an event in one tap.
// Pure and small on purpose: it understands the usual ways of saying it in Russian, Uzbek (Latin) and English, and says null when it is not sure.

// word starts (the ending may vary: пятницу, пятницы)
const WD = [
  ['воскресен', 'yakshanba', 'sunday'],
  ['понедельник', 'dushanba', 'monday'],
  ['вторник', 'seshanba', 'tuesday'],
  ['сред', 'chorshanba', 'wednesday'],
  ['четверг', 'payshanba', 'thursday'],
  ['пятниц', 'juma', 'friday'],
  ['суббот', 'shanba', 'saturday'],
];
const MONTHS = [
  ['январ', 'yanvar', 'january'], ['феврал', 'fevral', 'february'], ['март', 'mart', 'march'],
  ['апрел', 'aprel', 'april'], ['мая', 'may', 'may'], ['июн', 'iyun', 'june'],
  ['июл', 'iyul', 'july'], ['август', 'avgust', 'august'], ['сентябр', 'sentyabr', 'september'],
  ['октябр', 'oktyabr', 'october'], ['ноябр', 'noyabr', 'november'], ['декабр', 'dekabr', 'december'],
];

// \b does not know Cyrillic: a "word" here is a run of letters and digits
const L = '(?<![\\p{L}\\d])';
const R = '(?![\\p{L}\\d])';
const word = (alt) => new RegExp(`${L}(?:${alt})${R}`, 'u');
const stem = (alt) => new RegExp(`${L}(?:${alt})\\p{L}*`, 'u');

const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

/** The time of day written in the text: 18:00, 18.30, "в 6 вечера", "9 утра", "6pm", "soat 15". */
function timeOf(s) {
  // 18:00 always; 18.30 only when a word like "в" stands in front (else 1.03 would be a time, and not a date)
  let m = s.match(/(?<![\d.:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])(?:\s*(am|pm|дня|вечера|утра|ночи))?/)
    || s.match(new RegExp(`${L}(?:в|soat|at)\\s+([01]?\\d|2[0-3])\\.([0-5]\\d)(?![\\d:.])(?:\\s*(am|pm|дня|вечера|утра|ночи))?`, 'u'));
  if (m) {
    let h = Number(m[1]);
    const mer = m[3] || '';
    if ((mer === 'pm' || mer === 'вечера' || mer === 'дня') && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    return { h, min: Number(m[2]) };
  }
  m = s.match(new RegExp(`${L}(1[0-2]|0?[1-9])\\s*(am|pm|утра|вечера|дня|ночи)${R}`, 'u'));
  if (m) {
    let h = Number(m[1]);
    const mer = m[2];
    if ((mer === 'pm' || mer === 'вечера' || mer === 'дня') && h < 12) h += 12;
    if ((mer === 'am' || mer === 'утра' || mer === 'ночи') && h === 12) h = 0;
    return { h, min: 0 };
  }
  m = s.match(new RegExp(`${L}(?:в|soat|at)\\s+(2[0-3]|[01]?\\d)(?![\\d:.,%]|\\s*(?:числа|мин|час|раз|руб|сум|тыс))`, 'u'));
  if (m) return { h: Number(m[1]), min: 0 };
  return null;
}

/** The first time found in `text`, as { start: Date, hasTime } or null. `base` is "now" (a Date). */
export function findWhen(text, base = new Date()) {
  const s = String(text || '').toLowerCase().replace(/ё/g, 'е');
  if (s.length < 3 || s.length > 600) return null;
  if (word('вчера|kecha|yesterday').test(s)) return null;
  const today = startOfDay(base);
  const tm = timeOf(s);
  let day = null;
  let m;
  if (word('послезавтра|indinga').test(s) || /day after tomorrow/.test(s)) day = addDays(today, 2);
  else if (word('завтра|ertaga|tomorrow').test(s)) day = addDays(today, 1);
  else if (word('сегодня|bugun|today|tonight').test(s)) day = today;
  else if ((m = s.match(new RegExp(`${L}(?:через|in)\\s+(\\d{1,3}|час|полчаса|неделю)\\s*(мин\\p{L}*|час\\p{L}*|дн\\p{L}*|день|недел\\p{L}*|hours?|minutes?|days?|weeks?)?${R}`, 'u'))) && (m[2] || /^(час|полчаса|неделю)$/.test(m[1]))) {
    const n = /^\d/.test(m[1]) ? Number(m[1]) : (m[1] === 'полчаса' ? 0.5 : 1);
    const u = m[2] || (m[1] === 'неделю' ? 'недел' : 'час');
    const ms = /^(мин|min)/.test(u) ? 60_000 : /^(час|hour)/.test(u) ? 3_600_000 : /^(дн|ден|day)/.test(u) ? 86_400_000 : 7 * 86_400_000;
    const t = new Date(base.getTime() + n * ms);
    if (ms >= 86_400_000) t.setHours(tm ? tm.h : 9, tm ? tm.min : 0, 0, 0);
    return { start: t, hasTime: true };
  } else {
    const wd = WD.findIndex((names) => stem(names.join('|')).test(s));
    if (wd >= 0) {
      let d = addDays(today, (wd - today.getDay() + 7) % 7);
      // the same weekday: today if the time is still ahead, otherwise next week
      if (+d === +today && !(tm && new Date(today).setHours(tm.h, tm.min) > base.getTime())) d = addDays(d, 7);
      day = d;
    }
    // 25.12.2026 is a date by itself; 25.12 only with a time or a word before it ("на", "до"): "версия 2.5" is not a day
    if (!day && (m = s.match(/(?<![\d.])(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|1[0-2])(?:\.(\d{4}|\d{2}))?(?![\d:.])/)) && (m[3] || tm || new RegExp(`${L}(?:на|до|к|с|числа|on|by|until)\\s+${m[0].replace(/\./g, '\\.')}`, 'u').test(s))) {
      const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : today.getFullYear();
      let d = new Date(y, Number(m[2]) - 1, Number(m[1]));
      if (!m[3] && d < today) d = new Date(y + 1, Number(m[2]) - 1, Number(m[1]));
      day = d;
    }
    if (!day && (m = s.match(/(?<![\d.])(0?[1-9]|[12]\d|3[01])\s+(\p{L}{3,})/u))) {
      const mi = MONTHS.findIndex((names) => names.some((n) => m[2].startsWith(n)));
      if (mi >= 0) {
        let d = new Date(today.getFullYear(), mi, Number(m[1]));
        if (d < today) d = new Date(today.getFullYear() + 1, mi, Number(m[1]));
        day = d;
      }
    }
  }
  if (!day && !tm) return null;
  if (!day) {
    // only a time: today if it is still ahead, otherwise tomorrow
    let d = new Date(today);
    d.setHours(tm.h, tm.min);
    if (d <= base) d = addDays(d, 1);
    return { start: d, hasTime: true };
  }
  const start = new Date(day);
  start.setHours(tm ? tm.h : 9, tm ? tm.min : 0, 0, 0);
  if (start.getTime() < base.getTime() - 60_000) return null;
  return { start, hasTime: !!tm };
}

// A due time found in plain words, for "Голос → задача" and tasks made from messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guessDue } from '../shared/duetext.js';

const now = new Date(2026, 11, 3, 16, 20);   // Thursday, 16:20
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();

test('days, times and parts of the day; the rest is the task', () => {
  const cases = [
    ['Завтра до обеда отправить Камоле договор поставки.', at(4, 12), 'Отправить Камоле договор поставки'],
    ['в пятницу в 15:00 созвон с Ахмадом', at(4, 15), 'Созвон с Ахмадом'],
    ['в среду встреча', at(9, 10), 'Встреча'],
    ['к 5 прислать фото', at(3, 17), 'Прислать фото'],
    ['до конца недели сдать акт', at(4, 18), 'Сдать акт'],
    ['через неделю оплатить', at(10, 10), 'Оплатить'],
    ['послезавтра вечером забрать ключи', at(5, 18), 'Забрать ключи'],
    ['ertaga kechqurun hisobotni yuborish', at(4, 18), 'Hisobotni yuborish'],
    ['juma kuni uchrashuv', at(4, 10), 'Uchrashuv'],
  ];
  for (const [text, when, rest] of cases) {
    const r = guessDue(text, now);
    assert.ok(r, text);
    assert.equal(r.at, when, text);
    assert.equal(r.rest, rest, text);
  }
  assert.equal(guessDue('через 2 часа перезвонить', now).at, now.getTime() + 2 * 3600_000);
});

test('no time named, or a word that only looks like one', () => {
  for (const text of ['Купить цемент', 'после завтрака позвонить', 'среди нас нет сметчика', '']) assert.equal(guessDue(text, now), null, text);
  assert.ok(guessDue('сегодня утром проверить', now).at > now.getTime(), 'a time already past today moves ahead');
});

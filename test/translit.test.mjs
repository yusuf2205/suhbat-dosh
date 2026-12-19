import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translit, scriptOf } from '../shared/translit.js';

test('Uzbek Latin and Cyrillic convert both ways', () => {
  assert.equal(translit('Salom dunyo, qalaysiz?'), 'Салом дунё, қалайсиз?');
  assert.equal(translit('Салом дунё, қалайсиз?'), 'Salom dunyo, qalaysiz?');
  assert.equal(translit("Shahar, chiroyli, o'zbek, g'alaba"), 'Шаҳар, чиройли, ўзбек, ғалаба');
  assert.equal(translit('Ўзбекистон Ғалаба Шаҳар'), "O'zbekiston G'alaba Shahar");
  assert.equal(translit('Yaxshi'), 'Яхши');
});
test('links, names and numbers stay as they are', () => {
  assert.equal(translit('Привет https://x.uz/Ab @user 123'), 'Privet https://x.uz/Ab @user 123');
  assert.equal(translit('Gap https://x.uz @ali 7'), 'Гап https://x.uz @ali 7');
  assert.equal(scriptOf('12345 !'), '');
  assert.equal(translit('12345'), '12345');
});

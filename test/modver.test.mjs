// The address of a script carries the version of that script and of what it imports: a release that did not touch a module leaves its address, and its bytes, as they were.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModuleVersions } from '../server/src/modver.js';

function site(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modver-'));
  const web = path.join(root, 'web'); const shared = path.join(root, 'shared');
  fs.mkdirSync(path.join(web, 'js'), { recursive: true }); fs.mkdirSync(shared, { recursive: true });
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  return { web, shared, put, mods: (build = 'b1') => createModuleVersions({ webDir: web, sharedDir: shared, buildId: build }) };
}
const base = {
  'web/js/main.js': "import { a } from './a.js'; import('./b.js'); export const m = a;",
  'web/js/a.js': "import { c } from '/shared/c.js'; export const a = c;",
  'web/js/b.js': "export const b = 1;",
  'shared/c.js': "export const c = 1;",
};

test('a change in one module changes it and the modules that import it, and nothing else', () => {
  const s = site(base);
  const before = s.mods().all();
  const v = Object.fromEntries(before);
  s.put('shared/c.js', 'export const c = 2;');
  const now = Object.fromEntries(s.mods().all());
  assert.notEqual(now['/shared/c.js'], v['/shared/c.js']);
  assert.notEqual(now['/js/a.js'], v['/js/a.js'], 'the importer follows');
  assert.notEqual(now['/js/main.js'], v['/js/main.js'], 'and the importer of the importer');
  assert.equal(now['/js/b.js'], v['/js/b.js'], 'an unrelated module keeps its address');
});

test('the build id does not change a module that does not carry it, and does change one that does', () => {
  const s = site({ ...base, 'web/js/upd.js': "export const R = '__BUILD__';", 'web/js/main.js': "import './a.js'; import './upd.js'; import('./b.js');" });
  const one = Object.fromEntries(s.mods('b1').all());
  const two = Object.fromEntries(s.mods('b2').all());
  assert.equal(one['/js/b.js'], two['/js/b.js']);
  assert.equal(one['/shared/c.js'], two['/shared/c.js']);
  assert.notEqual(one['/js/upd.js'], two['/js/upd.js']);
  assert.notEqual(one['/js/main.js'], two['/js/main.js']);
});

test('modules that import each other share one version, and a cycle does not break anything', () => {
  const s = site({ 'web/js/x.js': "import './y.js'; export const x = 1;", 'web/js/y.js': "import './x.js'; export const y = 1;", 'web/js/z.js': "export const z = 1;" });
  const v = Object.fromEntries(s.mods().all());
  assert.equal(v['/js/x.js'], v['/js/y.js']);
  assert.notEqual(v['/js/x.js'], v['/js/z.js']);
  s.put('web/js/y.js', "import './x.js'; export const y = 2;");
  const w = Object.fromEntries(s.mods().all());
  assert.notEqual(w['/js/x.js'], v['/js/x.js']);
  assert.equal(w['/js/z.js'], v['/js/z.js']);
});

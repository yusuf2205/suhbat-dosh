// Makes the smaller copy of web/ that goes to production: scripts and styles are minified file by file
// (the module layout stays as it is, so the server can still version the imports and preload them).
// Usage: node scripts/build-web.mjs [outDir=.build/web]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'web');
const out = path.resolve(root, process.argv[2] || '.build/web');
const SKIP = [/^sw\.js$/, /^js[\\/]vendor[\\/]/, /\.min\./];

fs.rmSync(out, { recursive: true, force: true });
let before = 0; let after = 0; let n = 0;
function walk(dir, rel = '') {
  fs.mkdirSync(path.join(out, rel), { recursive: true });
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) { walk(dir, r); continue; }
    const from = path.join(dir, r); const to = path.join(out, r);
    const ext = path.extname(e.name);
    if ((ext === '.js' || ext === '.css') && !SKIP.some((re) => re.test(r))) {
      const code = fs.readFileSync(from, 'utf8');
      const res = await_(transform(code, { loader: ext === '.js' ? 'js' : 'css', minify: true, target: 'es2022', legalComments: 'none' }));
      jobs.push(res.then((x) => { before += code.length; after += x.code.length; n++; fs.writeFileSync(to, x.code); }));
    } else fs.copyFileSync(from, to);
  }
}
const jobs = [];
const await_ = (p) => p;
walk(src);
await Promise.all(jobs);
console.log(`minified ${n} files: ${Math.round(before / 1024)} KB -> ${Math.round(after / 1024)} KB (${Math.round((1 - after / before) * 100)}% less) -> ${path.relative(root, out)}`);

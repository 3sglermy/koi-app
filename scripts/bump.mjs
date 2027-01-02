#!/usr/bin/env node
/*
 * bump.mjs: move the reader to a new build in one command, and keep the LermyMed page's
 * stamp in step with it.
 *
 *   node scripts/bump.mjs --build 2027-01-02T0345 [--cards 11755] [--page /path/to/page-project]
 *
 * It writes version.json, every ?v= stamp in index.html, a fresh shell cache name in sw.js,
 * and, when --page is given, the page project's src/data/build.json. The page gen stays with
 * whoever publishes the page; everything else here moves together.
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };
const build = flag('build');
if (!build || !/^\d{4}-\d{2}-\d{2}T\d{4}$/.test(build)) {
  console.error('bump: --build YYYY-MM-DDTHHMM is required, for example --build 2027-01-02T0345');
  process.exit(1);
}
const cards = flag('cards');
const page = flag('page');
const root = path.resolve(new URL('..', import.meta.url).pathname);
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const write = (f, s) => fs.writeFileSync(path.join(root, f), s);
const done = [];

write('version.json', JSON.stringify({ build }) + '\n');
done.push('version.json: ' + build);

const html = read('index.html');
const stamped = html.replace(/\?v=[0-9A-Za-z:.-]+/g, '?v=' + build);
if (stamped === html) console.error('bump: index.html carried no ?v= stamp to move');
else { write('index.html', stamped); done.push('index.html: ?v=' + build); }

const sw = read('sw.js');
const m = sw.match(/koi-shell-v(\d+)/);
if (!m) { console.error('bump: sw.js has no koi-shell-vN cache name'); process.exit(1); }
const next = 'koi-shell-v' + (Number(m[1]) + 1);
write('sw.js', sw.replace(/koi-shell-v\d+/g, next));
done.push('sw.js: ' + m[0] + ' -> ' + next);

if (page) {
  const file = path.join(page, 'src/data/build.json');
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  const after = { ...before, build, ...(cards ? { cards: Number(cards) } : {}) };
  fs.writeFileSync(file, JSON.stringify(after, null, 2) + '\n');
  done.push('page: ' + file + ' build ' + after.build + ', cards ' + after.cards + ', page gen ' + after.page);
}

console.log(done.join('\n'));

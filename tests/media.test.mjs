import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Case ids (m1, m2, ...) lead every title so the suite prints them first.
// docs/media holds the pictures of the README and the Pages landing, written by tools/capture-media.mjs from the committed self-map and
// from the committed map of the example app (tests/fixtures/repos/bookshop).
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MEDIA = join(ROOT, 'docs', 'media');
const { SHOTS, MAX_BYTES, MAX_CARD_BYTES, BOOKSHOP_VIEWER, captureAll, reportLine, richestView, WHOLE_TABS } = await import('../tools/capture-media.mjs');
const { findChromium } = await import('../scripts/export.mjs');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// size and chunk layout of a PNG, or throws: the signature, an IHDR first, an IDAT and an IEND last, every chunk in bounds
function readPng(buf, name) {
  assert.ok(buf.length > 33 && buf.subarray(0, 8).equals(SIGNATURE), `${name} does not start with the PNG signature`);
  let off = 8, width = 0, height = 0, idat = 0, last = '';
  const types = [];
  while (off < buf.length) {
    assert.ok(off + 12 <= buf.length, `${name}: a chunk header runs past the end of the file`);
    const len = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8);
    assert.ok(off + 12 + len <= buf.length, `${name}: the ${type} chunk runs past the end of the file`);
    if (type === 'IHDR') { width = buf.readUInt32BE(off + 8); height = buf.readUInt32BE(off + 12); }
    if (type === 'IDAT') idat++;
    types.push(type); last = type;
    off += 12 + len;
  }
  assert.equal(types[0], 'IHDR', `${name}: the first chunk is not IHDR`);
  assert.ok(idat > 0, `${name} has no image data`);
  assert.equal(last, 'IEND', `${name} does not end with IEND`);
  assert.equal(off, buf.length, `${name}: bytes follow the last chunk`);
  return { width, height };
}

test('m1 tools/capture-media.mjs lists the shots (graph light and dark, ER, sequence playing on the graph, data, lineage, Explorer) with the deep link and size of each, and every committed file under docs/media is one of them or is the social card with its SVG source', () => {
  assert.deepEqual(SHOTS.map((s) => s.file), ['graph-light.png', 'graph-dark.png', 'er.png', 'sequence.png', 'data.png', 'lineage.png', 'explorer.png']);
  assert.ok(!SHOTS.some((s) => /social-card/.test(s.file) || s.prepare === 'card'), 'a recapture would overwrite the owner\'s social card design');
  const DEEP_LINK = /^#(architecture|er|crud|sequences|deployment|trust|file=\S+)$/;
  for (const s of SHOTS) {
    assert.match(s.hash, DEEP_LINK, `${s.file}: the viewer deep link is not one the viewer reads`);
    assert.ok(Number.isInteger(s.width) && Number.isInteger(s.height) && s.width > 0 && s.height > 0, `${s.file}: no size`);
  }
  const by = Object.fromEntries(SHOTS.map((s) => [s.file, s]));
  assert.equal(by['graph-light.png'].media[0].value, 'light');
  assert.equal(by['graph-dark.png'].media[0].value, 'dark', 'the dark shot emulates prefers-color-scheme: dark');
  assert.equal(by['graph-light.png'].hash, by['graph-dark.png'].hash, 'light and dark are the same page');
  assert.equal(by['er.png'].hash, '#er');
  assert.equal(by['sequence.png'].prepare, 'play', 'the sequence shot is the player running on the graph');
  assert.equal(by['data.png'].prepare, 'data', 'the data shot is the CRUD tab when the map has access rows, a data store otherwise (BUG-157-n05)');
  assert.equal(by['lineage.png'].prepare, 'lineage');
  assert.equal(by['graph-light.png'].prepare, 'overview', 'the graph shots are the richest overview view');
  for (const f of ['er.png', 'data.png', 'lineage.png']) assert.equal(by[f].map, 'bookshop', `${f} is taken from the map of the example app`);
  assert.match(by['explorer.png'].hash, /^#file=/, 'the Explorer shot opens a file row by its deep link');
  assert.equal(new Set(SHOTS.map((s) => s.file)).size, SHOTS.length, 'a file is named twice');

  const committed = readdirSync(MEDIA).sort();
  assert.deepEqual(committed, [...SHOTS.map((s) => s.file), 'social-card.png', 'social-card.svg'].sort(), 'docs/media holds exactly the files the shot list names and the social card with its source');
});

test('m1b the example app has a committed map with the data the ER, CRUD and lineage shots need, and the data shot opens its CRUD tab', () => {
  assert.ok(existsSync(BOOKSHOP_VIEWER), 'the committed viewer of the example app is missing');
  const dir = dirname(BOOKSHOP_VIEWER);
  const model = JSON.parse(readFileSync(join(dir, 'architecture.model.json'), 'utf8'));
  assert.ok(model.entities.length >= 5, `entities: ${model.entities.length}`);
  assert.ok(model.access.length > 0, 'the map has no data access rows, so its viewer has no CRUD tab and no lineage');
  assert.match(readFileSync(BOOKSHOP_VIEWER, 'utf8'), /data-tab="crud"/, 'the viewer has no CRUD tab button');
  assert.equal(SHOTS.find((s) => s.file === 'data.png').hash, '#crud', 'the data shot opens the CRUD tab by its deep link');
  assert.match(reportLine({ file: 'data.png', bytes: 1, branch: 'crud' }), /data\.png .*branch: crud/, 'the report line names the branch');
  assert.doesNotMatch(reportLine({ file: 'er.png', bytes: 1 }), /branch/, 'a shot with no branch reports none');
});

test('m1c the graph shots are of the view with the most components, then the most relations, among the graph tab views', () => {
  const model = { views: [{ id: 'a', nodes: ['1', '2'] }, { id: 'b', nodes: ['1', '2', '3'] }, { id: 'c', nodes: ['1', '2', '3'] }, { id: 'd', nodes: ['1', '2', '3', '4'] }],
    edges: [{ from: '1', to: '2' }, { from: '2', to: '3' }, { from: '3', to: '4' }] };
  assert.equal(richestView(model, ['a', 'b', 'c']), 'b', 'the first of two equals; a view outside the graph tab is not taken');
  assert.equal(richestView(model, ['a', 'b', 'c', 'd']), 'd');
  const self = JSON.parse(readFileSync(join(ROOT, 'docs', 'architecture', 'architecture.model.json'), 'utf8'));
  const ids = self.views.filter((v) => v.id !== 'deployment' && v.id !== 'trust').map((v) => v.id);
  // R46: the property, not the name of the view (the self-map's richest view changes with every rebuild): the view chosen is a graph tab
  // view, and no other graph tab view has more components, or as many with more relations between them
  const keyOf = (v) => { const set = new Set(v.nodes ?? []); return [set.size, self.edges.filter((e) => set.has(e.from) && set.has(e.to)).length]; };
  const chosen = richestView(self, ids);
  assert.ok(ids.includes(chosen), `the richest view ${chosen} is not among the graph tab views`);
  const [cn, cr] = keyOf(self.views.find((v) => v.id === chosen));
  assert.ok(cn > 0, 'the richest view of the self-map has no components');
  for (const v of self.views.filter((x) => ids.includes(x.id))) {
    const [n, r] = keyOf(v);
    assert.ok(n < cn || (n === cn && r <= cr), `view ${v.id} (${n} components, ${r} relations) is richer than the chosen ${chosen} (${cn}, ${cr})`);
  }
});

// R47: that data.png is the CRUD tab of the bookshop map, checked on the capture spec and the viewer it opens, without Chrome
// (m3 checks the branch the capture reports, and skips without a browser).
test('m1d (BUG-157-n05) the data shot is specified as the CRUD tab of the example map: its spec, the picker in the capture tool and the viewer behind it agree, offline', () => {
  const shot = SHOTS.find((s) => s.file === 'data.png');
  assert.equal(shot.map, 'bookshop', 'data.png is not taken from the map of the example app');
  assert.equal(shot.hash, '#crud');
  assert.equal(shot.prepare, 'data');
  const html = readFileSync(BOOKSHOP_VIEWER, 'utf8');
  const tab = html.match(/<[^>]*\bdata-tab="crud"[^>]*>/)?.[0];
  assert.ok(tab, 'the viewer has no CRUD tab button');
  assert.doesNotMatch(tab, /\bhidden\b/, 'the CRUD tab button is hidden in the committed viewer, so the data shot falls back to a data store');
  assert.match(html, /id="navlist"/, 'the picker looks the tab up under #navlist');
  assert.match(html, /id="crud-wrap"/, 'the CRUD matrix container is missing');
  assert.match(html, /td class="cell/, 'the CRUD matrix has no cell the shot could select');
  const model = JSON.parse(readFileSync(join(dirname(BOOKSHOP_VIEWER), 'architecture.model.json'), 'utf8'));
  assert.ok(model.access.length > 0, 'the example map has no access rows');
  // the picker the capture runs: it opens the CRUD tab from #navlist and reports the branch 'crud'
  const src = readFileSync(join(ROOT, 'tools', 'capture-media.mjs'), 'utf8');
  const pick = src.match(/const PICK_DATA = `([\s\S]*?)`;/)?.[1] ?? '';
  assert.match(pick, /#navlist \[data-tab="crud"\]/, 'the data picker does not look up the CRUD tab');
  assert.match(pick, /tab\.click\(\)[\s\S]*return 'crud'/, 'the data picker does not open the CRUD tab and report crud');
});

// R73, R76: the whole-tabs step of the overview shots, checked without Chrome: the order it runs in, and what it does to the page it is given
test('m1e the overview capture applies WHOLE_TABS after the view is picked, and WHOLE_TABS wraps the strip and removes the fade', () => {
  const src = readFileSync(join(ROOT, 'tools', 'capture-media.mjs'), 'utf8');
  const pick = src.indexOf("await page.eval(pickView(richestView(");
  const whole = src.indexOf('await page.eval(WHOLE_TABS)');
  assert.ok(pick > 0 && whole > pick, 'WHOLE_TABS runs after the view is picked');
  assert.match(src.slice(whole - 80, whole), /shot\.prepare === 'overview'/, 'WHOLE_TABS runs on the overview shots only');
  // run the script against a stand-in for the page: it adds one style element and puts the strip back at its start
  const sheets = [];
  const events = [];
  const strip = { scrollLeft: 40, dispatchEvent: (e) => events.push(e.type) };
  const document = {
    createElement: () => ({}),
    head: { appendChild: (el) => sheets.push(el) },
    getElementById: (id) => (id === 'arch-tabs' ? strip : null),
  };
  const result = new Function('document', 'Event', `return ${WHOLE_TABS};`)(document, class { constructor(type) { this.type = type; } });
  assert.equal(result, true);
  assert.equal(sheets.length, 1, 'one style element is added');
  const css = sheets[0].textContent;
  const rule = css.match(/#arch-tabs\{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /flex-wrap:\s*wrap\s*!important/, 'the strip wraps instead of scrolling');
  assert.match(rule, /overflow:\s*visible\s*!important/, 'the strip no longer clips its tabs');
  assert.match(rule, /flex:\s*1 1 100%\s*!important/, 'the strip takes the whole width of its bar');
  assert.match(rule, /(?:-webkit-)?mask-image:\s*none\s*!important/, 'the fade at the strip\'s right edge is removed');
  assert.equal(strip.scrollLeft, 0, 'the strip is back at its start');
  assert.deepEqual(events, ['scroll'], 'the viewer is told the strip moved');
  // a page without the strip is not an error
  assert.equal(new Function('document', 'Event', `return ${WHOLE_TABS};`)({ ...document, getElementById: () => null }, Event), true);
});

test('m2 every shot PNG is a valid PNG of the declared size, under 600 KB', () => {
  assert.equal(MAX_BYTES, 600 * 1024);
  for (const s of SHOTS) {
    const file = join(MEDIA, s.file), buf = readFileSync(file);
    const { width, height } = readPng(buf, s.file);
    assert.deepEqual([width, height], [s.width, s.height], `${s.file} is ${width}x${height}, declared ${s.width}x${s.height}`);
    assert.ok(statSync(file).size < MAX_BYTES, `${s.file} is ${buf.length} bytes, limit ${MAX_BYTES}`);
  }
});

test('m2c social-card.png is the committed 1280x640 design under 1 MB with its SVG source beside it, and the capture tool no longer makes it', () => {
  assert.equal(MAX_CARD_BYTES, 1024 * 1024);
  const file = join(MEDIA, 'social-card.png'), buf = readFileSync(file);
  const { width, height } = readPng(buf, 'social-card.png');
  assert.deepEqual([width, height], [1280, 640]);
  assert.ok(buf.length < MAX_CARD_BYTES, `social-card.png is ${buf.length} bytes, limit ${MAX_CARD_BYTES}`);
  const svg = readFileSync(join(MEDIA, 'social-card.svg'), 'utf8');
  assert.match(svg, /<svg[^>]*\bwidth="1280"[^>]*\bheight="640"/, 'the SVG source is not 1280x640');
  assert.doesNotMatch(svg, /<text\b|<image\b|<script\b|href=|url\(\s*['"]?https?:/i, 'the SVG source has live text, an image or an external reference');
  assert.match(svg, /archmap/, 'the SVG source does not carry the card title');
  assert.equal(SHOTS.some((s) => s.file === 'social-card.png' || s.prepare === 'card'), false, 'the capture tool still makes the social card');
  const src = readFileSync(join(ROOT, 'tools', 'capture-media.mjs'), 'utf8');
  assert.doesNotMatch(src, /cardHtml|captureCard|prepare === 'card'/, 'the capture tool keeps the generated card path');
});

test('m2b the capture tool needs no npm package and no network: it imports only node: modules and files of this repository', () => {
  const src = readFileSync(join(ROOT, 'tools', 'capture-media.mjs'), 'utf8');
  assert.match(src.split('\n').slice(0, 3).join('\n'), /Usage: node tools\/capture-media\.mjs \[--chrome <path>\]/, 'the usage line is in the script header');
  for (const m of src.matchAll(/^import .* from '([^']+)'/gm)) assert.match(m[1], /^(node:|\.\.?\/)/, `${m[1]} is neither a node: module nor a repository file`);
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), /https?:\/\//, 'the script names a network address');
});

test('m3 the capture step writes every shot at its declared size when a Chrome binary is found', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const dir = mkdtempSync(join(tmpdir(), 'archmap-media-'));
  try {
    const written = await captureAll(chrome, dir);
    assert.deepEqual(written.map((w) => w.file), SHOTS.map((s) => s.file));
    // P23-R9: the data shot is the CRUD tab of the bookshop map, and the capture says so; the lineage shot says it took the lineage
    const branch = Object.fromEntries(written.map((w) => [w.file, w.branch]));
    assert.equal(branch['data.png'], 'crud', 'data.png was not taken from the CRUD tab');
    assert.equal(branch['lineage.png'], 'lineage');
    assert.match(written.map(reportLine).join('\n'), /data\.png .*branch: crud/);
    assert.deepEqual(readdirSync(dir).sort(), SHOTS.map((s) => s.file).sort());
    for (const s of SHOTS) {
      const { width, height } = readPng(readFileSync(join(dir, s.file)), s.file);
      assert.deepEqual([width, height], [s.width, s.height], `${s.file} was captured at ${width}x${height}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

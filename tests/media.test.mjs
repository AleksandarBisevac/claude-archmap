import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Case ids (m1, m2, ...) lead every title so the suite prints them first.
// docs/media holds the pictures of the README and the Pages landing, written by tools/capture-media.mjs from the committed self-map.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MEDIA = join(ROOT, 'docs', 'media');
const { SHOTS, MAX_BYTES, MAX_CARD_BYTES, captureAll } = await import('../tools/capture-media.mjs');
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

test('m1 tools/capture-media.mjs lists the shots (graph light and dark, ER, sequence playing on the graph, data, Explorer, social card) with the deep link and size of each, and every committed file under docs/media is one of them', () => {
  assert.deepEqual(SHOTS.map((s) => s.file), ['graph-light.png', 'graph-dark.png', 'er.png', 'sequence.png', 'data.png', 'explorer.png', 'social-card.png']);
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
  assert.match(by['explorer.png'].hash, /^#file=/, 'the Explorer shot opens a file row by its deep link');
  assert.deepEqual([by['social-card.png'].width, by['social-card.png'].height], [1280, 640]);
  assert.equal(new Set(SHOTS.map((s) => s.file)).size, SHOTS.length, 'a file is named twice');

  const committed = readdirSync(MEDIA).sort();
  assert.deepEqual(committed, SHOTS.map((s) => s.file).sort(), 'docs/media holds exactly the files the shot list names');
});

test('m2 every committed PNG is a valid PNG of the declared size, under 600 KB; the social card is 1280x640 and under 1 MB', () => {
  assert.equal(MAX_BYTES, 600 * 1024);
  assert.equal(MAX_CARD_BYTES, 1024 * 1024);
  for (const s of SHOTS) {
    const file = join(MEDIA, s.file), buf = readFileSync(file);
    const { width, height } = readPng(buf, s.file);
    assert.deepEqual([width, height], [s.width, s.height], `${s.file} is ${width}x${height}, declared ${s.width}x${s.height}`);
    const limit = s.file === 'social-card.png' ? MAX_CARD_BYTES : MAX_BYTES;
    assert.ok(statSync(file).size < limit, `${s.file} is ${buf.length} bytes, limit ${limit}`);
  }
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
    assert.deepEqual(readdirSync(dir).sort(), SHOTS.map((s) => s.file).sort());
    for (const s of SHOTS) {
      const { width, height } = readPng(readFileSync(join(dir, s.file)), s.file);
      assert.deepEqual([width, height], [s.width, s.height], `${s.file} was captured at ${width}x${height}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

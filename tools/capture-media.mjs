#!/usr/bin/env node
// Usage: node tools/capture-media.mjs [--chrome <path>]
//
// Writes the README / GitHub Pages pictures to docs/media/ from the committed self-map (docs/architecture/archmap.html): the
// graph in a light and a dark colour scheme, the ER, the sequence playing on the graph, the CRUD matrix, the Explorer and a
// 1280x640 social card. Each shot opens the viewer at its deep link in a headless Chrome (tests/helpers/cdp.mjs openPage, with its
// `media` option for prefers-color-scheme) and takes a viewport screenshot. No npm package, no network, no external font; Node 18.
// The map is this repository's own, so nothing here is client material. A shot is the same size and shows the same content for one
// model (animations are off, the player is stepped, never timed); the bytes of a PNG can differ between Chrome builds.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findChromium } from '../scripts/export.mjs';
import { openPage } from '../tests/helpers/cdp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const VIEWER = join(ROOT, 'docs', 'architecture', 'archmap.html');
export const MEDIA_DIR = join(ROOT, 'docs', 'media');
export const MAX_BYTES = 600 * 1024;
export const MAX_CARD_BYTES = 1024 * 1024;

const LIGHT = [{ name: 'prefers-color-scheme', value: 'light' }];
const DARK = [{ name: 'prefers-color-scheme', value: 'dark' }];
// The sequence the player runs on the graph, and the step it is stopped at (a stepped frame, not a timer).
export const PLAYED_SEQUENCE = 'build-plan-explore';
export const PLAYED_STEP = 2;
// The Explorer row opened by the #file= deep link.
export const EXPLORER_FILE = 'scripts/pipeline.mjs';
// The data shot: the CRUD matrix when the map has data access rows (the viewer then shows the CRUD tab). A map without them has
// no CRUD tab and no lineage (BUG-157-n05: this repository's self-map is one), so the shot is the graph with one data store, the
// map output files, selected: its detail panel and the relation that reaches it.
export const DATA_NODE = 'map-artifacts';

// file: the name under docs/media; hash: the viewer deep link (the part after the file URL); width/height: the CSS px size of
// the viewport and so of the PNG; media: the prefers-color-scheme emulated; prepare: what the page needs besides the link.
export const SHOTS = [
  { file: 'graph-light.png', collapse: true, hash: '#architecture', width: 1600, height: 900, media: LIGHT, prepare: 'settle' },
  { file: 'graph-dark.png', collapse: true, hash: '#architecture', width: 1600, height: 900, media: DARK, prepare: 'settle' },
  { file: 'er.png', hash: '#er', width: 1280, height: 800, media: LIGHT, prepare: 'settle' },
  { file: 'sequence.png', collapse: true, hash: '#sequences', width: 1600, height: 900, media: LIGHT, prepare: 'play' },
  { file: 'data.png', collapse: true, hash: '#architecture', width: 1600, height: 900, media: LIGHT, prepare: 'data' },
  { file: 'explorer.png', hash: `#file=${EXPLORER_FILE}`, width: 1280, height: 800, media: LIGHT, prepare: 'settle' },
  { file: 'social-card.png', hash: '#architecture', width: 1280, height: 640, media: LIGHT, prepare: 'card' },
];

const CALM = `(function(){var s=document.createElement('style');s.textContent='*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}';document.head.appendChild(s);return document.fonts?document.fonts.ready.then(function(){return true;}):true;})()`;
const SETTLE = `new Promise(function(r){setTimeout(function(){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true);});});},400);})`;
// the sequence tab is shown, the sequence picked, the player opened on the graph and stepped to a fixed frame
// the visible figure's Fit button: the whole drawing in the viewport, never above 100%
const FIT = `(function(){Array.prototype.forEach.call(document.querySelectorAll('button[data-zoom="fit"]'),function(b){if(b.offsetParent!==null) b.click();});return true;})()`;
// the Explorer dock folded to its rail, so the drawing gets its width
const COLLAPSE = `(function(){var b=document.getElementById('xrail');if(b&&b.getAttribute('aria-expanded')==='true') b.click();return true;})()`;
const PICK_DATA = `(function(){var tab=document.querySelector('#navlist [data-tab="crud"]'); if(tab&&!tab.hidden){tab.click();return 'crud';} var n=document.querySelector('#arch .node[data-id="${DATA_NODE}"]'); if(!n) throw new Error('no node ${DATA_NODE} in the first view'); n.dispatchEvent(new MouseEvent('click',{bubbles:true})); return 'store';})()`;
const PLAY = `(function(){
  var tab=document.querySelector('#seqtabs .tab[data-seq="${PLAYED_SEQUENCE}"]'); if(tab) tab.click();
  var play=document.getElementById('seqplay'); if(!play||play.hidden) throw new Error('no player for ${PLAYED_SEQUENCE}');
  play.click();
  var next=document.querySelector('.flowbar [data-act="next"]');
  for(var i=1;i<${PLAYED_STEP};i++) next.click();
  var bar=document.querySelector('.flowbar'); if(bar&&bar.scrollIntoView) bar.scrollIntoView({block:'start'});
  return true;})()`;

async function png(page, clip) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
  return Buffer.from(data, 'base64');
}

async function openShot(chrome, shot) {
  const page = await openPage(chrome, pathToFileURL(VIEWER).href + shot.hash, { width: shot.width, height: shot.height, media: shot.media });
  await page.eval(CALM);
  if (shot.collapse) await page.eval(COLLAPSE);
  await page.eval(SETTLE);
  await page.eval(FIT);
  await page.eval(SETTLE);
  return page;
}

async function captureViewer(chrome, shot) {
  const page = await openShot(chrome, shot);
  try {
    if (shot.prepare === 'play') { await page.eval(PLAY); await page.eval(FIT); await page.eval(SETTLE); }
    if (shot.prepare === 'data') { await page.eval(PICK_DATA); await page.eval(SETTLE); }
    return await png(page);
  } finally { await page.close(); }
}

// the graph, cropped: the drawing's own box, taken from the light-scheme page
async function graphCrop(chrome, width, height) {
  const page = await openShot(chrome, { hash: '#architecture', width: 1600, height: 900, media: LIGHT, collapse: true });
  try {
    const box = await page.eval(`(function(){window.scrollTo(0,0);var st=document.createElement('style');st.textContent='.zoom,.zoombar{display:none!important}';document.head.appendChild(st);var r=document.getElementById('arch').parentNode.getBoundingClientRect();return {x:Math.max(0,Math.floor(r.left)),y:Math.max(0,Math.floor(r.top)),w:Math.floor(r.width),h:Math.floor(r.height)};})()`);
    // the drawing is centred in its pane: skip the empty margin on the left and top
    const dx = 160, dy = 80;
    const w = Math.min(box.w - dx, width), h = Math.min(box.h - dy, height, 900 - box.y - dy);
    return await png(page, { x: box.x + dx, y: box.y + dy, width: w, height: h });
  } finally { await page.close(); }
}

export function cardHtml(name, pitch, cropPng) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${esc(name)}</title><style>
html,body{margin:0;width:1280px;height:640px;overflow:hidden;background:#0f172a;color:#f8fafc;font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif}
.card{position:relative;width:1280px;height:640px;box-sizing:border-box;padding:56px 64px;display:flex;flex-direction:column}
h1{margin:0;font-size:84px;line-height:1;letter-spacing:-2px}
p{margin:20px 0 0;max-width:760px;font-size:32px;line-height:1.3;color:#cbd5e1}
.shot{position:absolute;left:64px;right:64px;bottom:0;height:270px;border-radius:14px 14px 0 0;overflow:hidden;background:#fff;box-shadow:0 -8px 40px rgba(0,0,0,.45);border:1px solid #334155;border-bottom:0}
.shot img{display:block;width:100%;height:auto}
</style><body><div class="card"><h1>${esc(name)}</h1><p>${esc(pitch)}</p><div class="shot"><img alt="" src="data:image/png;base64,${cropPng.toString('base64')}"></div></div></body></html>`;
}

async function captureCard(chrome, shot) {
  const crop = await graphCrop(chrome, 1152, 540);
  const dir = mkdtempSync(join(tmpdir(), 'archmap-card-'));
  try {
    const file = join(dir, 'card.html');
    writeFileSync(file, cardHtml('archmap', 'Architecture maps of any codebase: one self-contained, evidence-linked HTML file.', crop));
    const page = await openPage(chrome, pathToFileURL(file).href, { width: shot.width, height: shot.height, media: shot.media });
    try { await page.eval(SETTLE); return await png(page); } finally { await page.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function captureAll(chrome, outDir = MEDIA_DIR) {
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const shot of SHOTS) {
    const buf = shot.prepare === 'card' ? await captureCard(chrome, shot) : await captureViewer(chrome, shot);
    const limit = shot.file === 'social-card.png' ? MAX_CARD_BYTES : MAX_BYTES;
    if (buf.length > limit) throw new Error(`${shot.file} is ${buf.length} bytes, over ${limit}`);
    writeFileSync(join(outDir, shot.file), buf);
    written.push({ file: shot.file, bytes: buf.length });
  }
  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--chrome');
  const chrome = i >= 0 ? args[i + 1] : findChromium();
  if (!chrome) { console.error('no Chrome/Chromium found; pass --chrome <path> or set CHROME_PATH'); process.exit(1); }
  try {
    for (const w of await captureAll(chrome)) console.log(`${w.file}  ${w.bytes} bytes`);
  } catch (e) { console.error(`capture-media: ${e.message}`); process.exit(1); }
}

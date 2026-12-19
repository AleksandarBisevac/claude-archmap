#!/usr/bin/env node
// Usage: node tools/capture-media.mjs [--chrome <path>]
//
// Writes the README / GitHub Pages pictures to docs/media/ from two committed maps: this repository's own
// (docs/architecture/archmap.html: the graph in a light and a dark colour scheme on its richest overview view, the sequence playing
// on the graph, the Explorer and a 1280x640 social card) and the map of the fictional example app (tests/fixtures/repos/bookshop/
// docs/architecture/archmap.html: the ER, the CRUD matrix and the lineage of a table, because only a map with a database has them).
// Each shot opens the viewer at its deep link in a headless Chrome (tests/helpers/cdp.mjs openPage, with its `media` option for
// prefers-color-scheme), fits the drawing and takes a screenshot of the page from the section's top to the foot of the drawing. No npm
// package, no network, no external font; Node 18. Both maps are public (this repository's own, and a fictional app), so nothing here
// is client material. A shot is the same size and shows the same content for one model (animations are off, the player is stepped,
// never timed); the bytes of a PNG can differ between Chrome builds. The run reports the branch each data shot took.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findChromium } from '../scripts/export.mjs';
import { openPage } from '../tests/helpers/cdp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const VIEWER = join(ROOT, 'docs', 'architecture', 'archmap.html');
// the committed build of the example app: its map, shown beside this repository's own on the second demo
export const BOOKSHOP_VIEWER = join(ROOT, 'tests', 'fixtures', 'repos', 'bookshop', 'docs', 'architecture', 'archmap.html');
const VIEWERS = { self: VIEWER, bookshop: BOOKSHOP_VIEWER };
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
// The data store this repository's own map selects when a map has no data access rows (BUG-157-n05: the self-map has none, so it
// has no CRUD tab and no lineage). The data shot of a map with rows is the CRUD tab; this is the fallback branch only.
export const DATA_NODE = 'map-artifacts';
// The smallest zoom an ER shot may be fitted at: below it the field names are too small to read in the picture.
export const MIN_ER_ZOOM = 55;

// The data shot ends below the CRUD matrix and the evidence panel of the selected cell (the section's top to the foot of that panel, at
// 1600 px wide), above the coverage tables, which show nothing of the matrix (P23-R48).
export const DATA_SHOT_HEIGHT = 500;

// file: the name under docs/media; map: whose viewer it is (VIEWERS); hash: the viewer deep link (the part after the file URL);
// width/height: the CSS px size of the PNG; media: the prefers-color-scheme emulated; prepare: what the page needs besides the link;
// foot: the id of the drawing whose canvas ends the picture (the page is shown from the section's top to the foot of the drawing);
// top: what the picture starts at, the section or the flow player's bar; collapse: the Explorer dock is folded to its rail;
// minZoom: the lowest zoom (percent) the fitted drawing may be at.
export const SHOTS = [
  { file: 'graph-light.png', map: 'self', collapse: true, hash: '#architecture', width: 1600, height: 900, media: LIGHT, prepare: 'overview', foot: 'arch' },
  { file: 'graph-dark.png', map: 'self', collapse: true, hash: '#architecture', width: 1600, height: 900, media: DARK, prepare: 'overview', foot: 'arch' },
  { file: 'er.png', map: 'bookshop', hash: '#er', width: 1600, height: 1000, media: LIGHT, prepare: 'settle', foot: 'ersvg', minZoom: MIN_ER_ZOOM },
  { file: 'sequence.png', map: 'self', collapse: true, hash: '#sequences', width: 1600, height: 900, media: LIGHT, prepare: 'play', foot: 'arch', top: 'bar' },
  { file: 'data.png', map: 'bookshop', hash: '#crud', width: 1600, height: DATA_SHOT_HEIGHT, media: LIGHT, prepare: 'data' },
  { file: 'lineage.png', map: 'bookshop', collapse: true, hash: '#crud', width: 1600, height: 900, media: LIGHT, prepare: 'lineage', foot: 'arch' },
  { file: 'explorer.png', map: 'self', hash: `#file=${EXPLORER_FILE}`, width: 1280, height: 800, media: LIGHT, prepare: 'settle' },
  { file: 'social-card.png', map: 'self', hash: '#architecture', width: 1280, height: 640, media: LIGHT, prepare: 'card' },
];

const CALM = `(function(){var s=document.createElement('style');s.textContent='*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}';document.head.appendChild(s);return document.fonts?document.fonts.ready.then(function(){return true;}):true;})()`;
const SETTLE = `new Promise(function(r){setTimeout(function(){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true);});});},400);})`;
// the visible figure's Fit button: the whole drawing in the viewport, never above 100%
const FIT = `(function(){Array.prototype.forEach.call(document.querySelectorAll('button[data-scale="fit"]'),function(b){if(b.offsetParent!==null) b.click();});return true;})()`;
// the Explorer dock folded to its rail, so the drawing gets its width
const COLLAPSE = `(function(){var b=document.getElementById('xrail');if(b&&b.getAttribute('aria-expanded')==='true') b.click();return true;})()`;
// the view tab of the architecture pane with the given id
const pickView = (id) => `(function(){var t=document.querySelector('#arch-tabs .tab[data-view="${id}"]'); if(!t) throw new Error('no view tab ${id}'); t.click(); return true;})()`;
// BUG-176-n05: picking a view scrolls the tab strip to the active tab, which leaves the first visible tab cut at the strip's left edge
// (the strip cannot hold the tabs from the first whole one to the active, last one). The view is therefore chosen among the tabs that
// sit whole in the strip at its start, clear of the fade the viewer keeps at the right edge (its 32 px reveal margin), so picking one
// scrolls nothing: the active tab is whole and no tab is cut. The strip is put back at its start before the picture is taken.
// R59: on the overview shots, once the view is picked (among the tabs that sit whole in the strip, so the picture is the one that is
// legible at its zoom), the strip takes the whole width of its bar (the legend goes below it), wraps instead of scrolling and has no
// fade, so every view tab shows whole in the picture, the last one included: nothing is cut at the strip's right edge. The second row
// the wrapped tabs and the legend add is paid for by a tighter bar, so the picture keeps its declared height.
export const WHOLE_TABS = `(function(){var s=document.createElement('style');s.textContent='#arch-tabs{flex:1 1 100%!important;flex-wrap:wrap!important;overflow:visible!important;-webkit-mask-image:none!important;mask-image:none!important}.panel-bar{row-gap:2px!important;padding-top:3px!important;padding-bottom:3px!important}';document.head.appendChild(s);var t=document.getElementById('arch-tabs'); if(t){t.scrollLeft=0; t.dispatchEvent(new Event('scroll'));} return true;})()`;
const RESET_TABS = `(function(){var s=document.getElementById('arch-tabs'); if(s){s.scrollLeft=0; s.dispatchEvent(new Event('scroll'));} return true;})()`;
const VIEW_IDS = `(function(){var s=document.getElementById('arch-tabs'); s.scrollLeft=0; var a=s.getBoundingClientRect();
  return [].filter.call(s.querySelectorAll('.tab[data-view]'),function(t){var b=t.getBoundingClientRect(); return b.width>0&&b.left>=a.left&&b.right<=a.right-32;}).map(function(t){return t.dataset.view;});})()`;
// The data shot. A map with access rows has the CRUD tab: it is opened (the branch is 'crud'). A map without them has no CRUD tab
// and no lineage, so the shot is the graph with one data store selected (the branch is 'store').
// the CRUD cell with the most operations, then the table with the most accessors; the first on a tie
const BEST_CELL = `function bestCell(){var cells=[].slice.call(document.querySelectorAll('#crud-wrap td.cell')), by={};
  cells.forEach(function(c){by[c.dataset.entity]=(by[c.dataset.entity]||0)+1;});
  var best=null, key=null; cells.forEach(function(c){var k=[c.querySelectorAll('.op').length,by[c.dataset.entity]]; if(!best||k[0]>key[0]||(k[0]===key[0]&&k[1]>key[1])){best=c;key=k;}});
  return best;}`;
const PICK_DATA = `(function(){${BEST_CELL}
  var tab=document.querySelector('#navlist [data-tab="crud"]');
  if(tab&&!tab.hidden){tab.click(); var p=document.getElementById('crud'); if(!p||p.hidden) throw new Error('the CRUD tab did not open'); var c=bestCell(); if(!c) throw new Error('the CRUD matrix has no cell'); c.click(); return 'crud';}
  var n=document.querySelector('#arch .node[data-id="${DATA_NODE}"]'); if(!n) throw new Error('no node ${DATA_NODE} in the first view'); n.dispatchEvent(new MouseEvent('click',{bubbles:true})); return 'store';})()`;
// The lineage shot: that cell's "Highlight lineage in the graph" button, which pins the lineage on the graph.
const PICK_LINEAGE = `(function(){${BEST_CELL}
  var tab=document.querySelector('#navlist [data-tab="crud"]'); if(!tab||tab.hidden) throw new Error('no CRUD tab: the map has no data access rows, so no lineage'); tab.click();
  var best=bestCell(); if(!best) throw new Error('the CRUD matrix has no cell'); best.click();
  var go=document.getElementById('crud-lin'); if(!go) throw new Error('no lineage button'); go.click();
  var p=document.getElementById('architecture'); if(!p||p.hidden) throw new Error('the lineage did not open the graph');
  var bar=document.getElementById('pinbar'); if(!bar||bar.hidden) throw new Error('the lineage is not pinned');
  return 'lineage';})()`;
const PLAY = `(function(){
  var tab=document.querySelector('#seqtabs .tab[data-seq="${PLAYED_SEQUENCE}"]'); if(tab) tab.click();
  var play=document.getElementById('seqplay'); if(!play||play.hidden) throw new Error('no player for ${PLAYED_SEQUENCE}');
  play.click();
  var next=document.querySelector('.flowbar [data-act="next"]');
  for(var i=1;i<${PLAYED_STEP};i++) next.click();
  return true;})()`;
// The picture frame: the page is scrolled so the section (or the flow bar) starts just under the sticky section nav, and the screenshot
// is taken from there. Returns the scroll offset and how far down the foot of the drawing's canvas ends, the zoom the drawing is at,
// whether the drawing lies whole inside its canvas, and whether every lit component of the player does.
const frame = (topSel, bare, footId) => `(function(){
  var nav=document.getElementById('navlist').getBoundingClientRect().bottom;
  var top=document.querySelector(${JSON.stringify(topSel)}); if(!top) throw new Error('nothing to frame at ${topSel}');
  window.scrollTo(0, Math.max(0, top.getBoundingClientRect().top + window.scrollY - nav${bare ? '' : ' - 1'}));
  var out={y:window.scrollY, end:0, zoom:null, whole:true, hot:true};
  ${footId ? `var svg=document.getElementById(${JSON.stringify(footId)}), cv=svg.parentNode.getBoundingClientRect(), d=svg.getBoundingClientRect();
  out.end=Math.ceil(cv.bottom)+2;
  var z=svg.closest('figure').querySelector('output.zoom'); out.zoom=z?parseInt(z.textContent,10):null;
  out.whole=d.left>=cv.left-2&&d.right<=cv.right+2&&d.top>=cv.top-2&&d.bottom<=cv.bottom+2;
  [].forEach.call(svg.querySelectorAll('.flow-hot.node'),function(n){var r=n.getBoundingClientRect(); if(r.left<cv.left||r.right>cv.right||r.top<cv.top||r.bottom>cv.bottom) out.hot=false;});` : ''}
  return out;})()`;

async function png(page, clip) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 } } : {}) });
  return Buffer.from(data, 'base64');
}

// the views of the graph tab with the most components, then the most relations between them: the richest overview (first on a tie)
export function richestView(model, ids) {
  let best = null, key = [-1, -1];
  for (const v of model.views ?? []) {
    if (!ids.includes(v.id)) continue;
    const set = new Set(v.nodes ?? []);
    const rel = (model.edges ?? []).filter((e) => set.has(e.from) && set.has(e.to)).length;
    if (set.size > key[0] || (set.size === key[0] && rel > key[1])) { best = v.id; key = [set.size, rel]; }
  }
  return best;
}
const modelOf = (viewer) => JSON.parse(readFileSync(join(dirname(viewer), 'architecture.model.json'), 'utf8'));

// Opens the shot's page at a layout height and brings it to the state to photograph. Returns the page and what the frame measured.
async function prepared(chrome, shot, layoutHeight) {
  const viewer = VIEWERS[shot.map];
  if (!existsSync(viewer)) throw new Error(`${shot.file}: no viewer at ${viewer}`);
  const page = await openPage(chrome, pathToFileURL(viewer).href + shot.hash, { width: shot.width, height: layoutHeight, media: shot.media });
  try {
    await page.eval(CALM);
    if (shot.collapse) await page.eval(COLLAPSE);
    await page.eval(SETTLE);
    let branch;
    if (shot.prepare === 'overview') await page.eval(pickView(richestView(modelOf(viewer), await page.eval(VIEW_IDS))));
    if (shot.prepare === 'overview') await page.eval(WHOLE_TABS);
    if (shot.prepare === 'play') await page.eval(PLAY);
    if (shot.prepare === 'data') branch = await page.eval(PICK_DATA);
    if (shot.prepare === 'lineage') branch = await page.eval(PICK_LINEAGE);
    if (shot.collapse) await page.eval(COLLAPSE);
    await page.eval(SETTLE);
    await page.eval(FIT);
    await page.eval(SETTLE);
    if (shot.foot === 'arch') { await page.eval(RESET_TABS); await page.eval(SETTLE); }
    const m = await page.eval(frame(shot.top === 'bar' ? '.flowbar' : 'section.block[role="tabpanel"]:not([hidden])', shot.top === 'bar', shot.foot));
    return { page, branch, ...m };
  } catch (e) { await page.close(); throw e; }
}

// The viewer's canvas is as high as the viewport less 140 px, below a head of its own: the whole of it does not fit the viewport. The
// page is laid out at a lower viewport until the picture, from the section's top to the foot of the canvas, is the declared height;
// the viewport is then raised to the picture's height, so the drawing is fitted whole and nothing of it is cut.
async function captureViewer(chrome, shot) {
  let layout = shot.height;
  for (let pass = 0; pass < 4; pass++) {
    const got = await prepared(chrome, shot, layout);
    const { page } = got;
    try {
      const over = got.end - shot.height;
      if (shot.foot && over > 0 && pass < 3) { layout -= over; continue; }
      if (shot.foot && over > 0) throw new Error(`${shot.file}: the drawing ends ${over}px below the picture`);
      if (shot.foot && !got.whole) throw new Error(`${shot.file}: the drawing is not fitted whole into its canvas`);
      if (!got.hot) throw new Error(`${shot.file}: a component of the active step is not fully visible`);
      if (shot.minZoom && !(got.zoom >= shot.minZoom)) throw new Error(`${shot.file}: fitted at ${got.zoom}%, under ${shot.minZoom}%: the text is too small to read`);
      // the viewport is made as high as the picture now: the drawing keeps the canvas it was fitted in (the viewer reads the viewport's
      // height when it lays a drawing out, never when it is resized), and the picture is a plain viewport screenshot
      await page.send('Emulation.setDeviceMetricsOverride', { width: shot.width, height: shot.height, deviceScaleFactor: 1, mobile: false });
      await page.eval(SETTLE);
      const at = await page.eval(frame(shot.top === 'bar' ? '.flowbar' : 'section.block[role="tabpanel"]:not([hidden])', shot.top === 'bar', shot.foot));
      if (shot.foot && at.end - shot.height > 0) throw new Error(`${shot.file}: the drawing ends ${at.end - shot.height}px below the picture`);
      const buf = await png(page, { x: 0, y: at.y, width: shot.width, height: shot.height });
      return { buf, branch: got.branch };
    } finally { await page.close(); }
  }
}

// the graph, cropped: the top of the richest overview's canvas, as wide as the canvas and as high as the card shows of it
async function graphCrop(chrome) {
  const shot = { file: 'social-card.png', map: 'self', hash: '#architecture', width: 1600, height: 900, media: LIGHT, prepare: 'overview', collapse: true, foot: 'arch' };
  const { page } = await prepared(chrome, shot, 900);
  try {
    const box = await page.eval(`(function(){window.scrollTo(0,0);var st=document.createElement('style');st.textContent='.zoom,.zoombar,.fig-scale{display:none!important}';document.head.appendChild(st);var r=document.getElementById('arch').parentNode.getBoundingClientRect();return {x:Math.floor(r.left),y:Math.floor(r.top),w:Math.floor(r.width),h:Math.floor(r.height)};})()`);
    // the card shows the crop at 1152 px wide and 270 px high
    return await png(page, { x: box.x, y: box.y, width: box.w, height: Math.min(box.h, Math.round(box.w * 270 / 1152)) });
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
  const crop = await graphCrop(chrome);
  const dir = mkdtempSync(join(tmpdir(), 'archmap-card-'));
  try {
    const file = join(dir, 'card.html');
    writeFileSync(file, cardHtml('archmap', 'Architecture maps of any codebase: one self-contained, evidence-linked HTML file.', crop));
    const page = await openPage(chrome, pathToFileURL(file).href, { width: shot.width, height: shot.height, media: shot.media });
    try { await page.eval(SETTLE); return await png(page); } finally { await page.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// one line of the run's report; a data shot names the branch it took (crud: the CRUD tab; store: a data store of the graph; lineage)
export const reportLine = (w) => `${w.file}  ${w.bytes} bytes${w.branch ? `  branch: ${w.branch}` : ''}`;

export async function captureAll(chrome, outDir = MEDIA_DIR) {
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const shot of SHOTS) {
    const { buf, branch } = shot.prepare === 'card' ? { buf: await captureCard(chrome, shot) } : await captureViewer(chrome, shot);
    const limit = shot.file === 'social-card.png' ? MAX_CARD_BYTES : MAX_BYTES;
    if (buf.length > limit) throw new Error(`${shot.file} is ${buf.length} bytes, over ${limit}`);
    writeFileSync(join(outDir, shot.file), buf);
    written.push({ file: shot.file, bytes: buf.length, ...(branch ? { branch } : {}) });
  }
  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--chrome');
  const chrome = i >= 0 ? args[i + 1] : findChromium();
  if (!chrome) { console.error('no Chrome/Chromium found; pass --chrome <path> or set CHROME_PATH'); process.exit(1); }
  try {
    for (const w of await captureAll(chrome)) console.log(reportLine(w));
  } catch (e) { console.error(`capture-media: ${e.message}`); process.exit(1); }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Case ids (s1, s2, ...) lead every title so the suite prints them first.
// site/ is the hand-written landing page of the live demo; .github/workflows/pages.yml publishes it with the committed viewer.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const SITE_URL = 'https://aleksandarbisevac.github.io/claude-archmap/';
const REPO_URL = 'https://github.com/AleksandarBisevac/claude-archmap';

const page = read('site/index.html');
const viewer = read('docs/architecture/archmap.html');
// the committed map of the example app (a fictional bookshop with a database), the second demo; the app lives under tests/fixtures/repos
const BOOKSHOP = 'tests/fixtures/repos/bookshop/docs/architecture';
const bookshop = read(`${BOOKSHOP}/archmap.html`);
const workflow = read('.github/workflows/pages.yml');

const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([a-z:-]+)\s*=\s*"([^"]*)"/gi)].map((m) => [m[1].toLowerCase(), m[2]]));
const tags = (html, name) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'gi'))].map((m) => attrs(m[0]));
const isAbsolute = (u) => /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(u);

test('s1 site/index.html is self-contained: no external script, style, font or image, relative links, the head meta, the install commands and an Open the live map link to map/', () => {
  // nothing it loads comes from another site
  for (const s of tags(page, 'script')) assert.fail(`a script is loaded or written in the page: ${JSON.stringify(s)}`);
  for (const l of tags(page, 'link')) assert.ok(l.href && !isAbsolute(l.href), `a <link> names another site: ${l.href}`);
  for (const i of tags(page, 'img')) {
    assert.ok(i.src && !isAbsolute(i.src), `an image names another site: ${i.src}`);
    assert.ok(i.alt && i.alt.trim().length > 10, `the image ${i.src} has no useful alt text`);
  }
  for (const s of tags(page, 'source')) assert.ok(!isAbsolute(s.srcset || ''), `a <source> names another site: ${s.srcset}`);
  assert.doesNotMatch(page, /url\(|@import|@font-face/i, 'the page has CSS that loads something');
  const css = read('site/site.css');
  assert.doesNotMatch(css, /https?:|\/\/[a-z]|@import/i, 'site.css names another site');
  assert.doesNotMatch(css, /@font-face/, 'site.css loads a font');
  assert.match(css, /prefers-color-scheme:\s*dark/, 'no dark scheme');
  assert.match(css, /:focus-visible/, 'no focus style');
  assert.match(page, /name="viewport"/, 'not mobile friendly');
  assert.match(page, /<html lang="en"/);

  // links: relative, or to the repository on GitHub; every http(s) value in a meta is the Pages address
  for (const a of tags(page, 'a')) {
    assert.ok(a.href, 'an <a> without href');
    assert.ok(!isAbsolute(a.href) || a.href === REPO_URL || a.href.startsWith(`${REPO_URL}/`) || a.href.startsWith(`${REPO_URL}#`), `a link leaves the project: ${a.href}`);
  }
  const metas = tags(page, 'meta');
  const meta = (key, value) => metas.find((m) => m[key] === value);
  for (const [k, v] of [['name', 'description'], ['property', 'og:title'], ['property', 'og:description'], ['property', 'og:image'], ['property', 'og:url'], ['name', 'twitter:card'], ['name', 'twitter:title'], ['name', 'twitter:description'], ['name', 'twitter:image']]) {
    const m = meta(k, v);
    assert.ok(m && m.content && m.content.trim(), `meta ${v} is missing or empty`);
  }
  assert.match(page, /<title>[^<]+<\/title>/);
  assert.equal(meta('property', 'og:url').content, SITE_URL);
  assert.ok(meta('property', 'og:image').content.startsWith(SITE_URL), 'og:image is not under the Pages address');
  assert.ok(meta('name', 'twitter:image').content.startsWith(SITE_URL), 'twitter:image is not under the Pages address');
  for (const m of metas) {
    if (!/^https?:/.test(m.content || '')) continue;
    assert.ok(['og:image', 'og:url', 'twitter:image'].includes(m.property || m.name), `meta ${m.property || m.name} names an address`);
    assert.ok(m.content.startsWith(SITE_URL), `meta ${m.property || m.name} is not under the Pages address`);
  }

  // the pictures it uses are the committed ones
  const media = [...page.matchAll(/(?:src|srcset)="(media\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(media.length >= 2, 'the hero names no picture from docs/media');
  for (const f of media) assert.ok(existsSync(join(ROOT, 'docs', f)), `${f} is not under docs/media`);
  assert.ok(existsSync(join(ROOT, 'docs', 'media', 'social-card.png')));
  assert.ok(existsSync(join(ROOT, 'docs', 'media', 'social-card.svg')), 'the social card has no SVG source');
  assert.equal(meta('property', 'og:image').content, `${SITE_URL}media/social-card.png`);
  assert.equal(meta('name', 'twitter:image').content, `${SITE_URL}media/social-card.png`);
  for (const [k, v] of [['property', 'og:image:alt'], ['name', 'twitter:image:alt']]) {
    const alt = meta(k, v)?.content ?? '';
    for (const word of ['archmap', 'Trace your architecture back to the code.', 'pipeline.mjs', 'render.mjs', 'archmap.html']) assert.ok(alt.includes(word), `${v} does not mention ${word}`);
  }

  // the content: pitch, install commands, the button, and the project links
  assert.match(page, /<h1[^>]*>[^<]+<\/h1>/);
  assert.ok(page.includes('/plugin marketplace add AleksandarBisevac/claude-plugins'));
  assert.ok(page.includes('/plugin install archmap@quality-gates'));
  const open = tags(page, 'a').find((a) => a.class && /\bbutton\b/.test(a.class));
  assert.ok(open && open.href === 'map/', 'the button does not link to map/');
  assert.match(page, /<a class="button"[^>]*>Open the live map<\/a>/);
  const hrefs = tags(page, 'a').map((a) => a.href);
  assert.ok(hrefs.includes(REPO_URL), 'no link to the repository');
  assert.ok(hrefs.some((h) => h === `${REPO_URL}/blob/main/CHANGELOG.md`), 'no link to the changelog');
  assert.ok(hrefs.some((h) => h.startsWith(REPO_URL) && /README|#readme/i.test(h)), 'no link to the README');
});

test('s1b site/index.html declares a link rel=icon whose href is an inline SVG data URI, so no request leaves the project site for /favicon.ico', () => {
  const icons = tags(page, 'link').filter((l) => (l.rel || '').toLowerCase().split(/\s+/).includes('icon'));
  assert.equal(icons.length, 1, 'the page declares no single <link rel="icon">');
  const href = icons[0].href;
  assert.match(href, /^data:image\/svg\+xml,/, 'the icon is not an inline SVG data URI');
  assert.ok(!isAbsolute(href), 'the icon names another address');
  const svg = decodeURIComponent(href.slice(href.indexOf(',') + 1));
  assert.match(svg, /^<svg\b[^>]*xmlns='http:\/\/www\.w3\.org\/2000\/svg'/, 'the icon is not an SVG document');
  assert.match(svg, /<\/svg>$/);
  // the palette of the social card: dark ground, accent mark
  assert.match(svg, /#090d11/i, 'the icon lacks the card ground colour');
  assert.match(svg, /#58f1cd/i, 'the icon lacks the card accent colour');
  assert.doesNotMatch(svg, /<script|<image|href=|url\(/i, 'the icon loads or runs something');
});

// the routes a landing page offers under a prefix (map/ or demo/), each a tab of the viewer given, or a file of the repository
function checkRoutes(prefix, html, want, fileRoot) {
  const links = tags(page, 'a').map((a) => a.href).filter((h) => h.startsWith(`${prefix}#`));
  const routes = links.map((h) => decodeURIComponent(h.slice(`${prefix}#`.length)));
  for (const w of want) assert.ok(routes.includes(w), `no deep link ${prefix}#${w}`);
  // the viewer: a panel name per tab in its PANEL table, a tab button per tab, and the #file= reader
  const panel = /const PANEL = \{([^}]*)\}/.exec(html);
  assert.ok(panel, 'the viewer has no PANEL table');
  const names = [...panel[1].matchAll(/(\w+):"([^"]+)"/g)].map((m) => m[2]);
  assert.match(html, /\/\^file=\(\.\+\)\$\//, 'the viewer does not read #file=');
  for (const r of routes) {
    if (r.startsWith('file=')) {
      const path = r.slice('file='.length);
      assert.ok(path.length > 0 && existsSync(join(ROOT, fileRoot, path)), `#file=${path} is not a file of the repository`);
      continue;
    }
    assert.ok(names.includes(r), `#${r} is not a viewer route (${names.join(', ')})`);
    assert.ok(new RegExp(`aria-controls="${r}"`).test(html), `the viewer has no tab for #${r}`);
  }
  return routes;
}

test('s2 every deep link site/index.html offers into map/ or demo/ names a route the viewer behind it handles', () => {
  const own = checkRoutes('map/', viewer, ['architecture', 'er', 'sequences', 'deployment'], '');
  assert.ok(own.some((r) => r.startsWith('file=')), 'no #file= deep link');
  // the sample app has a database: its CRUD matrix and lineage are the reason for the second demo, so the page links them
  checkRoutes('demo/', bookshop, ['er', 'crud', 'sequences'], '');
  const model = JSON.parse(read(`${BOOKSHOP}/architecture.model.json`));
  assert.ok(model.access.length > 0, 'the bookshop map has no data access rows: its viewer has no CRUD tab behind demo/#crud');
  assert.ok(model.entities.length >= 5, 'the bookshop map has fewer than five entities');
});

// R11: the viewer's Explorer opens #file= from the committed file index, so a file of the checkout that is not a row of
// architecture.files.json (unlisted, skipped, renamed) would land on nothing.
test('s2b the #file deep link names a row of the committed Explorer index', () => {
  const index = JSON.parse(read('docs/architecture/architecture.files.json'));
  const rows = new Set();
  for (const dir of index.dirs) for (const f of dir.f) rows.add(dir.d ? `${dir.d}/${f[0]}` : f[0]);
  const links = tags(page, 'a').map((a) => a.href).filter((h) => h.startsWith('map/#file='));
  assert.ok(links.length > 0, 'no map/#file= deep link');
  for (const h of links) {
    const path = decodeURIComponent(h.slice('map/#file='.length));
    assert.ok(rows.has(path), `#file=${path} is not a row of docs/architecture/architecture.files.json`);
  }
  // the check is not vacuous: a path the index does not list is told apart
  assert.ok(!rows.has('scripts/not-a-file.mjs'));
});

// The check step of the workflow: the node script of its heredoc, run on a viewer file.
function checkScript() {
  const m = /node - <<'NODE'\n([\s\S]*?)\n\s*NODE\n/.exec(workflow);
  assert.ok(m, 'the workflow has no inline node check');
  const lines = m[1].split('\n');
  const indent = /^ */.exec(lines[0])[0].length;
  return lines.map((l) => l.slice(indent)).join('\n');
}
function runCheck(viewerHtml, demoHtml = viewerHtml) {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-site-'));
  try {
    for (const sub of ['map', 'demo']) {
      mkdirSync(join(dir, '_site', sub), { recursive: true });
      writeFileSync(join(dir, '_site', sub, 'index.html'), sub === 'map' ? viewerHtml : demoHtml);
    }
    return spawnSync(process.execPath, ['-'], { cwd: dir, input: checkScript(), encoding: 'utf8' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('s3 pages.yml deploys the site with upload-pages-artifact and deploy-pages, with the least permissions, on pushes to main that touch the viewer, the media or the site, copies the viewer and the media, fails on a viewer that loads over the network, and never copies an issues overlay or docs/audit', () => {
  assert.match(workflow, /uses:\s*actions\/upload-pages-artifact@/);
  assert.match(workflow, /uses:\s*actions\/deploy-pages@/);
  const perms = /^permissions:\n((?:  .+\n)+)/m.exec(workflow);
  assert.ok(perms, 'no top-level permissions');
  const p = Object.fromEntries([...perms[1].matchAll(/^  ([\w-]+):\s*(\w+)/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(p, { contents: 'read', pages: 'write', 'id-token': 'write' });

  const on = /^on:\n([\s\S]*?)\n(?=\S)/m.exec(workflow)[1];
  assert.match(on, /push:\n\s+branches:\s*\[main\]/);
  const paths = /paths:\n((?:\s+- .+\n)+)/.exec(on + '\n');
  assert.ok(paths, 'the push trigger has no paths');
  const listed = [...paths[1].matchAll(/- (\S+)/g)].map((m) => m[1]);
  for (const need of ['docs/architecture/archmap.html', `${BOOKSHOP}/archmap.html`, 'docs/media/**', 'site/**']) assert.ok(listed.includes(need), `the trigger does not name ${need}`);
  assert.doesNotMatch(on, /pull_request/, 'a pull request must not deploy');

  assert.match(workflow, /cp\s+docs\/architecture\/archmap\.html\s+_site\/map\/index\.html/);
  assert.match(workflow, /cp\s+-R\s+docs\/media\/\.\s+_site\/media\//);
  assert.match(workflow, /cp\s+-R\s+site\/\.\s+_site\//);
  assert.match(workflow, /path:\s*_site\s*$/m);
  assert.doesNotMatch(workflow, /docs\/audit|issues|\.private/i, 'the workflow names an issues overlay or docs/audit');
  assert.doesNotMatch(workflow, /npm\s|npx\s|setup-node/, 'the workflow needs no npm');
  for (const line of workflow.split('\n').filter((l) => /\bcp\b/.test(l))) {
    assert.match(line, /archmap\.html|docs\/media|site\//, `an unexpected copy: ${line.trim()}`);
  }

  // the check passes on the committed viewer, fails on each way of loading from the network
  const ok = runCheck(viewer, bookshop);
  assert.equal(ok.status, 0, `the check fails on the committed viewers: ${ok.stderr}`);
  // either viewer is read: a network reference in the second demo fails the step too
  const badDemo = runCheck(viewer, '<!doctype html><html><body><script src="https://cdn.example/x.js"></script></body></html>');
  assert.equal(badDemo.status, 1, 'the check passes on a demo viewer that loads a script over the network');
  assert.match(badDemo.stderr, /demo\/index\.html/, 'the failure does not name the demo viewer');
  const bad = [
    '<script src="https://cdn.example/x.js"></script>',
    '<link rel="stylesheet" href="//cdn.example/x.css">',
    '<img src=http://example.com/a.png>',
    '<style>@import url("https://example.com/f.css"); body { background: url(https://example.com/b.png) }</style>',
    '<script>fetch("https://example.com/data.json")</script>',
  ];
  for (const b of bad) {
    const r = runCheck(`<!doctype html><html><body>${b}</body></html>`);
    assert.equal(r.status, 1, `the check passes on ${b}`);
  }
  // a link a reader clicks and a model field are not resources
  const fine = runCheck('<html><body><a href="https://github.com/x/y">repo</a><script>const m = {"repoUrl":"https://github.com/x/y"};</script></body></html>');
  assert.equal(fine.status, 0, `the check fails on a plain link: ${fine.stderr}`);
});

test('s4 the Pages workflow publishes the committed map of the example app as demo/index.html, and the landing page links both demos', () => {
  assert.match(workflow, /cp\s+tests\/fixtures\/repos\/bookshop\/docs\/architecture\/archmap\.html\s+_site\/demo\/index\.html/, 'the workflow does not copy the bookshop viewer to _site/demo/index.html');
  assert.match(workflow, /mkdir -p [^\n]*_site\/demo/, 'the workflow does not create _site/demo');
  assert.ok(existsSync(join(ROOT, BOOKSHOP, 'archmap.html')), 'the bookshop viewer is not committed');
  assert.doesNotMatch(bookshop, /\/Users\/|\/home\/[a-z]/i, 'the demo viewer names a local path');

  // the landing page names both demos and links each by a relative address
  const link = (href) => tags(page, 'a').find((a) => a.href === href);
  assert.ok(link('map/') && link('demo/'), 'the landing page does not link both map/ and demo/');
  const text = (href) => [...page.matchAll(new RegExp(`<a href="${href}">([\\s\\S]*?)</a>`, 'g'))].map((m) => m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).join(' ');
  assert.match(text('map/'), /archmap mapping itself/);
  assert.match(text('demo/'), /a sample app with a database/);
  // the demo's picture is one of the bookshop shots under docs/media
  const demoCard = /<a href="demo\/">[\s\S]*?<\/a>/.exec(page)[0];
  const shot = /src="media\/([^"]+)"/.exec(demoCard);
  assert.ok(shot && ['er.png', 'data.png', 'lineage.png'].includes(shot[1]), 'the second demo card shows no picture of the sample app');
  assert.ok(existsSync(join(ROOT, 'docs', 'media', shot[1])));
});

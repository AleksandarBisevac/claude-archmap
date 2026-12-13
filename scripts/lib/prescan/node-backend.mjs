// node-backend.mjs - the node-backend stack plug-in of prescan: static, regex/lightweight-parse extraction.
//
// extractNodeBackend(files, read) -> fragment
//   { scanned, routes[], entities[], openapi[], ormCalls[], queues[], envKeys[], clients[], sqlTables[], skipped{<kind>: n}, truncated{<kind>: n} }
// Routes (NestJS controllers, Express and Hono routers, with router mounts resolved), ORM entities
// (Prisma models, TypeORM entities, Drizzle tables, Mongoose models as collections, and Knex migration tables nobody else declares) with fields, PK/FK and relations, OpenAPI
// documents (YAML or JSON), BullMQ queues with their producers and workers, environment variables read
// (names only), SDK clients / base URLs, and SQL statements in string and template literals (sqlTables: {table, op,
// evidence}, a CREATE TABLE with its columns), and ORM query calls (ormCalls: {orm, target, ops, evidence}, the table, model or
// entity a Drizzle, Prisma or TypeORM call touches with the CRUD letters of its method). Every item carries
// evidence: [{path, lines}] ("12" or "12-14"). Items are sorted by path then line; each kind has a
// ceiling (MAX_ITEMS, far above a real repo: the extract is the full record), and what it drops is
// counted in `truncated`. A recognised shape whose arguments cannot be resolved statically (a computed
// path, a call as a queue name) is counted in `skipped`, never guessed. Only string literals,
// single-literal constants and OBJ.key members of an object literal or enum of literals are resolved. A queue (new Queue,
// new Worker) takes its name from the literal, else the resolved constant, else the identifier text (NAME_CONST,
// config.queues.audit), else, for a Worker given a parameter, the file's path without its extension (a Queue given a
// lowercase bare identifier is skipped: a file name would merge its queues and pair with no Worker); a FlowProducer is a row named
// `flow:<file>`. Hono sub-apps may carry type arguments (new Hono<Env>()) and
// compose their routes as one chain (new Hono<Env>().get(...).post(...)); a mount takes the prefix.
//
// The scanned code is only ever read as text: no import, no eval, no process spawn. The default
// export is the plug-in object ({ id, detect(inventory), scans(inventory), extract(files, read) })
// that prescan.mjs loads; `scans` runs it on any repo with .ts or .js code, whatever its stack labels.
// Node >= 18, ESM, zero dependencies.

import { byCodeUnit } from './inventory.mjs';
import { detectStacks, scanClients, scanEnvKeys, scanJsSql } from './generic.mjs';

export const KINDS = ['clients', 'entities', 'envKeys', 'openapi', 'ormCalls', 'queues', 'routes', 'sqlTables'];
export const MAX_ITEMS = 20000; // per kind: a ceiling against a pathological repo, not a budget (the explorer reads a summary)
const MAX_FIELDS = 60; // per entity
const MAX_NESTED = 2000; // producers / workers per queue, operations per OpenAPI document
const MAX_TEXT = 200; // longest type / path / url string kept

const CODE_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const SKIP_CODE_RE = /\.d\.[cm]?ts$|\.(?:spec|test)\.[cm]?[jt]sx?$/;
const OPENAPI_RE = /(?:^|\/)(?:openapi|swagger)[^/]*\.(?:ya?ml|json)$/i;
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];
const ID = '[A-Za-z_$][\\w$]*';

const clip = (s) => (typeof s === 'string' ? s.slice(0, MAX_TEXT) : s);

// ---------------------------------------------------------------------------------------------
// Lexing: blank comments and find string literals. `clean` keeps strings (comments blanked),
// `masked` also turns string bodies into 'x', so structural regexes and bracket matching never trip
// over text inside strings. Offsets are the same in src, clean and masked.

function lex(src) {
  const clean = src.split('');
  const masked = src.split('');
  const strAt = new Map();
  const n = src.length;
  const blank = (a, b) => {
    for (let k = a; k < b; k++) if (src[k] !== '\n' && src[k] !== '\r') clean[k] = masked[k] = ' ';
  };
  const fill = (a, b) => {
    for (let k = a; k < b; k++) if (src[k] !== '\n' && src[k] !== '\r') masked[k] = 'x';
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      blank(i, j);
      i = j;
    } else if (c === '/' && src[i + 1] === '*') {
      const j = src.indexOf('*/', i + 2);
      const end = j < 0 ? n : j + 2;
      blank(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      const bodyEnd = Math.min(j, n);
      const closed = src[bodyEnd] === c;
      fill(i + 1, bodyEnd);
      const end = closed ? bodyEnd + 1 : bodyEnd;
      strAt.set(i, { start: i, end, value: src.slice(i + 1, bodyEnd), tpl: false, closed });
      i = end;
    } else if (c === '`') {
      let j = i + 1;
      let expr = false;
      while (j < n && src[j] !== '`') {
        if (src[j] === '\\') j += 2;
        else if (src[j] === '$' && src[j + 1] === '{') {
          expr = true;
          let depth = 0;
          while (j < n) {
            if (src[j] === '{') depth++;
            else if (src[j] === '}' && --depth === 0) break;
            j++;
          }
          j++;
        } else j++;
      }
      const bodyEnd = Math.min(j, n);
      fill(i + 1, bodyEnd);
      const end = src[bodyEnd] === '`' ? bodyEnd + 1 : bodyEnd;
      strAt.set(i, { start: i, end, value: src.slice(i + 1, bodyEnd), tpl: expr, closed: src[bodyEnd] === '`' });
      i = end;
    } else i++;
  }
  return { clean: clean.join(''), masked: masked.join(''), strAt };
}

/** Index of the bracket matching the opener at `open` in masked text, or -1. */
function matchClose(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Top-level comma-separated pieces between a and b, trimmed: [{a, b}] (empty pieces dropped). */
function splitTop(masked, a, b) {
  const out = [];
  let depth = 0;
  let s = a;
  const push = (e) => {
    let x = s;
    let y = e;
    while (x < y && /\s/.test(masked[x])) x++;
    while (y > x && /\s/.test(masked[y - 1])) y--;
    if (y > x) out.push({ a: x, b: y });
  };
  for (let i = a; i < b; i++) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      push(i);
      s = i + 1;
    }
  }
  push(b);
  return out;
}

/**
 * OBJ.key = '<one literal>' members: `const OBJ = { key: 'lit', ... }` (also `as const`, `satisfies T`, `Object.freeze(...)`)
 * and `enum OBJ { Key = 'lit' }`. A member whose value is anything but one literal is left out.
 */
function collectMembers(f) {
  const { masked, clean, strAt, members } = f;
  const pieces = (owner, open, close, sep) => {
    for (const p of splitTop(masked, open + 1, close)) {
      const m = new RegExp(`^\\s*(?:['"]([\\w$-]+)['"]|([\\w$]+))\\s*${sep}\\s*`).exec(clean.slice(p.a, p.b));
      if (!m) continue;
      const lit = strAt.get(p.a + m[0].length);
      if (lit && lit.closed && !lit.tpl && lit.end === p.b) members.set(`${owner}.${m[1] ?? m[2]}`, lit.value);
    }
  };
  const obj = new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*(?:Object\\s*\\.\\s*freeze\\s*\\(\\s*)?(?=\\{)`, 'g');
  for (const m of masked.matchAll(obj)) {
    const open = m.index + m[0].length;
    const close = matchClose(masked, open);
    if (close < 0) continue;
    pieces(m[1], open, close, ':');
  }
  for (const m of masked.matchAll(new RegExp(`\\benum\\s+(${ID})\\s*(?=\\{)`, 'g'))) {
    const open = m.index + m[0].length;
    const close = matchClose(masked, open);
    if (close < 0) continue;
    pieces(m[1], open, close, '=');
  }
}

// One parsed code file.
function parseCode(path, src) {
  const { clean, masked, strAt } = lex(src);
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') lineStarts.push(i + 1);
  const f = { path, src, clean, masked, strAt, consts: new Map(), members: new Map(), imports: new Map(), routers: new Map(), queueVars: new Map(), defaultExport: null };
  f.lineOf = (off) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  // NAME = '<one literal>' constants: the literal must be the whole initializer.
  for (const m of masked.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*(?=['"\`])`, 'g'))) {
    const s = strAt.get(m.index + m[0].length);
    if (s && s.closed && !s.tpl && /^[ \t]*(?:;|,|\)|\r?\n|$)/.test(masked.slice(s.end, s.end + 40))) f.consts.set(m[1], s.value);
  }
  collectMembers(f);
  for (const m of clean.matchAll(new RegExp(`\\bimport\\s+(?:type\\s+)?(?:(${ID})\\s*,?\\s*)?(?:\\{([^}]*)\\})?\\s*from\\s*(['"])([^'"\\n]+)\\3`, 'g'))) {
    if (m[1]) f.imports.set(m[1], { spec: m[4], name: 'default' });
    for (const part of (m[2] ?? '').split(',')) {
      const p = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
      if (p) f.imports.set(p[2] ?? p[1], { spec: m[4], name: p[1] });
    }
  }
  const d = new RegExp(`\\bexport\\s+default\\s+(${ID})\\s*;?\\s*$`, 'm').exec(masked);
  if (d) f.defaultExport = d[1];
  return f;
}

const evidence = (f, a, b) => {
  const x = f.lineOf(a);
  const y = f.lineOf(Math.max(a, b - 1));
  return [{ path: f.path, lines: y > x ? `${x}-${y}` : `${x}` }];
};

const normPath = (p) => {
  const out = [];
  for (const s of p.split('/')) {
    if (s === '..') out.pop();
    else if (s !== '.' && s !== '') out.push(s);
  }
  return out.join('/');
};

/** Resolve a relative import specifier to a parsed file path, or null. */
function resolveModule(ctx, from, spec) {
  if (!spec.startsWith('.')) return null;
  const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
  const base = normPath(`${dir}/${spec}`);
  const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
  const exts = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'];
  const cands = [base, ...exts.map((e) => `${stem}.${e}`), ...exts.map((e) => `${base}.${e}`), ...exts.map((e) => `${base}/index.${e}`)];
  return cands.find((c) => ctx.byPath.has(c)) ?? null;
}

/** The file and the exported/declared name an identifier refers to: local, or imported from a relative module. */
function origin(ctx, f, ident) {
  const imp = f.imports.get(ident);
  if (!imp) return { file: f, name: ident };
  const target = resolveModule(ctx, f.path, imp.spec);
  if (!target) return null;
  const tf = ctx.byPath.get(target);
  const name = imp.name === 'default' ? tf.defaultExport : imp.name;
  return name ? { file: tf, name } : null;
}

/** A string literal, or an identifier naming a single-literal constant (local or imported), between a and b; else null. */
function strValue(ctx, f, a, b) {
  let x = a;
  let y = b;
  while (x < y && /\s/.test(f.masked[x])) x++;
  while (y > x && /\s/.test(f.masked[y - 1])) y--;
  const lit = f.strAt.get(x);
  if (lit) return lit.closed && !lit.tpl && lit.end === y ? lit.value : null;
  const id = f.masked.slice(x, y).replace(/\s+/g, '');
  const member = new RegExp(`^(${ID})\\.(${ID})$`).exec(id);
  if (member) {
    const o = origin(ctx, f, member[1]);
    return o && o.file.members.has(`${o.name}.${member[2]}`) ? o.file.members.get(`${o.name}.${member[2]}`) : null;
  }
  if (!new RegExp(`^${ID}$`).test(id)) return null;
  const o = origin(ctx, f, id);
  return o && o.file.consts.has(o.name) ? o.file.consts.get(o.name) : null;
}

/** Range of the value of `key` in an object literal piece {a, b} (the braces included), or null. */
function objProp(f, piece, key) {
  if (!piece || f.masked[piece.a] !== '{') return null;
  for (const p of splitTop(f.masked, piece.a + 1, piece.b - 1)) {
    const m = /^\s*(?:['"]([\w$-]+)['"]|([\w$]+))\s*:\s*/.exec(f.clean.slice(p.a, p.b));
    if (m && (m[1] ?? m[2]) === key) return { a: p.a + m[0].length, b: p.b };
  }
  return null;
}

const callAt = (f, open) => {
  const close = matchClose(f.masked, open);
  return close < 0 ? null : { open, close, args: splitTop(f.masked, open + 1, close) };
};
const textOf = (f, p) => f.clean.slice(p.a, p.b).replace(/\s+/g, ' ').trim();
const identText = (f, p) => {
  const t = p ? textOf(f, p) : '';
  return /^[A-Za-z_$][\w$.]*$/.test(t) ? t : null;
};

/** Join URL parts into one absolute path: no doubled slashes, no trailing slash except the root. */
function joinUrl(...parts) {
  const u = '/' + parts.join('/').replace(/\/+/g, '/').replace(/^\//, '');
  return clip(u.length > 1 ? u.replace(/\/$/, '') : u);
}

// ---------------------------------------------------------------------------------------------
// Routes: Express / Hono routers and mounts.

const ROUTER_RE = new RegExp(
  `\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*(?:(?<!new\\s+)(?<![\\w$.])(express\\s*\\(|(?:express\\s*\\.\\s*)?Router\\s*\\()|(new\\s+Hono\\b))`,
  'g',
);

// An Express router held in a class: `this.<name> = express.Router()` (anywhere) or a field initialiser
// `<name> = Router()` / `private <name>: Router = Router()` inside a class body. Registered as `this.<name>`,
// the receiver the route calls use; nothing else is read as a router (a member assigned anything else is not).
const EXPRESS_CTOR = `(?<!new\\s+)(?<![\\w$.])(?:express\\s*\\(|(?:express\\s*\\.\\s*)?Router\\s*\\()`;
const MEMBER_ROUTER_RE = new RegExp(`(?<![\\w$.])this\\s*\\.\\s*(${ID})\\s*(?::[^=\\n]+)?=\\s*${EXPRESS_CTOR}`, 'g');
const FIELD_ROUTER_RE = new RegExp(`^[ \\t]*(?:(?:public|private|protected|readonly|static|declare)\\s+)*(${ID})\\s*(?:[?!])?\\s*(?::[^=\\n]+)?=\\s*${EXPRESS_CTOR}`, 'gm');
const CLASS_HEAD_RE = new RegExp(`\\bclass\\s+${ID}[^{;]*\\{`, 'g');

function collectRouters(f) {
  for (const m of f.masked.matchAll(ROUTER_RE)) f.routers.set(m[1], m[3] ? 'hono' : 'express');
  for (const m of f.masked.matchAll(MEMBER_ROUTER_RE)) f.routers.set(`this.${m[1]}`, 'express');
  const bodies = [];
  for (const h of f.masked.matchAll(CLASS_HEAD_RE)) {
    const open = h.index + h[0].length - 1;
    const close = matchClose(f.masked, open);
    if (close > open) bodies.push([open, close]);
  }
  if (bodies.length === 0) return;
  for (const m of f.masked.matchAll(FIELD_ROUTER_RE)) {
    if (bodies.some(([a, b]) => m.index > a && m.index < b)) f.routers.set(`this.${m[1]}`, 'express');
  }
}

// `.get(...)` and friends chained onto a router call or onto `new Hono<Env>()` itself (route composition).
const CHAIN_RE = /^\s*\.\s*(get|post|put|patch|delete|options|head|all|on|use|route)\s*\(/;
const ROUTER_VERBS = `(?<![\\w$.])((?:this\\s*\\.\\s*)?${ID})\\s*\\.\\s*(get|post|put|patch|delete|options|head|all|on|use|route)\\s*\\(`;

/** Offset of the `(` that opens the constructor call after `new Hono`, skipping a type argument list; -1 if none. */
function ctorParen(masked, from) {
  let i = from;
  while (/\s/.test(masked[i] ?? '')) i++;
  if (masked[i] === '<') {
    let depth = 0;
    for (; i < masked.length; i++) {
      const c = masked[i];
      if (c === '<') depth++;
      else if (c === '>' && masked[i - 1] !== '=') {
        depth--;
        if (depth === 0) break;
      }
    }
    i++;
    while (/\s/.test(masked[i] ?? '')) i++;
  }
  return masked[i] === '(' ? i : -1;
}

function extractRouterRoutes(ctx, f, acc, found, mounts) {
  if (f.routers.size === 0) return;
  const handle = (recv, framework, verb, at, call) => {
    const { args } = call;
    const key = `${f.path}#${recv}`;
    const ev = evidence(f, at, call.close + 1);
    const mountOf = (prefix, ident) => {
      const o = origin(ctx, f, ident);
      if (o && o.file.routers.has(o.name)) mounts.push({ parent: key, child: `${o.file.path}#${o.name}`, prefix });
    };
    if (verb === 'use' || (verb === 'route' && framework === 'hono')) {
      if (verb === 'use' && framework !== 'express') return;
      const idArg = identText(f, args[args.length - 1]);
      if (!idArg || idArg.includes('.')) return;
      if (args.length === 1 && verb === 'use') mountOf('', idArg);
      else if (args.length === 2) {
        const prefix = strValue(ctx, f, args[0].a, args[0].b);
        if (prefix !== null && prefix.startsWith('/')) mountOf(prefix, idArg);
      }
      return;
    }
    if (verb === 'route') {
      if (args.length === 1) acc.skipped.routes++; // express route(path).get(...) chains are not followed
      return;
    }
    if (verb === 'on') {
      if (framework !== 'hono' || args.length < 2) return;
      const mArg = args[0];
      const methods = f.masked[mArg.a] === '[' ? splitTop(f.masked, mArg.a + 1, mArg.b - 1).map((p) => strValue(ctx, f, p.a, p.b)) : [strValue(ctx, f, mArg.a, mArg.b)];
      const url = strValue(ctx, f, args[1].a, args[1].b);
      if (url === null || methods.length === 0 || methods.some((x) => x === null)) {
        acc.skipped.routes++;
        return;
      }
      if (!/^[/*]/.test(url)) return;
      for (const method of methods) found.push({ f, key, framework, method: method.toUpperCase(), sub: url, handler: identText(f, args[args.length - 1]), ev });
      return;
    }
    if (args.length < 2) return; // app.get('setting') is not a route
    const url = strValue(ctx, f, args[0].a, args[0].b);
    if (url === null) {
      acc.skipped.routes++;
      return;
    }
    if (!/^[/*]/.test(url)) return;
    found.push({ f, key, framework, method: verb === 'all' ? 'ANY' : verb.toUpperCase(), sub: url, handler: identText(f, args[args.length - 1]), ev });
  };
  // the calls chained after `close`, each on the same receiver: app.get(...).post(...), new Hono<E>().get(...)
  const follow = (recv, framework, close) => {
    for (let pos = close + 1; ;) {
      const m = CHAIN_RE.exec(f.masked.slice(pos, pos + 400));
      if (!m) return;
      const call = callAt(f, pos + m[0].length - 1);
      if (!call) return;
      handle(recv, framework, m[1], pos + m[0].indexOf('.'), call);
      pos = call.close + 1;
    }
  };
  for (const d of f.masked.matchAll(new RegExp(ROUTER_VERBS, 'g'))) {
    const recv = d[1].replace(/\s+/g, '');
    const framework = f.routers.get(recv);
    if (!framework) continue; // an unknown receiver (cache.get(...)) is not a guess we make
    const call = callAt(f, d.index + d[0].length - 1);
    if (!call) continue;
    handle(recv, framework, d[2], d.index, call);
    follow(recv, framework, call.close);
  }
  for (const m of f.masked.matchAll(ROUTER_RE)) {
    const framework = m[3] ? 'hono' : 'express';
    const open = m[3] ? ctorParen(f.masked, m.index + m[0].length) : m.index + m[0].length - 1;
    const call = open < 0 ? null : callAt(f, open);
    if (call) follow(m[1], framework, call.close);
  }
}

function prefixesOf(key, mounts, seen = new Set()) {
  const own = mounts.filter((m) => m.child === key);
  if (own.length === 0 || seen.has(key)) return [''];
  const out = new Set();
  for (const m of own) for (const p of prefixesOf(m.parent, mounts, new Set([...seen, key]))) out.add(joinUrl(p, m.prefix).replace(/^\/$/, ''));
  return [...out].sort(byCodeUnit);
}

// ---------------------------------------------------------------------------------------------
// Class bodies: NestJS controllers and TypeORM entities.

/** The class that follows the decorator ending at `from`: { name, a, b } (body between braces), or null. */
function classAfter(f, from) {
  const m = f.masked;
  let i = from;
  for (;;) {
    while (i < m.length && /\s/.test(m[i])) i++;
    if (m[i] !== '@') break;
    const id = new RegExp(`@${ID}(?:\\.${ID})*`, 'y');
    id.lastIndex = i;
    const r = id.exec(m);
    if (!r) return null;
    i += r[0].length;
    let k = i;
    while (/\s/.test(m[k] ?? '')) k++;
    if (m[k] === '(') {
      const c = matchClose(m, k);
      if (c < 0) return null;
      i = c + 1;
    }
  }
  const head = new RegExp(`(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+(${ID})`, 'y');
  head.lastIndex = i;
  const h = head.exec(m);
  if (!h) return null;
  const open = m.indexOf('{', i + h[0].length);
  if (open < 0) return null;
  const close = matchClose(m, open);
  return close < 0 ? null : { name: h[1], a: open + 1, b: close, start: i, end: close + 1 };
}

/** Decorated members of a class body: [{ name, nameOffset, decos: [{ name, start, args:[{a,b}], end }] }]. */
function classMembers(f, a, b) {
  const m = f.masked;
  const out = [];
  let decos = [];
  let depth = 0;
  let i = a;
  while (i < b) {
    const c = m[i];
    if (depth === 0 && c === '@') {
      const r = new RegExp(`@(${ID})`, 'y');
      r.lastIndex = i;
      const mm = r.exec(m);
      if (!mm) {
        i++;
        continue;
      }
      let k = i + mm[0].length;
      let end = k;
      let args = [];
      while (/\s/.test(m[k] ?? '')) k++;
      if (m[k] === '(') {
        const close = matchClose(m, k);
        if (close < 0) break;
        args = splitTop(m, k + 1, close);
        end = close + 1;
      }
      decos.push({ name: mm[1], start: i, args, end });
      i = end;
      continue;
    }
    if (depth === 0 && decos.length && /[A-Za-z_$]/.test(c)) {
      const r = new RegExp(`((?:(?:public|private|protected|static|async|readonly|override|abstract|declare)\\s+)*)(${ID})`, 'y');
      r.lastIndex = i;
      const mm = r.exec(m);
      out.push({ name: mm[2], nameOffset: i + mm[1].length, after: i + mm[0].length, decos });
      decos = [];
      i += mm[0].length;
      continue;
    }
    if (depth === 0 && decos.length && !/\s/.test(c)) decos = [];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    i++;
  }
  return out;
}

const NEST_VERBS = { Get: 'GET', Post: 'POST', Put: 'PUT', Patch: 'PATCH', Delete: 'DELETE', Options: 'OPTIONS', Head: 'HEAD', All: 'ANY' };

function extractNestRoutes(ctx, f, acc, nest) {
  for (const d of f.masked.matchAll(/@Controller\b\s*(?=\()/g)) {
    const open = d.index + d[0].length;
    const call = callAt(f, open);
    if (!call) continue;
    const cls = classAfter(f, call.close + 1);
    if (!cls) continue;
    let base = '';
    const a0 = call.args[0];
    if (a0) {
      if (f.masked[a0.a] === '{') {
        const pv = objProp(f, a0, 'path');
        base = pv ? strValue(ctx, f, pv.a, pv.b) : '';
      } else base = strValue(ctx, f, a0.a, a0.b);
    }
    for (const mem of classMembers(f, cls.a, cls.b)) {
      const deco = mem.decos.find((x) => NEST_VERBS[x.name]);
      if (!deco) continue;
      const ev = evidence(f, deco.start, mem.nameOffset + mem.name.length);
      let subs = [''];
      const p0 = deco.args[0];
      if (p0) {
        if (f.masked[p0.a] === '[') {
          const parts = splitTop(f.masked, p0.a + 1, p0.b - 1).map((p) => strValue(ctx, f, p.a, p.b));
          subs = parts.length > 0 && parts.every((x) => x !== null) ? parts : null;
        } else {
          const v = strValue(ctx, f, p0.a, p0.b);
          subs = v === null ? null : [v];
        }
      }
      if (base === null || subs === null) {
        acc.skipped.routes++;
        continue;
      }
      for (const sub of subs) nest.push({ f, framework: 'nestjs', method: NEST_VERBS[deco.name], sub: joinUrl(base, sub), handler: mem.name, ev });
    }
  }
}

function globalPrefix(ctx) {
  const values = new Set();
  let unresolved = false;
  for (const f of ctx.files) {
    for (const d of f.masked.matchAll(/\.\s*setGlobalPrefix\s*(?=\()/g)) {
      const call = callAt(f, d.index + d[0].length);
      const v = call && call.args[0] ? strValue(ctx, f, call.args[0].a, call.args[0].b) : null;
      if (v === null) unresolved = true;
      else values.add(v);
    }
  }
  return values.size === 1 && !unresolved ? [...values][0] : '';
}

// ---------------------------------------------------------------------------------------------
// Entities.

/** Optional-property type text after a class member name: "string", or null when there is none. */
function memberType(f, mem) {
  const m = f.masked;
  const r = /\s*[?!]?\s*:\s*/y;
  r.lastIndex = mem.after;
  const h = r.exec(m);
  if (!h) return null;
  let depth = 0;
  let i = mem.after + h[0].length;
  const start = i;
  while (i < m.length) {
    const c = m[i];
    if ('([{<'.includes(c)) depth++;
    else if (')]}>'.includes(c)) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && (c === ';' || c === '=' || c === '\n' || c === ',')) break;
    i++;
  }
  const t = f.clean.slice(start, i).replace(/\s+/g, ' ').trim();
  return t ? clip(t) : null;
}

const TO_COLUMN = new Set(['Column', 'PrimaryColumn', 'PrimaryGeneratedColumn', 'CreateDateColumn', 'UpdateDateColumn', 'DeleteDateColumn', 'VersionColumn', 'ObjectIdColumn']);
const TO_RELATION = { OneToMany: 'many', ManyToOne: 'one', OneToOne: 'one', ManyToMany: 'many' };

function extractTypeorm(ctx, f, acc) {
  for (const d of f.masked.matchAll(/@Entity\b\s*(?=\()/g)) {
    const call = callAt(f, d.index + d[0].length);
    if (!call) continue;
    const cls = classAfter(f, call.close + 1);
    if (!cls) continue;
    let table = null;
    const a0 = call.args[0];
    if (a0) {
      if (f.masked[a0.a] === '{') {
        const nv = objProp(f, a0, 'name');
        table = nv ? strValue(ctx, f, nv.a, nv.b) : null;
      } else table = strValue(ctx, f, a0.a, a0.b);
    }
    const fields = [];
    const relations = [];
    const joins = [];
    for (const mem of classMembers(f, cls.a, cls.b)) {
      if (/^\s*\(/.test(f.masked.slice(mem.after, mem.after + 40))) continue; // a decorated method
      const colDeco = mem.decos.find((x) => TO_COLUMN.has(x.name));
      const relDeco = mem.decos.find((x) => TO_RELATION[x.name]);
      if (relDeco) {
        let target = null;
        const t0 = relDeco.args[0];
        if (t0) {
          const arrow = /^\(?\s*[\w$]*\s*\)?\s*=>\s*\(?\s*([A-Za-z_$][\w$]*)/.exec(f.clean.slice(t0.a, t0.b));
          target = arrow ? arrow[1] : strValue(ctx, f, t0.a, t0.b);
        }
        const jc = mem.decos.find((x) => x.name === 'JoinColumn');
        let via = null;
        if (jc && jc.args[0]) {
          const nv = objProp(f, jc.args[0], 'name');
          via = nv ? strValue(ctx, f, nv.a, nv.b) : null;
        }
        relations.push({ field: mem.name, kind: TO_RELATION[relDeco.name], target, via: clip(via) });
        if (via && target && TO_RELATION[relDeco.name] === 'one') joins.push({ column: via, target });
      } else if (colDeco) {
        let column = mem.name;
        for (const arg of colDeco.args) {
          const nv = objProp(f, arg, 'name');
          const v = nv ? strValue(ctx, f, nv.a, nv.b) : null;
          if (v) column = v;
        }
        fields.push({ name: mem.name, type: memberType(f, mem), pk: colDeco.name.startsWith('Primary'), fk: null, column });
      }
    }
    for (const j of joins) for (const fl of fields) if (fl.column === j.column) fl.fk = j.target;
    acc.entities.push({
      orm: 'typeorm',
      name: cls.name,
      table: clip(table),
      fields: fields.slice(0, MAX_FIELDS).map(({ column, ...rest }) => rest),
      relations: relations.slice(0, MAX_FIELDS),
      evidence: evidence(f, d.index, cls.end),
    });
  }
}

function extractDrizzle(ctx, f, acc, drizzle) {
  const re = new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*(?:pg|mysql|sqlite|singlestore)Table\\s*(?=\\()`, 'g');
  for (const d of f.masked.matchAll(re)) {
    const call = callAt(f, d.index + d[0].length);
    if (!call) continue;
    const table = call.args[0] ? strValue(ctx, f, call.args[0].a, call.args[0].b) : null;
    const cols = call.args[1];
    if (table === null || !cols || f.masked[cols.a] !== '{') {
      acc.skipped.entities++;
      continue;
    }
    const fields = [];
    for (const p of splitTop(f.masked, cols.a + 1, cols.b - 1)) {
      const k = /^\s*(?:['"]([\w$-]+)['"]|([\w$]+))\s*:\s*/.exec(f.clean.slice(p.a, p.b));
      if (!k) continue;
      const vStart = p.a + k[0].length;
      const t = new RegExp(`^(${ID})\\s*\\(`).exec(f.masked.slice(vStart, p.b));
      if (!t) continue;
      const chain = f.masked.slice(vStart, p.b);
      const ref = /\.\s*references\s*\(/.exec(chain);
      let fk = null;
      if (ref) {
        const rc = callAt(f, vStart + ref.index + ref[0].length - 1);
        const tgt = rc && rc.args[0] ? new RegExp(`=>\\s*\\(?\\s*(${ID})\\s*\\.\\s*(${ID})`).exec(f.clean.slice(rc.args[0].a, rc.args[0].b)) : null;
        if (tgt) fk = clip(`${tgt[1]}.${tgt[2]}`);
      }
      fields.push({ name: k[1] ?? k[2], type: t[1], pk: /\.\s*primaryKey\s*\(/.test(chain), fk });
    }
    const item = { orm: 'drizzle', name: d[1], table: clip(table), fields: fields.slice(0, MAX_FIELDS), relations: [], evidence: evidence(f, d.index, call.close + 1) };
    acc.entities.push(item);
    drizzle.push({ f, item });
  }
}

// Mongoose: `const S = new Schema({...})` (or `new mongoose.Schema({...})`) bound to a name, and `model('Name', S)` /
// `mongoose.model('Name', S[, 'collection'])` give a collection row. Only files that import or require mongoose are
// read. Fields are the top-level keys of the schema object: the type is the declared identifier (`String`,
// `Schema.Types.ObjectId`) written bare or as `{ type: X }`, a `ref: 'Model'` beside it is the foreign key. A nested
// object, an array or any other type expression is named and its type left null: nested schemas are not expanded.
// A model bound to a schema this file does not declare is read through one hop only: a relative named import of an
// exported `new Schema` binding in the imported file (the evidence is the schema statement in its own file); anything
// else is skipped and counted, never guessed.
const MONGOOSE_RE = /\bfrom\s*['"]mongoose['"]|\brequire\s*\(\s*['"]mongoose['"]\s*\)/;
const DOTTED_ID_RE = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/;

/** The `new Schema({...})` bindings declared in a file: name -> {fields, evidence, exported}. */
function mongooseSchemas(ctx, f) {
  const schemas = new Map();
  const decl = new RegExp(`(\\bexport\\s+)?\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*new\\s+(?:mongoose\\s*\\.\\s*)?Schema\\s*(?:<[^>(]*>)?\\s*(?=\\()`, 'g');
  for (const d of f.masked.matchAll(decl)) {
    const call = callAt(f, d.index + d[0].length);
    if (!call || !call.args[0] || f.masked[call.args[0].a] !== '{') continue;
    const fields = [];
    for (const p of splitTop(f.masked, call.args[0].a + 1, call.args[0].b - 1)) {
      const k = /^\s*(?:['"]([\w$-]+)['"]|([\w$]+))\s*:\s*/.exec(f.clean.slice(p.a, p.b));
      if (!k) continue;
      const v = { a: p.a + k[0].length, b: p.b };
      let typeText = null;
      let ref = null;
      if (f.masked[v.a] === '{') {
        const t = objProp(f, v, 'type');
        if (t) typeText = textOf(f, t);
        const r = objProp(f, v, 'ref');
        if (r) ref = strValue(ctx, f, r.a, r.b);
      } else {
        typeText = textOf(f, v);
      }
      const type = typeText !== null && DOTTED_ID_RE.test(typeText) ? clip(typeText.replace(/\s+/g, '')) : null;
      fields.push({ name: k[1] ?? k[2], type, pk: false, fk: type !== null && ref ? clip(ref) : null });
    }
    const name = d[2];
    const exported =
      !!d[1] ||
      new RegExp(`\\bexport\\s*\\{[^}]*\\b${name.replace(/\$/g, '\\$')}\\b[^}]*\\}`).test(f.masked) ||
      new RegExp(`\\bexports\\s*\\.\\s*${name.replace(/\$/g, '\\$')}\\s*=`).test(f.masked);
    schemas.set(name, { fields: fields.slice(0, MAX_FIELDS), evidence: evidence(f, d.index + (d[1] ? d[1].length : 0), call.close + 1), exported });
  }
  return schemas;
}

function extractMongoose(ctx, f, acc) {
  if (!MONGOOSE_RE.test(f.clean)) return;
  const schemas = mongooseSchemas(ctx, f);
  const seen = new Set();
  for (const m of f.masked.matchAll(/\bmodel\s*(?:<[^>(]*>)?\s*(?=\()/g)) {
    // a bare model(...) or mongoose.model(...); a method of any other receiver is not read
    const before = f.masked.slice(Math.max(0, m.index - 20), m.index);
    if (/\.\s*$/.test(before) && !/\bmongoose\s*\.\s*$/.test(before)) continue;
    const call = callAt(f, m.index + m[0].length);
    if (!call || call.args.length < 2) continue;
    const name = strValue(ctx, f, call.args[0].a, call.args[0].b);
    const schemaName = textOf(f, call.args[1]);
    if (name === null || !new RegExp(`^${ID}$`).test(schemaName)) continue;
    let schema = schemas.get(schemaName);
    if (!schema) {
      const imp = f.imports.get(schemaName);
      const target = imp && imp.name !== 'default' ? resolveModule(ctx, f.path, imp.spec) : null;
      const found = target ? mongooseSchemas(ctx, ctx.byPath.get(target)).get(imp.name) : null;
      if (found && found.exported) schema = found;
    }
    if (!schema) {
      acc.skipped.entities++;
      continue;
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const coll = call.args[2] ? strValue(ctx, f, call.args[2].a, call.args[2].b) : null;
    acc.entities.push({ orm: 'mongoose', name: clip(name), table: clip(coll ?? name), kind: 'collection', provenance: 'declared', fields: schema.fields, relations: [], evidence: schema.evidence });
  }
}

// Knex migrations: `knex.schema.createTable('t', (table) => { table.string('name') ... })` is a table with the fields
// its callback declares; `alterTable('t', ...)` of a table an earlier migration (path order, so timestamp order)
// created adds or drops columns. Only the `up` part of a migration is read: the `down` part undoes it. The column
// type is the builder method (increments, string, integer, ...); `increments` and `.primary()` mark the key,
// `.references('col').inTable('t')` or `.references('t.col')` the foreign key (also through `table.foreign('col')`),
// `timestamps()` adds created_at and updated_at. A table or column name that is not a literal is skipped and counted.
const KNEX_NOT_COLUMN = new Set([
  'index', 'unique', 'primary', 'foreign', 'dropColumn', 'dropColumns', 'dropForeign', 'dropPrimary', 'dropUnique', 'dropIndex',
  'dropTimestamps', 'dropChecks', 'renameColumn', 'comment', 'engine', 'charset', 'collate', 'inherits', 'check', 'setNullable',
  'dropNullable', 'queryContext', 'fulltext', 'dropTimestamps',
]);
const KNEX_PK_METHODS = new Set(['increments', 'bigIncrements']);

function knexParam(f, p) {
  if (!p) return null;
  const m = new RegExp(`^(?:async\\s*)?(?:function\\s*(?:${ID})?\\s*\\(\\s*(${ID})|\\(\\s*(${ID})[^)]*\\)\\s*=>|(${ID})\\s*=>)`).exec(f.clean.slice(p.a, p.b));
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

/** The `.name(args)` calls chained after the call closing at `close`: [{name, call}]. */
function chainAfter(f, close) {
  const out = [];
  let pos = close + 1;
  for (;;) {
    const m = new RegExp(`^\\s*\\.\\s*(${ID})\\s*(?=\\()`).exec(f.masked.slice(pos, pos + 200));
    if (!m) return out;
    const call = callAt(f, pos + m[0].length);
    if (!call) return out;
    out.push({ name: m[1], call });
    pos = call.close + 1;
  }
}

function knexReference(ctx, f, chain) {
  const ref = chain.find((c) => c.name === 'references');
  if (!ref || !ref.call.args[0]) return null;
  const a = strValue(ctx, f, ref.call.args[0].a, ref.call.args[0].b);
  if (a === null) return null;
  if (a.includes('.')) return clip(a);
  const into = chain.find((c) => c.name === 'inTable');
  const t = into && into.call.args[0] ? strValue(ctx, f, into.call.args[0].a, into.call.args[0].b) : null;
  return t ? clip(`${t}.${a}`) : null;
}

function extractKnex(ctx, f, acc, tables) {
  if (!/\bschema\b/.test(f.masked)) return;
  const downAt = f.masked.search(/\b(?:exports\.down|(?:function|const)\s+down)\b/);
  const upAt = f.masked.search(/\b(?:exports\.up|(?:function|const)\s+up)\b/);
  const limit = downAt > upAt && upAt >= 0 ? downAt : Infinity;
  const re = /\.\s*(createTable|createTableIfNotExists|alterTable)\s*(?=\()/g;
  for (const d of f.masked.matchAll(re)) {
    if (d.index > limit) continue;
    const call = callAt(f, d.index + d[0].length);
    if (!call) continue;
    const create = d[1] !== 'alterTable';
    const table = call.args[0] ? strValue(ctx, f, call.args[0].a, call.args[0].b) : null;
    const param = knexParam(f, call.args[1]);
    if (table === null || param === null) {
      acc.skipped.entities++;
      continue;
    }
    let t = tables.get(table.toLowerCase());
    if (create) {
      if (t && t.f === f && t.at === d.index) continue;
      t = { table: clip(table), fields: [], f, at: d.index, evidence: evidence(f, d.index, call.close + 1) };
      tables.set(table.toLowerCase(), t);
    } else if (!t) continue; // altered here, created where this scan cannot see: no declaration to extend
    const field = (name) => t.fields.find((x) => x.name === name);
    const put = (name, type, pk, fk) => {
      const had = field(name);
      if (had) Object.assign(had, { type, pk: had.pk || pk, fk: fk ?? had.fk });
      else t.fields.push({ name, type, pk, fk: fk ?? null });
    };
    const names = (p) => (p ? [...f.clean.slice(p.a, p.b).matchAll(/['"]([^'"\s]+)['"]/g)].map((x) => x[1]) : []);
    const body = new RegExp(`(?<![\\w$.])${param.replace(/\$/g, '\\$')}\\s*\\.\\s*(${ID})\\s*(?=\\()`, 'g');
    const bodyText = f.masked.slice(call.args[1].a, call.args[1].b);
    for (const c of bodyText.matchAll(body)) {
      const open = call.args[1].a + c.index + c[0].length;
      const m = callAt(f, open);
      if (!m) continue;
      const chain = chainAfter(f, m.close);
      const a0 = m.args[0];
      if (c[1] === 'timestamps') {
        put('created_at', 'timestamp', false, null);
        put('updated_at', 'timestamp', false, null);
      } else if (c[1] === 'primary') {
        for (const n of names(a0)) if (field(n)) field(n).pk = true;
      } else if (c[1] === 'foreign') {
        const n = a0 ? strValue(ctx, f, a0.a, a0.b) : null;
        const fk = knexReference(ctx, f, chain);
        if (n && fk && field(n)) field(n).fk = fk;
      } else if (c[1] === 'dropColumn') {
        const n = a0 ? strValue(ctx, f, a0.a, a0.b) : null;
        if (n) t.fields = t.fields.filter((x) => x.name !== n);
      } else if (!KNEX_NOT_COLUMN.has(c[1])) {
        const n = a0 ? strValue(ctx, f, a0.a, a0.b) : null;
        if (n === null) {
          acc.skipped.entities++;
          continue;
        }
        const type = c[1] === 'specificType' && m.args[1] ? strValue(ctx, f, m.args[1].a, m.args[1].b) ?? c[1] : c[1];
        put(n, clip(type), KNEX_PK_METHODS.has(c[1]) || chain.some((x) => x.name === 'primary'), knexReference(ctx, f, chain));
      }
    }
  }
}

function drizzleRelations(ctx, f, drizzle) {
  for (const d of f.masked.matchAll(/(?<![\w$.])relations\s*(?=\()/g)) {
    const call = callAt(f, d.index + d[0].length);
    if (!call || call.args.length < 2) continue;
    const owner = identText(f, call.args[0]);
    const mine = drizzle.filter((e) => e.item.name === owner);
    const ent = mine.find((e) => e.f === f) ?? (mine.length === 1 ? mine[0] : null);
    if (!ent) continue;
    const cb = call.args[1];
    const arrow = f.masked.indexOf('=>', cb.a);
    if (arrow < 0 || arrow >= cb.b) continue;
    let o = arrow + 2;
    while (o < cb.b && /[\s(]/.test(f.masked[o])) o++;
    if (f.masked[o] !== '{') continue;
    const oc = matchClose(f.masked, o);
    if (oc < 0) continue;
    for (const p of splitTop(f.masked, o + 1, oc)) {
      const k = /^\s*([\w$]+)\s*:\s*/.exec(f.clean.slice(p.a, p.b));
      if (!k) continue;
      const vs = p.a + k[0].length;
      const kind = /^(one|many)\s*\(/.exec(f.masked.slice(vs, p.b));
      if (!kind) continue;
      const rc = callAt(f, vs + kind[0].length - 1);
      if (!rc || !rc.args[0]) continue;
      let via = null;
      const fieldsArg = rc.args[1] && rc.args[1].b > rc.args[1].a ? objProp(f, rc.args[1], 'fields') : null;
      if (fieldsArg && f.masked[fieldsArg.a] === '[') {
        const cols = splitTop(f.masked, fieldsArg.a + 1, fieldsArg.b - 1).map((c) => textOf(f, c).replace(/^[\w$]+\./, ''));
        via = cols.length ? cols.join(',') : null;
      }
      ent.item.relations.push({ field: k[1], kind: kind[1], target: identText(f, rc.args[0]), via: clip(via) });
    }
  }
}

function extractPrisma(path, src, acc) {
  const lines = src.split('\n');
  const stripped = lines.map((l) => l.replace(/\/\/.*$/, '').replace(/\r$/, ''));
  const models = new Set();
  const enums = new Set();
  for (const l of stripped) {
    const m = /^\s*(model|enum)\s+(\w+)\s*\{/.exec(l);
    if (m) (m[1] === 'model' ? models : enums).add(m[2]);
  }
  for (let i = 0; i < stripped.length; i++) {
    const h = /^\s*model\s+(\w+)\s*\{/.exec(stripped[i]);
    if (!h) continue;
    let j = i + 1;
    while (j < stripped.length && !/^\s*\}/.test(stripped[j])) j++;
    if (j >= stripped.length) {
      acc.skipped.entities++;
      continue;
    }
    const fields = [];
    const relations = [];
    const fkOf = new Map();
    let table = h[1];
    const compositeIds = new Set();
    for (let k = i + 1; k < j; k++) {
      const line = stripped[k];
      const map = /@@map\s*\(\s*["']([^"']+)["']/.exec(line);
      if (map) table = map[1];
      const comp = /@@id\s*\(\s*\[([^\]]*)\]/.exec(line);
      if (comp) for (const c of comp[1].split(',')) compositeIds.add(c.trim());
      if (/^\s*@@/.test(line)) continue;
      const fm = /^\s*([A-Za-z_]\w*)\s+([A-Za-z_]\w*)(\[\])?(\?)?(?:\s+(.*))?$/.exec(line);
      if (!fm) continue;
      const [, name, base, list, opt, rest = ''] = fm;
      if (models.has(base) && !enums.has(base)) {
        const rel = /@relation\s*\(([^)]*)\)/.exec(rest);
        const fl = rel ? /fields:\s*\[([^\]]*)\]/.exec(rel[1]) : null;
        const rf = rel ? /references:\s*\[([^\]]*)\]/.exec(rel[1]) : null;
        const own = fl ? fl[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
        const refs = rf ? rf[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
        own.forEach((col, n) => fkOf.set(col, refs[n] ? `${base}.${refs[n]}` : null));
        relations.push({ field: name, kind: list ? 'many' : 'one', target: base, via: own.length ? own.join(',') : null });
      } else {
        fields.push({ name, type: clip(`${base}${list ?? ''}${opt ?? ''}`), pk: /@id\b/.test(rest), fk: null });
      }
    }
    for (const fl of fields) {
      if (compositeIds.has(fl.name)) fl.pk = true;
      fl.fk = fkOf.get(fl.name) ?? null;
    }
    acc.entities.push({
      orm: 'prisma',
      name: h[1],
      table: clip(table),
      fields: fields.slice(0, MAX_FIELDS),
      relations: relations.slice(0, MAX_FIELDS),
      evidence: [{ path, lines: j > i ? `${i + 1}-${j + 1}` : `${i + 1}` }],
    });
    i = j;
  }
}

// ---------------------------------------------------------------------------------------------
// OpenAPI documents.

const scalar = (s) => {
  const t = String(s).replace(/\s+#.*$/, '').trim();
  const q = /^(['"])(.*)\1$/.exec(t);
  return q ? q[2] : t;
};

function openapiYaml(path, src, acc) {
  const rows = [];
  src.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (/^\s*(#.*)?$/.test(line)) return;
    rows.push({ n: i + 1, indent: line.length - line.trimStart().length, text: line.trim() });
  });
  const blockEnd = (i) => {
    let j = i + 1;
    while (j < rows.length && rows[j].indent > rows[i].indent) j++;
    return j; // exclusive
  };
  const top = (key) => rows.findIndex((r) => r.indent === 0 && r.text.startsWith(`${key}:`));
  const specIdx = [top('openapi'), top('swagger')].find((x) => x >= 0);
  if (specIdx === undefined) return acc.skipped.openapi++;
  const direct = (from, to, indent) => rows.slice(from, to).filter((r) => r.indent === indent);
  const childIndent = (i, j) => (j > i + 1 ? rows[i + 1].indent : -1);

  const doc = { title: null, version: null, specVersion: scalar(rows[specIdx].text.slice(rows[specIdx].text.indexOf(':') + 1)), servers: [], operations: [], schemas: [] };
  const info = top('info');
  if (info >= 0) {
    const end = blockEnd(info);
    for (const r of direct(info + 1, end, childIndent(info, end))) {
      const m = /^(title|version):\s*(.*)$/.exec(r.text);
      if (m) doc[m[1]] = clip(scalar(m[2]));
    }
  }
  const servers = top('servers');
  if (servers >= 0) {
    for (const r of rows.slice(servers + 1, blockEnd(servers))) {
      const m = /^(?:-\s*)?url:\s*(.+)$/.exec(r.text);
      if (m) doc.servers.push(clip(scalar(m[1])));
    }
  }
  const paths = top('paths');
  if (paths >= 0) {
    const pEnd = blockEnd(paths);
    for (let i = paths + 1; i < pEnd; i++) {
      if (rows[i].indent !== childIndent(paths, pEnd)) continue;
      const pm = /^(['"]?)(\/[^'"]*|\*)\1:\s*$/.exec(rows[i].text);
      if (!pm) continue;
      const iEnd = blockEnd(i);
      const mi = childIndent(i, iEnd);
      for (let j = i + 1; j < iEnd; j++) {
        if (rows[j].indent !== mi) continue;
        const mm = /^(\w+):/.exec(rows[j].text);
        if (!mm || !HTTP_METHODS.includes(mm[1].toLowerCase())) continue;
        const oEnd = blockEnd(j);
        let operationId = null;
        for (const r of direct(j + 1, oEnd, childIndent(j, oEnd))) {
          const om = /^operationId:\s*(.+)$/.exec(r.text);
          if (om) operationId = clip(scalar(om[1]));
        }
        const last = rows[oEnd - 1].n;
        doc.operations.push({ method: mm[1].toUpperCase(), url: clip(pm[2]), operationId, evidence: [{ path, lines: last > rows[j].n ? `${rows[j].n}-${last}` : `${rows[j].n}` }] });
      }
    }
  }
  const names = new Set();
  for (const [parent, child] of [['components', 'schemas'], [null, 'definitions']]) {
    const p = parent ? top(parent) : 0;
    const from = parent ? (p >= 0 ? p + 1 : -1) : 0;
    if (from < 0) continue;
    const to = parent ? blockEnd(p) : rows.length;
    const baseIndent = parent ? (childIndent(p, to)) : 0;
    const s = rows.findIndex((r, idx) => idx >= from && idx < to && r.indent === baseIndent && r.text === `${child}:`);
    if (s < 0) continue;
    const sEnd = blockEnd(s);
    for (const r of direct(s + 1, sEnd, childIndent(s, sEnd))) {
      const m = /^(['"]?)([^'"\s:]+)\1:/.exec(r.text);
      if (m) names.add(clip(m[2]));
    }
  }
  doc.schemas = [...names].sort(byCodeUnit);
  return finishDoc(path, doc, rows.length ? rows[rows.length - 1].n : 1, acc);
}

function openapiJson(path, src, acc) {
  let j;
  try {
    j = JSON.parse(src);
  } catch {
    return acc.skipped.openapi++;
  }
  const spec = j && typeof j === 'object' ? j.openapi ?? j.swagger : undefined;
  if (typeof spec !== 'string') return acc.skipped.openapi++;
  const lineAt = (off) => src.slice(0, off).split('\n').length;
  const doc = {
    title: clip(j.info?.title ?? null),
    version: clip(j.info?.version ?? null),
    specVersion: spec,
    servers: Array.isArray(j.servers) ? j.servers.map((s) => clip(s?.url)).filter((u) => typeof u === 'string') : [],
    operations: [],
    schemas: Object.keys(j.components?.schemas ?? j.definitions ?? {}).sort(byCodeUnit).map(clip),
  };
  let from = Math.max(0, src.indexOf('"paths"'));
  for (const url of Object.keys(j.paths ?? {})) {
    const at = src.indexOf(JSON.stringify(url), from);
    if (at >= 0) from = at;
    for (const method of Object.keys(j.paths[url] ?? {})) {
      if (!HTTP_METHODS.includes(method.toLowerCase())) continue;
      const m = new RegExp(`"${method}"\\s*:`).exec(src.slice(from));
      const line = lineAt(m ? from + m.index : from);
      const id = j.paths[url][method]?.operationId;
      doc.operations.push({ method: method.toUpperCase(), url: clip(url), operationId: typeof id === 'string' ? clip(id) : null, evidence: [{ path, lines: `${line}` }] });
    }
  }
  return finishDoc(path, doc, src.replace(/\s+$/, '').split('\n').length, acc);
}

function finishDoc(path, doc, lastLine, acc) {
  const dropped = Math.max(0, doc.operations.length - MAX_NESTED);
  const item = { ...doc, operations: doc.operations.slice(0, MAX_NESTED), evidence: [{ path, lines: lastLine > 1 ? `1-${lastLine}` : '1' }] };
  if (dropped) item.truncated = dropped;
  acc.openapi.push(item);
}

// ---------------------------------------------------------------------------------------------
// BullMQ queues.

/**
 * The name of a queue from the first argument of `new Queue(...)` / `new Worker(...)`: the literal, else the constant it
 * names (same file, imported, or an OBJ.key member), else the identifier text of a constant-like name (NAME_CONST) or a
 * dotted one (config.queues.audit). A lowercase bare identifier is a parameter or an unresolved import: for a Worker
 * (`worker` set) the queue is named after the file - the one consumer its file defines; for a Queue it is null, since
 * a file name would merge different queues of one file and pair with no Worker.
 * null when the argument is no identifier at all (a call, an expression): that is skipped, never guessed.
 */
function queueNameOf(ctx, f, arg, { worker = false } = {}) {
  if (!arg) return null;
  const v = strValue(ctx, f, arg.a, arg.b);
  if (v !== null) return v;
  const text = textOf(f, arg).replace(/\s+/g, '');
  if (new RegExp(`^${ID}(?:\\.${ID})+$`).test(text) || /^[A-Z][A-Z0-9_]*$/.test(text)) return text;
  if (worker && new RegExp(`^${ID}$`).test(text)) return f.path.replace(/\.[^./]+$/, '');
  return null;
}

function extractQueues(ctx, acc) {
  const queues = new Map(); // name -> item
  const get = (name) => {
    if (!queues.has(name)) queues.set(name, { name: clip(name), decl: [], producers: [], workers: [] });
    return queues.get(name);
  };
  const generic = '(?:<[^>()]*>)?';
  for (const f of ctx.files) {
    const re = new RegExp(`(?:\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*)?\\bnew\\s+Queue\\s*${generic}\\s*(?=\\()`, 'g');
    for (const d of f.masked.matchAll(re)) {
      const call = callAt(f, d.index + d[0].length);
      if (!call) continue;
      const name = queueNameOf(ctx, f, call.args[0]);
      if (name === null) {
        acc.skipped.queues++;
        continue;
      }
      if (d[1]) f.queueVars.set(d[1], name);
      get(name).decl.push({ f, ev: evidence(f, d.index, call.close + 1) });
    }
  }
  for (const f of ctx.files) {
    const wre = new RegExp(`\\bnew\\s+Worker\\s*${generic}\\s*(?=\\()`, 'g');
    for (const d of f.masked.matchAll(wre)) {
      const call = callAt(f, d.index + d[0].length);
      if (!call) continue;
      const name = queueNameOf(ctx, f, call.args[0], { worker: true });
      if (name === null) {
        acc.skipped.queues++;
        continue;
      }
      const cv = call.args[2] ? objProp(f, call.args[2], 'concurrency') : null;
      const num = cv ? /^\d+$/.exec(textOf(f, cv)) : null;
      get(name).workers.push({ handler: identText(f, call.args[1]), concurrency: num ? Number(num[0]) : null, evidence: evidence(f, d.index, call.close + 1) });
    }
    // a FlowProducer has no name of its own: the row is named for its file
    for (const d of f.masked.matchAll(/\bnew\s+FlowProducer\s*(?=\()/g)) {
      const call = callAt(f, d.index + d[0].length);
      if (call) get(`flow:${f.path.replace(/\.[^./]+$/, '')}`).decl.push({ f, ev: evidence(f, d.index, call.close + 1) });
    }
    const pre = new RegExp(`(?<![\\w$.])(${ID})\\s*\\.\\s*(addBulk|add)\\s*(?=\\()`, 'g');
    for (const d of f.masked.matchAll(pre)) {
      const o = origin(ctx, f, d[1]);
      const qname = o ? o.file.queueVars.get(o.name) : undefined;
      if (qname === undefined) continue; // not a known queue: no guess
      const call = callAt(f, d.index + d[0].length);
      if (!call || !call.args[0]) continue;
      let job = null;
      if (d[2] === 'add') {
        job = strValue(ctx, f, call.args[0].a, call.args[0].b);
        if (job === null) {
          acc.skipped.queues++;
          continue;
        }
      }
      get(qname).producers.push({ job: clip(job), evidence: evidence(f, d.index, call.close + 1) });
    }
  }
  const keyOf = (e) => [e.path, Number(e.lines.split('-')[0])];
  const cmp = (a, b) => {
    const [pa, la] = keyOf(a.evidence[0]);
    const [pb, lb] = keyOf(b.evidence[0]);
    return byCodeUnit(pa, pb) || la - lb;
  };
  for (const q of queues.values()) {
    q.decl.sort((a, b) => cmp({ evidence: a.ev }, { evidence: b.ev }));
    q.producers.sort(cmp);
    q.workers.sort(cmp);
    const dropped = Math.max(0, q.producers.length - MAX_NESTED) + Math.max(0, q.workers.length - MAX_NESTED);
    const item = {
      name: q.name,
      producers: q.producers.slice(0, MAX_NESTED),
      workers: q.workers.slice(0, MAX_NESTED),
      evidence: q.decl.length ? q.decl[0].ev : [(q.workers[0] ?? q.producers[0]).evidence[0]],
    };
    if (dropped) item.truncated = dropped;
    acc.queues.push(item);
  }
}

// ---------------------------------------------------------------------------------------------
// ORM calls (P13.10): which entity or table a query call touches and the CRUD letters of its method, read as text.
// Drizzle `db.select().from(x)`, `db.insert(x)`, `db.update(x)`, `db.delete(x)`, `db.query.x.findMany()`; Prisma
// `prisma.x.findMany()` and the other delegate methods; TypeORM `repo.find()`/`save()`/`insert()`/`update()`/`delete()` on
// an injected or typed `Repository<X>` or on `getRepository(X)`. A row is {orm, target, ops, evidence}: the target is the
// table (Drizzle), the model (Prisma) or the entity class (TypeORM) the call names, and only a literal or an
// identifier the scan resolved to a declared table, model or entity makes a row; any other target is counted in
// `skipped.ormCalls`. A receiver is an ORM handle by how it was declared or typed, never by its method name alone.

const CRUD = 'CRUD';
const crud = (ops) => [...CRUD].filter((c) => ops.includes(c)).join('');
const PRISMA_OPS = {
  findMany: 'R', findFirst: 'R', findUnique: 'R', findFirstOrThrow: 'R', findUniqueOrThrow: 'R', count: 'R', aggregate: 'R', groupBy: 'R',
  create: 'C', createMany: 'C', createManyAndReturn: 'C',
  update: 'U', updateMany: 'U', updateManyAndReturn: 'U', upsert: 'CU',
  delete: 'D', deleteMany: 'D',
};
const TYPEORM_OPS = {
  find: 'R', findOne: 'R', findBy: 'R', findOneBy: 'R', findOneOrFail: 'R', findOneByOrFail: 'R', findAndCount: 'R', findAndCountBy: 'R',
  count: 'R', countBy: 'R', exist: 'R', exists: 'R', existsBy: 'R', sum: 'R', average: 'R', minimum: 'R', maximum: 'R',
  insert: 'C', save: 'CU', upsert: 'CU', update: 'U', increment: 'U', decrement: 'U', restore: 'U',
  delete: 'D', remove: 'D', softDelete: 'D', softRemove: 'D',
};
const DRIZZLE_RECEIVERS = '(?:db|database|tx|trx)';
const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);
const upperFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const lastSegment = (t) => t.slice(t.lastIndexOf('.') + 1);

/** The row of one recognised call, or a skip: `target` null counts in skipped.ormCalls. */
function ormRow(acc, f, orm, target, ops, a, b) {
  if (target === null || target === undefined) {
    acc.skipped.ormCalls++;
    return;
  }
  acc.ormCalls.push({ orm, target: clip(target), ops: crud(ops), evidence: evidence(f, a, b) });
}

function extractOrmCalls(ctx, acc, drizzle) {
  const models = new Map(acc.entities.filter((e) => e.orm === 'prisma').map((e) => [lowerFirst(e.name), e.name]));
  const classes = new Map(acc.entities.filter((e) => e.orm === 'typeorm').map((e) => [e.name, e]));
  const tablesByVar = new Map();
  for (const t of drizzle) {
    if (!tablesByVar.has(t.item.name)) tablesByVar.set(t.item.name, []);
    tablesByVar.get(t.item.name).push(t);
  }
  const inDrizzle = drizzle.length > 0;

  // names the scan knows hold a PrismaClient anywhere in the repository: `db` in lib/db.ts is imported as `db` elsewhere
  const prismaVars = new Set(['prisma', 'prismaClient']);
  for (const f of ctx.files) {
    for (const m of f.masked.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*new\\s+PrismaClient\\b`, 'g'))) prismaVars.add(m[1]);
    for (const m of f.masked.matchAll(new RegExp(`(${ID})\\s*[?!]?\\s*:\\s*(?:Prisma(?:Client|Service)|PrismaClient)\\b`, 'g'))) prismaVars.add(m[1]);
  }

  /** The Drizzle table a table argument names (an identifier or schema.name member), or null. */
  const drizzleTable = (f, arg) => {
    const t = arg ? identText(f, arg) : null;
    if (t === null) return null;
    const name = lastSegment(t);
    const o = t.includes('.') ? null : origin(ctx, f, t);
    const exact = o ? (tablesByVar.get(o.name) ?? []).find((x) => x.f === o.file) : undefined;
    const hits = exact ? [exact] : tablesByVar.get(name) ?? [];
    return hits.length === 1 ? hits[0].item.table : null;
  };

  for (const f of ctx.files) {
    const drizzleHere = inDrizzle || /\bdrizzle-orm\b/.test(f.src);

    // --- Drizzle
    if (drizzleHere) {
      const recv = `(?<![\\w$.])(?:this\\s*\\.\\s*)?${DRIZZLE_RECEIVERS}\\s*\\.\\s*`;
      for (const d of f.masked.matchAll(new RegExp(`${recv}(select|selectDistinct|selectDistinctOn)\\s*(?=\\()`, 'g'))) {
        const head = callAt(f, d.index + d[0].length);
        if (!head) continue;
        // the table is the argument of the `.from(...)` that follows in the same chain
        let pos = head.close + 1;
        let from = null;
        for (;;) {
          const link = /^\s*\.\s*([A-Za-z_$][\w$]*)\s*(?=\()/.exec(f.masked.slice(pos));
          if (!link) break;
          const call = callAt(f, pos + link[0].length);
          if (!call) break;
          if (link[1] === 'from') {
            from = call;
            break;
          }
          pos = call.close + 1;
        }
        if (from === null) continue; // a select with no from: not a table read this scan can name
        ormRow(acc, f, 'drizzle', drizzleTable(f, from.args[0]), 'R', d.index, from.close + 1);
      }
      for (const [method, ops] of [['insert', 'C'], ['update', 'U'], ['delete', 'D']]) {
        for (const d of f.masked.matchAll(new RegExp(`${recv}${method}\\s*(?=\\()`, 'g'))) {
          const call = callAt(f, d.index + d[0].length);
          if (!call) continue;
          ormRow(acc, f, 'drizzle', drizzleTable(f, call.args[0]), ops, d.index, call.close + 1);
        }
      }
      for (const d of f.masked.matchAll(new RegExp(`${recv}query\\s*\\.\\s*(${ID})\\s*\\.\\s*(findMany|findFirst)\\s*(?=\\()`, 'g'))) {
        const call = callAt(f, d.index + d[0].length);
        if (!call) continue;
        const hits = tablesByVar.get(d[1]) ?? [];
        ormRow(acc, f, 'drizzle', hits.length === 1 ? hits[0].item.table : null, 'R', d.index, call.close + 1);
      }
    }

    // --- Prisma: prisma.<model>.<method>(...); a name starting with $ is a client method, not a model
    const recvNames = new Set(prismaVars);
    if (/\$transaction\s*\(/.test(f.masked)) recvNames.add('tx');
    const prismaRe = new RegExp(`(?<![\\w$.])(?:this\\s*\\.\\s*)?(${[...recvNames].sort(byCodeUnit).join('|')})\\s*\\.\\s*([A-Za-z_]\\w*)\\s*\\.\\s*(${Object.keys(PRISMA_OPS).join('|')})\\s*(?=\\()`, 'g');
    for (const d of f.masked.matchAll(prismaRe)) {
      const call = callAt(f, d.index + d[0].length);
      if (!call) continue;
      // with the schema in the checkout the delegate must name one of its models; without it Prisma's own rule
      // (model User is prisma.user) names the model
      const target = models.size ? models.get(d[2]) ?? null : upperFirst(d[2]);
      ormRow(acc, f, 'prisma', target, PRISMA_OPS[d[3]], d.index, call.close + 1);
    }

    // --- TypeORM: handles by declaration, then calls on them; getRepository(X).method() inline
    const entityOf = (a) => {
      if (!a) return null;
      const lit = f.strAt.get(a.a);
      const name = lit ? (lit.closed && !lit.tpl && lit.end === a.b ? lit.value : null) : identText(f, a);
      if (name === null) return null;
      const hit = classes.get(name) ?? [...classes.values()].find((e) => typeof e.table === 'string' && e.table.toLowerCase() === name.toLowerCase());
      return hit ? hit.name : null;
    };
    const handles = new Map(); // variable or property name -> entity class, or null when unresolved
    const note = (name, target) => handles.set(name, handles.has(name) && handles.get(name) !== target ? null : target);
    for (const d of f.masked.matchAll(new RegExp(`@InjectRepository\\s*(?=\\()`, 'g'))) {
      const call = callAt(f, d.index + d[0].length);
      if (!call) continue;
      const name = new RegExp(`^\\s*(?:(?:private|public|protected|readonly)\\s+)*(${ID})\\s*[?!]?\\s*:`).exec(f.masked.slice(call.close + 1, call.close + 120));
      if (name) note(name[1], entityOf(call.args[0]));
    }
    for (const m of f.masked.matchAll(new RegExp(`(${ID})\\s*[?!]?\\s*:\\s*Repository\\s*<\\s*(${ID})\\s*>`, 'g'))) {
      if (!handles.has(m[1])) note(m[1], classes.has(m[2]) ? m[2] : null);
    }
    for (const m of f.masked.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=\\n]+)?=\\s*(?:await\\s+)?(?:[\\w$.\\s]*?\\.\\s*)?getRepository\\s*(?=\\()`, 'g'))) {
      const call = callAt(f, m.index + m[0].length);
      if (call) note(m[1], entityOf(call.args[0]));
    }
    if (handles.size) {
      const names = [...handles.keys()].sort(byCodeUnit).join('|');
      const re = new RegExp(`(?<![\\w$.])(?:this\\s*\\.\\s*)?(${names})\\s*\\.\\s*(${Object.keys(TYPEORM_OPS).join('|')})\\s*(?=\\()`, 'g');
      for (const d of f.masked.matchAll(re)) {
        const call = callAt(f, d.index + d[0].length);
        if (call) ormRow(acc, f, 'typeorm', handles.get(d[1]), TYPEORM_OPS[d[2]], d.index, call.close + 1);
      }
    }
    for (const d of f.masked.matchAll(new RegExp(`(?<![\\w$])getRepository\\s*(?=\\()`, 'g'))) {
      const open = callAt(f, d.index + d[0].length);
      if (!open) continue;
      const m = new RegExp(`^\\s*\\.\\s*(${Object.keys(TYPEORM_OPS).join('|')})\\s*(?=\\()`).exec(f.masked.slice(open.close + 1));
      if (!m) continue;
      const call = callAt(f, open.close + 1 + m[0].length);
      if (call) ormRow(acc, f, 'typeorm', entityOf(open.args[0]), TYPEORM_OPS[m[1]], d.index, call.close + 1);
    }
  }
}

// ---------------------------------------------------------------------------------------------

const lineNo = (item) => Number(item.evidence[0].lines.split('-')[0]);

/** Extract the node-backend fragment from `files` (repo-relative paths), reading them through `read`. */
export function extractNodeBackend(files, read) {
  const acc = { skipped: Object.fromEntries(KINDS.map((k) => [k, 0])) };
  for (const k of KINDS) acc[k] = [];
  const sorted = files.slice().sort(byCodeUnit);
  const ctx = { files: [], byPath: new Map() };
  let scanned = 0;
  for (const path of sorted) {
    if (CODE_RE.test(path) && !SKIP_CODE_RE.test(path)) {
      const src = read(path);
      if (typeof src !== 'string') continue;
      const f = parseCode(path, src);
      ctx.files.push(f);
      ctx.byPath.set(path, f);
      scanned++;
    } else if (/\.prisma$/.test(path)) {
      const src = read(path);
      if (typeof src !== 'string') continue;
      scanned++;
      extractPrisma(path, src, acc);
    } else if (OPENAPI_RE.test(path)) {
      const src = read(path);
      if (typeof src !== 'string') continue;
      scanned++;
      if (/\.json$/i.test(path)) openapiJson(path, src, acc);
      else openapiYaml(path, src, acc);
    }
  }

  for (const f of ctx.files) collectRouters(f);
  const found = [];
  const mounts = [];
  const nest = [];
  const drizzle = [];
  for (const f of ctx.files) {
    extractRouterRoutes(ctx, f, acc, found, mounts);
    extractNestRoutes(ctx, f, acc, nest);
    extractTypeorm(ctx, f, acc);
    extractDrizzle(ctx, f, acc, drizzle);
    extractMongoose(ctx, f, acc);
  }
  for (const f of ctx.files) drizzleRelations(ctx, f, drizzle);
  // Knex migrations declare a table where no other ORM does
  const knex = new Map();
  for (const f of ctx.files) extractKnex(ctx, f, acc, knex);
  const declared = new Set(acc.entities.flatMap((e) => [e.table, e.name]).filter((x) => typeof x === 'string').map((x) => x.toLowerCase()));
  for (const [key, t] of [...knex].sort(([a], [b]) => byCodeUnit(a, b))) {
    if (declared.has(key)) continue;
    acc.entities.push({ orm: 'knex', name: t.table, table: t.table, fields: t.fields.slice(0, MAX_FIELDS), relations: [], evidence: t.evidence });
  }

  const prefix = globalPrefix(ctx);
  for (const r of nest) acc.routes.push({ framework: r.framework, method: r.method, url: joinUrl(prefix, r.sub), handler: r.handler, evidence: r.ev });
  for (const r of found) {
    for (const p of prefixesOf(r.key, mounts)) acc.routes.push({ framework: r.framework, method: r.method, url: joinUrl(p, r.sub), handler: r.handler, evidence: r.ev });
  }
  extractOrmCalls(ctx, acc, drizzle);
  extractQueues(ctx, acc);
  acc.envKeys.push(...scanEnvKeys(sorted, read, 'js'));
  acc.clients.push(...scanClients(sorted, read, 'js'));
  const sql = scanJsSql(sorted.filter((p) => CODE_RE.test(p) && !SKIP_CODE_RE.test(p)), read);
  acc.sqlTables.push(...sql.rows);
  acc.skipped.sqlTables += sql.skipped;

  const truncated = {};
  const out = { scanned };
  for (const k of KINDS) {
    // Array.prototype.sort is stable, so items on one line keep their discovery order.
    const items = acc[k].slice().sort((a, b) => byCodeUnit(a.evidence[0].path, b.evidence[0].path) || lineNo(a) - lineNo(b));
    truncated[k] = Math.max(0, items.length - MAX_ITEMS);
    out[k] = items.slice(0, MAX_ITEMS);
  }
  out.skipped = acc.skipped;
  out.truncated = truncated;
  return Object.fromEntries(Object.keys(out).sort(byCodeUnit).map((k) => [k, out[k]]));
}

const plugin = {
  id: 'node-backend',
  detect: (inventory) => detectStacks(inventory.files, inventory.read ?? (() => null)).includes('node-backend'),
  // runs on any repo holding .ts or .js code, whatever the stack labels say: a package.json naming only react
  // can still hold the queues, tables and routes of a backend (the label stays what detect says)
  scans: (inventory) => inventory.files.some((p) => CODE_RE.test(p) && !SKIP_CODE_RE.test(p)),
  extract: extractNodeBackend,
};

export default plugin;

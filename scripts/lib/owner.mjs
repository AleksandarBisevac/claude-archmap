// owner.mjs - the one rule that maps a repo file to the model node that owns it. merge.mjs resolves every
// cross-area link, access row and evidence check through it; the viewer, a file index and evidence checks reuse
// it rather than copy it. Node >= 18, ESM, zero dependencies.

import { matchAny } from './glob.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byId = (a, b) => cmp(String(a.id), String(b.id));
const isSection = (n) => isObj(n) && typeof n.parent === 'string';

/**
 * A resolver `path -> node id | null` over `nodes` (a Map of id -> node): the owner is the node whose `paths` glob
 * matches, the deepest `level` first, then the longest matching glob; sections (nodes with a parent) never own a
 * file; a node's evidence paths are only a fallback when no node's globs match. Results are cached per resolver.
 */
export function nodeResolver(nodes) {
  const all = [...nodes.values()].filter((n) => !isSection(n)).sort(byId);
  const cache = new Map();
  return (path) => {
    if (cache.has(path)) return cache.get(path);
    let best = null;
    let score = null;
    let fallback = null;
    for (const n of all) {
      const hits = list(n.paths).filter((g) => typeof g === 'string' && matchAny([g], path));
      if (hits.length) {
        const s = [Number(n.level) || 0, Math.max(...hits.map((g) => g.length))];
        if (score === null || s[0] > score[0] || (s[0] === score[0] && s[1] > score[1])) {
          best = n.id;
          score = s;
        }
      } else if (fallback === null && list(n.evidence).some((e) => isObj(e) && e.path === path)) fallback = n.id;
    }
    const id = best ?? fallback;
    cache.set(path, id);
    return id;
  };
}

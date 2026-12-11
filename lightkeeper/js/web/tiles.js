/** Map tiles of places and dams (LightKeeper 2.2): half-degree files built by tools/build_map_files.py.
 *  Only the tiles around the view are fetched, each once per build (kept in memory and IndexedDB). When the tile index
 *  can't be read (an older build, or offline with nothing saved) callers fall back to the whole district files. */

import { staticJson } from './aids.js?v=2.2-2';
import { DAY } from './store.js?v=2.2-2';

let indexMemo = null;
const tileMemo = new Map();          // "p81_-148" -> Promise<records[]>
const PREFIX = { places: 'p', dams: 'd' };

/** The tile index, or null when it isn't published (callers then use the district files). */
export function tileIndex() {
  if (!indexMemo) indexMemo = staticJson('tiles/index.json', 30 * 60 * 1000).catch(() => { indexMemo = null; return null; });
  return indexMemo;
}

/** Keys of the published tiles of `kind` that touch [s, w, n, e]. */
export async function tileKeys(kind, [s, w, n, e]) {
  const idx = await tileIndex();
  const have = idx?.[kind];
  if (!have) return null;
  const deg = idx.deg || 0.5;
  const keys = [];
  for (let r = Math.floor(s / deg); r <= Math.floor(n / deg); r++) {
    for (let c = Math.floor(w / deg); c <= Math.floor(e / deg); c++) if (have[`${r}_${c}`]) keys.push(`${r}_${c}`);
  }
  return keys;
}

function loadTile(kind, key, builtAt) {
  const name = `tiles/${PREFIX[kind]}${key}.json`;
  const memoKey = `${kind}:${key}:${builtAt}`;
  if (!tileMemo.has(memoKey)) {
    tileMemo.set(memoKey, staticJson(name, DAY).then((list) => (Array.isArray(list) ? list : [])).catch(() => { tileMemo.delete(memoKey); return null; }));
  }
  return tileMemo.get(memoKey);
}

/** Records of `kind` ('places' | 'dams') in tiles touching the box; null when tiles aren't available here. */
export async function tileRecords(kind, bbox) {
  const keys = await tileKeys(kind, bbox);
  if (!keys) return null;
  const idx = await tileIndex();
  const lists = await Promise.all(keys.map((k) => loadTile(kind, k, idx.built_at)));
  if (lists.some((l) => l === null)) return null;       // a tile failed (offline, not saved): use the district file
  return lists.flat();
}

/** Every tile key of `kind` inside one district's bounds — used by "Save for offline". */
export async function tilesInBounds(kind, bounds) {
  const out = new Set();
  for (const [w, s, e, n] of bounds || []) for (const k of (await tileKeys(kind, [s, w, n, e])) || []) out.add(k);
  return [...out].map((k) => `tiles/${PREFIX[kind]}${k}.json`);
}

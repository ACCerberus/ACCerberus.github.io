/** Aids to Navigation: load from the backend, cluster on the map, list + select in the panel. */

import { api } from './api.js?v=2.2-2';
import { $, el, fmt, toast, panelSkeleton, debounce, setStatus, store } from './ui.js?v=2.2-2';
import { map, layers, aidStyle, aidColor, flyTo, AID_COLORS } from './map.js?v=2.2-2';
import { showDetail, aidRecord, hideDetail, currentDetail } from './detail.js?v=2.2-2';
import { lite, whenChecked, DESKTOP } from './netcheck.js?v=2.2-2';

const TYPES = ['light', 'buoy', 'daybeacon', 'bridge'];
const PAGE = 200;
const state = {
  all: [], byId: new Map(), markers: new Map(), selected: new Map(),
  types: new Set(TYPES), q: '', shown: PAGE, listEl: null, countEl: null, view: null,
  district: null, // district id to show, or null for all
  partial: false,  // Lite mode: only some districts loaded so far
};

/** Restrict the map and list to one district (null = all districts). */
export function setDistrict(id) {
  state.district = id || null;
  state.shown = PAGE;
  refreshMarkers();
  renderList();
  document.dispatchEvent(new CustomEvent('district-changed', { detail: state.district }));
  if (state.partial && (!state.district || !state.all.some((a) => a.district_id === state.district))) loadAll({ silent: true, full: !state.district });
}
export const getDistrict = () => state.district;
const inDistrict = (aid) => !state.district || aid.district_id === state.district;
const selectionListeners = new Set();
// Aids picked for a trip are saved in this browser, so a reload or a website update never loses them.
let pendingSelected = (store.get('selectedAids', []) || []).filter((id) => Number.isFinite(id));
const saveSelected = () => store.set('selectedAids', Array.from(state.selected.keys()).concat(pendingSelected));
const GRID_DEG = 0.25;
const grid = new Map();           // "row,col" -> aids[]  (rebuilt on loadAll)
function indexAids() {
  grid.clear();
  for (const a of state.all) {
    const key = `${Math.floor(a.latitude / GRID_DEG)},${Math.floor(a.longitude / GRID_DEG)}`;
    let bucket = grid.get(key);
    if (!bucket) { bucket = []; grid.set(key, bucket); }
    bucket.push(a);
  }
  if (pendingSelected.length) {                 // restore saved picks once their aids are loaded
    const ready = pendingSelected.filter((id) => state.byId.has(id));
    if (ready.length) { pendingSelected = pendingSelected.filter((id) => !state.byId.has(id)); queueMicrotask(() => selectMany(ready, true)); }
  }
  queueMicrotask(() => document.dispatchEvent(new Event('aids-loaded')));   // after the caller stores the list
}
/** District of the aid nearest to a point (searching up to maxDeg away), or null if no aid is that close.
 *  Places use it so picking a district hides other districts' ramps, hotels and parks. */
export function districtAt(lat, lon, maxDeg = 3) {
  if (!grid.size) return undefined;                          // aids not loaded yet: unknown
  const span = Math.ceil(maxDeg / GRID_DEG);
  const r0 = Math.floor(lat / GRID_DEG); const c0 = Math.floor(lon / GRID_DEG);
  let best = null; let bestD = Infinity;
  for (let ring = 0; ring <= span; ring++) {
    for (let r = r0 - ring; r <= r0 + ring; r++) for (let c = c0 - ring; c <= c0 + ring; c++) {
      if (Math.max(Math.abs(r - r0), Math.abs(c - c0)) !== ring) continue;   // only the new ring
      for (const a of grid.get(`${r},${c}`) || []) {
        const d = (a.latitude - lat) ** 2 + ((a.longitude - lon) * Math.cos(lat * Math.PI / 180)) ** 2;
        if (d < bestD) { bestD = d; best = a; }
      }
    }
    if (best && Math.sqrt(bestD) <= ring * GRID_DEG) break;   // nothing in a farther ring can be closer
  }
  return best && Math.sqrt(bestD) <= maxDeg ? best.district_id : null;
}

function aidsInBounds(b) {
  const r0 = Math.floor(b.getSouth() / GRID_DEG); const r1 = Math.floor(b.getNorth() / GRID_DEG);
  const c0 = Math.floor(b.getWest() / GRID_DEG); const c1 = Math.floor(b.getEast() / GRID_DEG);
  if ((r1 - r0) * (c1 - c0) > 4000) return state.all;      // zoomed way out: just scan everything
  const out = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) { const bucket = grid.get(`${r},${c}`); if (bucket) out.push(...bucket); }
  return out;
}

export const getSelected = () => Array.from(state.selected.values());
export const isSelected = (id) => state.selected.has(id);
export const getAid = (id) => state.byId.get(id);
export const allAids = () => state.all;
export function onSelectionChange(fn) { selectionListeners.add(fn); }

export function init(view) {
  map.on('moveend zoomend', drawLabelsSoon);
  state.view = view;
  const { body } = panelSkeleton(view, 'Aids <span class="count" id="aids-count"></span>', 'USCG Light List — click an aid for details, tick it to add to a trip.');
  state.countEl = $('#aids-count');
  const pills = el('div', { class: 'pills' }, TYPES.map((t) => el('button', {
    class: 'pill on', dataset: { type: t }, html: `<span class="dot type-${t}" style="--c:${AID_COLORS[t]}"></span>${fmt.title(t)}s`,
    onclick: (e) => { const b = e.currentTarget; b.classList.toggle('on'); b.classList.contains('on') ? state.types.add(t) : state.types.delete(t); refreshMarkers(); renderList(); },
  })));
  const tools = el('div', { class: 'row' }, [
    el('button', { class: 'btn sm', text: 'Select all in view', onclick: () => selectMany(visibleAids().map((a) => a.objectid), true) }),
    el('button', { class: 'btn sm', text: 'Clear selection', onclick: clearSelection }),
  ]);
  state.listEl = el('div', { class: 'list' });
  body.append(pills, tools, state.listEl);   // searching lives in the top bar (one search box for aids and places)
  map.on('moveend', debounce(() => { state.shown = PAGE; renderList(); }, 200));
  layers.aids.on('mouseover', (e) => {
    const m = e.layer;
    if (!m?.options?.aidId || m.getTooltip()) return;
    const aid = state.byId.get(m.options.aidId);
    if (aid) m.bindTooltip(aid.aidname, { direction: 'top', offset: [0, -8] }).openTooltip();
  });
  layers.aids.on('click', (e) => {
    const id = e.layer.options.aidId;
    // Trip planner picking (desktop: while the Trip panel is open; phone: after "Pick lights"): click adds/removes.
    const picking = document.body.dataset.tripPick === '1' && (document.body.classList.contains('phone') || !document.body.classList.contains('panel-hidden'));
    if (picking) { toggleSelect(id); const a = state.byId.get(id); if (a) toast(`${state.selected.has(id) ? 'Added' : 'Removed'} ${a.aidname}`, 'ok', 1500); return; }
    openAid(id);
  });
}

/** Load every aid (slim) from the backend and rebuild the cluster layer. */
export async function loadAll({ silent = false, full = false } = {}) {
  try {
    if (state.district && (!state.all.length || state.partial) && !state.all.some((a) => a.district_id === state.district)) {
      // Show the district you were looking at first; the rest of the country follows right after.
      const first = await api.get('/api/aids', { districts: state.district, limit: 100000 }, { timeoutMs: 60000 });
      // A second load of the same district can overlap the first (quick panning): keep one copy of each aid.
      state.all = state.partial ? Array.from(new Map(state.all.concat(first.aids || []).map((a) => [a.objectid, a])).values()) : (first.aids || []);
      state.byId = new Map(state.all.map((a) => [a.objectid, a]));
      indexAids();
      refreshMarkers();
      renderList();
    }
    // Slow link: stop at the picked district (the rest of the country is ~10 MB). Picking another loads that one.
    if (!DESKTOP && !full && state.district && (await whenChecked(), lite())) {
      state.partial = true;
      setStatus({ aids: `${fmt.int(state.all.length)} aids (Lite mode)` });
      return;
    }
    const data = await api.get('/api/aids', { limit: 100000 }, { timeoutMs: 120000 });
    state.partial = false;
    state.all = data.aids || [];
    state.byId = new Map(state.all.map((a) => [a.objectid, a]));
    indexAids();
    for (const [id, aid] of state.selected) if (state.byId.has(id)) state.selected.set(id, state.byId.get(id)); else state.selected.delete(id);
    refreshMarkers();
    renderList();
    setStatus({ aids: `${fmt.int(state.all.length)} aids` });
    if (!silent) toast(`${fmt.int(state.all.length)} aids loaded`, 'ok');
  } catch (err) {
    console.error('aids.loadAll failed', err);
    if (!silent) toast(`Could not load aids: ${err.message}`, 'err');
  }
}

document.addEventListener('net-mode', () => { if (state.partial && !lite()) loadAll({ silent: true, full: true }); });

/* ── Names above the aids ── */
// From LABEL_ZOOM in, aids in view get their name above them. Where names would overlap only one is shown (aids on the
// trip first, then lights, buoys, daybeacons, bridges); zooming in makes room for the rest. Below FULL_NAME_ZOOM a
// numbered aid shows just its kind and number ("Light 19"): the waterway is on the map, the full name on hover / tap.
const LABEL_ZOOM = 12;
const FULL_NAME_ZOOM = 14;
const LABEL_MAX = 1500;            // candidates in view; overlap removal keeps the drawn ones few
const LABEL_GAP = 3;               // px between names
const RANK = { light: 1, buoy: 2, daybeacon: 3, bridge: 4 };
let labelLayer = null;
const escHtml = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const SHORT_RE = /\b(?:Lighted\s+)?(?:(?:Bell|Whistle|Gong|Horn|Mooring)\s+)*(Light|Buoy|Daybeacon|Beacon)\s+(\d[\w/.-]*|[A-Z]{1,3}\d*)$/;
export function shortAidName(name) {
  const m = SHORT_RE.exec(String(name || '').trim());
  return m ? `${m[1]} ${m[2]}` : String(name || '');
}
function drawLabels() {
  if (!map) return;
  if (!labelLayer) labelLayer = L.layerGroup().addTo(map);
  labelLayer.clearLayers();
  const zoom = map.getZoom();
  if (zoom < LABEL_ZOOM) return;
  const b = map.getBounds().pad(0.05);
  const list = aidsInBounds(b).filter((a) => inDistrict(a) && (state.types.has(a.aid_type) || (a.aid_type === 'other' && state.types.size === TYPES.length))
    && b.contains([a.latitude, a.longitude]));
  if (list.length > LABEL_MAX) return;
  const rank = (a) => (state.selected.has(a.objectid) ? 0 : RANK[a.aid_type] || 5);
  list.sort((x, y) => rank(x) - rank(y) || (x.aidname || '').length - (y.aidname || '').length);
  const placed = [];
  for (const a of list) {
    const text = zoom >= FULL_NAME_ZOOM ? a.aidname : shortAidName(a.aidname);
    if (!text) continue;
    const p = map.latLngToContainerPoint([a.latitude, a.longitude]);
    const w = text.length * 6 + 10; const h = 16;
    const box = { l: p.x - w / 2 - LABEL_GAP, r: p.x + w / 2 + LABEL_GAP, t: p.y - 9 - h - LABEL_GAP, btm: p.y - 9 + LABEL_GAP };
    if (placed.some((o) => box.l < o.r && box.r > o.l && box.t < o.btm && box.btm > o.t)) continue;
    placed.push(box);
    L.marker([a.latitude, a.longitude], {
      icon: L.divIcon({ className: 'aid-label', html: `<span>${escHtml(text)}</span>`, iconSize: [0, 0], iconAnchor: [0, 0] }),
      interactive: false, keyboard: false,
    }).addTo(labelLayer);
  }
}
const drawLabelsSoon = debounce(drawLabels, 120);

// 2.2: each aid's marker is made once and reused when the district or type filter changes (no rebuild of 50,000
// markers), and its name tooltip is attached the first time the pointer goes over it instead of up front.
const markerCache = new Map();     // objectid -> circle marker
function refreshMarkers() {
  layers.aids.clearLayers();
  state.markers.clear();
  const markers = [];
  for (const aid of state.all) {
    if (!inDistrict(aid)) continue;
    if (!state.types.has(aid.aid_type) && !(aid.aid_type === 'other' && state.types.size === TYPES.length)) continue;
    let m = markerCache.get(aid.objectid);
    const ll = m?.getLatLng();
    if (!m || ll.lat !== aid.latitude || ll.lng !== aid.longitude) {
      m = L.circleMarker([aid.latitude, aid.longitude], { ...aidStyle(aid, state.selected.has(aid.objectid)), aidId: aid.objectid });
      markerCache.set(aid.objectid, m);
    } else {
      m.setStyle(aidStyle(aid, state.selected.has(aid.objectid)));
    }
    state.markers.set(aid.objectid, m);
    markers.push(m);
  }
  layers.aids.addLayers(markers);
  drawLabelsSoon();
}

function visibleAids() {
  const b = map.getBounds();
  const q = state.q;
  if (q) return state.all.filter((a) => inDistrict(a) && matches(a, q));   // anywhere on the map, but only in the picked district
  return aidsInBounds(b).filter((a) => inDistrict(a) && (state.types.has(a.aid_type) || a.aid_type === 'other')
    && b.contains([a.latitude, a.longitude])
    && (!q || matches(a, q)));
}
const matches = (a, q) => (a.aidname || '').toLowerCase().includes(q) || (a.aidname || '').toLowerCase().replace(/\./g, '').includes(q)
  || String(a.lightlistnumber || '').toLowerCase().startsWith(q) || String(a.intl_llnr || '').toLowerCase().startsWith(q)
  || (a.waterway || '').toLowerCase().includes(q);

function renderList() {
  if (!state.listEl) return;
  const visible = visibleAids().sort((a, b) => a.aidname.localeCompare(b.aidname));
  state.countEl.textContent = `${fmt.int(visible.length)} ${state.q ? (state.district ? `found in D${state.district}` : 'found in all districts') : 'in view'} · ${state.selected.size} selected`;
  state.listEl.innerHTML = '';
  if (!visible.length) {
    state.listEl.append(el('div', { class: 'empty' }, [el('b', { text: !state.all.length ? 'No aids loaded yet' : state.q ? 'No aids match' : 'No aids in view' }), state.all.length ? 'Zoom or pan the map, or pick a district above.' : 'The Light List downloads automatically on first run.']));
    return;
  }
  const frag = document.createDocumentFragment();
  for (const aid of visible.slice(0, state.shown)) frag.append(row(aid));
  state.listEl.append(frag);
  if (visible.length > state.shown) state.listEl.append(el('button', { class: 'btn sm block', text: `Show ${Math.min(PAGE, visible.length - state.shown)} more`, onclick: () => { state.shown += PAGE; renderList(); } }));
}

function row(aid) {
  const sel = state.selected.has(aid.objectid);
  return el('div', { class: `item${sel ? ' sel' : ''}`, dataset: { id: aid.objectid }, onclick: () => openAid(aid.objectid, { fly: !!state.q }) }, [
    el('input', { type: 'checkbox', checked: sel, onclick: (e) => { e.stopPropagation(); toggleSelect(aid.objectid); } }),
    el('span', { class: 'ico', style: `background:${aidColor(aid)}` }),
    el('div', { class: 'main' }, [
      el('div', { class: 'title', text: aid.aidname }),
      el('div', { class: 'sub', text: [aid.lightlistnumber ? `LL# ${aid.lightlistnumber}` : '', aid.characteristics, aid.waterway].filter(Boolean).join(' · ') }),
    ]),
  ]);
}

/* ── Selection ── */
export function toggleSelect(id) { selectMany([id], !state.selected.has(id)); }
export function selectMany(ids, on) {
  if (!on) pendingSelected = pendingSelected.filter((id) => !ids.includes(id));
  for (const id of ids) {
    const aid = state.byId.get(id);
    if (!aid) continue;
    if (on) state.selected.set(id, aid); else state.selected.delete(id);
    const m = state.markers.get(id);
    if (m) m.setStyle(aidStyle(aid, on));
    const rowEl = state.listEl?.querySelector(`.item[data-id="${id}"]`);
    if (rowEl) { rowEl.classList.toggle('sel', on); rowEl.querySelector('input').checked = on; }
  }
  state.countEl && (state.countEl.textContent = `${fmt.int(visibleAids().length)} in view · ${state.selected.size} selected`);
  saveSelected();
  selectionListeners.forEach((fn) => fn(getSelected()));
}
export function clearSelection() { pendingSelected = []; selectMany(Array.from(state.selected.keys()), false); }

/* ── Detail ── */
export async function openAid(id, { fly = false } = {}) {
  const slim = state.byId.get(id);
  if (!slim) return;
  if (fly) flyTo(slim.latitude, slim.longitude, 14);
  const actions = () => {
    const sel = state.selected.has(id);
    return [{ label: sel ? 'Remove from trip' : 'Add to trip', primary: !sel, onClick: () => { toggleSelect(id); openAid(id); } }];
  };
  // Show the card immediately from the record already in memory; never wait on the network to open it.
  const cached = fullCache.get(id);
  showDetail(aidRecord(cached || slim, actions()));
  if (cached) return;
  try {
    const full = { ...slim, ...(await api.get(`/api/aids/${id}`)) };
    fullCache.set(id, full);
    if (currentDetail()?.title === slim.aidname) showDetail(aidRecord(full, actions()));
  } catch { /* the slim record is enough */ }
}
const fullCache = new Map();
export function closeDetail() { hideDetail(); }

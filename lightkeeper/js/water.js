/** Water: NOAA tide/current stations, USGS gages and USACE dams in view; readings on click. */

import { api } from './api.js?v=2.2-2';
import { el, fmt, toast, panelSkeleton, onPanelChange, debounce, store, showProgress, hideProgress } from './ui.js?v=2.2-2';
import { map, layers, poiIcon, viewportBbox } from './map.js?v=2.2-2';
import { showDetail, poiRecord } from './detail.js?v=2.2-2';
import { haversineMi } from './geo.js?v=2.2-2';
import { getDistrict, districtAt } from './aids.js?v=2.2-2';
import { timeChart, interpolateExtremes, parseTime } from './chart.js?v=2.2-2';

const TYPES = [['tide', 'Tides'], ['current', 'Currents'], ['gage', 'USGS gages'], ['dam', 'Dams']];
const MIN_ZOOM = 7;
const OUT_OF_RANGE = 'reading out of range';     // shown instead of an impossible reading (sanity limits)
const DAM_MIN_ZOOM = 9;
const MAX_DAMS = 400;            // dams drawn at once (nearest the map centre); dense views stay smooth
const markers = new Map();       // station id -> its marker, reused while it stays in view          // the Dams button: dam markers from regional zoom in (thousands of dams per district)
const state = { types: new Set(store.get('waterTypes', ['tide', 'gage', 'dam'])), items: new Map(), listEl: null, active: false,
  hover: store.get('waterHover', false), dams: store.get('showDams', true) };

/** The top-bar Dams button. Returns whether dams are now shown. */
export function setDams(on) {
  state.dams = !!on;
  store.set('showDams', state.dams);
  if (state.dams && map.getZoom() < DAM_MIN_ZOOM) toast('Dams on: zoom in closer to see them', 'info', 4000);
  state.damsAsked = state.dams;      // say so if this first look finds none or fails
  refresh();
  return state.dams;
}
export const damsOn = () => state.dams;
// With one district picked, only that district's dams show (same rule as places).
const inPickedDistrict = (p) => { const d = getDistrict(); if (!d) return true; const at = districtAt(p.lat, p.lon); return at === undefined || at === d; };

/** Nearest loaded station of each kind to a point — used by the hover card (no network). */
export function nearestStations(lat, lon, maxMi = 60) {
  const best = {};
  for (const poi of state.items.values()) {
    const d = haversineMi(lat, lon, poi.lat, poi.lon);
    if (d > maxMi) continue;
    if (!best[poi.kind] || d < best[poi.kind].distance_mi) best[poi.kind] = { ...poi, distance_mi: d };
  }
  return Object.values(best).sort((a, b) => a.distance_mi - b.distance_mi);
}
export const openStation = (poi) => open(poi);
export const hoverEnabled = () => state.hover;
export function stationsLoaded() { return state.items.size > 0; }
export const ensureStations = () => refresh();

export function init(view) {
  const { body, foot } = panelSkeleton(view, 'Water', 'Tide predictions, river gages (level, flow, temperature) and dam releases.');
  const pills = el('div', { class: 'pills' }, TYPES.map(([t, label]) => el('button', {
    class: `pill${state.types.has(t) ? ' on' : ''}`, html: `<span class="dot m-poi ${t}" style="width:9px;height:9px;border:0;box-shadow:none"></span>${label}`,
    onclick: (e) => { e.currentTarget.classList.toggle('on'); e.currentTarget.classList.contains('on') ? state.types.add(t) : state.types.delete(t); store.set('waterTypes', Array.from(state.types)); refresh(); },
  })));
  state.listEl = el('div', { class: 'list' });
  const hoverSwitch = el('label', { class: 'switch' }, [
    el('span', { text: 'Show nearest stations in the hover hint' }),
    el('input', { type: 'checkbox', checked: state.hover, onchange: (e) => { state.hover = e.target.checked; store.set('waterHover', state.hover); } }),
  ]);
  body.append(pills, hoverSwitch, state.listEl);
  foot.hidden = false;
  foot.append(
    el('button', { class: 'btn', text: 'Water temp here', onclick: () => waterTemp() }),
  );
  onPanelChange((name) => { state.active = name === 'water'; if (state.active) refresh(); });
  map.on('moveend', debounce(() => { if (state.active || state.hover || state.dams) refresh(); }, 600));
  document.addEventListener('district-changed', () => { if (state.dams || state.active) refresh(); });
  if (state.hover || state.dams) refresh();
}

async function refresh() {
  // What to draw: the Water panel's choices while it (or the hover hint) is in use, plus dams when the Dams button is on.
  const zoom = map.getZoom();
  const types = new Set(state.active || state.hover ? state.types : []);
  if (state.dams && zoom >= DAM_MIN_ZOOM) types.add('dam');
  if (zoom < MIN_ZOOM || !types.size) {
    layers.water.clearLayers(); state.items.clear(); markers.clear();
    if (state.active) renderList([], 'Zoom in to load stations');
    return;
  }
  try {
    const data = await api.get('/api/water/stations', { bbox: viewportBbox(), types: Array.from(types).join(',') });
    // 2.2: keep markers that are still in view, add only new ones, and draw at most MAX_DAMS dams (nearest the centre
    // first) so a dam-dense view stays smooth. Panning no longer rebuilds every marker.
    const c = map.getCenter();
    let list = (data.items || []).filter((p) => p.kind !== 'dam' || inPickedDistrict(p));
    const dams = list.filter((p) => p.kind === 'dam');
    if (dams.length > MAX_DAMS) {
      const keep = new Set(dams.map((p) => [p, (p.lat - c.lat) ** 2 + (p.lon - c.lng) ** 2]).sort((a, b) => a[1] - b[1]).slice(0, MAX_DAMS).map(([p]) => p));
      list = list.filter((p) => p.kind !== 'dam' || keep.has(p));
    }
    const next = new Map(list.map((p) => [p.id, p]));
    for (const [id, m] of markers) if (!next.has(id)) { layers.water.removeLayer(m); markers.delete(id); }
    for (const poi of list) {
      if (markers.has(poi.id)) continue;
      const m = L.marker([poi.lat, poi.lon], { icon: poiIcon(poi.kind), title: poi.name }).addTo(layers.water);
      m.bindTooltip(poi.name, { direction: 'top', offset: [0, -12] });
      m.on('click', () => open(poi));
      markers.set(poi.id, m);
    }
    state.items = next;
    if (state.active) renderList(Array.from(state.items.values()));
    if (state.damsAsked && types.has('dam')) {
      state.damsAsked = false;
      if (!Array.from(state.items.values()).some((p) => p.kind === 'dam')) toast('No dams found in this view', 'info', 3500);
    }
  } catch (err) {
    if (state.active || types.has('dam')) toast(`${types.has('dam') && !state.active ? 'Dams' : 'Water stations'} could not load: ${err.message}`, 'warn');
  }
}

function renderList(items, emptyText = 'No stations in view') {
  const c = map.getCenter();
  items.sort((a, b) => haversineMi(c.lat, c.lng, a.lat, a.lon) - haversineMi(c.lat, c.lng, b.lat, b.lon));
  state.listEl.innerHTML = '';
  if (!items.length) { state.listEl.append(el('div', { class: 'empty' }, [el('b', { text: emptyText })])); return; }
  for (const poi of items.slice(0, 80)) {
    state.listEl.append(el('div', { class: 'item', onclick: () => open(poi) }, [
      el('span', { class: `m-poi ${poi.kind}`, style: 'width:22px;height:22px;font-size:11px', text: poi.kind === 'dam' ? '▲' : poi.kind === 'gage' ? '◉' : '≋' }),
      el('div', { class: 'main' }, [el('div', { class: 'title', text: poi.name }), el('div', { class: 'sub', text: `${fmt.title(poi.kind)} · ${poi.source || ''}` })]),
      el('span', { class: 'right', text: fmt.mi(haversineMi(c.lat, c.lng, poi.lat, poi.lon), 0) }),
    ]));
  }
}

async function open(poi) {
  showDetail(poiRecord(poi));
  showProgress(`Loading ${poi.name}…`);
  try {
    const d = await api.get(`/api/water/station/${encodeURIComponent(poi.id)}`);
    if (d.ok === false) { toast(d.error || 'No data', 'warn'); return; }
    const merged = { ...poi, ...(d.poi || {}), phone: d.phone || d.poi?.phone || poi.phone, address: d.address || d.poi?.address || poi.address };
    const rec = poiRecord(merged);
    rec.facts = rec.facts.filter(([k]) => !['Gage height', 'Discharge', 'Water temp'].includes(k));
    if (d.backup_station && d.backup_poi) rec.facts.push(['Backup station', `${d.backup_poi.name} (${fmt.mi(d.backup_poi.distance_mi)}) — primary station had no data`]);
    if (d.backup && !d.backup_station) rec.facts.push(['Backup source', d.source || 'model data']);
    const now = Date.now();
    if (poi.kind === 'tide') {
      if (d.water_temp_f != null) rec.facts.push(['Water temp', `${d.water_temp_f} °F`]);
      else if (d.water_temp_note) rec.facts.push(['Water temp', d.water_temp_note]);
      const ext = (d.predictions || []).map((p) => ({ t: parseTime(p.time), v: +p.height_ft, type: p.type })).filter((p) => !Number.isNaN(p.t));
      const chart = timeChart(interpolateExtremes(ext), ext.map((p) => ({ t: p.t, v: p.v, label: `${p.type[0]} ${p.v.toFixed(1)} ft` })), { unit: 'ft', now, title: 'Tide height today' });
      rec.facts.push([`Tides ${fmt.date(d.date) || 'today'}`, chart]);
      const rows = (d.predictions || []).map((p) => `<tr><td>${p.type}</td><td>${p.time?.split(' ')[1] || p.time}</td><td style="text-align:right">${p.height_ft} ft</td></tr>`).join('');
      rec.facts.push(['', { html: `<table class="aid-table">${rows || '<tr><td>No predictions</td></tr>'}</table>` }]);
      if (d.datum) rec.facts.push(['Datum', d.datum]);
    } else if (poi.kind === 'gage') {
      const r = d.readings || {};
      const bad = new Set(r.out_of_range || []);
      // An impossible reading is never shown: the previous plausible one (marked) or "reading out of range".
      const val = (k, text) => (r[k] != null ? text() + (bad.has(k) && !r.sources?.[k] ? ' (newest reading out of range)' : '') : bad.has(k) ? OUT_OF_RANGE : '—');
      rec.facts.push(
        ['Gage height', val('gage_height_ft', () => `${r.gage_height_ft} ft${r.sources?.gage_height_ft ? ` (${r.sources.gage_height_ft})` : ''}`)],
        ['Flow', val('discharge_cfs', () => `${fmt.int(r.discharge_cfs)} cfs`)],
        ['Water temp', val('water_temp_f', () => `${r.water_temp_f} °F`)],
        ['Updated', d.newest_time ? `${fmt.ago(d.newest_time)}${d.stale ? ' — stale, over 24 h old' : ''}` : ''],
      );
      const n = d.nwps;
      if (n) {
        const fs = n.flood_stages_ft || {};
        const stages = ['action', 'minor', 'moderate', 'major'].filter((k) => fs[k] != null).map((k) => `${fmt.title(k)} ${fs[k]} ft`).join(' · ');
        const now = n.flood_category && !/^(no_flooding|not_defined|obs_not_current)$/.test(n.flood_category) ? ` — now ${n.flood_category.replace(/_/g, ' ')}` : '';
        if (stages) rec.facts.push(['Flood stages', stages + now]);
        const f = n.forecast;
        if (f) {
          const when = new Date(f.peak_time);
          rec.facts.push(['NWS forecast', `Peak ${f.peak_ft} ft ${fmt.date(f.peak_time)} ${when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${f.rising_at_end ? ' (still rising at the end of the forecast)' : ''}`]);
        }
        const o = n.observed || {};
        const c = n.comparison;
        if (o.stage_ft != null) rec.facts.push(['NWS observed', `${o.stage_ft} ft, ${fmt.ago(o.time)}${o.stale ? ' — stale, over 24 h old' : ''}${c?.disagree ? ` — differs from USGS by ${Math.abs(c.diff_ft).toFixed(2)} ft` : ''}`]);
        rec.facts.push(['NWS gauge', el('a', { href: n.url, target: '_blank', rel: 'noopener', text: `${n.name} (${n.lid})` })]);
      }
      const hist = (d.history_7d || []).map((h) => ({ t: parseTime(h.time), v: h.value })).filter((h) => !Number.isNaN(h.t) && h.v != null);
      if (hist.length > 1) {
        const last = hist[hist.length - 1];
        rec.facts.push(['Level, last 7 days', timeChart(hist, [{ t: last.t, v: last.v, label: `${last.v.toFixed(2)} ft now` }], { unit: 'ft', now, title: 'Gage height, 7 days', fmtV: (v) => `${v.toFixed(2)} ft` })]);
      }
      if (d.stats_7d) rec.facts.push(['7-day range', `${d.stats_7d.min_ft} – ${d.stats_7d.max_ft} ft (mean ${d.stats_7d.mean_ft})`]);
      if (d.note) rec.facts.push(['Note', d.note]);
    } else if (poi.kind === 'dam') {
      const NA = 'No data available';
      const live = ['pool_elevation_ft', 'tailwater_ft', 'inflow_cfs', 'outflow_cfs', 'storage_acft', 'water_temp_f'].some((k) => d[k] != null);
      if (!live) {
        rec.facts.push(['Live data', NA], ['Operator office', d.office]);
      } else {
        const bad = new Set(d.out_of_range || []);
        const usbr = d.source === 'Bureau of Reclamation';
        const none = (k) => (bad.has(k) ? OUT_OF_RANGE : NA);
        // Reclamation readings are daily and arrive on different days, so each carries its own date.
        const at = (k) => (usbr && d.series?.[k]?.time ? ` · ${fmt.date(d.series[k].time)}` : '');
        const ft = (v, k) => (v != null ? `${Number(v).toFixed(1)} ft` : none(k));
        const cfs = (v, k) => (v != null ? `${fmt.int(Math.round(v))} cfs` : none(k));
        const releasing = d.outflow_cfs == null ? none('outflow_cfs') : d.outflow_cfs > 0 ? `Yes — ${cfs(d.outflow_cfs)} going downstream${at('outflow_cfs')}` : `No — gates closed${at('outflow_cfs')}`;
        const head = d.pool_elevation_ft != null && d.tailwater_ft != null ? `${(d.pool_elevation_ft - d.tailwater_ft).toFixed(1)} ft drop across the dam` : '';
        rec.facts.push(
          ['Releasing water', releasing],
          ['Water above dam', ft(d.pool_elevation_ft, 'pool_elevation_ft') + (d.pool_elevation_ft != null ? ` (pool / forebay)${at('pool_elevation_ft')}` : '')],
          ['Water below dam', usbr && d.tailwater_ft == null ? '' : ft(d.tailwater_ft, 'tailwater_ft') + (d.tailwater_ft != null ? ' (tailwater)' : '')],
          ['Difference', head],
          ['Flowing in', usbr && d.inflow_cfs == null && !bad.has('inflow_cfs') ? '' : cfs(d.inflow_cfs, 'inflow_cfs') + (d.inflow_cfs != null ? at('inflow_cfs') : '')],
          ['Storage', d.storage_acft != null ? `${fmt.int(d.storage_acft)} ac-ft${at('storage_acft')}` : none('storage_acft')],
          ['Water temperature', d.water_temp_f != null ? `${Number(d.water_temp_f).toFixed(1)} °F${at('water_temp_f')}` : (bad.has('water_temp_f') ? OUT_OF_RANGE : '')],
          ['Operator office', d.office],
          ['Data source', usbr ? `Bureau of Reclamation${d.usbr_location?.name ? ` — ${d.usbr_location.name}` : ''}` : ''],
          ['Updated', d.updated ? fmt.ago(d.updated) : ''],
        );
      }
      if (d.note && !/^No data available/.test(d.note)) rec.facts.push(['Note', d.note]);
      if (!merged.website && d.office) rec.website = `https://www.google.com/search?q=${encodeURIComponent(`${poi.name} ${d.office} USACE`)}`;
    } else if (poi.kind === 'current') {
      const pts = (d.predictions || []).map((p) => {
        let v = +p.velocity_kt; if (p.type === 'ebb' && v > 0) v = -v; if (p.type === 'slack') v = 0;
        return { t: parseTime(p.time), v, type: p.type };
      }).filter((p) => !Number.isNaN(p.t) && !Number.isNaN(p.v));
      if (pts.length > 1) {
        const peaks = pts.filter((p) => p.type !== 'slack').map((p) => ({ t: p.t, v: p.v, label: `${p.type} ${Math.abs(p.v).toFixed(1)} kt` }));
        rec.facts.push(['Current (flood +, ebb −)', timeChart(interpolateExtremes(pts), peaks, { unit: 'kt', zero: true, now, title: 'Current velocity today', fmtV: (v) => `${v.toFixed(1)} kt` })]);
      }
      const rows = (d.predictions || []).map((p) => `<tr><td>${p.type || ''}</td><td>${p.time?.split(' ')[1] || p.time}</td><td style="text-align:right">${p.velocity_kt != null ? Math.abs(p.velocity_kt).toFixed(1) + ' kt' : ''}</td></tr>`).join('');
      if (rows) rec.facts.push(['', { html: `<table class="aid-table">${rows}</table>` }]);
    }
    showDetail(rec);
  } catch (err) { toast(`Station: ${err.message}`, 'err'); } finally { hideProgress(); }
}

/** Find the nearest station of one kind to a point (fetching around it if needed) and open it. */
export async function openNearest(latlng, kind, label = kind) {
  showProgress(`Finding nearest ${label} station…`);
  try {
    // Widen the search box until something turns up (≈40 mi → 100 mi → 200 mi).
    let items = [];
    for (const pad of [0.6, 1.5, 3.0]) {
      const bbox = `${(latlng.lat - pad).toFixed(4)},${(latlng.lng - pad).toFixed(4)},${(latlng.lat + pad).toFixed(4)},${(latlng.lng + pad).toFixed(4)}`;
      const data = await api.get('/api/water/stations', { bbox, types: kind });
      items = (data.items || []).filter((p) => p.kind === kind);
      if (items.length) break;
    }
    if (!items.length) { toast(`No ${label} station within about 200 miles`, 'warn', 5000); return; }
    items.sort((a, b) => haversineMi(latlng.lat, latlng.lng, a.lat, a.lon) - haversineMi(latlng.lat, latlng.lng, b.lat, b.lon));
    const dist = haversineMi(latlng.lat, latlng.lng, items[0].lat, items[0].lon);
    const poi = { ...items[0], distance_mi: dist };
    if (dist > 40) toast(`No ${label} station close by — showing ${poi.name}, ${dist.toFixed(0)} mi away`, 'info', 5000);
    if (!state.items.has(poi.id)) {
      markers.set(poi.id, L.marker([poi.lat, poi.lon], { icon: poiIcon(poi.kind), title: poi.name }).bindTooltip(poi.name, { direction: 'top', offset: [0, -12] }).on('click', () => open(poi)).addTo(layers.water));
      state.items.set(poi.id, poi);
    }
    await open(poi);
  } catch (err) { toast(`${label}: ${err.message}`, 'err'); } finally { hideProgress(); }
}

export async function waterTemp(latlng) {
  const c = latlng || map.getCenter();
  showProgress('Checking water temperature…');
  try {
    const d = await api.get('/api/water/temp', { lat: c.lat.toFixed(4), lon: c.lng.toFixed(4) });
    if (d.ok === false || !d.primary) { toast(d.error || 'No water temperature reading found anywhere nearby', 'warn', 5000); return; }
    const p = d.primary;
    if (d.note) toast(d.note, 'info', 6000);
    showDetail({ title: p.station_name || 'Water temperature', kind: 'gage', subtitle: d.note || '', lat: p.lat, lon: p.lon, facts: [['Water temp', `${p.water_temp_f} °F (${p.water_temp_c} °C)`], ['Distance from here', p.match === 'satellite' ? 'at this spot' : fmt.mi(p.distance_mi)], ['Match', d.match_note || ''], ['Water here', d.spot_water || ''], ['Measured', p.time ? `${fmt.ago(p.time)} (${p.time})` : ''], ...((d.all || []).slice(1).map((s) => [`${s.source}`, `${s.water_temp_f} °F at ${s.station_name} (${fmt.mi(s.distance_mi)})`]))], source: p.source });
  } catch (err) { toast(`Water temp: ${err.message}`, 'err'); } finally { hideProgress(); }
}


/** Go / no-go check for each day of a trip plan (2.2).
 *  For every day, the route that day covers (launch, the lights, recovery) is checked against:
 *    - wind and gusts, hour by hour while the boat is out (Open-Meteo, all points in one request)
 *    - wave height on open water (Open-Meteo marine; rivers have none)
 *    - thunderstorms, fog and snow in the forecast
 *    - NWS warnings and advisories for the launch (only for today and the next 2 days; NWS issues them no earlier)
 *    - NWS river forecasts at the gauges along the route, against each gauge's own flood stages, and big forecast rises
 *    - dams on the route with their latest release (for information; check the lock and spill schedule)
 *    - Coast Guard notices: closures or safety zones near the route; open notices on the day's own lights (information)
 *    - daylight: launch before sunrise or off the water after sunset
 *  Each day gets go / caution / no-go with the reasons, plus fixes when one would help: start earlier or later,
 *  swap with another trip day, or move the day after the trip. Fixes are worked out from the weather and daylight only. */

import { getJson, qs } from './http.js?v=2.2-2';
import { cached, HOUR } from './store.js?v=2.2-2';
import { haversineMi, round, todayIso } from './util.js?v=2.2-2';
import { getAlerts } from './weather.js?v=2.2-2';
import { riverOutlook, stationsInBbox, stationDetail } from './water.js?v=2.2-2';
import * as bnm from './bnm.js?v=2.2-2';
import { getAid } from './aids.js?v=2.2-2';

// Limits for a small aids-to-navigation work boat. Kept together so they are easy to tune.
export const LIMITS = {
  gust_caution_kt: 18, gust_nogo_kt: 25,
  wind_caution_kt: 14, wind_nogo_kt: 20,
  wave_caution_ft: 2.5, wave_nogo_ft: 4,
  dark_nogo_min: 45,            // off the water more than this long after sunset
  river_rise_caution_ft: 2,
  wave_cell_max_mi: 4,          // the wave model's nearest open-water cell must be this close to the point
  wave_cell_exact_mi: 1.5,      // farther than this: waves are what is offshore, so at most a caution
};
const LEVEL = { go: 0, caution: 1, nogo: 2 };
const NAME = ['go', 'caution', 'nogo'];
const DAY_BUFFER_MIN = 45;      // the plan's spare time at the end of the day (see trip.js)
const LAUNCH_PREP_MIN = 25;     // launch time in the plan is arrival at the ramp; underway after the prep
const LONG_RANGE_DAYS = 7;
const SHIFTS_H = [-1, 1, -2, 2, -3, 3];
const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
const OPEN_METEO_MARINE = 'https://marine-api.open-meteo.com/v1/marine';
const STORM_CODES = new Set([95, 96, 99]);
const FOG_CODES = new Set([45, 48]);
const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);
const ALERT_EVENTS = /small craft|gale|storm|hurricane|tropical|special marine|high wind|wind advisory|lake wind|flood|dense fog|freezing spray|hazardous seas|high surf|tsunami|thunderstorm|tornado|blizzard|ice storm/i;
const CLOSURE_WORDS = /safety zone|security zone|closed|closure|regulated navigation|restricted|dredg|blast|marine event|regatta|bridge (?:work|repair)|cable|diver|salvage/i;

const toMin = (hhmm) => { const [h, m] = String(hhmm || '06:00').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const clock = (min) => { const m = ((Math.round(min) % 1440) + 1440) % 1440; const h = Math.floor(m / 60); return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const hourText = (h) => clock(h * 60).replace(':00', '');
const dur = (min) => (min >= 60 ? `${Math.floor(min / 60)} h${min % 60 ? ` ${Math.round(min % 60)} min` : ''}` : `${Math.round(min)} min`);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const daysFromToday = (iso) => Math.round((Date.parse(`${iso}T12:00:00Z`) - Date.parse(`${todayIso()}T12:00:00Z`)) / 864e5);
const weekday = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const plat = (p) => Number(p?.lat ?? p?.latitude);
const plon = (p) => Number(p?.lon ?? p?.longitude);
const okPt = (p) => Number.isFinite(plat(p)) && Number.isFinite(plon(p));

/* ── The day's route ── */
function routeOf(d) {
  const stops = [d.launch, ...(d.aids || []), d.recover].filter(okPt).map((p) => ({ lat: plat(p), lon: plon(p) }));
  return stops;
}
/** At most 5 weather points per day: launch, first, middle and last light, recovery (repeats within 3 mi dropped). */
function samplePoints(d) {
  const aids = (d.aids || []).filter(okPt);
  const picks = [['launch', d.launch], ['first light', aids[0]], ['mid route', aids[Math.floor(aids.length / 2)]], ['last light', aids[aids.length - 1]], ['recovery', d.recover]];
  const out = [];
  for (const [label, p] of picks) {
    if (!okPt(p)) continue;
    const pt = { label, name: p.aidname || p.name || label, lat: round(plat(p), 3), lon: round(plon(p), 3) };
    if (!out.some((o) => haversineMi(o.lat, o.lon, pt.lat, pt.lon) < 3)) out.push(pt);
  }
  return out;
}
function bboxOf(points, padDeg) {
  const lats = points.map((p) => p.lat); const lons = points.map((p) => p.lon);
  return [Math.min(...lats) - padDeg, Math.min(...lons) - padDeg, Math.max(...lats) + padDeg, Math.max(...lons) + padDeg];
}
/** Miles from a point to the route drawn as straight legs. */
function routeDistance(route) {
  return (lat, lon) => {
    if (route.length === 1) return haversineMi(lat, lon, route[0].lat, route[0].lon);
    let best = Infinity;
    const k = Math.cos((lat * Math.PI) / 180);
    for (let i = 0; i < route.length - 1; i++) {
      const a = route[i]; const b = route[i + 1];
      const ax = a.lon * k; const ay = a.lat; const bx = b.lon * k; const by = b.lat; const px = lon * k; const py = lat;
      const dx = bx - ax; const dy = by - ay; const len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
      best = Math.min(best, haversineMi(lat, lon, ay + t * dy, (ax + t * dx) / k));
    }
    return best;
  };
}

/* ── Weather for all points in two requests ── */
async function forecastFor(points) {
  const lat = points.map((p) => p.lat).join(','); const lon = points.map((p) => p.lon).join(',');
  const asList = (v) => (Array.isArray(v) ? v : [v]);
  const key = `gonogo:${lat}|${lon}`;
  const [wx, sea] = await Promise.all([
    cached(`${key}:wx`, HOUR, async () => asList(await getJson(`${OPEN_METEO}?${qs({ latitude: lat, longitude: lon, hourly: 'wind_speed_10m,wind_gusts_10m,weather_code', daily: 'sunrise,sunset', wind_speed_unit: 'kn', timezone: 'auto', forecast_days: 16 })}`, { timeoutMs: 15000 })))
      .then((r) => r.value).catch(() => null),
    cached(`${key}:sea`, HOUR, async () => asList(await getJson(`${OPEN_METEO_MARINE}?${qs({ latitude: lat, longitude: lon, hourly: 'wave_height', length_unit: 'imperial', timezone: 'auto', forecast_days: 16 })}`, { timeoutMs: 15000 })))
      .then((r) => r.value).catch(() => null),
  ]);
  return points.map((p, i) => {
    const h = wx?.[i]?.hourly || {}; const dly = wx?.[i]?.daily || {}; const m = sea?.[i]?.hourly || {};
    const idx = new Map((h.time || []).map((t, j) => [t, j]));
    const midx = new Map((m.time || []).map((t, j) => [t, j]));
    const sun = new Map((dly.time || []).map((t, j) => [t, { rise: dly.sunrise?.[j], set: dly.sunset?.[j] }]));
    const cellMi = Number.isFinite(sea?.[i]?.latitude) ? haversineMi(p.lat, p.lon, sea[i].latitude, sea[i].longitude) : Infinity;
    const useWaves = cellMi <= LIMITS.wave_cell_max_mi;
    return { ...p, cellMi, hour: (date, hh) => {
      const t = `${date}T${String(hh).padStart(2, '0')}:00`;
      const j = idx.get(t); const k = midx.get(t);
      if (j == null) return null;
      return { wind: h.wind_speed_10m?.[j], gust: h.wind_gusts_10m?.[j], code: h.weather_code?.[j], wave: k == null || !useWaves ? null : m.wave_height?.[k] };
    }, sun: (date) => sun.get(date) || null };
  });
}

/** Weather and daylight for a route on a date between two times. Returns { level, reasons, known }. */
function weatherVerdict(wxPoints, date, startMin, endMin) {
  const reasons = [];
  const firstH = Math.floor(startMin / 60); const lastH = Math.max(firstH, Math.ceil(endMin / 60) - 1);
  let known = false;
  const worst = { gust: null, wind: null, wave: null };
  const flagged = { storm: [], fog: [], snow: [] };
  const windy = { caution: [], nogo: [] };
  for (const p of wxPoints) {
    for (let hh = firstH; hh <= lastH; hh++) {
      const r = hh < 24 ? p.hour(date, hh) : null;
      if (!r) continue;
      known = true;
      for (const k of ['gust', 'wind', 'wave']) if (r[k] != null && (!worst[k] || r[k] > worst[k].v)) worst[k] = { v: r[k], hh, at: p.name, cellMi: p.cellMi };
      if (STORM_CODES.has(r.code)) flagged.storm.push(hh);
      if (FOG_CODES.has(r.code)) flagged.fog.push(hh);
      if (SNOW_CODES.has(r.code)) flagged.snow.push(hh);
      const g = r.gust ?? 0; const w = r.wind ?? 0;
      if (g >= LIMITS.gust_nogo_kt || w >= LIMITS.wind_nogo_kt) windy.nogo.push(hh);
      else if (g >= LIMITS.gust_caution_kt || w >= LIMITS.wind_caution_kt) windy.caution.push(hh);
    }
  }
  const span = (hours) => { const u = [...new Set(hours)].sort((a, b) => a - b); return u.length === 1 ? `around ${hourText(u[0])}` : `${hourText(u[0])} to ${hourText(u[u.length - 1] + 1)}`; };
  if (known) {
    const g = worst.gust; const w = worst.wind;
    if (windy.nogo.length) reasons.push({ level: 'nogo', kind: 'wind', text: `Gusts to ${Math.round(g?.v ?? 0)} kt, sustained wind up to ${Math.round(w?.v ?? 0)} kt, ${span(windy.nogo)}, worst near ${g?.at || w?.at}` });
    else if (windy.caution.length) reasons.push({ level: 'caution', kind: 'wind', text: `Breezy: gusts to ${Math.round(g?.v ?? 0)} kt ${span(windy.caution)}, worst near ${g?.at || w?.at}` });
    const wv = worst.wave;
    const offshore = wv && wv.cellMi > LIMITS.wave_cell_exact_mi;
    const waveWhere = offshore ? `in open water ${wv.cellMi.toFixed(0)} mi from ${wv.at}` : `near ${wv?.at}`;
    if (wv && wv.v >= LIMITS.wave_nogo_ft) reasons.push({ level: offshore ? 'caution' : 'nogo', kind: 'waves', text: `Waves to ${wv.v.toFixed(1)} ft ${waveWhere} around ${hourText(wv.hh)}${offshore ? ': sheltered water will be calmer, check before crossing open stretches' : ''}` });
    else if (wv && wv.v >= LIMITS.wave_caution_ft) reasons.push({ level: 'caution', kind: 'waves', text: `Waves to ${wv.v.toFixed(1)} ft ${waveWhere} around ${hourText(wv.hh)}` });
    if (flagged.storm.length) reasons.push({ level: 'caution', kind: 'storm', text: `Thunderstorms possible ${span(flagged.storm)}` });
    if (flagged.fog.length) reasons.push({ level: 'caution', kind: 'fog', text: `Fog ${span(flagged.fog)}: slow running, radar and horn` });
    if (flagged.snow.length) reasons.push({ level: 'caution', kind: 'snow', text: `Snow ${span(flagged.snow)}` });
  }
  const sun = wxPoints[0]?.sun(date);
  if (sun?.rise && sun?.set) {
    const rise = toMin(sun.rise.slice(11, 16)); const set = toMin(sun.set.slice(11, 16));
    const offWater = endMin - DAY_BUFFER_MIN;
    const underway = startMin + LAUNCH_PREP_MIN;
    if (underway < rise) reasons.push({ level: 'caution', kind: 'daylight', text: `Underway ${dur(rise - underway)} before sunrise (${clock(rise)})` });
    if (offWater > set) reasons.push({ level: offWater - set > LIMITS.dark_nogo_min ? 'nogo' : 'caution', kind: 'daylight', text: `Off the water about ${dur(offWater - set)} after sunset (${clock(set)})` });
  }
  const level = reasons.reduce((m, r) => Math.max(m, LEVEL[r.level]), 0);
  return { level, reasons, known, worst };
}

/* ── River forecasts, dams, alerts, notices ── */
async function riverReasons(day, route, dates) {
  const near = routeDistance(route);
  const gauges = await riverOutlook(bboxOf(route, 0.08), dates, near, 5).catch(() => []);
  const reasons = [];
  for (const g of gauges.filter((x) => (x.mi ?? 0) <= 5)) {
    const f = g.by_date[day.date];
    const cat = f?.category || (daysFromToday(day.date) <= 1 ? g.obs_category : '');
    const stage = f?.max_ft ?? g.obs_ft;
    const where = `${g.name}${f ? ' (forecast)' : ' (now)'}`;
    if (cat === 'moderate' || cat === 'major') reasons.push({ level: 'nogo', kind: 'river', text: `${cat[0].toUpperCase()}${cat.slice(1)} flooding at ${where}: ${stage?.toFixed(1)} ft`, url: g.url });
    else if (cat === 'minor') reasons.push({ level: 'caution', kind: 'river', text: `Minor flooding at ${where}: ${stage?.toFixed(1)} ft, flood stage ${g.stages.minor} ft`, url: g.url });
    else if (cat === 'action') reasons.push({ level: 'caution', kind: 'river', text: `Near flood stage at ${where}: ${stage?.toFixed(1)} ft (action stage ${g.stages.action} ft)`, url: g.url });
    else if (f && g.obs_ft != null && f.min_ft != null && f.min_ft - g.obs_ft >= LIMITS.river_rise_caution_ft) {
      // the whole day above today's level: a real rise, not a tide swinging up and down
      reasons.push({ level: 'caution', kind: 'river', text: `${g.name} forecast to rise ${(f.min_ft - g.obs_ft).toFixed(1)} ft or more (to ${f.max_ft.toFixed(1)} ft): faster current and drift`, url: g.url });
    }
  }
  return { reasons, gauges: gauges.length };
}

async function damInfo(route) {
  const near = routeDistance(route);
  const dams = (await stationsInBbox(bboxOf(route, 0.04), ['dam']).catch(() => []))
    .map((p) => ({ ...p, mi: near(p.lat, p.lon) })).filter((p) => p.mi <= 2).sort((a, b) => a.mi - b.mi).slice(0, 4);
  const out = [];
  for (const d of await Promise.all(dams.map((p) => stationDetail(p.id, todayIso()).then((r) => ({ p, r })).catch(() => ({ p, r: null }))))) {
    // Only dams on navigable water: ones the Corps or Reclamation report on, or locks. City and farm dams are skipped.
    if (!d.r?.data_available && !/lock/i.test(d.p.name)) continue;
    const flow = d.r?.outflow_cfs ?? d.r?.inflow_cfs;
    const what = d.r?.outflow_cfs != null ? 'releasing' : 'inflow';
    out.push({ level: 'info', kind: 'dam', text: `${d.p.name} is on the route${flow != null ? `: ${what} ${Math.round(flow).toLocaleString()} cfs now` : ''}. Check the lock and spill schedule.` });
  }
  return out;
}

async function alertReasons(day, wxPoints, startMin, endMin) {
  const ahead = daysFromToday(day.date);
  if (ahead < 0 || ahead > 2 || !wxPoints.length) return [];
  const seen = new Set(); const out = [];
  const lists = await Promise.all(wxPoints.slice(0, 3).map((p) => getAlerts(p.lat, p.lon).catch(() => [])));
  const from = Date.parse(`${day.date}T${String(Math.floor(startMin / 60)).padStart(2, '0')}:${String(startMin % 60).padStart(2, '0')}`);
  const to = from + (endMin - startMin) * 60000;
  for (const a of lists.flat()) {
    if (seen.has(a.event) || !ALERT_EVENTS.test(a.event)) continue;
    const on = Date.parse(a.onset || '') || 0; const off = Date.parse(a.expires || '') || Infinity;
    if (off < from || on > to) continue;
    seen.add(a.event);
    out.push({ level: /warning/i.test(a.event) ? 'nogo' : 'caution', kind: 'alert', text: `${a.event}${a.expires ? ` until ${new Date(a.expires).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}` });
  }
  return out;
}

/** "46-12-34.5N 123-45-06W" or "46-12.345N" positions in a notice. */
function noticePositions(text) {
  const out = [];
  const re = /(\d{2})-(\d{2})(?:-(\d{2}(?:\.\d+)?)|(\.\d+))?\s*N[,\s]+(\d{2,3})-(\d{2})(?:-(\d{2}(?:\.\d+)?)|(\.\d+))?\s*W/gi;
  for (const m of String(text || '').matchAll(re)) {
    const lat = +m[1] + (+m[2] + (m[4] ? +m[4] : 0)) / 60 + (m[3] ? +m[3] / 3600 : 0);
    const lon = -(+m[5] + (+m[6] + (m[8] ? +m[8] : 0)) / 60 + (m[7] ? +m[7] / 3600 : 0));
    if (Number.isFinite(lat) && Number.isFinite(lon)) out.push({ lat, lon });
  }
  return out;
}
const normLlnr = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? String(n) : String(v || '').trim(); };

async function noticeReasons(day, route, noticeCache) {
  const aids = (day.aids || []).filter((a) => a.objectid != null);
  const full = await Promise.all(aids.map((a) => getAid(a.objectid).catch(() => null)));
  const districts = [...new Set(full.map((a) => a?.district_id).filter(Boolean))];
  const items = (await Promise.all(districts.map((d) => (noticeCache[d] ||= bnm.list({ district: d }).then((r) => r.items || []).catch(() => []))))).flat().filter((b) => b.active);
  const near = routeDistance(route);
  const out = [];
  const llnrs = new Map(aids.map((a) => [normLlnr(a.lightlistnumber), a]));
  for (const b of items) {
    const hit = (b.llnrs || []).map(normLlnr).find((n) => llnrs.has(n));
    if (hit) {
      out.push({ level: 'info', kind: 'notice', text: `${llnrs.get(hit).aidname}: open notice${b.discrepancy ? ` (${b.discrepancy.toLowerCase()})` : ''}, ${b.number || b.id}`, url: b.link });
      continue;
    }
    if (b.aton || !CLOSURE_WORDS.test(b.text || '')) continue;
    const pos = noticePositions(b.text);
    const mi = pos.length ? Math.min(...pos.map((p) => near(p.lat, p.lon))) : Infinity;
    if (mi <= 2) {
      const first = String(b.text || '').split(/\n|\. /)[0].slice(0, 140);
      out.push({ level: 'caution', kind: 'notice', text: `Notice ${b.number || b.id} ${mi < 0.5 ? 'on' : `${mi.toFixed(1)} mi from`} the route: ${first.toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}`, url: b.link });
    }
  }
  return out;
}

/* ── Fixes ── */
function fixesFor(i, days, wxByDay, base) {
  const d = days[i]; const cur = base[i];
  if (!cur.known || cur.level === 0) return [];
  const weatherKinds = new Set(['wind', 'waves', 'storm', 'fog', 'snow', 'daylight']);
  if (!cur.reasons.some((r) => weatherKinds.has(r.kind))) return [];
  const fixes = [];
  const start = toMin(d.stats?.start_time); const end = toMin(d.stats?.finish_time);
  const said = { go: 'go', caution: 'caution', nogo: 'no-go' };
  const good = (v) => (v.level === 0 ? 'comes out go' : `comes out ${said[NAME[v.level]]} (${v.reasons.map((r) => r.text.split(':')[0].split(',')[0].split(' (')[0].toLowerCase()).join('; ')})`);
  // 1. Start earlier or later the same day.
  for (const h of SHIFTS_H) {
    const v = weatherVerdict(wxByDay[i], d.date, start + h * 60, end + h * 60);
    if (v.known && v.level < cur.level) {
      fixes.push({ kind: 'shift', hours: h, level: NAME[v.level], text: `Start ${Math.abs(h)} h ${h < 0 ? 'earlier' : 'later'} (at the ramp ${clock(start + h * 60)}): ${good(v)}` });
      break;
    }
  }
  // 2. Swap with another day of the trip (both days must come out no worse than the worse of the two today).
  for (let j = 0; j < days.length; j++) {
    if (j === i || !base[j].known) continue;
    const a = weatherVerdict(wxByDay[i], days[j].date, start, end);
    const b = weatherVerdict(wxByDay[j], d.date, toMin(days[j].stats?.start_time), toMin(days[j].stats?.finish_time));
    if (!a.known || !b.known) continue;
    if (a.level < cur.level && Math.max(a.level, b.level) < Math.max(cur.level, base[j].level)) {
      fixes.push({ kind: 'swap', with_day: days[j].day, level: NAME[a.level], text: `Swap with Day ${days[j].day} (${weekday(days[j].date)}): this route ${good(a)}, Day ${days[j].day}'s route ${good(b)}` });
      break;
    }
  }
  // 3. Move it after the trip.
  const lastDate = days[days.length - 1].date;
  for (const n of [1, 2]) {
    const date = addDays(lastDate, n);
    const v = weatherVerdict(wxByDay[i], date, start, end);
    if (v.known && v.level < cur.level) { fixes.push({ kind: 'move', date, level: NAME[v.level], text: `Move it to ${weekday(date)}, after the trip: ${good(v)}` }); break; }
  }
  return fixes;
}

/* ── The check ── */
export async function checkPlan(plan) {
  const days = (plan?.days || []).filter((d) => d && d.date);
  if (!days.length) return { ok: false, error: 'This plan has no dated days. Set a start date and plan again.', days: [] };
  const points = days.map(samplePoints);
  const all = []; const slot = points.map((ps) => ps.map((p) => {
    let k = all.findIndex((q) => q.lat === p.lat && q.lon === p.lon);
    if (k < 0) { all.push(p); k = all.length - 1; }
    return k;
  }));
  const wxAll = all.length ? await forecastFor(all) : [];
  const wxByDay = slot.map((ks, i) => ks.map((k, n) => ({ ...wxAll[k], name: points[i][n].name, label: points[i][n].label })));
  const dates = days.map((d) => d.date);
  const noticeCache = {};
  const base = days.map((d, i) => weatherVerdict(wxByDay[i], d.date, toMin(d.stats?.start_time), toMin(d.stats?.finish_time)));
  const results = await Promise.all(days.map(async (d, i) => {
    const route = routeOf(d);
    const start = toMin(d.stats?.start_time); const end = toMin(d.stats?.finish_time);
    const ahead = daysFromToday(d.date);
    const [river, dams, alerts, notices] = route.length ? await Promise.all([
      riverReasons(d, route, dates).catch(() => ({ reasons: [], gauges: 0 })),
      damInfo(route).catch(() => []),
      alertReasons(d, wxByDay[i], start, end).catch(() => []),
      noticeReasons(d, route, noticeCache).catch(() => []),
    ]) : [{ reasons: [], gauges: 0 }, [], [], []];
    const reasons = [...alerts, ...base[i].reasons, ...river.reasons, ...notices.filter((r) => r.level !== 'info')];
    const info = [...dams, ...notices.filter((r) => r.level === 'info')];
    const level = reasons.reduce((m, r) => Math.max(m, LEVEL[r.level] ?? 0), 0);
    let status = NAME[level];
    const notes = [];
    if (ahead < 0) { status = 'past'; notes.push('This day has passed.'); }
    else if (!base[i].known) { if (level === 0) status = 'unknown'; notes.push('Too far out for an hourly forecast (16 days). Check again closer to the date.'); }
    else if (ahead > LONG_RANGE_DAYS) notes.push(`${ahead} days out: long-range forecast, check again closer to the date.`);
    if (base[i].known && level === 0) {
      const w = base[i].worst;
      notes.push(`Gusts up to ${Math.round(w.gust?.v ?? 0)} kt${w.wave ? `, waves up to ${w.wave.v.toFixed(1)} ft` : ''}${river.gauges ? `, ${river.gauges} river gauge${river.gauges > 1 ? 's' : ''} checked` : ''}.`);
    }
    return { day: d.day, date: d.date, status, reasons, info, notes, fixes: status === 'past' ? [] : fixesFor(i, days, wxByDay, base) };
  }));
  return { ok: true, checked_at: new Date().toISOString(), limits: LIMITS, days: results };
}

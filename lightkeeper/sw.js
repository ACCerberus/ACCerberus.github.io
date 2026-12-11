/* LightKeeper web edition — service worker.
 *
 * App shell: network first, cached copy when offline.      Data files (./data/*.json): stale-while-revalidate.
 * Map tiles (OSM, Esri, OpenTopoMap): cache first, capped. NOAA chart tiles: cache first in their own cache, filled
 * by "Make this district available offline". Both tile caches keep their names across updates (lk-keep-*).   Live APIs (NOAA, USGS, NWS, Overpass,
 * Nominatim, Open-Meteo): never cached here — the page keeps those in IndexedDB with their own TTLs.
 */

const VERSION = 'lk-2.2-2';
const SHELL = `${VERSION}-shell`;
const DATA = `${VERSION}-data`;
const TILES = 'lk-keep-tiles';          // kept across updates
const CHARTS = 'lk-keep-charts';        // NOAA chart tiles saved for offline
const CHART_HOST = 'gis.charttools.noaa.gov';
const TILE_LIMIT = 4000;
const BASE = new URL('./', self.location).pathname;
// Only the app's own address may fall back to the saved app. The Roadmap, Data health, Version and Data & notices
// pages live under the same folder and must never be answered with the app.
const isAppPage = (url) => [BASE, `${BASE}index.html`].includes(new URL(url).pathname);

const SHELL_FILES = [
  './', './about', './manifest.webmanifest', './changelog.json', './img/lighthouse.png', './img/apple-touch-icon.png', './img/icon-192.png', './updates', './changelog_v1.json',
  './css/app.css', './css/web.css', './css/landing.css',
  './js/app.js', './js/head.js', './js/tail.js', './js/api.js', './js/ui.js', './js/map.js', './js/aids.js', './js/poi.js', './js/places.js', './js/measure.js',
  './js/trip.js', './js/water.js', './js/weather.js', './js/settings.js', './js/detail.js', './js/hover.js', './js/context.js',
  './js/geo.js', './js/chart.js', './js/photo.js', './js/updates-page.js', './js/whatsnew.js', './js/phone.js', './js/units.js', './js/notices.js', './js/netcheck.js', './js/discrepancies.js', './version.json',
  './js/web/util.js', './js/web/store.js', './js/web/http.js', './js/web/aids.js', './js/web/poi.js', './js/web/water.js', './js/web/weather.js', './js/web/bnm.js', './js/web/ndbc.js', './js/web/tiles.js', './js/web/gonogo.js', './js/web/offline.js', './js/web/offline-store.js', './js/web/tripplan.js', './js/web/updater.js', './js/web/discrepancies.js',
  './vendor/leaflet/leaflet.js', './vendor/leaflet/leaflet.css', './vendor/leaflet/images/marker-icon.png', './vendor/leaflet/images/marker-icon-2x.png',
  './vendor/leaflet/images/marker-shadow.png', './vendor/leaflet/images/layers.png', './vendor/leaflet/images/layers-2x.png',
  './vendor/markercluster/leaflet.markercluster.js', './vendor/markercluster/MarkerCluster.css', './vendor/markercluster/MarkerCluster.Default.css',
  './vendor/fonts/inter-400.woff2', './vendor/fonts/inter-500.woff2', './vendor/fonts/inter-600.woff2', './vendor/fonts/inter-700.woff2',
  './data/manifest.json', './data/cwms-dams.json', './data/districts.json', './data/uscg_units.json', './data/stations-tide.json', './data/stations-current.json',
];
const TILE_HOSTS = ['tile.openstreetmap.org', 'server.arcgisonline.com', 'tile.opentopomap.org', 'gis.charttools.noaa.gov'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await Promise.all(SHELL_FILES.map((f) => cache.add(new Request(f, { cache: 'reload' })).catch(() => null)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Every cache from an older build (shell, data and tiles) goes.
    for (const key of await caches.keys()) if (![SHELL, DATA, TILES, CHARTS].includes(key)) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => { if (event.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin && url.pathname === `${BASE}version.json`) return; // always network
  if (url.searchParams.has('speedtest')) return;                 // connection check: must time the real network
  if (url.origin === self.location.origin && url.pathname.startsWith(BASE)) {
    // The page itself and build-stamped files (?v=...) open straight from the saved copy, so the home-screen app
    // never waits on the network to start; the page's version check reloads when a newer build is published.
    const instant = req.mode === 'navigate' || url.searchParams.has('v');
    if (url.pathname.startsWith(`${BASE}data/`) && url.searchParams.has('fresh')) { event.respondWith(freshData(req, url)); return; }
    event.respondWith(url.pathname.startsWith(`${BASE}data/`) ? staleWhileRevalidate(req, DATA)
      : instant ? savedFirst(req, SHELL) : networkFirst(req, SHELL));
  } else if (TILE_HOSTS.some((h) => url.hostname.endsWith(h))) {
    event.respondWith(cacheFirstTile(req));
  }
});

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  // Ask the server every time (a cheap 304 when unchanged) so GitHub Pages' 10-minute browser cache
  // can never hand back an older build of the page or its scripts.
  const fresh = req.mode === 'navigate' ? new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : new Request(req, { cache: 'no-cache' });
  const network = fetch(fresh).then((resp) => {
    // The host redirects page.html -> page. Safari refuses a page a service worker hands back if it was redirected,
    // so pass on a clean copy of the final response instead.
    if (resp.redirected) resp = new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
    if (resp.ok) cache.put(req, resp.clone());
    return resp;
  });
  const saved = () => cache.match(req, { ignoreSearch: true }).then((hit) => hit || (req.mode === 'navigate' && isAppPage(req.url) ? cache.match('./') : null));
  // Weak signal (a phone on the water): don't sit on a white screen waiting. After a few seconds use the saved
  // copy of this build; the network answer still lands in the cache for next time.
  const slow = new Promise((resolve) => setTimeout(resolve, req.mode === 'navigate' ? 3000 : 4000)).then(saved);
  try {
    const first = await Promise.race([network, slow]);
    if (first) { network.catch(() => {}); return first; }
    return await network;
  } catch (err) {
    const hit = await saved();
    if (hit) return hit;
    throw err;
  }
}

/** Saved copy at once (refreshed in the background); the network only when nothing is saved yet. */
async function savedFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const nav = req.mode === 'navigate';
  // ?v= files: this cache belongs to this build, so the copy saved at install (stored without the token) is the same file.
  const hit = nav ? (await cache.match(req, { ignoreSearch: true }) || (isAppPage(req.url) ? await cache.match('./') : null))
    : (await cache.match(req) || await cache.match(req, { ignoreSearch: true }));
  if (hit) {
    if (nav) networkFirst(req, cacheName).catch(() => {});      // keep the saved page current
    return hit;
  }
  return networkFirst(req, cacheName);
}

/** A data file asked for with ?fresh=: the server's copy (saved for later under the plain address), the saved one offline. */
async function freshData(req, url) {
  const cache = await caches.open(DATA);
  const plain = `${url.origin}${url.pathname}`;
  try {
    const resp = await fetch(req, { cache: 'no-cache' });
    if (resp.ok) cache.put(plain, resp.clone());
    return resp;
  } catch (err) {
    const hit = await cache.match(plain);
    if (hit) return hit;
    throw err;
  }
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const refresh = fetch(req).then((resp) => { if (resp.ok) cache.put(req, resp.clone()); return resp; }).catch(() => null);
  if (hit) { refresh.catch(() => {}); return hit; }
  const resp = await refresh;
  if (resp) return resp;
  return new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
}

let tileCount = null;
async function cacheFirstTile(req) {
  if (new URL(req.url).hostname.endsWith(CHART_HOST)) {
    const charts = await caches.open(CHARTS);
    const saved = await charts.match(req);
    if (saved) return saved;
  }
  const cache = await caches.open(TILES);
  const hit = await cache.match(req);
  if (hit) return hit;
  const resp = await fetch(req);
  if (resp.ok || resp.type === 'opaque') {   // chart tiles come back opaque (no CORS)
    cache.put(req, resp.clone());
    trimTiles(cache).catch(() => {});
  }
  return resp;
}

async function trimTiles(cache) {
  if (tileCount == null) tileCount = (await cache.keys()).length;
  tileCount += 1;
  if (tileCount <= TILE_LIMIT) return;
  const keys = await cache.keys();
  const excess = keys.length - Math.round(TILE_LIMIT * 0.9);
  for (const key of keys.slice(0, Math.max(0, excess))) await cache.delete(key);
  tileCount = (await cache.keys()).length;
}

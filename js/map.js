// Map of charging places on an OpenStreetMap background (Leaflet + Leaflet.heat, loaded on first use).
// Two looks: 'bubbles' (one circle per place, area = number of charges, colour = main charger type)
// and 'heat' (a heatmap weighted by the number of charges).
import { esc, fmtMoney, fmtNum } from './util.js';
import { placeArg } from './geo.js';

const vendor = f => new URL('./vendor/' + f, import.meta.url).href;
let loading, current;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Could not load ' + src));
    document.head.append(s);
  });
}

function loadLeaflet() {
  if (!loading) {
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = vendor('leaflet.css');
    document.head.append(css);
    loading = loadScript(vendor('leaflet.js')).then(() => loadScript(vendor('leaflet-heat.js')))
      .catch(e => { loading = null; throw e; });
  }
  return loading;
}

const popup = p => `<strong>${esc(p.name || 'Unnamed place')}</strong><br>${p.n} charge${p.n > 1 ? 's' : ''} · ${fmtNum(p.kwh)} kWh · ${fmtMoney(p.cost)}
  <br><a href="#/history/${encodeURIComponent(placeArg(p))}">See all charges here →</a>`;

function typeColor(t) {
  const v = { AC: '--ac', DC: '--dc', Free: '--free' }[t];
  return (v && getComputedStyle(document.documentElement).getPropertyValue(v).trim()) || '#0f766e';
}

// places: output of geo.groupPlaces().
export async function placesMap(el, places, mode = 'bubbles') {
  await loadLeaflet();
  const L = window.L;
  current?.remove();
  if (!el.isConnected) return;
  const map = L.map(el, { scrollWheelZoom: false });
  current = map;
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);

  const maxN = Math.max(...places.map(p => p.n));
  if (mode === 'heat') {
    L.heatLayer(places.map(p => [p.lat, p.lon, p.n]), {
      // maxZoom 0 = don't fade the heat when zoomed out (the plugin's default dims it 2× per zoom level).
      max: maxN, radius: 26, blur: 18, minOpacity: 0.55, maxZoom: 0,
      gradient: { 0.2: '#2563eb', 0.45: '#22c55e', 0.7: '#facc15', 1: '#dc2626' },
    }).addTo(map);
    // Tappable dots for the details, shown once zoomed in far enough to tell places apart.
    const dots = L.layerGroup(places.map(p => L.circleMarker([p.lat, p.lon], {
      radius: 7, weight: 2, color: '#fff', fillColor: '#0f766e', fillOpacity: 0.9,
    }).bindPopup(popup(p))));
    const toggleDots = () => (map.getZoom() >= 12 ? dots.addTo(map) : dots.remove());
    map.on('zoomend', toggleDots);
    toggleDots();
  } else {
    // Area proportional to the number of charges; biggest drawn first so small ones stay tappable on top.
    [...places].sort((a, b) => b.n - a.n).forEach(p => {
      L.circleMarker([p.lat, p.lon], {
        radius: 6 + 18 * Math.sqrt(p.n / maxN), weight: 1.5, color: '#fff',
        fillColor: typeColor(p.type), fillOpacity: 0.75,
      }).bindPopup(popup(p)).addTo(map);
    });
  }

  const bounds = L.latLngBounds(places.map(p => [p.lat, p.lon]));
  map.fitBounds(bounds.pad(0.15), { maxZoom: 14 });
}

// Small map to place a charge by hand: tap to drop the pin. Known places are shown as dots and snap the pin when tapped.
// start: {lat, lon} or null. Returns { setPos(p, zoom), map }.
export async function pickerMap(el, { start, places, onPick }) {
  await loadLeaflet();
  const L = window.L;
  const map = L.map(el, { scrollWheelZoom: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);

  let pin = null;
  function setPos(p, zoom) {
    if (!pin) pin = L.circleMarker([p.lat, p.lon], { radius: 10, weight: 3, color: '#fff', fillColor: '#dc2626', fillOpacity: 1 }).addTo(map);
    pin.setLatLng([p.lat, p.lon]).bringToFront();
    if (zoom) map.setView([p.lat, p.lon], zoom);
  }
  const pick = p => { setPos(p); onPick(p); };

  for (const p of places) {
    L.circleMarker([p.lat, p.lon], { radius: 7, weight: 2, color: '#fff', fillColor: '#0f766e', fillOpacity: 0.9 })
      .bindTooltip(esc(p.name || 'Unnamed place'))
      .on('click', e => { L.DomEvent.stopPropagation(e); pick({ lat: p.lat, lon: p.lon, name: p.name }); })
      .addTo(map);
  }
  map.on('click', e => pick({ lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6) }));

  if (start) setPos(start, 16);
  else if (places.length) map.fitBounds(L.latLngBounds(places.map(p => [p.lat, p.lon])).pad(0.15), { maxZoom: 14 });
  else map.setView([-25.3, 134], 3); // Australia
  return { setPos, map };
}

// Address search through OpenStreetMap's Nominatim (needs a connection). Results near the current view come first.
export async function searchPlace(q, map) {
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.search = new URLSearchParams({ q, format: 'jsonv2', limit: '1', viewbox: map.getBounds().toBBoxString() });
  const res = await fetch(url);
  if (!res.ok) throw new Error('Search failed');
  const [hit] = await res.json();
  return hit ? { lat: +hit.lat, lon: +hit.lon, label: hit.display_name } : null;
}

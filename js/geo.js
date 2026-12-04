// GPS position helpers (pure functions are unit-tested).

export const hasCoords = s => Number.isFinite(s.lat) && Number.isFinite(s.lon) && !(s.lat === 0 && s.lon === 0);

// Great-circle distance in metres.
export function distanceM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// The location name of the closest earlier charge within maxM metres, or null.
export function nearestLocationName(sessions, pos, maxM = 150) {
  let best = null;
  for (const s of sessions) {
    if (!s.location || !hasCoords(s)) continue;
    const d = distanceM(pos, s);
    if (d <= maxM && (!best || d < best.d)) best = { d, name: s.location };
  }
  return best?.name ?? null;
}

// Groups charges with coordinates into places: a charge joins the first place within maxM metres.
export function groupPlaces(sessions, maxM = 100) {
  const places = [];
  for (const s of sessions) {
    if (!hasCoords(s)) continue;
    let p = places.find(p => distanceM(p, s) <= maxM);
    if (!p) { p = { lat: s.lat, lon: s.lon, n: 0, kwh: 0, cost: 0, names: {}, types: {} }; places.push(p); }
    p.n++; p.kwh += s.energyKwh || 0; p.cost += s.totalCostAud || 0;
    if (s.location) p.names[s.location] = (p.names[s.location] || 0) + 1;
    if (s.chargerType) p.types[s.chargerType] = (p.types[s.chargerType] || 0) + 1;
  }
  const top = o => Object.entries(o).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  for (const p of places) {
    p.name = top(p.names);
    p.type = top(p.types); // most frequent charger type, used to colour the place
    delete p.names; delete p.types;
  }
  return places.sort((a, b) => b.n - a.n);
}

// Charges at a place: within maxM metres of it, plus charges without GPS that carry the place's name.
export function chargesAtPlace(sessions, place, maxM = 100) {
  return sessions.filter(s => (hasCoords(s)
    ? distanceM(place, s) <= maxM
    : !!place.name && (s.location || '').trim() === place.name));
}

// Hash-route argument for a place ("@lat,lon") and back.
export const placeArg = p => `@${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
export function parsePlaceArg(arg) {
  const m = /^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(arg || '');
  return m ? { lat: +m[1], lon: +m[2] } : null;
}

// Charges whose position is within maxM metres of pos (the same radius the heatmap uses to group places).
export function chargesNear(sessions, pos, maxM = 100) {
  return sessions.filter(s => hasCoords(s) && distanceM(pos, s) <= maxM);
}

// Where charges named `name` (case-insensitive) usually happen: the busiest place among them, or null.
export function placeForName(sessions, name) {
  const key = (name || '').trim().toLowerCase();
  if (!key) return null;
  const best = groupPlaces(sessions.filter(s => (s.location || '').trim().toLowerCase() === key))[0];
  return best ? { lat: best.lat, lon: best.lon, n: best.n } : null;
}

// Turns typed text into a position: "-33.87, 151.2" style coordinates, or a Google Maps link containing "@lat,lon".
export function parseCoords(text) {
  const m = String(text || '').match(/(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)/);
  if (!m) return null;
  const lat = +m[1], lon = +m[2];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && hasCoords({ lat, lon }) ? { lat, lon } : null;
}

export function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('This browser has no GPS access.')); return; }
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracyM: Math.round(p.coords.accuracy) }),
      err => reject(new Error(
        err.code === 1 ? 'Location permission is off. Allow it in Chrome → Site settings → Location.'
          : err.code === 3 ? 'No GPS fix yet.' : 'Location unavailable.')),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 },
    );
  });
}

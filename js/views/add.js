// Add / edit a charge.
import * as db from '../db.js';
import { sortByOdo, learnedEfficiency, estimateKwh } from '../kpi.js';
import { chargesNear, getPosition, groupPlaces, hasCoords, nearestLocationName, parseCoords, placeForName } from '../geo.js';
import { pickerMap, searchPlace } from '../map.js';
import { esc, fmtMoney, fmtNum, fmtPct, nowLocal, readNum, toast } from '../util.js';

export async function render(root, { arg }) {
  const [sessions, settings] = await Promise.all([db.getSessions(), db.getSettings()]);
  const editing = arg ? sessions.find(s => s.id === arg) : null;
  if (arg && !editing) { root.innerHTML = '<p class="empty">This charge no longer exists.</p>'; return; }

  const others = sessions.filter(s => s.id !== editing?.id);
  const last = sortByOdo(others).at(-1);
  const eff = learnedEfficiency(others, settings.batteryKwh, settings.defaultEfficiency);
  const locations = [...new Set(sessions.map(s => s.location).filter(Boolean))].sort();
  let type = editing?.chargerType ?? settings.lastType ?? 'AC';
  let priceTouched = !!editing;

  const val = v => (v == null ? '' : esc(v));
  root.innerHTML = `
  <form class="card form" novalidate>
    <h1>${editing ? 'Edit charge' : 'Add charge'}</h1>
    <div class="seg" role="radiogroup" aria-label="Charger type">
      ${['AC', 'DC', 'Free'].map(t => `<button type="button" data-type="${t}" class="${t === type ? 'on' : ''}">${t}</button>`).join('')}
    </div>

    <label>Odometer (km)
      <input id="odo" inputmode="decimal" autocomplete="off" value="${val(editing?.odometerKm)}"
        placeholder="${last ? 'last: ' + fmtNum(last.odometerKm) : ''}">
    </label>
    <label><span id="kwh-label">Energy charged (kWh)</span>
      <input id="kwh" inputmode="decimal" autocomplete="off"
        value="${editing && !editing.energyEstimated ? val(editing.energyKwh) : ''}">
    </label>
    <label id="price-row">Unit price ($/kWh)
      <input id="price" inputmode="decimal" autocomplete="off"
        value="${val(editing ? editing.pricePerKwh : settings.lastPrice[type])}">
    </label>

    <div class="total"><span>Total cost</span><strong id="total">$0.00</strong></div>
    <p id="estimate" class="hint" hidden></p>

    <div class="row2">
      <label>SoC start %<input id="soc0" inputmode="numeric" value="${val(editing?.socStart)}" placeholder="optional"></label>
      <label>SoC end %<input id="soc1" inputmode="numeric" value="${val(editing?.socEnd)}" placeholder="optional"></label>
    </div>

    <label class="check"><input type="checkbox" id="full" ${editing?.full === false ? '' : 'checked'}>
      <span>Full charge <small class="hint">· untick for a top-up. Consumption is counted from one full charge to the next, like Fuelio.</small></span></label>

    <label>Date &amp; time<input id="dt" type="datetime-local" value="${esc(editing?.datetime ?? nowLocal())}"></label>
    <div id="geo" class="geo"><span id="geo-text"></span><span class="geo-btns">
      <button type="button" id="geo-btn" class="link"></button><button type="button" id="geo-map" class="link">Pick on map</button></span></div>
    <div id="pick" class="pick" hidden>
      <div class="pick-search"><input id="pick-q" type="search" placeholder="Search an address, or paste lat, lon" autocomplete="off"
        enterkeyhint="search"><button type="button" id="pick-go">Find</button></div>
      <div id="pick-map" class="map"></div>
      <p id="pick-hint" class="hint">Tap the map where you charged. Tap a green dot to reuse one of your places.</p>
      <button type="button" id="pick-done">Done</button>
    </div>
    <label class="check rename" id="rename-row" hidden><input type="checkbox" id="rename"><span id="rename-text"></span></label>

    <details ${editing && (editing.location || editing.durationMin || editing.notes) ? 'open' : ''}>
      <summary>More</summary>
      <label>Network / location<input id="loc" list="locs" value="${val(editing?.location)}" autocomplete="off"></label>
      <datalist id="locs">${locations.map(l => `<option value="${esc(l)}">`).join('')}</datalist>
      <label>Duration (min)<input id="dur" inputmode="numeric" value="${val(editing?.durationMin)}"></label>
      <label>Notes<textarea id="notes" rows="2">${val(editing?.notes)}</textarea></label>
    </details>

    <ul id="warnings" class="warnings"></ul>
    <button class="primary" type="submit">${editing ? 'Save changes' : 'Save charge'}</button>
    ${editing ? '<button type="button" id="delete" class="danger">Delete this charge</button>' : ''}
  </form>`;

  const $ = id => root.querySelector('#' + id);
  const f = { odo: $('odo'), kwh: $('kwh'), price: $('price'), soc0: $('soc0'), soc1: $('soc1') };

  function compute() {
    const odo = readNum(f.odo), kwhIn = readNum(f.kwh), price = readNum(f.price);
    const soc0 = readNum(f.soc0), soc1 = readNum(f.soc1);
    const est = estimateKwh(soc0, soc1, settings.batteryKwh, eff.value);
    const free = type === 'Free';
    const useEstimate = free && kwhIn == null && est != null;
    const kwh = useEstimate ? est : kwhIn;
    const cost = free ? 0 : (kwh > 0 && price >= 0 ? kwh * price : null);
    return { odo, kwhIn, kwh, price, soc0, soc1, est, free, useEstimate, cost };
  }

  function update() {
    const c = compute();
    root.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.type === type));
    $('price-row').hidden = c.free;
    $('kwh-label').textContent = c.free ? 'Energy charged (kWh, optional)' : 'Energy charged (kWh)';
    f.kwh.placeholder = c.free ? 'leave empty to estimate from SoC' : '';
    $('total').textContent = c.cost == null ? '–' : fmtMoney(Math.round(c.cost * 100) / 100);

    const effText = `${fmtPct(eff.value)} charging efficiency, ${eff.learned ? `learned from ${eff.n} charges` : 'default'}`;
    const est = $('estimate');
    if (c.free && c.kwhIn == null) {
      est.hidden = false;
      est.textContent = c.est != null
        ? `≈ ${fmtNum(c.est, 1)} kWh, estimated from SoC (${settings.batteryKwh} kWh battery, ${effText})`
        : 'Enter SoC start and end to estimate the energy.';
    } else if (!c.free && c.kwhIn > 0 && c.soc0 != null && c.soc1 > c.soc0) {
      const gained = ((c.soc1 - c.soc0) / 100) * settings.batteryKwh;
      est.hidden = false;
      est.textContent = `Battery gained ≈ ${fmtNum(gained, 1)} kWh · efficiency ${fmtPct(gained / c.kwhIn)}`;
    } else est.hidden = true;

    const w = [];
    if (!editing && last && c.odo != null && c.odo < last.odometerKm) w.push(`Odometer is lower than the last charge (${fmtNum(last.odometerKm)} km).`);
    if (!editing && last && c.odo != null && c.odo - last.odometerKm > 2000) w.push(`That is ${fmtNum(c.odo - last.odometerKm)} km since the last charge.`);
    if (c.soc0 != null && c.soc1 != null && c.soc1 <= c.soc0) w.push('SoC end should be higher than SoC start.');
    if ([c.soc0, c.soc1].some(x => x != null && (x < 0 || x > 100))) w.push('SoC must be between 0 and 100.');
    if (c.kwh > settings.batteryKwh * 1.3) w.push(`More than 1.3× the battery size (${settings.batteryKwh} kWh).`);
    if (!c.free && c.price > 2) w.push('Unit price is over $2/kWh. Is that right?');
    $('warnings').innerHTML = w.map(x => `<li>${esc(x)}</li>`).join('');
  }

  root.querySelectorAll('.seg button').forEach(b => b.addEventListener('click', () => {
    type = b.dataset.type;
    if (!priceTouched && type !== 'Free') f.price.value = settings.lastPrice[type] ?? '';
    update();
  }));
  f.price.addEventListener('input', () => { priceTouched = true; });

  // Position: GPS is fetched automatically for a new charge; it can also be picked on a map,
  // or copied from earlier charges with the same location name (handy for older and imported charges).
  let pos = editing && hasCoords(editing) ? { lat: editing.lat, lon: editing.lon, accuracyM: editing.gpsAccuracyM ?? null } : null;
  let geoState = pos ? 'set' : 'none', geoMsg = '', matched = null, how = 'gps', geoReq = 0, suggestion = null;
  const canGps = !!navigator.geolocation;
  function drawGeo() {
    if (geoState === 'none' || geoState === 'suggest') {
      suggestion = placeForName(others, $('loc').value);
      geoState = suggestion ? 'suggest' : 'none';
    }
    const acc = pos?.accuracyM != null ? ` (±${fmtNum(pos.accuracyM)} m)` : '';
    $('geo-text').textContent = {
      pending: '📍 Getting GPS position…',
      set: `📍 ${how === 'map' ? 'Position picked on the map' : how === 'name' ? `Position of “${matched}”` : `Position saved with this charge${acc}`}${how === 'gps' && matched ? ` · matched “${matched}”` : ''}`,
      none: '📍 No position',
      suggest: `📍 No position · “${$('loc').value.trim()}” has one`,
      error: '📍 ' + geoMsg,
    }[geoState];
    const btn = { pending: 'Skip', set: 'Remove', none: canGps ? 'Use current position' : '', suggest: 'Use it', error: canGps ? 'Try again' : '' }[geoState];
    $('geo-btn').textContent = btn;
    $('geo-btn').hidden = !btn;
    $('geo-map').textContent = geoState === 'set' ? 'Change' : 'Pick on map';
    $('geo-map').hidden = geoState === 'pending' || !$('pick').hidden;
    $('geo').classList.toggle('warn', geoState === 'error');
    drawRename();
  }
  // Offer to give the same name to the other charges at this spot (within 100 m) whose name differs.
  let renameTargets = [];
  function drawRename() {
    const name = $('loc').value.trim();
    renameTargets = pos && name ? chargesNear(others, pos).filter(s => (s.location || '') !== name) : [];
    $('rename-row').hidden = !renameTargets.length;
    if (!renameTargets.length) { $('rename').checked = false; return; }
    const names = [...new Set(renameTargets.map(s => s.location).filter(Boolean))];
    const n = renameTargets.length;
    $('rename-text').textContent = `Also name the ${n} other charge${n > 1 ? 's' : ''} at this spot “${name}”`
      + (names.length ? ` (now: ${names.map(x => `“${x}”`).join(', ')}${renameTargets.some(s => !s.location) ? ', unnamed' : ''})` : ' (now unnamed)');
  }
  function setPos(p, via, name = null) {
    geoReq++; // a late GPS answer must not overwrite a hand-picked position
    pos = { lat: p.lat, lon: p.lon, accuracyM: p.accuracyM ?? null };
    how = via; matched = name; geoState = 'set';
    if (name && !$('loc').value.trim()) $('loc').value = name;
    picker?.setPos(pos);
    drawGeo();
  }
  async function locate() {
    const req = ++geoReq;
    geoState = 'pending'; drawGeo();
    try {
      const p = await getPosition();
      if (req !== geoReq) return;
      pos = p; geoState = 'set'; how = 'gps'; matched = null;
      const name = $('loc').value.trim() ? null : nearestLocationName(others, p);
      if (name) { $('loc').value = name; matched = name; }
    } catch (e) {
      if (req !== geoReq) return;
      geoState = 'error'; geoMsg = e.message;
    }
    drawGeo();
  }
  $('geo-btn').addEventListener('click', () => {
    if (geoState === 'pending' || geoState === 'set') { geoReq++; pos = null; matched = null; geoState = 'none'; drawGeo(); }
    else if (geoState === 'suggest') setPos(suggestion, 'name', $('loc').value.trim());
    else locate();
  });
  $('loc').addEventListener('input', drawGeo);

  // Map picker
  let picker = null;
  const hint = $('pick-hint'), hintText = hint.textContent;
  $('geo-map').addEventListener('click', async () => {
    if (geoState === 'pending') { geoReq++; geoState = 'none'; }
    $('pick').hidden = false; drawGeo();
    $('pick').scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (picker) { picker.map.invalidateSize(); if (pos) picker.setPos(pos, 16); return; }
    try {
      const places = groupPlaces(others).map(p => ({ ...p, name: p.name || null }));
      picker = await pickerMap($('pick-map'), {
        start: pos, places,
        onPick: p => { setPos(p, p.name ? 'name' : 'map', p.name ?? null); hint.textContent = hintText; },
      });
    } catch {
      $('pick-map').hidden = true;
      hint.textContent = 'The map could not be loaded (no connection?). You can still paste coordinates above, e.g. -33.8688, 151.2093.';
    }
  });
  async function find() {
    const q = $('pick-q').value.trim();
    if (!q) return;
    const c = parseCoords(q);
    if (c) { setPos(c, 'map'); picker?.setPos(c, 16); hint.textContent = hintText; return; }
    if (!picker) { hint.textContent = 'Address search needs the map. Paste coordinates instead.'; return; }
    hint.textContent = 'Searching…';
    try {
      const hit = await searchPlace(q, picker.map);
      if (!hit) { hint.textContent = `Nothing found for “${q}”.`; return; }
      setPos(hit, 'map'); picker.setPos(hit, 17);
      hint.textContent = `${hit.label}. Tap the map to fine-tune.`;
    } catch { hint.textContent = 'Search failed. Check the connection.'; }
  }
  $('pick-go').addEventListener('click', find);
  $('pick-q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); find(); } });
  $('pick-done').addEventListener('click', () => { $('pick').hidden = true; drawGeo(); });

  drawGeo();
  if (!editing && canGps) locate();
  root.querySelector('form').addEventListener('input', update);

  root.querySelector('form').addEventListener('submit', async e => {
    e.preventDefault();
    const c = compute();
    const errors = [];
    if (!(c.odo >= 0)) errors.push('Enter the odometer.');
    if (!$('dt').value) errors.push('Enter the date and time.');
    if (c.free) { if (!(c.kwh > 0)) errors.push('Enter the kWh, or SoC start and end so it can be estimated.'); }
    else {
      if (!(c.kwhIn > 0)) errors.push('Enter the energy charged.');
      if (!(c.price >= 0)) errors.push('Enter the unit price.');
    }
    if ([c.soc0, c.soc1].some(x => Number.isNaN(x))) errors.push('SoC must be a number.');
    if (errors.length) { toast(errors[0]); return; }

    const dur = readNum($('dur'));
    const session = {
      ...(editing || {}),
      id: editing?.id ?? db.newId(),
      datetime: $('dt').value,
      odometerKm: c.odo,
      energyKwh: Math.round(c.kwh * 1000) / 1000,
      energyEstimated: c.useEstimate,
      chargerType: type,
      pricePerKwh: c.free ? 0 : c.price,
      totalCostAud: c.free ? 0 : Math.round(c.cost * 100) / 100,
      socStart: c.soc0,
      socEnd: c.soc1,
      location: $('loc').value.trim(),
      lat: pos?.lat ?? null,
      lon: pos?.lon ?? null,
      gpsAccuracyM: pos?.accuracyM ?? null,
      durationMin: dur > 0 ? dur : null,
      notes: $('notes').value.trim(),
      source: editing?.source ?? 'manual',
      savedAt: new Date().toISOString(), // for the backup reminder: changed since the last backup
      full: $('full').checked,
      typeConfirmed: true,
    };
    await db.putSession(session);
    const renamed = $('rename').checked ? renameTargets.map(s => ({ ...s, location: session.location, savedAt: session.savedAt })) : [];
    if (renamed.length) await db.putSessions(renamed);
    settings.lastType = type;
    if (!c.free) settings.lastPrice[type] = c.price;
    await db.saveSettings(settings);
    const also = renamed.length ? ` · ${renamed.length} other charge${renamed.length > 1 ? 's' : ''} renamed` : '';
    toast((editing ? 'Changes saved' : `Charge saved · ${fmtMoney(session.totalCostAud)}`) + also);
    // After an edit, go back to the list it was opened from (it may be filtered to one location).
    location.hash = editing ? sessionStorage.getItem('historyHash') || '#/history' : '#/history';
  });

  $('delete')?.addEventListener('click', async () => {
    if (!confirm('Delete this charge?')) return;
    await db.deleteSession(editing.id);
    toast('Charge deleted');
    location.hash = sessionStorage.getItem('historyHash') || '#/history';
  });

  update();
}

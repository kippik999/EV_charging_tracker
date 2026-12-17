// List of all charges, newest first, grouped by month.
// Optional route argument filters to one location: a name (#/history/Home) or a map place (#/history/@lat,lon).
import * as db from '../db.js';
import { suspiciousPairs } from '../kpi.js';
import { chargesAtPlace, distanceM, hasCoords, parsePlaceArg } from '../geo.js';
import { esc, fmtDateTime, fmtMoney, fmtNum, fmtPrice, monthLabel } from '../util.js';

let query = '';

const mostCommonName = list => {
  const c = {};
  for (const s of list) { const k = (s.location || '').trim(); if (k) c[k] = (c[k] || 0) + 1; }
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

// The charges matching the route argument, with a title for them; null when there is no filter.
function locationFilter(sessions, arg) {
  if (!arg) return null;
  const pos = parsePlaceArg(arg);
  if (pos) {
    const name = mostCommonName(sessions.filter(s => hasCoords(s) && distanceM(pos, s) <= 100));
    return { title: name || 'Unnamed place', list: chargesAtPlace(sessions, { ...pos, name }) };
  }
  return { title: arg, list: sessions.filter(s => (s.location || '').trim() === arg) };
}

function summaryCard(f) {
  const list = f.list;
  const kwh = list.reduce((a, s) => a + (s.energyKwh || 0), 0);
  const cost = list.reduce((a, s) => a + (s.totalCostAud || 0), 0);
  const paid = list.filter(s => s.chargerType !== 'Free');
  const paidKwh = paid.reduce((a, s) => a + (s.energyKwh || 0), 0);
  const dates = list.map(s => s.datetime).sort();
  const line = (l, v) => `<div class="kv"><span>${l}</span><strong>${v}</strong></div>`;
  return `<section class="card loc-card">
    <div class="card-head"><h2>${esc(f.title)}</h2><a href="#/history">✕ All charges</a></div>
    ${line('Charges', `${list.length}${dates.length ? ` · ${esc(dates[0].slice(0, 10))} → ${esc(dates.at(-1).slice(0, 10))}` : ''}`)}
    ${line('Energy', fmtNum(kwh) + ' kWh')}
    ${line('Total cost', fmtMoney(cost))}
    ${line('Avg price paid', paidKwh ? fmtPrice(paid.reduce((a, s) => a + (s.totalCostAud || 0), 0) / paidKwh) : '–')}
    ${line('Average per charge', list.length ? `${fmtNum(kwh / list.length, 1)} kWh · ${fmtMoney(cost / list.length)}` : '–')}
  </section>`;
}

export async function render(root, { arg } = {}) {
  const sessions = await db.getSessions();
  if (!sessions.length) {
    root.innerHTML = `<div class="card empty"><p>No charges yet.</p><a class="button primary" href="#/add">Add your first charge</a>
      <a class="button" href="#/settings">Import from Fuelio</a></div>`;
    return;
  }
  sessionStorage.setItem('historyHash', arg ? '#/history/' + encodeURIComponent(arg) : '#/history');
  const flagged = new Set(suspiciousPairs(sessions).flatMap(p => [p.a.id, p.b.id]));
  const filter = locationFilter(sessions, arg);
  const base = filter ? filter.list : sessions;

  // Location names, most used first.
  const counts = {};
  for (const s of sessions) { const k = (s.location || '').trim(); if (k) counts[k] = (counts[k] || 0) + 1; }
  const names = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const selected = filter && !parsePlaceArg(arg) ? arg : '';

  root.innerHTML = `${filter ? summaryCard(filter) : ''}
    ${names.length ? `<select class="loc-pick" aria-label="Location">
      <option value="">All locations</option>
      ${filter && !selected ? `<option value="${esc(arg)}" selected>${esc(filter.title)} (map place)</option>` : ''}
      ${names.map(([n, c]) => `<option value="${esc(n)}"${n === selected ? ' selected' : ''}>${esc(n)} (${c})</option>`).join('')}
    </select>` : ''}
    <input class="search" type="search" placeholder="Search date, type, location, notes" value="${esc(query)}">
    <div id="list"></div>`;
  const list = root.querySelector('#list');

  function draw() {
    const q = query.toLowerCase();
    const rows = base
      .filter(s => !q || [s.datetime, s.chargerType, s.location, s.notes, String(s.odometerKm)].some(x => (x || '').toLowerCase().includes(q)))
      .sort((a, b) => b.datetime.localeCompare(a.datetime) || b.odometerKm - a.odometerKm);
    if (!rows.length) { list.innerHTML = '<p class="empty">No matching charges.</p>'; return; }
    let html = '', month = null;
    for (const s of rows) {
      const m = s.datetime.slice(0, 7);
      if (m !== month) {
        month = m;
        const inMonth = rows.filter(r => r.datetime.startsWith(m));
        const cost = inMonth.reduce((a, r) => a + r.totalCostAud, 0);
        const kwh = inMonth.reduce((a, r) => a + r.energyKwh, 0);
        html += `<h2 class="month">${monthLabel(m)}<span>${fmtNum(kwh)} kWh · ${fmtMoney(cost)}</span></h2>`;
      }
      html += `<a class="entry" href="#/edit/${encodeURIComponent(s.id)}">
        <div>
          <div class="when">${esc(fmtDateTime(s.datetime))} <span class="badge ${s.chargerType}">${s.chargerType}</span>${hasCoords(s) ? '<span class="pin" title="Has a map position">📍</span>' : ''}
            ${flagged.has(s.id) ? '<span class="flag" title="Date/time looks inconsistent with the odometer">⚠</span>' : ''}</div>
          <div class="sub">${fmtNum(s.odometerKm)} km${s.location ? ' · ' + esc(s.location) : ''}${s.socStart != null && s.socEnd != null ? ` · ${s.socStart}→${s.socEnd}%` : ''}${s.full === false ? ' · top-up' : ''}</div>
        </div>
        <div class="right">
          <strong>${fmtMoney(s.totalCostAud)}</strong>
          <div class="sub">${s.energyEstimated ? '≈ ' : ''}${fmtNum(s.energyKwh, 1)} kWh${s.chargerType !== 'Free' ? ' · ' + fmtPrice(s.pricePerKwh) : ''}</div>
        </div></a>`;
    }
    list.innerHTML = html;
  }

  root.querySelector('.search').addEventListener('input', e => { query = e.target.value; draw(); });
  root.querySelector('.loc-pick')?.addEventListener('change', e => {
    location.hash = e.target.value ? '#/history/' + encodeURIComponent(e.target.value) : '#/history';
  });
  draw();
}

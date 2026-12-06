// Settings, Fuelio import, backup / restore, CSV export.
import * as db from '../db.js';
import { guessType, suspiciousPairs } from '../kpi.js';
import { parseFuelio } from '../fuelio.js';
import { backUpNow, readBackup, toCsv, shareOrDownload, readFile } from '../backup.js';
import { esc, fmtMoney, fmtNum, fmtDateTime, readNum, toast } from '../util.js';

const FIELDS = [
  ['vehicleName', 'Vehicle name', 'text'],
  ['batteryKwh', 'Battery capacity (kWh)', 'num', 'Used to estimate free charges from SoC.'],
  ['defaultEfficiency', 'Default charging efficiency (%)', 'pct', 'Used until the app has learned yours from 3+ paid charges with SoC.'],
  ['dcCutoff', 'DC price cutoff ($/kWh)', 'num', 'Imported charges at or above this price are guessed as DC, below as AC.'],
  ['petrolPrice', 'Petrol price ($/L)', 'num', 'For the "saved vs petrol" comparison.'],
  ['petrolL100', 'Petrol car consumption (L/100 km)', 'num'],
  ['gridCo2', 'Grid CO₂ (kg/kWh, optional)', 'num', 'Leave empty to hide the CO₂ estimate.'],
];

// ---- Monthly backup reminder notification -----
// Android Chrome wakes the installed app about once a day (Periodic Background Sync); the service worker
// then notifies when a backup is due (see sw.js). Elsewhere the reminder only shows inside the app.
const REMINDER_TAG = 'backup-reminder';

const notifyHint = on => (on
  ? 'You get a notification early each month if charges were logged since your last backup.'
  : 'A reminder also shows on the dashboard when a backup is due.');

async function enableReminder() {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return { ok: false, msg: 'This browser cannot show notifications. The dashboard will still remind you.' };
  if (await Notification.requestPermission() !== 'granted') return { ok: false, msg: 'Notifications are blocked. Allow them in Chrome → Site settings → Notifications.' };
  const reg = await navigator.serviceWorker.ready;
  if (!('periodicSync' in reg)) return { ok: false, msg: 'This browser cannot check in the background. The dashboard will still remind you.' };
  try {
    await reg.periodicSync.register(REMINDER_TAG, { minInterval: 24 * 60 * 60 * 1000 });
    return { ok: true };
  } catch {
    return { ok: false, msg: 'Background checks need the installed app: Chrome menu → Add to Home screen / Install app, then try again.' };
  }
}

async function disableReminder() {
  const reg = await navigator.serviceWorker?.ready;
  await reg?.periodicSync?.unregister(REMINDER_TAG).catch(() => {});
  return { ok: true };
}

export async function render(root) {
  const [settings, sessions, backup] = await Promise.all([db.getSettings(), db.getSessions(), db.getMeta('backup')]);
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : null;
  const imported = sessions.filter(s => s.source === 'fuelio' && !s.typeConfirmed && s.chargerType !== 'Free');

  root.innerHTML = `
  <section class="card form"><h1>Settings</h1>
    ${FIELDS.map(([k, label, kind, hint]) => {
      const v = settings[k] == null ? '' : kind === 'pct' ? Math.round(settings[k] * 100) : settings[k];
      return `<label>${label}<input data-k="${k}" data-kind="${kind}" ${kind === 'text' ? '' : 'inputmode="decimal"'} value="${esc(v)}"></label>${hint ? `<p class="hint">${hint}</p>` : ''}`;
    }).join('')}
    <button class="primary" id="save">Save settings</button>
    ${imported.length ? `<button id="reguess">Re-apply DC cutoff to ${imported.length} imported charges</button>
      <p class="hint">Charges you have edited yourself are left alone.</p>` : ''}
  </section>

  <section class="card"><h2>Import from Fuelio</h2>
    <p class="hint">In Fuelio: Settings → Backup → Export CSV, then pick the file here. Charges already imported are skipped.</p>
    <input type="file" id="fuelio-file" accept=".csv,text/csv,text/comma-separated-values">
    <div id="preview"></div>
  </section>

  <section class="card"><h2>Backup</h2>
    <p class="hint">Your data lives only on this phone. "Back up to Google Drive" opens the share sheet: choose <strong>Drive</strong>, then a folder.
      Last backup: ${backup.lastBackupAt ? esc(new Date(backup.lastBackupAt).toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })) : 'never'}.</p>
    <button id="export-json" class="primary">Back up to Google Drive</button>
    <label class="check"><input type="checkbox" id="notify"${backup.notify ? ' checked' : ''}> Monthly backup reminder notification</label>
    <p class="hint" id="notify-hint">${notifyHint(backup.notify)}</p>
    <button id="export-csv">Export charges (CSV)</button>
    <label class="file-button">Restore backup…<input type="file" id="restore-file" accept=".json,application/json" hidden></label>
    <p class="hint">${sessions.length} charges stored · storage ${persisted ? 'protected from automatic clean-up' : persisted === false ? 'not yet protected (install the app to protect it)' : 'status unknown'}.</p>
    <button id="wipe" class="danger">Delete all charges</button>
  </section>
  <p class="hint center">EV Tracker · data stays on your device</p>`;

  const $ = id => root.querySelector('#' + id);

  $('save').addEventListener('click', async () => {
    for (const input of root.querySelectorAll('[data-k]')) {
      const { k, kind } = input.dataset;
      if (kind === 'text') { settings[k] = input.value.trim() || 'My EV'; continue; }
      const n = readNum(input);
      if (Number.isNaN(n) || (n == null && k !== 'gridCo2') || (n != null && n < 0)) { toast(`Check "${input.parentElement.firstChild.textContent.trim()}"`); return; }
      settings[k] = kind === 'pct' ? n / 100 : n;
    }
    if (!(settings.batteryKwh > 0)) { toast('Battery capacity must be above 0'); return; }
    if (!(settings.defaultEfficiency > 0.5 && settings.defaultEfficiency <= 1)) { toast('Efficiency must be between 50 and 100%'); return; }
    await db.saveSettings(settings);
    toast('Settings saved');
    render(root);
  });

  $('reguess')?.addEventListener('click', async () => {
    const changed = imported.map(s => ({ ...s, chargerType: guessType(s.pricePerKwh, settings.dcCutoff) }));
    await db.putSessions(changed);
    toast(`Updated ${changed.length} charges with the $${settings.dcCutoff}/kWh cutoff`);
    render(root);
  });

  // ---- Fuelio import -----
  $('fuelio-file').addEventListener('change', async e => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await readFile(file);
    showPreview(text);
  });

  function showPreview(text) {
    const box = $('preview');
    let parsed;
    try { parsed = parseFuelio(text, { dcCutoff: settings.dcCutoff }); }
    catch (err) { box.innerHTML = `<p class="error">${esc(err.message)}</p>`; return; }
    const existing = new Set(sessions.map(s => s.id));
    const fresh = parsed.sessions.filter(s => !existing.has(s.id));
    const dupes = parsed.sessions.length - fresh.length;

    const draw = cutoff => {
      fresh.forEach(s => { if (s.chargerType !== 'Free') s.chargerType = guessType(s.pricePerKwh, cutoff); });
      const count = t => fresh.filter(s => s.chargerType === t).length;
      const odo = fresh.map(s => s.odometerKm);
      const dates = fresh.map(s => s.datetime).sort();
      const pairs = suspiciousPairs(parsed.sessions);
      const v = parsed.vehicle;
      box.innerHTML = `
        <div class="preview">
          <p><strong>${fresh.length}</strong> new charges${dupes ? `, ${dupes} already imported (skipped)` : ''}${parsed.skipped.length ? `, ${parsed.skipped.length} unreadable rows skipped` : ''}.</p>
          ${fresh.length ? `
          <p>${dates[0].slice(0, 10)} → ${dates.at(-1).slice(0, 10)} · ${fmtNum(Math.min(...odo))} → ${fmtNum(Math.max(...odo))} km<br>
            ${fmtNum(fresh.reduce((a, s) => a + s.energyKwh, 0), 1)} kWh · ${fmtMoney(fresh.reduce((a, s) => a + s.totalCostAud, 0))}</p>
          <label>DC cutoff for this import ($/kWh)<input id="cutoff" inputmode="decimal" value="${cutoff}"></label>
          <p><span class="badge AC">AC</span> ${count('AC')} &nbsp; <span class="badge DC">DC</span> ${count('DC')} &nbsp; <span class="badge Free">Free</span> ${count('Free')}</p>` : ''}
          ${parsed.costMismatches.length ? `<p class="warn">${parsed.costMismatches.length} rows where total ≠ kWh × price. The total from Fuelio is kept.</p>` : ''}
          ${pairs.length ? `<details><summary class="warn">${pairs.length} pairs of charges with odd timestamps</summary><ul class="small">
            ${pairs.map(p => `<li>${esc(fmtDateTime(p.a.datetime))} → ${esc(fmtDateTime(p.b.datetime))}: ${esc(p.reason)}</li>`).join('')}</ul>
            <p class="hint">KPIs order charges by odometer, so these don't skew the results. You can fix the times later in History (marked ⚠).</p></details>` : ''}
          ${v?.name && v.name !== settings.vehicleName ? `<label class="check"><input type="checkbox" id="use-name" checked> Rename vehicle to "${esc(v.name)}"</label>` : ''}
          ${fresh.length ? `<button class="primary" id="do-import">Import ${fresh.length} charges</button>` : ''}
        </div>`;
      box.querySelector('#cutoff')?.addEventListener('change', e => {
        const c = readNum(e.target);
        if (c > 0) draw(c); else toast('Enter a price above 0');
      });
      box.querySelector('#do-import')?.addEventListener('click', async () => {
        const savedAt = new Date().toISOString();
        await db.putSessions(fresh.map(s => ({ ...s, savedAt })));
        if (box.querySelector('#use-name')?.checked) { settings.vehicleName = v.name; await db.saveSettings(settings); }
        toast(`Imported ${fresh.length} charges`);
        location.hash = '#/dashboard';
      });
    };
    draw(settings.dcCutoff);
  }

  // ---- Backup -----
  const stamp = () => new Date().toISOString().slice(0, 10);
  $('export-json').addEventListener('click', async () => {
    if (await backUpNow(db)) { toast('Backup saved'); render(root); }
  });

  $('notify').addEventListener('change', async e => {
    const on = e.target.checked;
    const result = on ? await enableReminder() : await disableReminder();
    if (on && !result.ok) e.target.checked = false;
    await db.setMeta('backup', { ...(await db.getMeta('backup')), notify: e.target.checked });
    $('notify-hint').textContent = result.msg || notifyHint(e.target.checked);
  });
  $('export-csv').addEventListener('click', () =>
    shareOrDownload(toCsv(sessions), `ev-tracker-charges-${stamp()}.csv`, 'text/csv'));

  $('restore-file').addEventListener('change', async e => {
    const file = e.target.files[0];
    if (!file) return;
    let data;
    try { data = readBackup(await readFile(file)); }
    catch (err) { toast(err.message); return; }
    if (!confirm(`Restore ${data.sessions.length} charges from ${data.exportedAt?.slice(0, 10) || 'backup'}?\nThis replaces all charges and settings on this phone.`)) return;
    await db.clearSessions();
    await db.putSessions(data.sessions);
    if (data.settings) await db.saveSettings({ ...db.DEFAULT_SETTINGS, ...data.settings });
    toast('Backup restored');
    location.hash = '#/dashboard';
  });

  $('wipe').addEventListener('click', async () => {
    if (!confirm(`Delete all ${sessions.length} charges? Export a backup first if you might need them.`)) return;
    if (!confirm('Are you sure? This cannot be undone.')) return;
    await db.clearSessions();
    toast('All charges deleted');
    render(root);
  });
}

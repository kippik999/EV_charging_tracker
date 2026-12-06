// JSON backup/restore and CSV export.
export const BACKUP_FORMAT = 'ev-tracker-backup';

export function makeBackup(sessions, settings) {
  return JSON.stringify({ format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(), settings, sessions }, null, 1);
}

export function readBackup(text) {
  const data = JSON.parse(text);
  if (data.format !== BACKUP_FORMAT || !Array.isArray(data.sessions)) throw new Error('This is not an EV Tracker backup file.');
  for (const s of data.sessions) {
    if (!s.id || !s.datetime || typeof s.odometerKm !== 'number' || typeof s.energyKwh !== 'number') {
      throw new Error('The backup contains an invalid charge entry.');
    }
  }
  return data;
}

const CSV_COLS = ['datetime', 'odometerKm', 'energyKwh', 'energyEstimated', 'chargerType', 'pricePerKwh', 'totalCostAud',
  'socStart', 'socEnd', 'location', 'lat', 'lon', 'durationMin', 'notes', 'source'];

export function toCsv(sessions) {
  const q = v => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [...sessions].sort((a, b) => a.datetime.localeCompare(b.datetime));
  return [CSV_COLS.join(','), ...rows.map(s => CSV_COLS.map(c => q(s[c])).join(','))].join('\r\n');
}

// Uses the Android share sheet when it accepts the file (pick Drive there), otherwise a normal download.
// Resolves false when the person closed the share sheet without choosing anything.
export async function shareOrDownload(content, filename, type) {
  const blob = new Blob([content], { type });
  const file = new File([blob], filename, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  return true;
}

export const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

// Monthly reminder: due once a new month has started and charges were logged before it that the last
// backup doesn't contain. A charge counts from when it was saved (savedAt), or its date for older ones.
// Returns { count } or null.
export function backupReminder(sessions, lastBackupAt, now = new Date()) {
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const last = lastBackupAt ? new Date(lastBackupAt) : null;
  const count = sessions.filter(s => {
    const t = new Date(s.savedAt || s.datetime);
    return t < monthStart && (!last || t > last);
  }).length;
  return count ? { count } : null;
}

// Exports the JSON backup through the share sheet and remembers when, for the reminder.
// db: the storage module (passed in so this file stays free of storage imports).
export async function backUpNow(db) {
  const [sessions, settings, meta] = await Promise.all([db.getSessions(), db.getSettings(), db.getMeta('backup')]);
  const done = await shareOrDownload(makeBackup(sessions, settings),
    `ev-tracker-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
  if (done) await db.setMeta('backup', { ...meta, lastBackupAt: new Date().toISOString(), snoozeUntil: null });
  return done;
}

export const readFile = file => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsText(file);
});

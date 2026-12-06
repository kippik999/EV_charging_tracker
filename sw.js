// Offline support. Serves from cache immediately, refreshes the cache in the background.
// Bump VERSION when you deploy changes so old caches are cleaned up.
// Map tiles come from openstreetmap.org (another origin), so they are not cached and need a connection.
// Registered as a module worker (see app.js) so it can reuse the storage and backup code.
import * as db from './js/db.js';
import { backupReminder, monthKey } from './js/backup.js';

const VERSION = 'ev-tracker-v6';
const ASSETS = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/db.js', 'js/kpi.js', 'js/fuelio.js', 'js/backup.js', 'js/charts.js', 'js/util.js',
  'js/geo.js', 'js/map.js', 'js/vendor/leaflet.js', 'js/vendor/leaflet.css', 'js/vendor/leaflet-heat.js',
  'js/views/dashboard.js', 'js/views/add.js', 'js/views/history.js', 'js/views/settings.js',
  'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', e => {
  // cache: 'reload' skips the browser's HTTP cache (GitHub Pages lets it keep files for 10 min),
  // so a new version never gets filled with the previous version's files.
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS.map(a => new Request(a, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Monthly backup reminder. Chrome wakes the installed app about once a day (registered in Settings);
// it notifies at most once a month, and only when charges were logged since the last backup.
self.addEventListener('periodicsync', e => {
  if (e.tag === 'backup-reminder') e.waitUntil(checkBackup());
});

async function checkBackup() {
  const [sessions, meta] = await Promise.all([db.getSessions(), db.getMeta('backup')]);
  const due = meta.notify && backupReminder(sessions, meta.lastBackupAt);
  if (!due || meta.notifiedMonth === monthKey() || self.Notification?.permission !== 'granted') return;
  await self.registration.showNotification('Time to back up EV Tracker', {
    body: `${due.count} charge${due.count > 1 ? 's' : ''} logged since your last backup. Tap to save a backup to Google Drive.`,
    icon: 'icons/icon-192.png', tag: 'backup-reminder',
  });
  await db.setMeta('backup', { ...meta, notifiedMonth: monthKey() });
}

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(c => new URL(c.url).pathname.startsWith(new URL(self.registration.scope).pathname));
    if (open) { open.navigate(self.registration.scope + '#/dashboard').catch(() => {}); return open.focus(); }
    return self.clients.openWindow(self.registration.scope + '#/dashboard');
  }));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async cache => {
    const cached = await cache.match(req, { ignoreSearch: true });
    const network = fetch(req, { cache: 'no-cache' }).then(res => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (cached) { e.waitUntil(network); return cached; }
    return (await network) || (req.mode === 'navigate' ? cache.match('index.html') : Response.error());
  }));
});

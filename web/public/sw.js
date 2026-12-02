// Service Worker: macht die App installierbar ("Zum Home-Bildschirm hinzufügen").
// Bewusst KEIN Offline-Speicher für Daten: alle Einträge gehen immer direkt an den Server,
// damit keine ungespeicherten Kontrollen auf dem Handy liegen bleiben.
const CACHE = 'froobie-offline-v1';
const OFFLINE = ['/offline.html', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(OFFLINE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Nur Seitenaufrufe abfangen: Netz zuerst, bei fehlender Verbindung Hinweisseite.
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => caches.match('/offline.html')));
});

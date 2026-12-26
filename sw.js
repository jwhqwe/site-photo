// Offline shell. Only the app's own code is cached here; drawings and photos stay in IndexedDB.
const VERSION = 'fieldphoto-9d3c050aca';
// the DWG reader (8MB) is kept in its own cache, fetched when first needed and not again on each app update
const DWG_LIB = 'dwglib-0.9.10';
const SHELL = [
  './', 'index.html', 'app.css', 'manifest.webmanifest',
  'js/main.js', 'js/ui.js', 'js/util.js', 'js/db.js', 'js/plan.js', 'js/camera.js', 'js/scan.js', 'js/sheets.js', 'js/dwg.js', 'js/dwg-worker.js', 'js/ledger.js', 'js/cp949.js', 'js/ai.js', 'js/roomedit.js',
  'fonts/Pretendard-Medium.subset.woff2', 'fonts/Pretendard-Bold.subset.woff2', 'fonts/Pretendard-ExtraBold.subset.woff2',
  'vendor/pdf.min.js', 'vendor/pdf.worker.min.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('fieldphoto-') && k !== VERSION) || (k.startsWith('dwglib-') && k !== DWG_LIB)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/vendor/libredwg-web-')) {
    e.respondWith(caches.open(DWG_LIB).then((c) => c.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok && res.type === 'basic') c.put(req, res.clone());
      return res;
    }))));
    return;
  }
  if (req.mode === 'navigate') {
    e.respondWith(caches.match('index.html').then((hit) => hit || fetch(req)));
    return;
  }
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(req, copy));
    }
    return res;
  })));
});

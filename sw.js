const CACHE = 'csl-v1';
const PRECACHE = ['./coin-signal-lab.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const put = (req, res) => {
  if (res && (res.ok || res.type === 'opaque')) {
    const copy = res.clone();
    caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
  }
  return res;
};

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname.includes('binance')) return;

  if (url.origin === location.origin && (req.mode === 'navigate' || req.destination === 'document')) {
    e.respondWith(fetch(req).then(r => put(req, r)).catch(() => caches.match(req).then(m => m || caches.match('./coin-signal-lab.html'))));
    return;
  }
  if (url.hostname === 'cdn.tailwindcss.com' || url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(caches.match(req).then(m => {
      const net = fetch(req).then(r => put(req, r)).catch(() => m);
      return m || net;
    }));
    return;
  }
  e.respondWith(fetch(req).then(r => put(req, r)).catch(() => caches.match(req)));
});

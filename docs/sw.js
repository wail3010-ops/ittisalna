// Service worker: تخزين ملفات التطبيق للفتح السريع دون إنترنت (الرسائل/المكالمات تحتاج إنترنت)
const CACHE = 'ittisalna-v6';
const FILES = ['./','index.html','app.js','protocol.js','mqtt.js','qrcode.js','manifest.webmanifest','icon-192.png','icon-512.png','apple-touch-icon.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).then(r => { const c = r.clone();
    caches.open(CACHE).then(cache => cache.put(e.request, c)); return r;
  }).catch(() => caches.match(e.request)));
});

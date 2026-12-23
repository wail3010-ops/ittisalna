// Service worker: تخزين ملفات التطبيق للفتح السريع دون إنترنت (الرسائل/المكالمات تحتاج إنترنت)
// + إشعارات نظام عند الخلفية (showNotification من الصفحة) وفتح التطبيق عند ضغطها.
// لا Push حقيقي هنا (لا خادم/VAPID): إشعار آيفون المغلق يأتي عبر تطبيق ntfy.
const CACHE = 'ittisalna-v9';
const FILES = ['./','index.html','app.js','protocol.js','mqtt.js','qrcode.js','manifest.webmanifest','icon-192.png','icon-512.png','apple-touch-icon.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).then(r => { const c = r.clone();
    caches.open(CACHE).then(cache => cache.put(e.request, c)); return r;
  }).catch(() => caches.match(e.request)));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    for (const c of clients) {
      if ('focus' in c) {
        await c.focus();
        c.postMessage({ type:'open-notification', peer:d.peer || '', kind:d.kind || '' });
        return;
      }
    }
    // لا نافذة مفتوحة: افتح التطبيق على محادثة الطرف إن عُرف
    const url = d.peer ? './#chat=' + encodeURIComponent(d.peer) : './';
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});

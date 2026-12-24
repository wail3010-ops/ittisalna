// Service worker: تخزين ملفات التطبيق للفتح السريع دون إنترنت (الرسائل/المكالمات تحتاج إنترنت)
// + إشعارات نظام عند الخلفية (showNotification من الصفحة) وفتح التطبيق عند ضغطها
// + إشعارات الويب Web Push الحقيقية (iOS 16.4+ والتطبيق مثبّت على الشاشة
// الرئيسية): جهاز المُرسِل يوقّع VAPID ويشفّر RFC 8291 ويرسل مباشرة إلى
// endpoint خدمة الدفع، فيصل حدث push هنا حتى و«اتصالنا» مغلق، ونعرض
// إشعارًا عامًا باسم «اتصالنا» (لا اسم مرسل ولا محتوى). إن حجب CORS
// الإرسال المباشر من متصفح المُرسِل يبقى ntfy احتياطيًا من الصفحة.
const CACHE = 'ittisalna-v38';
const FILES = ['./','index.html','app.js','protocol.js','games.js','quiz-bank.json','mqtt.js','qrcode.js','jsqr.js','manifest.webmanifest','icon-192.png','icon-512.png','apple-touch-icon.png'];
// v36 تحديثات: لا skipWaiting تلقائيًا — النسخة الجديدة تنتظر (waiting)
// والصفحة تعرض شريط «يوجد تحديث جديد»؛ ضغط «تحديث الآن» يرسل
// {type:'skip-waiting'} فتتفعّل ثم تعيد الصفحة تحميل نفسها. أول تثبيت
// (بلا نسخة سابقة) يتفعّل مباشرة كالمعتاد.
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))));
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'skip-waiting') self.skipWaiting();
});
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).then(r => { const c = r.clone();
    caches.open(CACHE).then(cache => cache.put(e.request, c)); return r;
  }).catch(() => caches.match(e.request)));
});
// حمولة الدفع JSON عامة {kind,title,body} من protocol.js؛ أي حمولة
// أخرى/فارغة تتحول لتنبيه عام حتى لا يرفض iOS الاشتراك (userVisibleOnly).
self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; }
  catch (_) { try { data = { body: e.data.text() }; } catch (_) {} }
  const kind = ['call','message','add','test','game'].includes(data.kind) ? data.kind : 'message';
  const body = typeof data.body === 'string' && data.body
    ? data.body : '💬 رسالة جديدة في اتصالنا';
  e.waitUntil(self.registration.showNotification('اتصالنا', {
    body, tag:'webpush-' + kind, renotify:true,
    icon:'icon-192.png', badge:'icon-192.png',
    dir:'rtl', lang:'ar', data:{ peer:'', kind },
  }));
});
// جدّد المتصفح الاشتراك من نفسه: أعد الاشتراك بنفس الخيارات وأخبر
// الصفحة لتحدّث نسختها وتشارك الجديد مع الجهات عبر الحضور المشفر.
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    try {
      const options = e.oldSubscription && e.oldSubscription.options;
      if (options) await self.registration.pushManager.subscribe(options);
    } catch (_) {}
    const clients = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    for (const c of clients) c.postMessage({ type:'push-subscription-changed' });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    for (const c of clients) {
      if ('focus' in c) {
        await c.focus();
        c.postMessage({ type:'open-notification', peer:d.peer || '', group:d.group || '', kind:d.kind || '' });
        return;
      }
    }
    // لا نافذة مفتوحة: افتح التطبيق على محادثة الطرف إن عُرف
    const url = d.group ? './#group=' + encodeURIComponent(d.group)
      : d.peer ? './#chat=' + encodeURIComponent(d.peer) : './';
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});

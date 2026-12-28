// «اتصال العائلة» — بروتوكول الإشارة المشترك مع تطبيق أندرويد (app.familycall).
// هذا الملف يطابق منطق CallManager.java حرفيًا:
//  - تطبيع الرمز: أحرف كبيرة وحذف كل ما ليس A-Z0-9
//  - موضوع البريد:  familycall/v1/<SHA-256 hex للرمز>/inbox
//  - موضوع طلب الإضافة (محفوظ retained لكل زوج مستقبِل/مُرسِل):
//        familycall/v1/<SHA-256 للمستقبِل>/<SHA-256 للمُرسِل>/add
//    والاشتراك بنمط: familycall/v1/<SHA-256 لرمزي>/+/add
//  - مفتاح AES-256 = SHA-256("FamilyCall-v1:" + رمز المستقبِل المطبّع)
//  - التشفير AES-GCM بوسم 128 بت، وIV عشوائي 12 بايت يُسبق للنص المشفر:
//        payload = IV(12) || ciphertext+tag
//  - الرسالة JSON: {type, from, fromName, callId, ts, ...}
//    الأنواع: offer{sdp} answer{sdp} ice{mid,mline,candidate}
//             reject{reason:busy|declined} bye bye_ack add_request
//  - موضوع رفض محفوظ لكل مكالمة (v1.29): familycall/v1/<SHA-256
//    لرمز المتصل>/call/<callId>/reject، حمولته مشفرة لرمز المتصل
//    {type:'reject',callId,from,fromName,reason,ts}، والمتصل مشترك بنمط
//    familycall/v1/<SHA-256 لرمزه>/call/+/reject فيصله الرفض ولو
//    أعاد الاتصال بعد لحظة الرفض، ثم يمسح النسخة المحفوظة.
//             ringing (تأكيد أن العرض وصل ويرنّ عند المستقبِل؛
//             أندرويد القديم لا يعرفه فيتجاهله بلا أي أثر)
//             video_offer{sdp} video_answer{sdp} video_off
//             (ترقية مكالمة صوتية جارية إلى فيديو قليل البيانات؛
//             مرشحات ICE تستمر برسائل ice نفسها وبنفس callId)
// يعمل في المتصفح وفي Node (WebCrypto) حتى يُختبر آليًا بنفس الكود.

const subtle = globalThis.crypto && globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function normalizeCode(s) {
  return (s == null ? '' : String(s)).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function formatCode(code) {
  const c = normalizeCode(code);
  if (c.length === 10) return c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8);
  return c;
}

// نفس أبجدية أندرويد (بدون I/O/0/1 حتى لا تلتبس عند القراءة).
export function generateCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(10);
  globalThis.crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < 10; i++) out += alphabet[buf[i] % alphabet.length];
  return out;
}

export async function sha256Hex(s) {
  const d = await subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function topicFor(code) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(code))) + '/inbox';
}

export async function addTopicFor(recipientCode, senderCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/' + (await sha256Hex(normalizeCode(senderCode))) + '/add';
}

export async function addTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode))) + '/+/add';
}

const keyCache = new Map();
async function keyForMaterial(cacheKey, material) {
  if (!keyCache.has(cacheKey)) {
    const raw = await subtle.digest('SHA-256', enc.encode(material));
    keyCache.set(cacheKey, await subtle.importKey('raw', raw, { name: 'AES-GCM' }, false,
      ['encrypt', 'decrypt']));
  }
  return keyCache.get(cacheKey);
}
async function keyFor(code) {
  const c = normalizeCode(code);
  return keyForMaterial(c, 'FamilyCall-v1:' + c);
}

/** تشفير رسالة JSON لرمز المستقبِل. يعيد Uint8Array بصيغة IV||ciphertext+tag. */
export async function encryptMessage(toCode, msgObj) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const key = await keyFor(toCode);
  const cipher = await subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: 128 }, key, enc.encode(JSON.stringify(msgObj)));
  const out = new Uint8Array(12 + cipher.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipher), 12);
  return out;
}

/** فك تشفير رسالة واردة بمفتاح رمزي. يعيد كائن JSON أو null (كما في أندرويد). */
export async function decryptMessage(myCode, data) {
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length <= 12) return null;
    const iv = bytes.slice(0, 12);
    const key = await keyFor(myCode);
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv, tagLength: 128 }, key, bytes.slice(12));
    return JSON.parse(dec.decode(plain));
  } catch (e) {
    return null;
  }
}

/**
 * تقييد Opus بنحو 12 كيلوبت/ثانية أحادي القناة مع DTX/FEC —
 * نفس سطر fmtp الذي يضعه أندرويد في mungeSdp.
 */
export const VIDEO_MAX_BITRATE_BPS = 250000; // سقف فيديو ~250 كيلوبت/ث
export function mungeSdp(sdp) {
  // سقف عرض نطاق قسم الفيديو (b=AS بالكيلوبت/ث) حتى لا يتجاوز الطرف
  // الآخر ~250kbps مهما كانت كاميرته؛ يُستبدل أي سقف موجود.
  if (/^m=video /m.test(sdp)) {
    sdp = sdp.replace(/^b=AS:\d+\r?\n/gm, '');
    sdp = sdp.replace(/^(m=video [^\r\n]*)(\r\n|\n)/m,
      '$1$2b=AS:' + Math.round(VIDEO_MAX_BITRATE_BPS / 1000) + '$2');
  }
  const m = /a=rtpmap:(\d+) opus\/48000\/2/.exec(sdp);
  if (!m) return sdp;
  const pt = m[1];
  const fmtpLine = 'a=fmtp:' + pt
    + ' minptime=20;useinbandfec=1;usedtx=1;stereo=0;sprop-stereo=0'
    + ';maxaveragebitrate=12000;maxplaybackrate=16000';
  const existing = new RegExp('a=fmtp:' + pt + ' .*');
  if (existing.test(sdp)) return sdp.replace(existing, fmtpLine);
  return sdp.replace(m[0], m[0] + '\r\n' + fmtpLine);
}

export const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

// v1.58: TURN مجاني (Open Relay static auth) يُضاف فور حساب بياناته
// عند التحميل؛ المكالمات بعده تستفيد منه خلف NAT الصارم، وقبله أو عند
// فشله يبقى STUN كما كان. الوسائط DTLS-SRTP مشفرة طرفًا لطرف.
(async () => {
  try {
    const username = (Math.floor(Date.now() / 1000) + 86400) + ':familycall';
    const key = await crypto.subtle.importKey('raw',
      new TextEncoder().encode('openrelayprojectsecret'),
      { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key,
      new TextEncoder().encode(username));
    const credential = btoa(String.fromCharCode(...new Uint8Array(sig)));
    STUN_SERVERS.push(
      { urls: 'turn:staticauth.openrelay.metered.ca:80', username, credential },
      { urls: 'turn:staticauth.openrelay.metered.ca:443?transport=tcp', username, credential },
      { urls: 'turns:staticauth.openrelay.metered.ca:443?transport=tcp', username, credential });
  } catch (e) { /* STUN فقط كما قبل */ }
})();

// v1.58: Firestore قناة موازية لوسيط MQTT (نفس بروتوكول أندرويد):
// كل رسالة مشفرة تُكتب أيضًا في users/familycall_<hash>/inbox،
// والمستقبل يستطلع بريده ويمررها لنفس معالج MQTT ثم يحذفها.
export const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1/projects/w-tv-d5849'
  + '/databases/(default)/documents';
export const FIRESTORE_API_KEY = 'AIzaSyCX0guLAbz6xlbM8fdkyItYPGRqMAV4_mk';
export async function firestoreMirror(toCode, topic, payload, retained) {
  try {
    if (!payload || !payload.length || payload.length > 700 * 1024) return;
    const hash = await sha256Hex(normalizeCode(toCode));
    let bin = '';
    for (let i = 0; i < payload.length; i += 8192)
      bin += String.fromCharCode(...payload.subarray(i, i + 8192));
    await fetch(FIRESTORE_BASE + '/users/familycall_' + hash + '/inbox'
      + '?documentId=' + crypto.randomUUID() + '&key=' + FIRESTORE_API_KEY, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: {
        topic: { stringValue: topic },
        payload: { stringValue: btoa(bin) },
        retained: { booleanValue: !!retained },
        ts: { integerValue: String(Date.now()) },
      } }),
    });
  } catch (e) { /* MQTT هو الأساس؛ هذه نسخة احتياطية */ }
}
const firestoreSeenDocs = new Set();
export async function firestorePoll(myCodeValue, handler) {
  const hash = await sha256Hex(normalizeCode(myCodeValue));
  const res = await fetch(FIRESTORE_BASE + '/users/familycall_' + hash
    + '/inbox?pageSize=50&key=' + FIRESTORE_API_KEY);
  if (!res.ok) return false;
  const root = await res.json();
  const docs = (root.documents || []).sort((a, b) =>
    Number(a.fields?.ts?.integerValue || 0) - Number(b.fields?.ts?.integerValue || 0));
  for (const doc of docs) {
    // v49 تعدد الأجهزة: لا يُحذف المستند إلا بعد 90 ثانية حتى يأخذ
    // الجهاز الثاني بنفس الحساب نسخته؛ المعالجات تزيل التكرار.
    const fresh = Date.now()
      - Number(doc.fields?.ts?.integerValue || 0) < 90000;
    if (doc.name && firestoreSeenDocs.has(doc.name)) {
      if (!fresh) {
        firestoreSeenDocs.delete(doc.name);
        fetch('https://firestore.googleapis.com/v1/' + doc.name
          + '?key=' + FIRESTORE_API_KEY, { method: 'DELETE' }).catch(() => {});
      }
      continue;
    }
    if (doc.name) firestoreSeenDocs.add(doc.name);
    const f = doc.fields || {};
    const topic = f.topic?.stringValue || '';
    const payload = f.payload?.stringValue || '';
    if (topic && payload) {
      try {
        const bin = atob(payload);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await handler(topic, bytes, !!f.retained?.booleanValue);
      } catch (e) {}
    }
    if (doc.name && !fresh) {
      firestoreSeenDocs.delete(doc.name);
      fetch('https://firestore.googleapis.com/v1/' + doc.name
        + '?key=' + FIRESTORE_API_KEY, { method: 'DELETE' }).catch(() => {});
    }
  }
  if (firestoreSeenDocs.size > 2000) firestoreSeenDocs.clear();
  return true;
}

// ---- v49 «حساب قابل للنقل» (يطابق AccountTransfer.java في أندرويد v1.61) ----
// نسخة حساب مشفرة في Firestore تُفتح في أي جهاز برمز نقل (16 خانة)
// ورمز سري يختاره المستخدم. المستند users/transfer_<hash>/backup/account
// حيث hash = sha256("ittisalna-transfer-doc-v1:"+code)؛ التشفير
// AES-256-GCM بمفتاح PBKDF2-HMAC-SHA256(pin, salt=أول 16 بايت من
// sha256("ittisalna-transfer-salt-v1:"+code), 200000) وAAD = hash.
// الخادم لا يرى إلا النص المشفر. رمز النقل + الرمز السري = الحساب كاملًا.
export const TRANSFER_ITERATIONS = 200000;
const TRANSFER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function generateTransferCode() {
  const buf = new Uint8Array(16);
  globalThis.crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < 16; i++) out += TRANSFER_ALPHABET[buf[i] % 32];
  return out;
}
export function normalizeTransferCode(s) {
  const c = normalizeCode(s);
  if (c.length !== 16) return '';
  for (const ch of c) if (!TRANSFER_ALPHABET.includes(ch)) return '';
  return c;
}
export function formatTransferCode(code) {
  const c = normalizeTransferCode(code);
  return c ? [c.slice(0,4), c.slice(4,8), c.slice(8,12), c.slice(12)].join('-') : '';
}
export function transferQrContent(code) {
  return 'https://wail3010-ops.github.io/ittisalna/#transfer='
    + formatTransferCode(code);
}
export function parseTransferQr(raw) {
  const s = String(raw || '').trim();
  const i = s.indexOf('#transfer=');
  if (i >= 0) return normalizeTransferCode(s.slice(i + 10).split(/[&\s]/)[0]);
  if (s.toLowerCase().startsWith('ittisalna-transfer:'))
    return normalizeTransferCode(s.slice(19));
  return normalizeTransferCode(s);
}
export function validTransferPin(pin) {
  return typeof pin === 'string' && pin.length >= 8 && pin.length <= 64
    && /^[\x21-\x7e]+$/.test(pin);
}
async function transferDocHash(codeNorm) {
  return sha256Hex('ittisalna-transfer-doc-v1:' + codeNorm);
}
async function transferKey(pin, codeNorm, iterations) {
  const saltFull = new Uint8Array(await subtle.digest('SHA-256',
    enc.encode('ittisalna-transfer-salt-v1:' + codeNorm)));
  const material = await subtle.importKey('raw', enc.encode(pin),
    'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: saltFull.slice(0, 16),
      iterations, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false,
    ['encrypt', 'decrypt']);
}
const b64encode = bytes => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192)
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
};
const b64decode = s => {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};
function transferDocUrl(hash) {
  return FIRESTORE_BASE + '/users/transfer_' + hash
    + '/backup/account?key=' + FIRESTORE_API_KEY;
}
/** تشفير حمولة الحساب ورفعها. يعيد true عند النجاح. */
export async function transferSave(codeNorm, pin, payload) {
  const hash = await transferDocHash(codeNorm);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const key = await transferKey(pin, codeNorm, TRANSFER_ITERATIONS);
  const ct = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: 128,
      additionalData: enc.encode(hash) },
    key, enc.encode(JSON.stringify(payload))));
  const res = await fetch(transferDocUrl(hash), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: {
      v: { integerValue: '1' },
      iter: { integerValue: String(TRANSFER_ITERATIONS) },
      iv: { stringValue: b64encode(iv) },
      ct: { stringValue: b64encode(ct) },
      ts: { integerValue: String(Date.now()) },
    } }),
  });
  return res.ok;
}
/** جلب النسخة وفكها؛ يعيد الحمولة أو null (رمز/سرّ خاطئ أو لا نسخة). */
export async function transferFetch(codeNorm, pin) {
  const hash = await transferDocHash(codeNorm);
  const res = await fetch(transferDocUrl(hash));
  if (!res.ok) return null;
  const f = (await res.json()).fields || {};
  const iter = Number(f.iter?.integerValue || TRANSFER_ITERATIONS);
  const key = await transferKey(pin, codeNorm, iter);
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(f.iv?.stringValue || ''),
      tagLength: 128, additionalData: enc.encode(hash) },
    key, b64decode(f.ct?.stringValue || ''));
  return JSON.parse(dec.decode(plain));
}
export async function transferDelete(codeNorm) {
  const hash = await transferDocHash(codeNorm);
  const res = await fetch(transferDocUrl(hash), { method: 'DELETE' });
  return res.ok;
}

// ---- v50: نقل الدردشة أساسيًا + وسائط يختارها صاحب الحساب ----
// الدردشة (نص/بيانات وصفية) تُنسخ دائمًا، والوسائط المختارة فقط.
// تُجزّأ البايتات إلى مستندات backup/chat_<hash>_<i> و
// backup/media_<hash>_<i> (500KB نصًا صافيًا للمستند، فيبقى بعد
// base64 والتشفير دون حد Firestore ‏1MiB)، كل مستند مشفر AES-GCM
// بنفس مفتاح النقل وIV عشوائي وAAD = hash + ":" + اسم المستند.
// أسماء المستندات من هاش المحتوى: إعادة الحفظ لا ترفع ما لم يتغير.
// ترتيب الالتزام: الدردشة والوسائط أولًا، ومستند account أخيرًا
// يحمل الفهرس؛ فشل في المنتصف لا يفسد النسخة السابقة. بعد النجاح
// تُحذف المستندات القديمة غير المشار إليها (أفضل جهد).
export const TRANSFER_LIMIT_BYTES = 100 * 1024 * 1024;
export const TRANSFER_CHUNK_BYTES = 500 * 1024;
export const TRANSFER_CHAT_CAP_BYTES = 8 * 1024 * 1024;
export const transferChunkCount = size =>
  Math.max(1, Math.ceil(size / TRANSFER_CHUNK_BYTES));
async function sha256HexBytes(bytes) {
  const d = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function transferNamedDocUrl(hash, name) {
  return FIRESTORE_BASE + '/users/transfer_' + hash
    + '/backup/' + name + '?key=' + FIRESTORE_API_KEY;
}
async function transferEncryptDoc(hash, key, name, bytes) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ct = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: 128,
      additionalData: enc.encode(hash + ':' + name) }, key, bytes));
  return { fields: {
    v: { integerValue: '2' },
    iv: { stringValue: b64encode(iv) },
    ct: { stringValue: b64encode(ct) },
    ts: { integerValue: String(Date.now()) },
  } };
}
async function transferDecryptDoc(hash, key, name, fields) {
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(fields.iv?.stringValue || ''),
      tagLength: 128, additionalData: enc.encode(hash + ':' + name) },
    key, b64decode(fields.ct?.stringValue || ''));
  return new Uint8Array(plain);
}
async function transferDocExists(hash, name) {
  try {
    const res = await fetch(transferNamedDocUrl(hash, name));
    return res.ok;
  } catch (_) { return false; }
}
async function transferListDocNames(hash) {
  const names = [];
  let pageToken = '';
  for (let page = 0; page < 20; page++) {
    const url = FIRESTORE_BASE + '/users/transfer_' + hash
      + '/backup?pageSize=1000&key=' + FIRESTORE_API_KEY
      + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const res = await fetch(url);
    if (!res.ok) return names;
    const data = await res.json();
    for (const d of data.documents || [])
      names.push(String(d.name || '').split('/').pop());
    pageToken = data.nextPageToken || '';
    if (!pageToken) break;
  }
  return names;
}
async function transferDeleteNamed(hash, name) {
  try {
    const res = await fetch(transferNamedDocUrl(hash, name),
      { method: 'DELETE' });
    return res.ok;
  } catch (_) { return false; }
}
/** حذف كل مستندات النسخة (حساب + دردشة + وسائط). */
export async function transferDeleteAll(codeNorm) {
  const hash = await transferDocHash(codeNorm);
  const names = await transferListDocNames(hash);
  if (!names.length) return transferDelete(codeNorm);
  let ok = true;
  for (const name of names)
    if (!await transferDeleteNamed(hash, name)) ok = false;
  return ok;
}
/**
 * حفظ كامل: payload حساب v2، chatBytes بايتات JSON الدردشة،
 * mediaItems [{meta, bytes}] للوسائط المختارة فقط.
 * onProgress(doneDocs, totalDocs). يعيد {ok, chat} حيث chat فهرس
 * الدردشة/الوسائط كما حُفظ في مستند الحساب، أو {ok:false,error}.
 */
export async function transferSaveFull(codeNorm, pin, payload, chatBytes,
    mediaItems, onProgress, forceChunks = false) {
  const hash = await transferDocHash(codeNorm);
  const key = await transferKey(pin, codeNorm, TRANSFER_ITERATIONS);
  const chatSha = await sha256HexBytes(chatBytes);
  const chatPrefix = 'chat_' + chatSha.slice(0, 24);
  const chatChunks = transferChunkCount(chatBytes.length);
  const mediaMeta = [];
  const uploads = []; // {name, bytes}
  for (let i = 0; i < chatChunks; i++)
    uploads.push({ name: chatPrefix + '_' + i, bytes: chatBytes.subarray(
      i * TRANSFER_CHUNK_BYTES, (i + 1) * TRANSFER_CHUNK_BYTES) });
  let mediaBytes = 0;
  for (const item of mediaItems) {
    const sha = await sha256HexBytes(item.bytes);
    const prefix = 'media_' + sha.slice(0, 24);
    const chunks = transferChunkCount(item.bytes.length);
    mediaMeta.push({ ...item.meta, size: item.bytes.length, sha256: sha,
      docPrefix: prefix, chunks });
    mediaBytes += item.bytes.length;
    for (let i = 0; i < chunks; i++)
      uploads.push({ name: prefix + '_' + i, bytes: item.bytes.subarray(
        i * TRANSFER_CHUNK_BYTES, (i + 1) * TRANSFER_CHUNK_BYTES) });
  }
  const totalBytes = chatBytes.length + mediaBytes;
  if (totalBytes > TRANSFER_LIMIT_BYTES)
    return { ok: false, error: 'over-limit', totalBytes };
  // تخطي المستندات الموجودة بنفس المحتوى (هاش الاسم يضمنه)
  const keep = new Set(['account']);
  let done = 0;
  for (const up of uploads) {
    keep.add(up.name);
    if (forceChunks || !await transferDocExists(hash, up.name)) {
      const body = await transferEncryptDoc(hash, key, up.name, up.bytes);
      const res = await fetch(transferNamedDocUrl(hash, up.name), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body) });
      if (!res.ok) return { ok: false, error: 'upload', totalBytes };
    }
    done++;
    if (onProgress) onProgress(done, uploads.length + 1);
  }
  const chat = { docPrefix: chatPrefix, chunks: chatChunks,
    size: chatBytes.length, sha256: chatSha,
    msgCount: payload.chat?.msgCount || 0,
    truncated: !!payload.chat?.truncated,
    media: mediaMeta, totalBytes };
  const fullPayload = { ...payload, v: 2, chat };
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ct = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: 128,
      additionalData: enc.encode(hash) },
    key, enc.encode(JSON.stringify(fullPayload))));
  const res = await fetch(transferDocUrl(hash), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: {
      v: { integerValue: '2' },
      iter: { integerValue: String(TRANSFER_ITERATIONS) },
      iv: { stringValue: b64encode(iv) },
      ct: { stringValue: b64encode(ct) },
      ts: { integerValue: String(Date.now()) },
    } }) });
  if (!res.ok) return { ok: false, error: 'upload', totalBytes };
  if (onProgress) onProgress(uploads.length + 1, uploads.length + 1);
  // تنظيف مستندات الجيل السابق غير المشار إليها (أفضل جهد)
  try {
    for (const name of await transferListDocNames(hash))
      if (!keep.has(name)) await transferDeleteNamed(hash, name);
  } catch (_) {}
  return { ok: true, chat, totalBytes };
}
/**
 * جلب كامل: يعيد {payload, chatBytes|null, media:[{meta,bytes}]}
 * أو يرمي عند رمز سري خاطئ/تلف. نسخ v1 (بلا دردشة) تعيد
 * chatBytes=null وmedia=[].
 */
export async function transferFetchFull(codeNorm, pin, onProgress) {
  const payload = await transferFetch(codeNorm, pin);
  if (!payload || !payload.chat || !payload.chat.docPrefix)
    return { payload, chatBytes: null, media: [] };
  const hash = await transferDocHash(codeNorm);
  const key = await transferKey(pin, codeNorm, TRANSFER_ITERATIONS);
  const meta = payload.chat;
  const mediaMeta = Array.isArray(meta.media) ? meta.media : [];
  const totalDocs = (meta.chunks || 0)
    + mediaMeta.reduce((a, m) => a + (m.chunks || 0), 0);
  let done = 0;
  const fetchChunks = async (prefix, chunks, size, sha) => {
    const out = new Uint8Array(size);
    for (let i = 0; i < chunks; i++) {
      const name = prefix + '_' + i;
      const res = await fetch(transferNamedDocUrl(hash, name));
      if (!res.ok) throw new Error('missing-doc');
      const plain = await transferDecryptDoc(hash, key, name,
        (await res.json()).fields || {});
      out.set(plain.subarray(0, Math.min(plain.length,
        size - i * TRANSFER_CHUNK_BYTES)), i * TRANSFER_CHUNK_BYTES);
      done++;
      if (onProgress) onProgress(done, totalDocs);
    }
    if (sha && await sha256HexBytes(out) !== sha)
      throw new Error('hash-mismatch');
    return out;
  };
  const chatBytes = await fetchChunks(meta.docPrefix, meta.chunks,
    meta.size, meta.sha256);
  const media = [];
  for (const m of mediaMeta)
    media.push({ meta: m, bytes: await fetchChunks(m.docPrefix,
      m.chunks, m.size, m.sha256) });
  return { payload, chatBytes, media };
}

// نفس الوسيط المجاني الذي يستخدمه أندرويد عبر TLS على 8883،
// لكن عبر WebSocket آمن (wss) كما يلزم للمتصفح: المنفذ 8084 والمسار /mqtt.
export const BROKER_WSS_URL = 'wss://broker.emqx.io:8084/mqtt';

// ---- مواضيع v1.6+ (دردشة) وv1.10+ (حضور) — مطابقة CallManager.java ----
export async function byeTopicFor(recipientCode, senderCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/' + (await sha256Hex(normalizeCode(senderCode))) + '/bye';
}
export async function byeTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode))) + '/+/bye';
}
// رفض محفوظ لكل مكالمة (نفس بروتوكول أندرويد v1.29): الرفض اليدوي
// reason:'declined' («🚫 تم الرفض» عند المتصل)، والمشغول/المحظور/
// «جهاتي فقط» reason:'busy'. يُنشر retained على موضوع خاص بالمكالمة
// عند المتصل إضافةً لبريد reject وموضوع bye القديمين (توافق خلفي)،
// فلا يضيع إن انقطع اتصال المتصل لحظة الرفض ثم عاد. callId مقيد
// بمحارف آمنة للموضوع (UUID أندرويد ورقم الويب base36 كلاهما داخلها)
// حتى لا يكسر رمزٌ غريب بنية الموضوع أو يحقن مستويات إضافية.
export const REJECT_MAX_AGE_MS = 60000; // رفض أقدم من دقيقة يُتجاهل
export const REJECT_SKEW_MS = 120000; // تسامح ساعة مُرسِل متقدمة (كأندرويد)
export const isValidCallId = id => /^[A-Za-z0-9_-]{1,64}$/.test(String(id || ''));
export async function rejectTopicFor(callerCode, callId) {
  if (!isValidCallId(callId)) return null;
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(callerCode)))
    + '/call/' + callId + '/reject';
}
export async function rejectTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode))) + '/call/+/reject';
}
export function parseRejectTopic(topic) {
  const m = /^familycall\/v1\/([0-9a-f]{64})\/call\/([A-Za-z0-9_-]{1,64})\/reject$/
    .exec(String(topic || ''));
  return m ? { callerHash:m[1], callId:m[2] } : null;
}
/** حمولة الرفض كما في أندرويد v1.29؛ كل نسخ/تكرار الرفض نفسه بنفس ts. */
export function rejectMessage({ callId, from, fromName, reason, ts }) {
  return { type:'reject', callId:String(callId || ''),
    from:normalizeCode(from), fromName:fromName || '',
    reason:reason === 'busy' ? 'busy' : 'declined', ts:ts || 0 };
}
/** موضوع العرض المحفوظ لكل مكالمة عند المستقبِل (بلا /reject)؛
 * الويب لا ينشره/يشترك فيه، لكنه يمسحه عند الرفض حتى لا يُعاد عرض
 * أندرويد محفوظ بعد رفضه. */
export async function callTopicFor(recipientCode, callId) {
  if (!isValidCallId(callId)) return null;
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/call/' + callId;
}
/**
 * قرار استلام رفض عند المتصل (مرآة RejectProtocol.decide في أندرويد،
 * لكل النسخ: بريد/bye/الموضوع المحفوظ): 'apply' فقط إن كان حديثًا
 * (عمره بين ‎-120 و60 ثانية) ولمكالمتنا الجارية نفسها ولم ينتهِ
 * بعد؛ 'drop-waiting' إن كان لمكالمة الانتظار؛ وغيره يُتجاهل —
 * لكن يُؤكَّد (bye_ack) وتُمْسح نسخه المحفوظة في كل حال حتى يتوقف
 * الرافض عن التكرار ولا يُعاد عند كل إعادة اتصال.
 */
export function rejectReceiptDecision(msg, { topicCallId = '', callId = '',
    waitingCallId = '', active = false, ended = false, now = Date.now() } = {}) {
  if (!msg || msg.type !== 'reject' || !msg.callId) return 'invalid';
  if (topicCallId && topicCallId !== msg.callId) return 'wrong-call';
  const ts = Number(msg.ts) || 0, age = now - ts;
  if (!ts || age < -REJECT_SKEW_MS || age > REJECT_MAX_AGE_MS) return 'stale';
  if (ended) return 'ended';
  if (waitingCallId && msg.callId === waitingCallId) return 'drop-waiting';
  if (msg.callId !== callId) return 'wrong-call';
  if (!active) return 'inactive';
  return 'apply';
}
export async function chatTopicFor(recipientCode, senderCode, key) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/' + (await sha256Hex(normalizeCode(senderCode))) + '/chat/' + key;
}
export async function chatTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode))) + '/+/chat/+';
}
export async function readTopicFor(recipientCode, senderCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/' + (await sha256Hex(normalizeCode(senderCode))) + '/read';
}
export async function readTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode))) + '/+/read';
}
export async function presenceTopicFor(code) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(code))) + '/presence';
}
export const CHUNK_BYTES = 32768; // ChatManager.CHUNK_BYTES

// بطاقة جهة اتصال (اقتراح صديق) — نفس مواصفة أندرويد:
// رسالة دردشة retained على موضوع chat/<id>، وتأكيد/قراءة كالنص.
export function contactCardMessage({ id, cardName, cardCode, ts, from, fromName }) {
  return { type:'contact', id, cardName: String(cardName || ''),
    cardCode: normalizeCode(cardCode), ts, from: normalizeCode(from),
    fromName: fromName || '', callId:'' };
}
export function isContactCard(msg) {
  return !!msg && msg.type === 'contact' && !!(msg.id || msg.msgId)
    && normalizeCode(msg.cardCode).length >= 8;
}

// إضافة صديق بالباركود/الرابط — صيغة مشتركة مع أندرويد:
// https://wail3010-ops.github.io/ittisalna/#add=<CODE>&name=<urlencoded name>
export const ADD_LINK_BASE = 'https://wail3010-ops.github.io/ittisalna/';
export function buildAddLink(code, name) {
  return ADD_LINK_BASE + '#add=' + normalizeCode(code)
    + '&name=' + encodeURIComponent(String(name || '').trim());
}
/** يحلّل رابط/هاش إضافة. يعيد {code,name} أو null إن لم يكن رابط إضافة صالحًا. */
export function parseAddLink(input) {
  const s = String(input ?? '');
  const hashAt = s.indexOf('#');
  const frag = hashAt >= 0 ? s.slice(hashAt + 1) : s;
  if (!/(^|&)add=/.test(frag)) return null;
  let params;
  try { params = new URLSearchParams(frag); } catch (_) { return null; }
  const code = normalizeCode(params.get('add') || '');
  if (code.length < 8 || code.length > 16) return null;
  const name = String(params.get('name') || '').trim().slice(0, 60);
  return { code, name };
}
/** نتيجة مسح باركود داخل التطبيق: رابط الإضافة المشترك، أو رمز دعوة عادي
 * وحده (كما يقبل ماسح أندرويد). يعيد {code,name} أو null لغير «اتصالنا». */
export function parseScannedQr(input) {
  const link = parseAddLink(input);
  if (link) return link;
  const s = String(input ?? '').trim().toUpperCase();
  // رمز عادي فقط: أبجدية الرموز (بلا I/O/0/1) وشرطات/مسافات اختيارية،
  // حتى لا يُقبل أي نص/رابط آخر بالصدفة بعد نزع محارفه.
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789][ABCDEFGHJKLMNPQRSTUVWXYZ23456789 -]*$/.test(s)) return null;
  const code = normalizeCode(s);
  if (code.length < 8 || code.length > 16) return null;
  return { code, name: '' };
}

// ---------- صفحة توجيه ذكية لروابط الدعوة ----------
// رابط دعوة صديق/مجموعة يُفتح على أندرويد: بطاقة عربية أولًا تخيّر بين
// فتح تطبيق أندرويد المثبّت (رابط عميق ittisalna:// مع بديل intent)،
// أو تحميل التطبيق، أو المتابعة في المتصفح. آيفون/كمبيوتر: تدفق الويب
// مباشرة (APK لا يدعمهما).
export const ANDROID_APK_URL =
  'https://github.com/wail3010-ops/ittisalna/releases/latest/download/FamilyCall.apk';
export const ANDROID_PACKAGE = 'app.familycall';
export function isAndroidUA(ua) {
  return /Android/i.test(String(ua ?? ''));
}
/** دعوة من هاش الرابط: {kind:'add'|'family',code,name} أو null. */
export function parseInviteHash(input) {
  const add = parseAddLink(input);
  if (add) return { kind:'add', code:add.code, name:add.name };
  const fam = parseFamilyLink(input);
  if (fam) return { kind:'family', code:fam.code, name:fam.name };
  return null;
}
/** 'android-card' لأندرويد مع دعوة صالحة، 'web' لغيره، null بلا دعوة. */
export function inviteLandingKind(input, ua) {
  if (!parseInviteHash(input)) return null;
  return isAndroidUA(ua) ? 'android-card' : 'web';
}
function inviteQuery(invite) {
  return 'code=' + encodeURIComponent(normalizeCode(invite.code))
    + '&name=' + encodeURIComponent(String(invite.name || '').trim());
}
/** رابط عميق يفتح تطبيق أندرويد: ittisalna://add|family?code=..&name=.. */
export function buildAppDeepLink(invite) {
  if (!invite || (invite.kind !== 'add' && invite.kind !== 'family')) return '';
  return 'ittisalna://' + invite.kind + '?' + inviteQuery(invite);
}
/** رابط intent لأندرويد/كروم: يفتح التطبيق إن ثُبّت، وإلا يحوّل
 *  لتحميل APK الثابت (browser_fallback_url). */
export function buildAndroidIntentUrl(invite) {
  if (!invite || (invite.kind !== 'add' && invite.kind !== 'family')) return '';
  return 'intent://' + invite.kind + '?' + inviteQuery(invite)
    + '#Intent;scheme=ittisalna;package=' + ANDROID_PACKAGE
    + ';S.browser_fallback_url=' + encodeURIComponent(ANDROID_APK_URL) + ';end';
}
export const INVITE_LANDING_TEXT = {
  openApp: '📱 فتح في تطبيق اتصالنا',
  download: '⬇️ تحميل التطبيق للأندرويد',
  web: '🌐 المتابعة في المتصفح',
};

// قناة التحكم DataChannel — نفس صيغة أندرويد النصية حرفيًا:
// "ping <callId>" نبضة، و"bye <callId>" إنهاء داخل قناة الوسائط.
export const dcPingMessage = callId => 'ping ' + callId;
export const dcByeMessage = callId => 'bye ' + callId;
export function parseDcMessage(data) {
  const text = String(data ?? '').trim();
  let m = /^(ping|bye)\s+(\S+)$/.exec(text);
  if (m) return { type: m[1], callId: m[2] };
  try { const j = JSON.parse(text); // صيغة ويب قديمة (JSON) للتوافق
    if (j && (j.type === 'bye' || j.type === 'ping')) return { type: j.type, callId: j.callId || '' };
  } catch (_) {}
  return null;
}
// مرشح ICE من رسالة إشارة: يعيد null لمرشح نهاية التجميع الفارغ
// (سفاري يرفض addIceCandidate بمرشح فارغ) أو لرسالة ناقصة.
export function iceCandidateFromMsg(msg) {
  if (!msg || !msg.candidate) return null;
  return { sdpMid: msg.mid ?? null,
    sdpMLineIndex: typeof msg.mline === 'number' ? msg.mline : null,
    candidate: msg.candidate };
}

// انتظار مكالمة (call waiting) — البروتوكول نفسه دون أي رسالة جديدة:
// عرض وارد أثناء مكالمة/اتصال لا يُرفض «مشغول» بل ينتظر (والمتصل يبقى
// في حالة الاتصال/الرنين عنده)، والرفض/الإنهاء برسائل reject/bye نفسها
// كما في أندرويد. مكالمة انتظار واحدة فقط؛ ما زاد يأخذ reject busy.
export const WAITING_TIMEOUT_MS = 45000; // مثل مهلة الرنين العادية
export function callWaitingAction(state, hasWaiting, samePeer) {
  if (state === 'idle') return 'ring';
  if (!hasWaiting && !samePeer
      && (state === 'inCall' || state === 'connecting' || state === 'calling'))
    return 'wait';
  return 'busy'; // رنين وارد لم يُردّ بعد، أو انتظار ممتلئ، أو نفس الطرف الحالي
}

// تأكيد الرنين (ringing ack): عند وصول عرض وظهور واجهة الرنين — أو شريط
// انتظار المكالمة — يرسل المستقبِل {type:'ringing',callId,from,ts} مشفرًا
// إلى بريد المتصل، فيعرف أن هاتف الطرف الآخر يرنّ فعلًا لا أن الطلب ضاع.
// إضافة آمنة للخلف: أندرويد القديم يوجّه حسب type ولا فرع لهذا النوع
// فيتجاهله تمامًا (لا رفض ولا إنهاء ولا سجل).
export const RINGING_ACK_TIMEOUT_MS = 8000;
export function ringingMessage({ callId, from, fromName, ts }) {
  return { type:'ringing', callId: String(callId || ''),
    from: normalizeCode(from), fromName: fromName || '', ts: ts || 0 };
}
/** نص حالة المكالمة الصادرة: قبل التأكيد/بعده/عند تأخره. */
export function outgoingCallLabel(peerName, ringingAck, waitedMs) {
  if (ringingAck) return 'يرن الآن عند الطرف الآخر 🔔';
  if (waitedMs >= RINGING_ACK_TIMEOUT_MS)
    return 'لم يصل الاتصال بعد — قد يكون التطبيق مغلقًا أو غير متصل بالإنترنت';
  return 'جاري الاتصال بـ ' + (peerName || 'الطرف الآخر') + '…';
}

// حالة إرسال رسائل الدردشة: الرسالة المنشورة retained عند الوسيط «أُرسلت»
// وتنتظر تأكيد الاستلام (chat_ack) حتى لو كان الطرف مغلقًا — لا تُعاد
// كتابتها عند كل إعادة اتصال. إعادة النشر فقط لما لم يُنشر فعلًا
// (pending بانتظار الاتصال، أو failed فشل نشرها وهي متصلة)، وبنفس
// msgId والموضوع المحفوظ نفسه فلا تتكرر عند المستقبِل (يُزال تكرارها بـid).
export function chatStatusAfterPublish(ok, isConnected) {
  return ok ? 'sent' : (isConnected ? 'failed' : 'pending');
}
export function shouldRepublishChat(m) {
  return !!m && !!m.mine && (m.status === 'pending' || m.status === 'failed');
}
export function chatStatusLabel(m) {
  if (!m || !m.mine) return '';
  switch (m.status) {
    case 'read': return '✓✓ قُرئت';
    case 'delivered': return '✓✓ تم الاستلام';
    case 'sent': return '✓ أُرسلت — بانتظار الاستلام';
    case 'failed': return '⚠️ تعذّر الإرسال';
    case 'cancelled': return '🚫 أُلغي الإرسال';
    default: return '⏳ جارٍ الإرسال…';
  }
}


// رفض المكالمة عند المتصل: «تم الرفض» صريحة ومميزة عن «مشغول»
// في واجهة المتصل وفي سجل المكالمات (kind مختلف لكلٍّ منهما).
export function rejectOutcome(reason) {
  return reason === 'busy'
    ? { kind:'busy', label:'الطرف الآخر مشغول بمكالمة' }
    : { kind:'declined', label:'🚫 تم الرفض' };
}

// مكالمات فيديو قليلة البيانات: تبدأ المكالمة صوتًا، وتفعيل الكاميرا
// أثناءها إعادة تفاوض (renegotiation) على نفس RTCPeerConnection:
//   المفعِّل  -> {type:'video_offer', callId, sdp}   (بريد مشفر)
//   الطرف     -> {type:'video_answer', callId, sdp}  (رد تلقائي: يعرض
//                الفيديو الوارد فورًا، وكاميرته لا تعمل إلا إن وافق؛
//                إن وافق لاحقًا أرسل video_offer خاصًا به بنفس الطريقة)
//   إيقاف الكاميرا -> {type:'video_off', callId} (النسخ القديمة تتجاهله)
// مرشحات ICE الجديدة تستمر برسائل {type:'ice',callId,...} نفسها.
// السقف: 320x240 بمعدل 15-20 إطارًا و~250kbps (قيود getUserMedia
// + معلمات المُرسِل RTCRtpSender + b=AS:250 في SDP المُرسل).
export const VIDEO_WIDTH = 320;
export const VIDEO_HEIGHT = 240;
export const VIDEO_FPS_IDEAL = 15;
export const VIDEO_FPS_MAX = 20;
/** قيود كاميرا قليلة البيانات (facingMode: 'user' أمامية/'environment' خلفية). */
export function videoConstraints(facingMode) {
  return { audio:false, video:{
    width:{ ideal:VIDEO_WIDTH, max:VIDEO_WIDTH },
    height:{ ideal:VIDEO_HEIGHT, max:VIDEO_HEIGHT },
    frameRate:{ ideal:VIDEO_FPS_IDEAL, max:VIDEO_FPS_MAX },
    facingMode:{ ideal: facingMode || 'user' } } };
}
/** تقدير بيانات الفيديو بالميجابايت/ساعة عند السقف (إرسالًا، دون الصوت). */
export function videoDataEstimateMBPerHour() {
  return Math.round(VIDEO_MAX_BITRATE_BPS / 8 * 3600 / 1e6); // ~113
}
export const VIDEO_DATA_TEXT = 'فيديو قليل البيانات: حتى ~250kbps'
  + ' (نحو ' + videoDataEstimateMBPerHour() + 'MB/ساعة إرسالًا)';
export function videoSignalMessage(type, { callId, sdp, from, fromName, ts }) {
  const m = { type, callId: String(callId || ''),
    from: normalizeCode(from), fromName: fromName || '', ts: ts || 0 };
  if (sdp != null) m.sdp = String(sdp);
  return m;
}
export function isVideoSignal(msg) {
  if (!msg || !msg.callId) return false;
  if (msg.type === 'video_off') return true;
  return (msg.type === 'video_offer' || msg.type === 'video_answer')
    && typeof msg.sdp === 'string' && msg.sdp.includes('m=video');
}

// إشعارات آيفون عند إغلاق التطبيق عبر ntfy (خدمة دفع مجانية):
// صفحة الويب لا تستطيع إيقاظ آيفون مقفل (لا CallKit/VoIP push)، لكن
// تطبيق ntfy الرسمي يستقبل إشعارات Apple فينبّه المستخدم ليفتح
// «اتصالنا» ويرد. لكل مستخدم موضوع سري عشوائي ittisalna-<32 hex>
// يُشارك مع جهاته فقط داخل رسالة الحضور المشفرة retained (حقل
// ntfyTopic إضافي تتجاهله النسخ القديمة)، فمن يعرف رمز الدعوة وحده
// يقرأه. الموضوع بمثابة كلمة سر: من يعرفه يستطيع الإرسال إليه، لذا
// جسم الإشعار عام تمامًا (لا اسم مرسل ولا محتوى رسالة).
export const NTFY_BASE = 'https://ntfy.sh';
// نفس خوادم أندرويد 1.60 المرآة: النشر عليها كلها حتى لا يُسكت
// سقوط/حجب خادم واحد تنبيه الإيقاظ (المستقبِل يشترك على خادمه).
export const NTFY_BASES = ['https://ntfy.sh','https://ntfy.envs.net','https://ntfy.adminforge.de'];
export function generateNtfyTopic(bytes) {
  const buf = bytes ? new Uint8Array(bytes) : new Uint8Array(16);
  if (!bytes) globalThis.crypto.getRandomValues(buf);
  return 'ittisalna-'
    + [...buf.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function isValidNtfyTopic(topic) {
  return typeof topic === 'string' && /^ittisalna-[0-9a-f]{32}$/.test(topic);
}
export function ntfyTopicUrl(topic) {
  return isValidNtfyTopic(topic) ? NTFY_BASE + '/' + topic : null;
}
const NTFY_KINDS = {
  call:    { body:'📞 مكالمة واردة في اتصالنا — افتح التطبيق للرد',
             priority:'5', tags:'phone' },          // 5 = عاجل، يتجاوز بعض أوضاع التركيز إن سمح iOS
  message: { body:'💬 رسالة جديدة في اتصالنا',
             priority:'4', tags:'speech_balloon' }, // 4 = عالٍ
  add:     { body:'👤 طلب إضافة جديد في اتصالنا',
             priority:'4', tags:'bust_in_silhouette' },
  game:    { body:'🎮 دعوة لعبة في اتصالنا — افتح التطبيق للعب',
             priority:'4', tags:'video_game' },
  test:    { body:'🔔 إشعار تجريبي من اتصالنا — الإشعارات تعمل',
             priority:'4', tags:'bell' },
};
/** طلب POST جاهز لـfetch إلى موضوع الطرف، أو null لموضوع/نوع غير صالح. */
export function ntfyRequest(topic, kind) {
  const url = ntfyTopicUrl(topic), k = NTFY_KINDS[kind];
  if (!url || !k) return null;
  return { url, init:{ method:'POST',
    headers:{ 'Title':'Ittisalna', 'Priority':k.priority, 'Tags':k.tags,
      'Click':ADD_LINK_BASE },
    body:k.body } };
}
/** طلبات النشر على الخوادم المرآة كلها (أندرويد 1.60)، أو [] لغير الصالح. */
export function ntfyRequests(topic, kind) {
  const k = NTFY_KINDS[kind];
  if (!isValidNtfyTopic(topic) || !k) return [];
  return NTFY_BASES.map(base => ({ url: base + '/' + topic, init:{ method:'POST',
    headers:{ 'Title':'Ittisalna', 'Priority':k.priority, 'Tags':k.tags,
      'Click':ADD_LINK_BASE },
    body:k.body } }));
}
/** ندفع عبر ntfy فقط إن عرفنا موضوع الطرف ولم يكن في واجهة التطبيق الآن. */
export function shouldNtfyPush(topic, foregroundOnline) {
  return isValidNtfyTopic(topic) && !foregroundOnline;
}
/**
 * رسالة حضور مع موضوع ntfy واشتراك Web Push (إن صالحين). الحقول
 * الإضافية آمنة للخلف: أندرويد والويب القديم يقرآن online/hidden/ts
 * فقط ويتجاهلان الباقي. pushSub=null صراحةً تعني «ألغيت اشتراكي»
 * فتمسح ما عند الجهات، وغياب الحقل (نسخة قديمة) لا يمسح شيئًا.
 */
export function presenceMessage({ online, hidden, ts, ntfyTopic, pushSub }) {
  const m = { type:'presence', online:!!online, hidden:!!hidden, ts:ts || 0 };
  if (isValidNtfyTopic(ntfyTopic)) m.ntfyTopic = ntfyTopic;
  if (pushSub === null) m.pushSub = null;
  else {
    const clean = normalizePushSub(pushSub);
    if (clean) m.pushSub = clean;
  }
  return m;
}

// إشعارات الويب Web Push داخل «اتصالنا» نفسه (iOS 16.4+ والتطبيق
// مثبّت على الشاشة الرئيسية): بلا تطبيق إضافي وبلا خادم. المتصفح
// ينشئ اشتراك دفع (endpoint + مفاتيح p256dh/auth) يُشارك مع الجهات
// فقط داخل رسالة الحضور المشفرة retained (حقل pushSub إضافي تتجاهله
// النسخ القديمة، ويبقى في وصية الحضور ونحن مغلقون). عند الاتصال أو
// الإرسال لطرف ليس في الواجهة، يبني جهاز المُرسِل نفسه طلب الدفع:
// حمولة مشفرة RFC 8291 (aes128gcm) وتوقيع VAPID ‏(RFC 8292، ES256)
// ثم POST مباشرة إلى endpoint خدمة الدفع (Apple غالبًا).
//
// ⚠️ خطر موثّق: مفتاح VAPID الخاص مضمّن أدناه في كود المُرسِل العام
// (لا خادم يوقّع عنا)، فأي شخص يستطيع استخراجه من JS المنشور. من
// يستخرجه لا يستطيع قراءة الحمولات (مشفرة لمفتاح اشتراك المستقبِل)
// ولا معرفة endpoints الجهات (داخل حضور مشفر برمز الدعوة)، لكنه إن
// حصل على endpoint+مفاتيح اشتراك شخص ما أمكنه إرسال إشعارات مزعجة
// باسمنا حتى يُبدَّل زوج المفاتيح وتُعاد الاشتراكات. هذا ثمن صفر
// الخادم/التكلفة؛ ntfy يبقى احتياطيًا إن حجب CORS الإرسال المباشر.
export const WEB_PUSH_VAPID_PUBLIC_KEY =
  'BMIHAUDBrVDmG72wyFV1MJi6KGOb5DfnFbL1ULDH53WcDKy7fo-jlkA-HTu-jd9vkBmeCgvlTCRwHjt5CH6v5bs';
const WEB_PUSH_VAPID_PRIVATE_KEY = 'OLWlzN8keldw-j_JKMZDSTuDgfz4ErvMEbrvsdpAbDQ'; // يُستبدل وقت البناء من vapid.json (لا يُرفع الملف نفسه)
export const WEB_PUSH_SUBJECT = 'https://wail3010-ops.github.io/ittisalna/';

export function base64UrlEncode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 8192)
    s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function base64UrlDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(str)) return null;
  try {
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/')
      .padEnd(Math.ceil(str.length / 4) * 4, '=');
    return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  } catch (_) { return null; }
}
/** اشتراك دفع صالح الشكل؟ endpoint https ومفتاح P-256 غير مضغوط وسر auth ‏16 بايت. */
export function isValidPushSub(sub) {
  if (!sub || typeof sub !== 'object' || !sub.keys) return false;
  if (typeof sub.endpoint !== 'string' || sub.endpoint.length > 2048) return false;
  let url;
  try { url = new URL(sub.endpoint); } catch (_) { return false; }
  if (url.protocol !== 'https:') return false;
  const p256dh = base64UrlDecode(sub.keys.p256dh);
  const auth = base64UrlDecode(sub.keys.auth);
  return !!p256dh && p256dh.length === 65 && p256dh[0] === 4
    && !!auth && auth.length === 16;
}
/** نسخة نظيفة قابلة للحفظ/المشاركة من اشتراك المتصفح، أو null. */
export function normalizePushSub(sub) {
  if (!isValidPushSub(sub)) return null;
  return { endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
}
const WEB_PUSH_KINDS = {
  call:    { body:'📞 مكالمة واردة في اتصالنا — افتح التطبيق للرد', ttl:45 },
  message: { body:'💬 رسالة جديدة في اتصالنا', ttl:3600 },
  add:     { body:'👤 طلب إضافة جديد في اتصالنا', ttl:3600 },
  game:    { body:'🎮 دعوة لعبة في اتصالنا — افتح التطبيق للعب', ttl:3600 },
  test:    { body:'🔔 إشعار ويب تجريبي من اتصالنا — الإشعارات تعمل', ttl:60 },
};
/** حمولة إشعار عامة تمامًا (لا اسم مرسل ولا محتوى) يقرأها Service Worker. */
export function webPushPayload(kind) {
  const k = WEB_PUSH_KINDS[kind];
  return k ? { kind, title:'اتصالنا', body:k.body } : null;
}
export function webPushTtl(kind) {
  const k = WEB_PUSH_KINDS[kind];
  return k ? k.ttl : null;
}
/** ندفع Web Push فقط إن عرفنا اشتراك الطرف ولم يكن في واجهة التطبيق الآن. */
export function shouldWebPush(sub, foregroundOnline) {
  return isValidPushSub(sub) && !foregroundOnline;
}

const concatBytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
};
async function hmacSha256(keyBytes, dataBytes) {
  const key = await subtle.importKey('raw', keyBytes,
    { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', key, dataBytes));
}
async function importEcPrivateKey(dB64, publicBytes) {
  return subtle.importKey('jwk', {
    kty:'EC', crv:'P-256', d:dB64,
    x:base64UrlEncode(publicBytes.slice(1, 33)),
    y:base64UrlEncode(publicBytes.slice(33, 65)),
  }, { name:'ECDH', namedCurve:'P-256' }, false, ['deriveBits']);
}
/**
 * تشفير حمولة دفع RFC 8291 ‏(aes128gcm، سجل واحد):
 * salt(16) || rs=4096(4) || idlen=65(1) || مفتاح المُرسِل المؤقت(65)
 * || AES-128-GCM(النص || 0x02). opts للاختبار فقط: salt و
 * senderPrivateKey/senderPublicKey (base64url) لتثبيت متجه RFC.
 */
export async function encryptWebPushPayload(sub, plaintext, opts = {}) {
  const clean = normalizePushSub(sub);
  if (!clean) return null;
  const uaPublic = base64UrlDecode(clean.keys.p256dh);
  const authSecret = base64UrlDecode(clean.keys.auth);
  const plain = typeof plaintext === 'string' ? enc.encode(plaintext)
    : new Uint8Array(plaintext);
  if (plain.length > 3993) return null; // حد RFC 8291 لسجل واحد ضمن 4096
  let senderPrivate, senderPublic;
  if (opts.senderPrivateKey && opts.senderPublicKey) {
    senderPublic = base64UrlDecode(opts.senderPublicKey);
    senderPrivate = await importEcPrivateKey(opts.senderPrivateKey, senderPublic);
  } else {
    const pair = await subtle.generateKey(
      { name:'ECDH', namedCurve:'P-256' }, true, ['deriveBits']);
    senderPrivate = pair.privateKey;
    senderPublic = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  }
  const uaKey = await subtle.importKey('raw', uaPublic,
    { name:'ECDH', namedCurve:'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await subtle.deriveBits(
    { name:'ECDH', public:uaKey }, senderPrivate, 256));
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const ikm = await hmacSha256(prkKey, concatBytes(
    enc.encode('WebPush: info'), new Uint8Array([0]), uaPublic, senderPublic,
    new Uint8Array([1])));
  const salt = opts.salt ? new Uint8Array(opts.salt) : (() => {
    const s = new Uint8Array(16); globalThis.crypto.getRandomValues(s); return s; })();
  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, concatBytes(
    enc.encode('Content-Encoding: aes128gcm'), new Uint8Array([0, 1])))).slice(0, 16);
  const nonce = (await hmacSha256(prk, concatBytes(
    enc.encode('Content-Encoding: nonce'), new Uint8Array([0, 1])))).slice(0, 12);
  const aesKey = await subtle.importKey('raw', cek, { name:'AES-GCM' }, false, ['encrypt']);
  const cipher = new Uint8Array(await subtle.encrypt(
    { name:'AES-GCM', iv:nonce, tagLength:128 }, aesKey,
    concatBytes(plain, new Uint8Array([2])))); // فاصل حشو أخير 0x02
  const header = new Uint8Array(21 + senderPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = senderPublic.length;
  header.set(senderPublic, 21);
  return concatBytes(header, cipher);
}
/** ترويسة Authorization ‏VAPID ‏(RFC 8292): JWT ‏ES256 بـaud أصل الـendpoint. */
export async function vapidAuthorization(endpoint, opts = {}) {
  let aud;
  try { aud = new URL(endpoint).origin; } catch (_) { return null; }
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const header = base64UrlEncode(enc.encode(JSON.stringify({ typ:'JWT', alg:'ES256' })));
  const claims = base64UrlEncode(enc.encode(JSON.stringify({
    aud, exp: nowSec + 12 * 3600, sub: opts.subject || WEB_PUSH_SUBJECT })));
  const signingInput = header + '.' + claims;
  const publicBytes = base64UrlDecode(WEB_PUSH_VAPID_PUBLIC_KEY);
  const privateKey = await subtle.importKey('jwk', {
    kty:'EC', crv:'P-256', d: opts.privateKey || WEB_PUSH_VAPID_PRIVATE_KEY,
    x:base64UrlEncode(publicBytes.slice(1, 33)),
    y:base64UrlEncode(publicBytes.slice(33, 65)),
  }, { name:'ECDSA', namedCurve:'P-256' }, false, ['sign']);
  const signature = new Uint8Array(await subtle.sign(
    { name:'ECDSA', hash:'SHA-256' }, privateKey, enc.encode(signingInput)));
  return 'vapid t=' + signingInput + '.' + base64UrlEncode(signature)
    + ', k=' + WEB_PUSH_VAPID_PUBLIC_KEY;
}
/**
 * طلب POST جاهز لـfetch إلى endpoint الطرف، أو null.
 * ملحوظة: خدمة دفع Apple قد لا تسمح بـCORS من المتصفح فيفشل الإرسال
 * المباشر بصمت عند المُرسِل؛ عندها يبقى ntfy هو الاحتياطي العامل.
 */
export async function webPushRequest(sub, kind, opts = {}) {
  const clean = normalizePushSub(sub);
  const payload = webPushPayload(kind);
  if (!clean || !payload) return null;
  const body = await encryptWebPushPayload(clean, JSON.stringify(payload), opts);
  const authorization = await vapidAuthorization(clean.endpoint, opts);
  if (!body || !authorization) return null;
  return { url: clean.endpoint, init:{ method:'POST',
    headers:{ 'Authorization':authorization,
      'TTL':String(webPushTtl(kind)), 'Urgency':'high',
      'Content-Encoding':'aes128gcm',
      'Content-Type':'application/octet-stream' },
    body } };
}

// إرسال صورة/مقطع فيديو في الدردشة — بروتوكول مشترك مع أندرويد:
// رسالة وصف {type:'media', msgId, mediaId, kind:'photo'|'video'|'document',
// name (للمستند، منظّف), mime,
// size, chunks, chunkSize:49152, width, height, durationMs, caption,
// thumb:'<base64 jpeg ≤~20KB>', ts, from, fromName} تُنشر retained على
// موضوع الدردشة chat/<msgId> كالنص، وتأكيدها/قراءتها كالنص (chat_ack
// بعد اكتمال التجميع، وchat_read). البيانات نفسها أجزاء خام 48KB مشفرة
// AES-GCM لرمز المستقبِل (IV||ciphertext+tag كالرسائل) على مواضيع
// retained: familycall/v1/<sha256(المستقبِل)>/media/<mediaId>/<index>
// والاشتراك بنمط familycall/v1/<sha256(رمزي)>/media/+/+
// تُنشر الأجزاء قبل الوصف حتى يجدها المستقبِل جاهزة، وبعد تأكيد
// الاستلام يمسح المُرسِل الأجزاء المحفوظة. إن نقص جزء طلب المستقبِل
// {type:'media_req', mediaId, missing:[...]} فيعيد المُرسِل نشرها.
export const MEDIA_CHUNK_BYTES = 49152; // 48KB خام لكل جزء
export const MEDIA_PHOTO_MAX_BYTES = 1500000; // ~1.5MB بعد الضغط
export const MEDIA_PHOTO_MAX_DIM = 1600;
export const MEDIA_VIDEO_MAX_BYTES = 6000000; // 6MB
export const MEDIA_VIDEO_MAX_MS = 30000; // 30 ثانية
export const MEDIA_DOCUMENT_MAX_BYTES = 10000000; // مستند حتى 10MB
export const MEDIA_THUMB_MAX_B64 = 20480; // base64 jpeg ≤ ~20KB
export const isValidMediaId = id =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(id);
export async function mediaTopicFor(recipientCode, mediaId, index) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/media/' + mediaId + '/' + index;
}
export async function mediaTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode))) + '/media/+/+';
}
/** يحلّل موضوع جزء واردًا: يعيد {mediaId,index} أو null. */
export function parseMediaTopic(topic) {
  const m = /^familycall\/v1\/[0-9a-f]{64}\/media\/([A-Za-z0-9_-]{6,64})\/(\d+)$/
    .exec(String(topic || ''));
  return m ? { mediaId:m[1], index:Number(m[2]) } : null;
}
export const mediaChunkCount = size =>
  Math.max(1, Math.ceil((Number(size) || 0) / MEDIA_CHUNK_BYTES));
/** أرقام الأجزاء الناقصة من خريطة/مجموعة الأجزاء المستلمة. */
export function missingMediaChunks(parts, chunks) {
  const has = i => parts instanceof Set ? parts.has(i)
    : Array.isArray(parts) ? !!parts[i] : !!(parts && parts[i]);
  const out = [];
  for (let i = 0; i < chunks; i++) if (!has(i)) out.push(i);
  return out;
}
/** اسم ملف آمن للعرض/الحفظ: بلا مسارات ولا محارف تحكم، وبطول محدود. */
export function sanitizeFilename(name) {
  const base = String(name || '').split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim()
    .replace(/^\.+/, '').slice(0, 120);
  return base || 'مستند';
}
export function mediaMessage({ msgId, mediaId, kind, mime, size, chunks,
    width, height, durationMs, caption, thumb, name, ts, from, fromName }) {
  return { type:'media', msgId:String(msgId || ''), mediaId:String(mediaId || ''),
    kind: ['video','document'].includes(kind) ? kind : 'photo',
    name: kind === 'document' ? sanitizeFilename(name) : '',
    mime:String(mime || (kind === 'video' ? 'video/mp4'
      : kind === 'document' ? 'application/octet-stream' : 'image/jpeg')),
    size:Number(size) || 0, chunks:Number(chunks) || mediaChunkCount(size),
    chunkSize:MEDIA_CHUNK_BYTES,
    width:Number(width) || 0, height:Number(height) || 0,
    durationMs:Number(durationMs) || 0,
    caption:String(caption || '').slice(0, 500),
    thumb: typeof thumb === 'string' && thumb.length <= MEDIA_THUMB_MAX_B64 ? thumb : '',
    ts:ts || 0, from:normalizeCode(from), fromName:fromName || '', callId:'' };
}
export function isMediaMessage(msg) {
  if (!msg || msg.type !== 'media' || !msg.msgId || !isValidMediaId(msg.mediaId))
    return false;
  if (!['photo','video','document'].includes(msg.kind)) return false;
  if (!(msg.size > 0) || msg.size > (msg.kind === 'video'
      ? MEDIA_VIDEO_MAX_BYTES : msg.kind === 'document'
      ? MEDIA_DOCUMENT_MAX_BYTES : MEDIA_PHOTO_MAX_BYTES)) return false;
  if (msg.kind === 'document'
      && (typeof msg.name !== 'string' || !msg.name
        || msg.name !== sanitizeFilename(msg.name))) return false;
  if (msg.chunkSize !== MEDIA_CHUNK_BYTES) return false;
  if (msg.chunks !== mediaChunkCount(msg.size)) return false;
  if (typeof msg.thumb === 'string' && msg.thumb.length > MEDIA_THUMB_MAX_B64)
    return false;
  return true;
}
export function mediaReqMessage({ mediaId, missing, ts, from, fromName }) {
  return { type:'media_req', mediaId:String(mediaId || ''),
    missing:(Array.isArray(missing) ? missing : [])
      .filter(i => Number.isInteger(i) && i >= 0).slice(0, 512),
    ts:ts || 0, from:normalizeCode(from), fromName:fromName || '', callId:'' };
}
export function isMediaReq(msg) {
  return !!msg && msg.type === 'media_req' && isValidMediaId(msg.mediaId)
    && Array.isArray(msg.missing)
    && msg.missing.every(i => Number.isInteger(i) && i >= 0);
}
/** تشفير بايتات خام (جزء وسائط) لرمز المستقبِل: IV(12)||ciphertext+tag. */
export async function encryptBytes(toCode, bytes) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const key = await keyFor(toCode);
  const cipher = await subtle.encrypt(
    { name:'AES-GCM', iv, tagLength:128 }, key,
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const out = new Uint8Array(12 + cipher.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipher), 12);
  return out;
}
/** فك تشفير بايتات خام بمفتاح رمزي. يعيد Uint8Array أو null. */
export async function decryptBytes(myCode, data) {
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length <= 12) return null;
    const key = await keyFor(myCode);
    const plain = await subtle.decrypt(
      { name:'AES-GCM', iv:bytes.slice(0, 12), tagLength:128 }, key, bytes.slice(12));
    return new Uint8Array(plain);
  } catch (_) { return null; }
}

// الحظر (مطابق أندرويد v1.22): قائمة محلية فقط في localStorage، لا تُرسل
// لأحد ولا يعرفها المحظور. مكالماته تُرفض تلقائيًا بصمت (بلا رنين ولا
// إشعار ولا سجل)، ورسائله/وسائطه/طلبات إضافته تُتجاهل بلا إشعار ولا
// تأكيد استلام/قراءة، ويُخفى حضوره و«يكتب الآن» عنه، وتُعطَّل مكالمته
// ومراسلته حتى إلغاء الحظر. الحظر على رمز الدعوة: إن غيّر المحظور رمزه
// (حذف التطبيق/بياناته) عاد كشخص جديد لا يعرفه الحظر — يُنبَّه المستخدم
// لذلك في حوار التأكيد. ولا يمكن إخفاء حضوري أنا عنه انتقائيًا: الحضور
// موضوع واحد مشفر برمزي يقرأه كل من يعرف الرمز، فإخفاؤه عنه وحده
// يتطلب رمزًا جديدًا لي أنا.
export const BLOCKED_BADGE = '🚫 محظور';
/** قائمة محظورين نظيفة: [{code,name,ts}] بلا تكرار ولا رمزي أنا ولا رموز قصيرة. */
export function normalizeBlockedList(list, myCode = '') {
  const mine = normalizeCode(myCode), seen = new Set(), out = [];
  for (const e of Array.isArray(list) ? list : []) {
    const code = normalizeCode(typeof e === 'string' ? e : e && e.code);
    if (code.length < 8 || code.length > 16 || code === mine || seen.has(code))
      continue;
    seen.add(code);
    out.push({ code,
      name: String((e && e.name) || '').trim().slice(0, 60),
      ts: Number(e && e.ts) || 0 });
  }
  return out;
}
export function blockedEntry(list, code) {
  const c = normalizeCode(code);
  return normalizeBlockedList(list).find(e => e.code === c) || null;
}
export const isBlockedCode = (list, code) => !!blockedEntry(list, code);
/** قرار الوارد من شخص: المحظور يُتجاهل/يُرفض بصمت، وغيره يمر كالمعتاد. */
export const incomingBlockedAction = (list, from) =>
  isBlockedCode(list, from) ? 'ignore' : 'allow';
/** هل أستطيع مكالمة/مراسلة هذا الرمز؟ لا إن كان محظورًا أو رمزي أنا. */
export function canContactCode(list, code, myCode = '') {
  const c = normalizeCode(code);
  return c.length >= 8 && c !== normalizeCode(myCode) && !isBlockedCode(list, c);
}
export function withBlocked(list, entry, myCode = '') {
  const clean = normalizeBlockedList(list, myCode);
  const code = normalizeCode(entry && entry.code);
  if (code.length < 8 || code === normalizeCode(myCode)) return clean;
  const old = clean.find(e => e.code === code);
  if (old) { if (entry.name) old.name = String(entry.name).trim().slice(0, 60); return clean; }
  return [...clean, { code,
    name: String(entry.name || '').trim().slice(0, 60),
    ts: Number(entry.ts) || 0 }];
}
export function withoutBlocked(list, code, myCode = '') {
  const c = normalizeCode(code);
  return normalizeBlockedList(list, myCode).filter(e => e.code !== c);
}
/** نص تأكيد الحظر، مع تنبيه أن رمزًا جديدًا يتجاوز الحظر. */
export function blockConfirmText(name) {
  return 'حظر «' + (name || 'هذا الشخص') + '»؟\n'
    + 'لن ترنّ مكالماته ولن تصلك رسائله أو طلبات إضافته، ولن ترى حضوره، '
    + 'ولن تستطيع مكالمته أو مراسلته حتى تلغي الحظر. لا يعلم هو بالحظر.\n'
    + 'تنبيه: الحظر على رمز دعوته الحالي؛ إن غيّر رمزه عاد كشخص جديد '
    + 'لا يشمله الحظر.';
}
export function unblockConfirmText(name) {
  return 'إلغاء حظر «' + (name || 'هذا الشخص') + '»؟\n'
    + 'ستعود مكالماته ورسائله وحضوره كما كانت.';
}

// مجموعة العائلة (اكتشاف واقتراح أصدقاء) — بروتوكول مشترك مع أندرويد:
// مجموعة {name,code} رمزها 16 خانة بصيغة XXXX-XXXX-XXXX-XXXX، والانضمام
// بالرمز أو برابط #family=<CODE>&name=<groupName>. كل عضو ينشر بطاقته
// retained على familycall/v1/family/<sha256(groupCode)>/member/<sha256(myCode)>
// مشفرة AES-GCM بمفتاح SHA-256("FamilyCall-family:"+groupCode) وحمولة
// JSON {name,code,ts} فقط، والاشتراك بنمط .../member/+. المغادرة تمسح
// البطاقة المحفوظة (حمولة فارغة retained). رمز المجموعة بمثابة كلمة سر:
// من يعرفه يستطيع الانضمام ورؤية أسماء الأعضاء ورموز دعوتهم، لذا لا يُنشر
// علنًا؛ والبطاقات مشفرة فلا يقرأها الوسيط أو من لا يعرف الرمز.
export const FAMILY_CODE_LENGTH = 16;
const FAMILY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function generateFamilyCode(bytes) {
  const buf = bytes ? new Uint8Array(bytes) : new Uint8Array(FAMILY_CODE_LENGTH);
  if (!bytes) globalThis.crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < FAMILY_CODE_LENGTH; i++)
    out += FAMILY_ALPHABET[buf[i % buf.length] % FAMILY_ALPHABET.length];
  return out;
}
export function isValidFamilyCode(code) {
  const c = normalizeCode(code);
  return c.length === FAMILY_CODE_LENGTH
    && [...c].every(ch => FAMILY_ALPHABET.includes(ch));
}
export function formatFamilyCode(code) {
  const c = normalizeCode(code);
  if (!isValidFamilyCode(c)) return c;
  return [0, 4, 8, 12].map(i => c.slice(i, i + 4)).join('-');
}
/** قائمة مجموعات نظيفة [{name,code}] بلا تكرار ولا رموز غير صالحة. */
export function normalizeFamilyGroups(list) {
  const seen = new Set(), out = [];
  for (const g of Array.isArray(list) ? list : []) {
    const code = normalizeCode(g && g.code);
    if (!isValidFamilyCode(code) || seen.has(code)) continue;
    seen.add(code);
    out.push({ name: String((g && g.name) || '').trim().slice(0, 60)
      || 'مجموعة العائلة', code });
  }
  return out;
}
export function buildFamilyLink(code, name) {
  return ADD_LINK_BASE + '#family=' + formatFamilyCode(code)
    + '&name=' + encodeURIComponent(String(name || '').trim());
}
/** يحلّل رابط/هاش انضمام لمجموعة. يعيد {code,name} أو null. */
export function parseFamilyLink(input) {
  const s = String(input ?? '');
  const hashAt = s.indexOf('#');
  const frag = hashAt >= 0 ? s.slice(hashAt + 1) : s;
  if (!/(^|&)family=/.test(frag)) return null;
  let params;
  try { params = new URLSearchParams(frag); } catch (_) { return null; }
  const code = normalizeCode(params.get('family') || '');
  if (!isValidFamilyCode(code)) return null;
  const name = String(params.get('name') || '').trim().slice(0, 60);
  return { code, name: name || 'مجموعة العائلة' };
}
export async function familyMemberTopicFor(groupCode, memberCode) {
  return 'familycall/v1/family/' + (await sha256Hex(normalizeCode(groupCode)))
    + '/member/' + (await sha256Hex(normalizeCode(memberCode)));
}
export async function familyMemberTopicPattern(groupCode) {
  return 'familycall/v1/family/' + (await sha256Hex(normalizeCode(groupCode)))
    + '/member/+';
}
/** يحلّل موضوع بطاقة عضو واردًا: يعيد {groupHash,memberHash} أو null. */
export function parseFamilyMemberTopic(topic) {
  const m = /^familycall\/v1\/family\/([0-9a-f]{64})\/member\/([0-9a-f]{64})$/
    .exec(String(topic || ''));
  return m ? { groupHash:m[1], memberHash:m[2] } : null;
}
export function familyMemberMessage({ name, code, ts }) {
  return { name: String(name || '').trim().slice(0, 60),
    code: normalizeCode(code), ts: Number(ts) || 0 };
}
export function isFamilyMemberMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  const code = normalizeCode(msg.code);
  return typeof msg.name === 'string' && msg.name.trim().length > 0
    && msg.name.length <= 60 && code.length >= 8 && code.length <= 16
    && [...code].every(ch => FAMILY_ALPHABET.includes(ch))
    && Number.isFinite(Number(msg.ts));
}
async function familyKeyFor(groupCode) {
  const c = normalizeCode(groupCode);
  return keyForMaterial('family:' + c, 'FamilyCall-family:' + c);
}
/** تشفير بطاقة عضو بمفتاح المجموعة: IV(12)||ciphertext+tag كالرسائل. */
export async function encryptFamilyMessage(groupCode, msgObj) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const key = await familyKeyFor(groupCode);
  const cipher = await subtle.encrypt(
    { name:'AES-GCM', iv, tagLength:128 }, key,
    enc.encode(JSON.stringify(familyMemberMessage(msgObj))));
  const out = new Uint8Array(12 + cipher.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipher), 12);
  return out;
}
/** فك بطاقة عضو بمفتاح المجموعة. يعيد {name,code,ts} نظيفة أو null. */
export async function decryptFamilyMessage(groupCode, data) {
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length <= 12) return null;
    const key = await familyKeyFor(groupCode);
    const plain = await subtle.decrypt(
      { name:'AES-GCM', iv:bytes.slice(0, 12), tagLength:128 }, key, bytes.slice(12));
    const msg = JSON.parse(dec.decode(plain));
    return isFamilyMemberMessage(msg) ? familyMemberMessage(msg) : null;
  } catch (_) { return null; }
}
/** خريطة رموز متجاهَلة لكل مجموعة نظيفة: {groupCode:[memberCode,...]}. */
export function normalizeFamilyDismissed(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [g, list] of Object.entries(obj)) {
    const group = normalizeCode(g);
    if (!isValidFamilyCode(group)) continue;
    const codes = [...new Set((Array.isArray(list) ? list : [])
      .map(normalizeCode).filter(c => c.length >= 8 && c.length <= 16))];
    if (codes.length) out[group] = codes;
  }
  return out;
}
/**
 * اقتراحات أصدقاء من أعضاء المجموعات: ليسوا جهات ولا محظورين ولا أنا
 * ولا متجاهَلين في مجموعتهم. الشخص في أكثر من مجموعة يظهر مرة واحدة
 * مع أسماء مجموعاته. membersByGroup: {groupCode:[{name,code,ts}]}.
 */
export function familySuggestions({ groups, membersByGroup, contacts,
    blocked, myCode, dismissed }) {
  const mine = normalizeCode(myCode);
  const contactCodes = new Set((Array.isArray(contacts) ? contacts : [])
    .map(c => normalizeCode(c && c.code)));
  const dismissedMap = normalizeFamilyDismissed(dismissed);
  const byCode = new Map();
  for (const g of normalizeFamilyGroups(groups)) {
    const members = (membersByGroup && membersByGroup[g.code]) || [];
    for (const m of Array.isArray(members) ? members : []) {
      if (!isFamilyMemberMessage(m)) continue;
      const code = normalizeCode(m.code);
      if (code === mine || contactCodes.has(code)
          || isBlockedCode(blocked, code)
          || (dismissedMap[g.code] || []).includes(code)) continue;
      const old = byCode.get(code);
      if (old) { if (!old.groups.includes(g.name)) old.groups.push(g.name);
        if (!old.groupCodes.includes(g.code)) old.groupCodes.push(g.code); }
      else byCode.set(code, { name:String(m.name).trim(), code,
        groups:[g.name], groupCodes:[g.code], ts:Number(m.ts) || 0 });
    }
  }
  return [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar'));
}
export const FAMILY_PRIVACY_TEXT =
  'رمز المجموعة سرّي بمثابة كلمة سر: من يعرفه يستطيع الانضمام ورؤية '
  + 'اسمك ورمز دعوتك واقتراح إضافتك، فلا تنشره علنًا وشاركه مع عائلتك '
  + 'فقط. بطاقات الأعضاء مشفرة برمز المجموعة، والمغادرة تمسح بطاقتك.';

// دليل المسجلين العالمي (اختياري، مطفأ افتراضيًا) — بروتوكول مشترك:
// من يفعّل «إظهاري في دليل المسجلين» ينشر بطاقته retained على
// familycall/v1/directory/member/<sha256(myCode)> مشفرة AES-GCM بمفتاح
// SHA-256("FamilyCall-directory-v1") وحمولة JSON {name,code,ts} فقط،
// والاشتراك بنمط .../member/+ فقط عند التفعيل. الإيقاف يمسح البطاقة
// المحفوظة (حمولة فارغة retained). المفتاح ثابت معروف لكل نسخ التطبيق
// فالتشفير يمنع قراءة الوسيط العابرة فقط؛ أي مستخدم مفعّل للدليل يرى
// الاسم ورمز الدعوة ويستطيع إرسال طلب إضافة — لذا التحذير قبل التفعيل.
export const DIRECTORY_INITIAL_SYNC_MS = 15000;
export const DIRECTORY_MEMBER_PATTERN = 'familycall/v1/directory/member/+';
export async function directoryMemberTopicFor(memberCode) {
  return 'familycall/v1/directory/member/'
    + (await sha256Hex(normalizeCode(memberCode)));
}
/** يحلّل موضوع بطاقة دليل واردًا: يعيد {memberHash} أو null. */
export function parseDirectoryMemberTopic(topic) {
  const m = /^familycall\/v1\/directory\/member\/([0-9a-f]{64})$/
    .exec(String(topic || ''));
  return m ? { memberHash:m[1] } : null;
}
export function directoryMemberMessage({ name, code, ts }) {
  return familyMemberMessage({ name, code, ts });
}
export function isDirectoryMemberMessage(msg) {
  return isFamilyMemberMessage(msg);
}
async function directoryKey() {
  return keyForMaterial('directory', 'FamilyCall-directory-v1');
}
/** تشفير بطاقة دليل: IV(12)||ciphertext+tag كالرسائل. */
export async function encryptDirectoryMessage(msgObj) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const key = await directoryKey();
  const cipher = await subtle.encrypt(
    { name:'AES-GCM', iv, tagLength:128 }, key,
    enc.encode(JSON.stringify(directoryMemberMessage(msgObj))));
  const out = new Uint8Array(12 + cipher.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipher), 12);
  return out;
}
/** فك بطاقة دليل. يعيد {name,code,ts} نظيفة أو null. */
export async function decryptDirectoryMessage(data) {
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length <= 12) return null;
    const key = await directoryKey();
    const plain = await subtle.decrypt(
      { name:'AES-GCM', iv:bytes.slice(0, 12), tagLength:128 }, key, bytes.slice(12));
    const msg = JSON.parse(dec.decode(plain));
    return isDirectoryMemberMessage(msg) ? directoryMemberMessage(msg) : null;
  } catch (_) { return null; }
}
/** قائمة رموز متجاهَلة في الدليل نظيفة بلا تكرار. */
export function normalizeDirectoryDismissed(list) {
  return [...new Set((Array.isArray(list) ? list : [])
    .map(normalizeCode).filter(c => c.length >= 8 && c.length <= 16))];
}
/**
 * اقتراحات من دليل المسجلين: ليسوا جهات ولا محظورين ولا أنا
 * ولا متجاهَلين. members: [{name,code,ts}].
 */
export function directorySuggestions({ members, contacts, blocked,
    myCode, dismissed }) {
  const mine = normalizeCode(myCode);
  const contactCodes = new Set((Array.isArray(contacts) ? contacts : [])
    .map(c => normalizeCode(c && c.code)));
  const dismissedSet = new Set(normalizeDirectoryDismissed(dismissed));
  const byCode = new Map();
  for (const m of Array.isArray(members) ? members : []) {
    if (!isDirectoryMemberMessage(m)) continue;
    const code = normalizeCode(m.code);
    if (code === mine || contactCodes.has(code)
        || isBlockedCode(blocked, code) || dismissedSet.has(code)) continue;
    if (!byCode.has(code)) byCode.set(code, { name:String(m.name).trim(),
      code, ts:Number(m.ts) || 0 });
  }
  return [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar'));
}
export const DIRECTORY_PRIVACY_TEXT =
  '⚠️ عند التفعيل يظهر اسمك ورمز دعوتك لكل مستخدمي «اتصالنا» '
  + 'المفعّلين للدليل، ويستطيع أيٌّ منهم إرسال طلب إضافة إليك '
  + '(لك حرية القبول أو التجاهل أو الحظر). وسيُفعَّل وضع «جهاتي فقط» '
  + 'تلقائيًا حتى لا يتصل بك أو يراسلك مباشرة من ليس في جهاتك. '
  + 'لا تفعّله إن لم ترد أن يجدك من لا يعرف رمزك. إيقافه يمسح بطاقتك من الدليل.';

// وضع «جهاتي فقط»: حماية محلية (لا بروتوكول جديد) تُفعَّل تلقائيًا عند
// تشغيل دليل المسجلين، لأن الدليل يعرض الاسم ورمز الدعوة فيستطيع أي
// مفعّل للدليل الاتصال/المراسلة مباشرة دون قبول طلب إضافته. عند
// التفعيل: مكالمات ورسائل (نص/صوت) ووسائط وبطاقات من ليس في جهاتي
// لا ترنّ ولا تظهر ولا تُشعِر ولا تُؤكَّد (لا ringing/chat ack/read)،
// والمكالمة تُرفض تلقائيًا، وتتحول المحاولة إلى طلب إضافة معلّق في
// الجهات (قبول/تجاهل/حظر) بلا إشعار. طلبات الإضافة نفسها تظهر
// وتُشعِر كالمعتاد، والجهات لا تتأثر، والإيقاف يعيد التواصل المفتوح
// (المحاولات المحجوبة قبل القبول لا تُعاد: الرسالة/المكالمة نفسها
// لا تظهر بعد القبول، بل يستطيع الطرف التواصل من جديد).
export const CONTACTS_ONLY_TEXT =
  '🛡️ عند التفعيل لا يتصل بك ولا يراسلك إلا من في جهاتك: مكالمات '
  + 'ورسائل ووسائط وبطاقات غير الجهات لا ترنّ ولا تظهر ولا يصلك '
  + 'عنها إشعار، بل تتحول إلى طلب إضافة معلّق هنا تقبله أو تتجاهله '
  + 'أو تحظر صاحبه. طلبات الإضافة تظهر كالمعتاد، وجهاتك لا تتأثر.';
export const CONTACTS_ONLY_OFF_WARNING =
  '⚠️ إيقاف «جهاتي فقط» ودليل المسجلين مفعّل؟\n'
  + 'اسمك ورمز دعوتك ظاهران في الدليل، فسيستطيع أي مستخدم مفعّل '
  + 'للدليل الاتصال بك ومراسلتك مباشرة دون قبول طلب إضافته، '
  + 'وسيُحفظ عندك تلقائيًا. أبقِه مفعّلًا إن أردت أن يمرّ الجميع '
  + 'بطلب إضافة تقبله أو تتجاهله أو تحظر صاحبه.';
/** حالة «جهاتي فقط» عند التحميل: صريحة محفوظة كما هي؛ وغيابها (نسخة
 * قبل الوضع) مع دليل مفعّل يعني تفعيلًا تلقائيًا لحماية صاحبه. */
export function contactsOnlyInitialState(stored, directoryEnabled) {
  if (typeof stored === 'boolean') return stored;
  return directoryEnabled === true;
}
export function isContactCode(contacts, code) {
  const c = normalizeCode(code);
  return c.length >= 8 && (Array.isArray(contacts) ? contacts : [])
    .some(x => normalizeCode(x && x.code) === c);
}
const CONTACTS_ONLY_REQUEST_TYPES = ['offer', 'chat', 'chat_chunk', 'contact', 'media', 'group_msg', 'group_offer', 'game'];
const CONTACTS_ONLY_IGNORE_TYPES = ['typing', 'media_req'];
/**
 * قرار وارد في وضع «جهاتي فقط»: 'allow' يمر كالمعتاد (مطفأ/جهة/أنا/
 * طلب إضافة/إشارة مكالمة جارية يتحقق منها التطبيق بسياقها)،
 * 'request' محاولة تواصل من غير جهة تتحول لطلب إضافة معلّق صامت،
 * 'ignore' تُتجاهل بصمت (يكتب/طلب أجزاء وسائط: لا طلب منهما وحدهما).
 */
export function incomingContactsOnlyAction({ enabled, contacts, myCode, from, msg }) {
  if (!enabled || !msg || !msg.type) return 'allow';
  const f = normalizeCode(from);
  if (!f || f === normalizeCode(myCode) || isContactCode(contacts, f))
    return 'allow';
  if (CONTACTS_ONLY_REQUEST_TYPES.includes(msg.type)) return 'request';
  if (CONTACTS_ONLY_IGNORE_TYPES.includes(msg.type)) return 'ignore';
  return 'allow'; // add_request يظهر كالمعتاد، وبقية الإشارات بسياقها
}
/** سبب طلب الإضافة المعلّق لعرضه في الجهات. */
export function contactsOnlyVia(msg) {
  if (!msg) return 'add';
  if (msg.type === 'offer') return 'call';
  if (msg.type === 'media') return 'media';
  if (msg.type === 'contact') return 'card';
  if (msg.type === 'chat_chunk' || (msg.type === 'chat' && msg.kind === 'voice'))
    return 'voice';
  if (msg.type === 'chat') return 'message';
  if (msg.type === 'group_msg' || msg.type === 'group_offer') return 'group';
  if (msg.type === 'game') return 'game';
  return 'add';
}
export const ADD_REQUEST_VIA_LABELS = {
  add:'أضافك ويريد التواصل معك',
  call:'حاول الاتصال بك',
  message:'حاول مراسلتك',
  voice:'حاول إرسال رسالة صوتية إليك',
  media:'حاول إرسال صورة/فيديو/مستند إليك',
  card:'حاول إرسال بطاقة جهة إليك',
  group:'دعاك إلى مجموعة أو حاول مراسلتك فيها',
  game:'دعاك إلى لعبة',
};
/** قائمة طلبات إضافة معلّقة نظيفة [{name,code,ts,via}] بلا تكرار. */
export function normalizeAddRequests(list, myCode = '') {
  const mine = normalizeCode(myCode), seen = new Set(), out = [];
  for (const r of Array.isArray(list) ? list : []) {
    const code = normalizeCode(r && r.code);
    if (code.length < 8 || code.length > 16 || code === mine || seen.has(code))
      continue;
    seen.add(code);
    out.push({ name: String((r && r.name) || '').trim().slice(0, 60)
        || 'متصل جديد',
      code, ts: Number(r && r.ts) || 0,
      via: ADD_REQUEST_VIA_LABELS[r && r.via] ? r.via : 'add' });
  }
  return out;
}
/**
 * إدخال/تحديث طلب معلّق: ما عولج (قُبل/تُجاهل) عند ts أو قبله لا يعود،
 * ومحاولة أحدث تحدّث الطلب المعلّق نفسه بلا تكرار. يعيد
 * {list, created, updated} — الإشعار قرار التطبيق (طلب الإضافة
 * الحقيقي يُشعِر، والمحوَّل من محاولة محجوبة صامت).
 */
export function upsertPendingAddRequest(list, entry, handledAdds = {}, myCode = '') {
  const clean = normalizeAddRequests(list, myCode);
  const code = normalizeCode(entry && entry.code);
  const ts = Number(entry && entry.ts) || 0;
  if (code.length < 8 || code === normalizeCode(myCode)
      || ts <= (Number(handledAdds && handledAdds[code]) || 0))
    return { list: clean, created:false, updated:false };
  const old = clean.find(r => r.code === code);
  const via = ADD_REQUEST_VIA_LABELS[entry.via] ? entry.via : 'add';
  if (old) {
    const before = JSON.stringify(old);
    if (entry.name) old.name = String(entry.name).trim().slice(0, 60);
    old.ts = Math.max(old.ts, ts);
    if (via === 'add') old.via = 'add';
    else if (old.via !== 'add') old.via = via;
    return { list: clean, created:false, updated: JSON.stringify(old) !== before };
  }
  clean.push({ name: String(entry.name || '').trim().slice(0, 60)
      || 'متصل جديد', code, ts, via });
  return { list: clean, created:true, updated:false };
}

// المجموعات (دردشة + مكالمة جماعية mesh) — بروتوكول مشترك حرفيًا مع
// أندرويد: لا موضوع MQTT جديد ولا خادم؛ كل رسالة مجموعة تُنسخ (fan-out)
// مشفرة AES-GCM لرمز كل عضو على موضوع دردشته المحفوظة retained نفسه
// familycall/v1/<sha256(المستقبِل)>/<sha256(المُرسِل)>/chat/<msgId>
// فتصل غير المتصل عند فتحه، وتأكيدها group_ack في البريد المشفر.
// المجموعة {groupId (uuid), name, members:[{code,name}], createdBy, ts}
// بحد أقصى 20 عضوًا. مغلف الرسالة:
// {type:'group_msg', msgId, groupId, groupName, members, createdBy,
//  from, fromName, kind:'text'|'voice'|'media'|'system', ts, ...}
// وحقول المحتوى كما في 1:1 تمامًا: النص body (وtext مرادف له)،
// والصوت duration/chunks/size وأجزاؤه رسائل chat_chunk نفسها
// (مع groupId إضافي)، والوسائط mediaId/mediaKind/mime/size/chunks/
// chunkSize/width/height/durationMs/caption/thumb/name وأجزاؤها الخام
// على مواضيع media/<mediaId>/<index> لكل مستقبِل كما في 1:1،
// وطلب الناقص media_req نفسه. رسائل النظام kind:'system' مع
// event:'create'|'join'|'add'|'remove'|'leave'|'rename' وtarget/
// targetName وbody نص عربي جاهز للعرض، وقائمة members المحدّثة دائمًا
// فهي مصدر الحقيقة للعضوية عند المستقبِل.
// «جهاتي فقط»: دعوة مجموعة من غير جهة لا تُنشئ المجموعة تلقائيًا بل
// طلب مجموعة معلّق يقبله المستخدم أو يتجاهله؛ أما عضو مجموعة معروفة
// مقبولة فيمرّ ولو لم يكن في الجهات. المحظور يُخفى دائمًا بلا تأكيد.
export const GROUP_MAX_MEMBERS = 20;
export const GROUP_CALL_MAX = 6; // أنا + 5 آخرين كحد أقصى (mesh)
export const GROUP_CALL_MAX_OTHERS = GROUP_CALL_MAX - 1;
export const GROUP_RING_TIMEOUT_MS = 45000;
export const GROUP_LATE_JOIN_TTL_MS = 5 * 60 * 1000;
export function generateGroupId() {
  if (globalThis.crypto && globalThis.crypto.randomUUID)
    return globalThis.crypto.randomUUID();
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16)
    + '-' + h.slice(16, 20) + '-' + h.slice(20);
}
export const isValidGroupId = id =>
  typeof id === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
/** أعضاء نظيفون [{code,name}] بلا تكرار وبحد 20، ورموز صالحة فقط. */
export function normalizeGroupMembers(members) {
  const seen = new Set(), out = [];
  for (const m of Array.isArray(members) ? members : []) {
    const code = normalizeCode(m && m.code);
    if (code.length < 8 || code.length > 16 || seen.has(code)) continue;
    seen.add(code);
    out.push({ code,
      name: String((m && m.name) || '').trim().slice(0, 60) || 'متصل جديد' });
    if (out.length >= GROUP_MAX_MEMBERS) break;
  }
  return out;
}
/** مجموعة نظيفة أو null إن لم يكن groupId صالحًا أو بلا أعضاء. */
export function normalizeGroup(g) {
  if (!g || !isValidGroupId(g.groupId)) return null;
  const members = normalizeGroupMembers(g.members);
  if (!members.length) return null;
  return { groupId: String(g.groupId).toLowerCase(),
    name: String(g.name || '').trim().slice(0, 60) || 'مجموعة',
    members,
    createdBy: normalizeCode(g.createdBy),
    ts: Number(g.ts) || 0,
    removed: g.removed === true };
}
export function normalizeGroups(list) {
  const seen = new Set(), out = [];
  for (const g of Array.isArray(list) ? list : []) {
    const clean = normalizeGroup(g);
    if (!clean || seen.has(clean.groupId)) continue;
    seen.add(clean.groupId); out.push(clean);
  }
  return out;
}
/** إنشاء مجموعة: المنشئ عضو دائمًا، والأعضاء من الجهات بحد 20 إجمالًا. */
export function createGroup({ groupId, name, members, createdBy,
    createdByName, ts }) {
  const creator = normalizeCode(createdBy);
  const all = normalizeGroupMembers([
    { code: creator, name: createdByName || '' },
    ...(Array.isArray(members) ? members : [])]);
  return normalizeGroup({ groupId: groupId || generateGroupId(),
    name, members: all, createdBy: creator, ts: ts || 0 });
}
export const groupMember = (group, code) =>
  !!group && normalizeGroupMembers(group.members)
    .some(m => m.code === normalizeCode(code));
/** من أرسل إليهم نسخة الرسالة: كل الأعضاء عداي وعدا المحظورين. */
export function groupFanoutRecipients(group, myCode, blocked) {
  const mine = normalizeCode(myCode);
  return normalizeGroupMembers(group && group.members)
    .filter(m => m.code !== mine && !isBlockedCode(blocked, m.code))
    .map(m => m.code);
}
const GROUP_KINDS = ['text', 'voice', 'media', 'system'];
export const GROUP_SYSTEM_EVENTS =
  ['create', 'join', 'add', 'remove', 'leave', 'rename'];
/** نص رسالة نظام عربي جاهز للعرض عند كل الأعضاء. */
export function groupSystemText(event, { fromName, targetName, groupName } = {}) {
  const who = targetName || fromName || 'عضو';
  switch (event) {
    case 'create': return '👥 أُنشئت مجموعة «' + (groupName || 'مجموعة') + '»';
    case 'join': return '👋 انضم ' + who + ' إلى المجموعة';
    case 'add': return '➕ أضاف ' + (fromName || 'عضو') + ' ' + who + ' إلى المجموعة';
    case 'remove': return '➖ أزال ' + (fromName || 'عضو') + ' ' + who + ' من المجموعة';
    case 'leave': return '👋 غادر ' + who + ' المجموعة';
    case 'rename': return '✏️ غيّر ' + (fromName || 'عضو')
      + ' اسم المجموعة إلى «' + (groupName || 'مجموعة') + '»';
    default: return '👥 تحديث في المجموعة';
  }
}
/**
 * مغلف رسالة مجموعة واحد يُرسل لكل عضو (fan-out). الحقول الزائدة عن
 * نوع الرسالة تُحذف، وقائمة members والاسم والمنشئ تُرفق دائمًا حتى
 * يستطيع عضو جديد/غير متصل بناء المجموعة من أي رسالة تصل إليه.
 */
export function groupMsgMessage({ msgId, group, groupId, groupName, members,
    createdBy, from, fromName, kind, body, text, event, target, targetName,
    duration, chunks, size, mediaId, mediaKind, mime, width, height,
    durationMs, caption, thumb, name, ts, nudge }) {
  const g = group ? normalizeGroup(group) : null;
  const m = { type:'group_msg', msgId:String(msgId || ''),
    groupId: String((g && g.groupId) || groupId || '').toLowerCase(),
    groupName: String((g && g.name) || groupName || '').slice(0, 60),
    members: normalizeGroupMembers((g && g.members) || members),
    createdBy: normalizeCode((g && g.createdBy) || createdBy),
    from: normalizeCode(from), fromName: fromName || '',
    kind: GROUP_KINDS.includes(kind) ? kind : 'text',
    ts: ts || 0, callId:'' };
  if (nudge) m.nudge = true; // v52 اهتزاز: نص + علم، القديم يراه نصًا
  if (m.kind === 'text' || m.kind === 'system') {
    m.body = String(body ?? text ?? '').slice(0, 4000);
    m.text = m.body; // مرادف صريح لاسم الحقل في المواصفة
  }
  if (m.kind === 'system') {
    m.event = GROUP_SYSTEM_EVENTS.includes(event) ? event : 'join';
    if (target) m.target = normalizeCode(target);
    if (targetName) m.targetName = String(targetName).slice(0, 60);
    if (!m.body) { m.body = groupSystemText(m.event,
      { fromName:m.fromName, targetName:m.targetName, groupName:m.groupName });
      m.text = m.body; }
  }
  if (m.kind === 'voice') {
    m.duration = Number(duration) || 0;
    m.chunks = Number(chunks) || 0;
    m.size = Number(size) || 0;
  }
  if (m.kind === 'media') {
    m.mediaId = String(mediaId || '');
    m.mediaKind = ['video', 'document'].includes(mediaKind)
      ? mediaKind : 'photo';
    m.name = m.mediaKind === 'document' ? sanitizeFilename(name) : '';
    m.mime = String(mime || (m.mediaKind === 'video' ? 'video/mp4'
      : m.mediaKind === 'document' ? 'application/octet-stream'
      : 'image/jpeg'));
    m.size = Number(size) || 0;
    m.chunks = Number(chunks) || mediaChunkCount(size);
    m.chunkSize = MEDIA_CHUNK_BYTES;
    m.width = Number(width) || 0; m.height = Number(height) || 0;
    m.durationMs = Number(durationMs) || 0;
    m.caption = String(caption || '').slice(0, 500);
    m.thumb = typeof thumb === 'string'
      && thumb.length <= MEDIA_THUMB_MAX_B64 ? thumb : '';
  }
  return m;
}
export function isGroupMsg(msg) {
  if (!msg || msg.type !== 'group_msg' || !msg.msgId
      || !isValidGroupId(msg.groupId) || !GROUP_KINDS.includes(msg.kind))
    return false;
  const members = normalizeGroupMembers(msg.members);
  const senderIn = members.some(m => m.code === normalizeCode(msg.from));
  const isLeave = msg.kind === 'system' && msg.event === 'leave'
    && normalizeCode(msg.target) === normalizeCode(msg.from);
  if (!members.length || (!senderIn && !isLeave))
    return false; // المُرسِل عضو في القائمة، عدا المغادر (قائمته محدّثة بدونه)
  if (msg.kind === 'media') {
    // نفس حدود وسائط 1:1 (isMediaMessage تتوقع kind=photo/video/document)
    return isMediaMessage({ ...msg, type:'media', kind:msg.mediaKind });
  }
  if (msg.kind === 'voice')
    return Number(msg.chunks) > 0 && Number(msg.chunks) <= 512;
  if (msg.kind === 'system')
    return GROUP_SYSTEM_EVENTS.includes(msg.event);
  return typeof (msg.body ?? msg.text) === 'string';
}
/**
 * تطبيق رسالة نظام على نسختي من المجموعة: القائمة المرفقة والاسم هما
 * الحقيقة. يعيد مجموعة محدّثة (removed=true إن أُزلتُ أنا) أو null
 * إن لم تكن الرسالة لنفس المجموعة.
 */
export function applyGroupSystem(group, msg, myCode) {
  const g = normalizeGroup(group);
  if (!g || !isGroupMsg(msg) || msg.kind !== 'system'
      || String(msg.groupId).toLowerCase() !== g.groupId) return null;
  const members = normalizeGroupMembers(msg.members);
  const mine = normalizeCode(myCode);
  return { ...g,
    name: String(msg.groupName || g.name).slice(0, 60) || g.name,
    members: members.length ? members : g.members,
    createdBy: g.createdBy || normalizeCode(msg.createdBy),
    removed: !!mine && members.length > 0
      && !members.some(m => m.code === mine) };
}
/** تأكيد استلام/قراءة رسالة مجموعة (علامات بسيطة: ✓ ثم ✓✓). */
export function groupAckMessage({ msgId, groupId, from, fromName, read, ts }) {
  return { type:'group_ack', msgId:String(msgId || ''),
    groupId:String(groupId || '').toLowerCase(),
    from:normalizeCode(from), fromName:fromName || '',
    read: read === true, ts: ts || 0, callId:'' };
}
export const isGroupAck = msg => !!msg && msg.type === 'group_ack'
  && !!msg.msgId && isValidGroupId(msg.groupId);
/** حالة علامات رسالتي: delivered/read عند أول تأكيد (علامات بسيطة). */
export function groupMsgStatus(m) {
  if (!m || !m.mine) return '';
  if (Array.isArray(m.readBy) && m.readBy.length) return 'read';
  if (Array.isArray(m.ackedBy) && m.ackedBy.length) return 'delivered';
  return m.status || 'pending';
}
export function groupStatusLabel(m) {
  if (!m || !m.mine) return '';
  const acked = Array.isArray(m.ackedBy) ? m.ackedBy.length : 0;
  switch (groupMsgStatus(m)) {
    case 'read': return '✓✓ قُرئت';
    case 'delivered': return '✓✓ تم الاستلام' + (acked > 1 ? ' (' + acked + ')' : '');
    case 'sent': return '✓ أُرسلت — بانتظار الاستلام';
    case 'failed': return '⚠️ تعذّر الإرسال';
    case 'cancelled': return '🚫 أُلغي الإرسال';
    default: return '⏳ جارٍ الإرسال…';
  }
}
/**
 * قرار رسالة/دعوة مجموعة واردة: 'allow' تمر، 'pending' دعوة من غير
 * جهة في «جهاتي فقط» تتحول لطلب مجموعة معلّق (لا انضمام تلقائي)،
 * 'ignore' محظور أو لستُ عضوًا في القائمة المرفقة.
 * عضو مجموعة معروفة مقبولة يمر ولو لم يكن في الجهات.
 */
export function incomingGroupAction({ contactsOnly, contacts, blocked,
    myCode, from, msg, knownGroup }) {
  const f = normalizeCode(from), mine = normalizeCode(myCode);
  if (!f || f === mine || isBlockedCode(blocked, f)) return 'ignore';
  const members = normalizeGroupMembers(msg && msg.members);
  const iAmMember = members.some(m => m.code === mine);
  const isSystemRemoveMe = msg && msg.kind === 'system'
    && msg.event === 'remove' && normalizeCode(msg.target) === mine;
  if (!iAmMember && !isSystemRemoveMe) return 'ignore';
  if (knownGroup && groupMember(knownGroup, f)) return 'allow';
  if (knownGroup && isSystemRemoveMe) return 'allow';
  if (contactsOnly && !isContactCode(contacts, f)) return 'pending';
  return 'allow';
}
/** طلبات مجموعة معلّقة نظيفة (دعوة غير جهة في «جهاتي فقط»). */
export function normalizeGroupInvites(list, myCode = '') {
  const mine = normalizeCode(myCode), seen = new Set(), out = [];
  for (const inv of Array.isArray(list) ? list : []) {
    if (!inv || !isValidGroupId(inv.groupId)) continue;
    const groupId = String(inv.groupId).toLowerCase();
    const from = normalizeCode(inv.from);
    if (seen.has(groupId) || from.length < 8 || from === mine) continue;
    const members = normalizeGroupMembers(inv.members);
    if (!members.some(m => m.code === mine)) continue;
    seen.add(groupId);
    out.push({ groupId,
      groupName: String(inv.groupName || '').trim().slice(0, 60) || 'مجموعة',
      members, createdBy: normalizeCode(inv.createdBy),
      from, fromName: String(inv.fromName || '').trim().slice(0, 60),
      ts: Number(inv.ts) || 0 });
  }
  return out;
}
export function upsertGroupInvite(list, invite, myCode = '') {
  const clean = normalizeGroupInvites(list, myCode);
  const next = normalizeGroupInvites([invite], myCode)[0];
  if (!next) return { list: clean, created:false };
  const old = clean.find(i => i.groupId === next.groupId);
  if (old) { Object.assign(old, next); return { list: clean, created:false }; }
  clean.push(next);
  return { list: clean, created:true };
}

// مكالمة جماعية mesh: كل مشارك يتصل بكل مشارك آخر مباشرة (WebRTC
// زوجي لكل زوج، بلا خادم وسيط)، بحد أقصى 6 مشاركين (أنا + 5). إن
// كانت المجموعة أكبر يُختار حتى 5 آخرين للمكالمة. الإشارة في البريد
// المشفر نفسه: group_offer/group_answer/group_ice/group_bye/
// group_reject {groupId,callId,from,sdp/candidate,video:bool} مع
// groupName/members/participants وinvite (عرض رنين من البادئ) أو
// join/renegotiate (عرض انضمام متأخر/تفعيل كاميرا يُردّ عليه تلقائيًا
// ممن هم داخل المكالمة نفسها). الصوت Opus ~12kbps والفيديو 320x240
// بسقف ~250kbps لكل زوج كما في 1:1 (mungeSdp).
export const GROUP_CALL_SIGNAL_TYPES =
  ['group_offer', 'group_answer', 'group_ice', 'group_bye', 'group_reject',
   'group_mod'];
// v1.75 تحكّم المضيف (group_mod): البادئ (المضيف) يكتم/يسمح لمشارك،
// يكتم الجميع، أو يحدّد متحدثًا واحدًا؛ والمكتوم يرفع يده ✋ طالبًا
// الكلام فيوافق المضيف. النسخ القديمة تتجاهل النوع الجديد.
export const GROUP_MOD_ACTIONS = ['mute', 'unmute', 'mute_all', 'only',
  'snapshot', 'raise', 'lower', 'mic_state'];
export const isHostModCommand = (action, hostCode, fromCode) =>
  ['mute', 'unmute', 'mute_all', 'only', 'snapshot'].includes(action)
  && !!normalizeCode(hostCode)
  && normalizeCode(hostCode) === normalizeCode(fromCode);
export function groupCallSignal(type, { groupId, callId, from, fromName,
    groupName, members, participants, sdp, candidate, mid, mline,
    video, invite, join, renegotiate, reason, createdBy, cameraOff, ts,
    host, action, target, muted, seq, mutedCodes, raisedCodes,
    selfMuted, hostMuted, raised }) {
  const m = { type, groupId:String(groupId || '').toLowerCase(),
    callId:String(callId || ''), from:normalizeCode(from),
    fromName:fromName || '', groupName:String(groupName || '').slice(0, 60),
    members: normalizeGroupMembers(members),
    participants: normalizeGroupMembers(participants),
    video: video === true, ts: ts || 0 };
  if (sdp != null) m.sdp = String(sdp);
  if (candidate != null) { m.candidate = String(candidate);
    m.mid = mid ?? null; m.mline = typeof mline === 'number' ? mline : null; }
  if (invite) m.invite = true;
  if (join) m.join = true;
  if (renegotiate) m.renegotiate = true;
  if (reason) m.reason = String(reason);
  if (createdBy) m.createdBy = normalizeCode(createdBy);
  if (cameraOff) m.cameraOff = true;
  if (host) m.host = normalizeCode(host);
  if (action) m.action = String(action);
  if (target) m.target = normalizeCode(target);
  if (muted != null) m.muted = muted === true;
  if (typeof seq === 'number') m.seq = seq;
  if (Array.isArray(mutedCodes)) m.mutedCodes = mutedCodes.map(normalizeCode);
  if (Array.isArray(raisedCodes)) m.raisedCodes = raisedCodes.map(normalizeCode);
  if (selfMuted != null) m.selfMuted = selfMuted === true;
  if (hostMuted != null) m.hostMuted = hostMuted === true;
  if (raised != null) m.raised = raised === true;
  return m;
}
export function isGroupCallSignal(msg) {
  if (!msg || !GROUP_CALL_SIGNAL_TYPES.includes(msg.type)
      || !isValidGroupId(msg.groupId) || !msg.callId) return false;
  if (msg.type === 'group_offer' || msg.type === 'group_answer')
    return typeof msg.sdp === 'string' && msg.sdp.includes('m=audio');
  if (msg.type === 'group_ice') return typeof msg.candidate === 'string';
  if (msg.type === 'group_mod')
    return GROUP_MOD_ACTIONS.includes(msg.action);
  return true;
}
/**
 * اختيار مشاركي مكالمة جماعية: حتى 5 آخرين من أعضاء المجموعة،
 * بلا أنا وبلا المحظورين (المحظور مخفي ولا يُدعى).
 */
export function selectGroupCallParticipants(group, selectedCodes,
    myCode, blocked) {
  const mine = normalizeCode(myCode);
  const wanted = selectedCodes == null ? null
    : new Set((Array.isArray(selectedCodes) ? selectedCodes : [])
        .map(normalizeCode));
  return normalizeGroupMembers(group && group.members)
    .filter(m => m.code !== mine && !isBlockedCode(blocked, m.code)
      && (!wanted || wanted.has(m.code)))
    .slice(0, GROUP_CALL_MAX_OTHERS);
}
/** تنتهي المكالمة الجماعية عندي إن بقيت وحدي (أقل من مشاركين). */
export const shouldEndGroupCall = activeCount => Number(activeCount) < 2;
export const GROUP_MEMBER_STATUS_LABELS = {
  ringing:'يرن… 🔔', joined:'انضم ✓', connecting:'جارٍ الاتصال…',
  rejected:'رفض 🚫', left:'غادر', failed:'تعذّر الاتصال', invited:'مدعو',
};
export const groupMemberStatusLabel = status =>
  GROUP_MEMBER_STATUS_LABELS[status] || status || '';
export const GROUP_CALL_LIMITS_TEXT =
  'مكالمة جماعية مباشرة (mesh) بحد أقصى 6 مشاركين: كل مشارك يرسل '
  + 'صوته (وفيديوه إن فعّله) لكل مشارك آخر على حدة، لذا تستهلك '
  + 'البيانات والبطارية أضعاف المكالمة الثنائية كلما زاد العدد '
  + '(الصوت ~12kbps والفيديو حتى ~250kbps لكل مشارك آخر). بعض '
  + 'الشبكات الصارمة (NAT) قد تمنع الاتصال المباشر بين زوجين من '
  + 'المشاركين دون TURN غير المتوفر مجانًا، فيفشل ذلك الزوج وحده '
  + 'وتستمر المكالمة مع الباقين. على آيفون ترنّ المكالمة و«اتصالنا» '
  + 'مفتوح في الواجهة فقط؛ إن كان مغلقًا يصل تنبيه عام (إشعارات '
  + 'الويب/ntfy) فتفتح التطبيق وتنضم من شريط «مكالمة جارية».';
export const GROUP_LIMITS_TEXT =
  'مجموعة حتى 20 عضوًا: كل رسالة تُرسل نسخة مشفرة لكل عضو، فالصوت '
  + 'والصور والمستندات تستهلك بيانات بعدد الأعضاء. الأعضاء المحظورون '
  + 'عندك مخفيون ولا تصلك رسائلهم.';

// الألعاب (المخطط الموحد v2 المشترك حرفيًا مع أندرويد — انظر
// games.js وREADME): رسالة بريد مشفرة
// {type:'game', v:2, gameId, kind, action, state, move?,
//  players:[{code,name}], host, groupId, accepted, status,
//  from, fromName, ts}
// kind: tictactoe|rps|connect4|memory|quiz|wordguess|dice|colorcards|okey
// action: invite|accept|decline|move|state|rematch|quit|hand|commit|reveal
// آخر حالة محفوظة retained على
// familycall/v1/<sha256(المستقبِل)>/game/<gameId> مشفرة لرمز المستقبِل
// (لكل مستقبِل نسخته؛ نسخة صاحب اليد وحدها تحمل state.myHand)،
// واليد الخاصة محفوظة على .../game/<gameId>/hand لصاحبها فقط،
// والاشتراك بنمطي .../game/+ و.../game/+/hand فتُستأنف اللعبة
// بعد انقطاع/إغلاق، وتُمْسح النسخ المحفوظة عند quit/رفض جولة.
// «جهاتي فقط»: دعوة لعبة من غير جهة تتحول لطلب إضافة معلّق صامت
// (via:'game') ولا تظهر اللعبة؛ والمحظور تُتجاهل دعوته وحركاته بصمت.
// عضو مجموعة معروفة مقبولة أو مشارك في لعبة قائمة يمرّ ولو لم يكن جهة
// (قرار التطبيق بسياقه كما في رسائل المجموعات).
export const GAME_ACTIONS =
  ['invite','accept','decline','move','state','rematch','quit','hand',
   'commit','reveal'];
export const isValidGameId = id => /^[A-Za-z0-9_-]{4,64}$/.test(String(id || ''));
export async function gameTopicFor(recipientCode, gameId) {
  if (!isValidGameId(gameId)) return null;
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/game/' + gameId;
}
export async function gameTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode))) + '/game/+';
}
export async function gameHandTopicFor(recipientCode, gameId) {
  if (!isValidGameId(gameId)) return null;
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(recipientCode)))
    + '/game/' + gameId + '/hand';
}
export async function gameHandTopicPattern(myCode) {
  return 'familycall/v1/' + (await sha256Hex(normalizeCode(myCode)))
    + '/game/+/hand';
}
export function parseGameHandTopic(topic) {
  const m = /^familycall\/v1\/[0-9a-f]{64}\/game\/([A-Za-z0-9_-]{4,64})\/hand$/
    .exec(String(topic || ''));
  return m ? { gameId: m[1] } : null;
}
export function parseGameTopic(topic) {
  const m = /^familycall\/v1\/[0-9a-f]{64}\/game\/([A-Za-z0-9_-]{4,64})$/
    .exec(String(topic || ''));
  return m ? { gameId: m[1] } : null;
}
export function normalizeGamePlayers(players) {
  const seen = new Set(), out = [];
  for (const p of Array.isArray(players) ? players : []) {
    const code = normalizeCode(p && p.code);
    if (code.length < 8 || code.length > 16 || seen.has(code)) continue;
    seen.add(code);
    out.push({ code, name: String((p && p.name) || '').trim().slice(0, 60)
      || 'لاعب' });
  }
  return out.slice(0, 8);
}
export function gameMessage({ gameId, kind, action, state, move, players,
    host, groupId, accepted, status, from, fromName, ts }) {
  const m = { type:'game', v:2, gameId:String(gameId || ''),
    kind:String(kind || ''),
    action:String(action || ''), state: state || null,
    players: normalizeGamePlayers(players),
    host: normalizeCode(host), groupId: groupId ? String(groupId) : '',
    accepted: Array.isArray(accepted)
      ? accepted.map(normalizeCode).filter(Boolean) : [],
    status: status ? String(status) : '',
    from: normalizeCode(from), fromName: fromName || '',
    callId:'', ts: ts || 0 };
  if (move != null) m.move = move;
  return m;
}
export function isGameMessage(msg) {
  return !!msg && msg.type === 'game' && isValidGameId(msg.gameId)
    && typeof msg.kind === 'string' && msg.kind.length > 0
    && GAME_ACTIONS.includes(msg.action)
    && normalizeGamePlayers(msg.players).length >= 2;
}
/** التزام حجرة ورقة مقص: sha256(choice+salt) سداسي عشري. */
export async function rpsCommitHash(choice, salt) {
  return sha256Hex(String(choice) + String(salt));
}
export const GAME_LIMITS_TEXT =
  'الألعاب بين جهاتك ومجموعاتك فقط، وحالتها محفوظة مشفرة عند الوسيط '
  + 'حتى تُستأنف بعد الانقطاع وتُمْسح عند إنهائها. ألعاب المضيف الحاكم '
  + '(مسابقات/تخمين الكلمة/بطاقات الألوان/أوكي/دومينو/سودوكو/كلمات متقاطعة/رسم وتخمين/برا السالفة/حروف) تتوقف إن أغلق '
  + 'المضيف التطبيق حتى يعود. يدك الخاصة لا يراها إلا أنت والمضيف '
  + 'الذي وزّعها، وكلمة التخمين لا تُرسل أبدًا، وإجابات المسابقات '
  + 'ورميات النرد ملتزم بها بمشفّر قبل كشفها فلا تتغير بعد رؤية غيرها.';

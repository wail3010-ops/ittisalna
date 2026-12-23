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
async function keyFor(code) {
  const c = normalizeCode(code);
  if (!keyCache.has(c)) {
    const raw = await subtle.digest('SHA-256', enc.encode('FamilyCall-v1:' + c));
    keyCache.set(c, await subtle.importKey('raw', raw, { name: 'AES-GCM' }, false,
      ['encrypt', 'decrypt']));
  }
  return keyCache.get(c);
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
/** ندفع عبر ntfy فقط إن عرفنا موضوع الطرف ولم يكن في واجهة التطبيق الآن. */
export function shouldNtfyPush(topic, foregroundOnline) {
  return isValidNtfyTopic(topic) && !foregroundOnline;
}
/**
 * رسالة حضور مع موضوع ntfy (إن صالحًا). الحقل الإضافي آمن للخلف:
 * أندرويد والويب القديم يقرآن online/hidden/ts فقط ويتجاهلان الباقي.
 */
export function presenceMessage({ online, hidden, ts, ntfyTopic }) {
  const m = { type:'presence', online:!!online, hidden:!!hidden, ts:ts || 0 };
  if (isValidNtfyTopic(ntfyTopic)) m.ntfyTopic = ntfyTopic;
  return m;
}

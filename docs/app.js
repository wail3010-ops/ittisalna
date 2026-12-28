// «اتصالنا» — نسخة آيفون (ويب/PWA) متوافقة مع أندرويد v1.16+
// نفس البروتوكول: رمز دعوة، MQTT مشفر AES-GCM، WebRTC صوت Opus ~12kbps
// وفيديو اختياري قليل البيانات (~250kbps) بإعادة تفاوض video_offer/answer،
// دردشة نصية/صوتية محفوظة retained، حضور/يكتب، وضع داكن.
import * as P from './protocol.js';
import * as G from './games.js';
import { MqttWsClient, FEEDBACK_WSS_URL, FEEDBACK_TOPIC_PREFIX } from './mqtt.js';
import qrcode from './qrcode.js'; // مولّد QR محلي (MIT) — بلا أي CDN خارجي
import jsQR from './jsqr.js'; // قارئ QR محلي (Apache-2.0) لمسح سفاري/آيفون

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// ---------- الحالة المحلية ----------
const LS = 'ittisalna-web-v1';
let S = JSON.parse(localStorage.getItem(LS) || 'null') || {
  name:'', code:'', contacts:[], history:[], chats:{}, addRequests:[],
  handledAdds:{}, presenceCache:{}, theme:'system', showPresence:true,
  outgoingAdds:[], drafts:{}, ntfyTopic:'', pushSub:null, blocked:[],
  familyGroups:[], familyMembers:{}, familyDismissed:{},
  familyKnown:{}, familyAlerts:[],
  directoryEnabled:false, directoryNotifyNew:true, directoryMembers:[],
  directoryDismissed:[], directoryKnown:{ codes:[], initialDone:false },
  directoryAlerts:[], directoryPendingClear:false, contactsOnly:false,
  groups:[], groupChats:{}, groupInvites:[], groupHandled:{}, groupOutbox:[],
  pendingRejects:[], games:{}, gameScores:{}, gameSound:true,
  feedbackQueue:[], feedbackLast:0, feedbackDayStart:0, feedbackDayCount:0,
  locShare:false, locRecipients:[], sosRecipients:[], locReceived:{}
};
const save = () => { localStorage.setItem(LS, JSON.stringify(S)); if (typeof maybeTransferAuto === 'function') maybeTransferAuto(); };
if (!S.code) { S.code = P.generateCode(); save(); }
// موضوع ntfy السري لإشعارات آيفون عند إغلاق التطبيق (يُشارك مع الجهات
// فقط داخل الحضور المشفر؛ انظر بطاقة الإشعارات في الإعدادات ⚙️)
if (!P.isValidNtfyTopic(S.ntfyTopic)) { S.ntfyTopic = P.generateNtfyTopic(); save(); }
// اشتراك Web Push الخاص بي (إن فعّلته) — يُشارك مع الجهات داخل الحضور المشفر
S.pushSub = P.normalizePushSub(S.pushSub);
if (typeof S.gameSound !== 'boolean') S.gameSound = true; // أصوات الألعاب التعبيرية
// «تواصل معنا»: قائمة انتظار محلية + حد معدل (30 ثانية، 5/يوم)
if (!Array.isArray(S.feedbackQueue)) S.feedbackQueue = [];
S.feedbackQueue = S.feedbackQueue.filter(o => o && typeof o.id === 'string'
  && typeof o.message === 'string');
if (typeof S.feedbackLast !== 'number') S.feedbackLast = 0;
if (typeof S.feedbackDayStart !== 'number') S.feedbackDayStart = 0;
if (typeof S.feedbackDayCount !== 'number') S.feedbackDayCount = 0;
const myCode = () => P.normalizeCode(S.code);
// v51 موقع العائلة: مطفأ افتراضيًا، لا يُرسل شيء إلا بتفعيل المستخدم
if (typeof S.locShare !== 'boolean') S.locShare = false;
if (!Array.isArray(S.locRecipients)) S.locRecipients = [];
if (!Array.isArray(S.sosRecipients)) S.sosRecipients = [];
if (!S.locReceived || typeof S.locReceived !== 'object') S.locReceived = {};
// الحظر محلي فقط (localStorage): قائمة [{code,name,ts}] لا تُرسل لأحد
S.blocked = P.normalizeBlockedList(S.blocked, myCode());
const isBlocked = code => P.isBlockedCode(S.blocked, code);
const blockedBadge = code => isBlocked(code) ? ` <span class="blockedbadge">${P.BLOCKED_BADGE}</span>` : '';
function setBlocked(code, name, block) {
  code = P.normalizeCode(code);
  if (!code || code === myCode()) return;
  if (block) sendTypingStop(code); // قبل تفعيل الحظر حتى تصل فعلًا
  S.blocked = block
    ? P.withBlocked(S.blocked, { code, name: name || contactName(code), ts:Date.now() }, myCode())
    : P.withoutBlocked(S.blocked, code, myCode());
  if (block) {
    // طلب إضافة معلّق منه يختفي، وحضوره/«يكتب» يُخفى فورًا
    S.addRequests = S.addRequests.filter(r => r.code !== code);
    const r = presence[code]; if (r) { r.typingKind = ''; r.typingUntil = 0; }
    if (waiting && waiting.peer === code) { // منتظر محظور الآن: ارفضه بصمت
      const w = clearWaiting(null); endedCalls.add(w.callId); earlyIce.delete(w.callId);
      sendReject(code, w.callId, 'busy'); // محظور: busy لا declined
    }
    if (call.peer === code && call.state !== 'idle') hangupCall(); // إنهاء أي مكالمة جارية معه
    dropGamesWith(code); // ألعاب المحظور تختفي وتُمْسح حالتها المحفوظة عندي
    if (typeof gcall !== 'undefined' && gcall.state !== 'idle'
        && gcall.peers.has(code)) dropGroupPeer(code, 'left'); // حظر أثناء مكالمة جماعية: اقطع زوجه فقط
  }
  if (!block) subscribePresence(code); // عودة الحضور بعد إلغاء الحظر
  save(); render();
}
function confirmToggleBlock(code, name) {
  code = P.normalizeCode(code);
  const label = name || contactName(code);
  if (isBlocked(code)) {
    if (confirm(P.unblockConfirmText(label))) setBlocked(code, label, false);
  } else if (confirm(P.blockConfirmText(label))) setBlocked(code, label, true);
}
// مجموعة العائلة: مجموعاتي وأعضاؤها المعروفون والمتجاهَلون وتنبيهات
// المنضمين الجدد — كلها محلية، والبطاقات نفسها retained مشفرة برمز المجموعة
S.familyGroups = P.normalizeFamilyGroups(S.familyGroups);
S.familyDismissed = P.normalizeFamilyDismissed(S.familyDismissed);
if (!S.familyMembers || typeof S.familyMembers !== 'object') S.familyMembers = {};
if (!S.familyKnown || typeof S.familyKnown !== 'object') S.familyKnown = {};
if (!Array.isArray(S.familyAlerts)) S.familyAlerts = [];
for (const g of S.familyGroups) {
  const members = Array.isArray(S.familyMembers[g.code]) ? S.familyMembers[g.code] : [];
  S.familyMembers[g.code] = members.filter(m => P.isFamilyMemberMessage(m))
    .map(m => P.familyMemberMessage(m));
  const known = S.familyKnown[g.code] || {};
  S.familyKnown[g.code] = {
    codes: [...new Set((Array.isArray(known.codes) ? known.codes : [])
      .map(P.normalizeCode).filter(c => c.length >= 8))],
    initialDone: !!known.initialDone };
}
S.familyAlerts = S.familyAlerts.filter(a => a
  && S.familyGroups.some(g => g.code === P.normalizeCode(a.groupCode))
  && P.normalizeCode(a.code).length >= 8);
const familyGroup = code =>
  S.familyGroups.find(g => g.code === P.normalizeCode(code)) || null;
// دليل المسجلين العالمي: اختياري ومطفأ افتراضيًا؛ بطاقتي retained
// مشفرة، والأعضاء المعروفون/المتجاهَلون/التنبيهات محلية فقط
S.directoryEnabled = S.directoryEnabled === true;
S.directoryNotifyNew = S.directoryNotifyNew !== false;
S.directoryMembers = (Array.isArray(S.directoryMembers) ? S.directoryMembers : [])
  .filter(m => P.isDirectoryMemberMessage(m))
  .map(m => P.directoryMemberMessage(m));
S.directoryDismissed = P.normalizeDirectoryDismissed(S.directoryDismissed);
{
  const known = S.directoryKnown || {};
  S.directoryKnown = {
    codes: [...new Set((Array.isArray(known.codes) ? known.codes : [])
      .map(P.normalizeCode).filter(c => c.length >= 8))],
    initialDone: !!known.initialDone };
}
S.directoryAlerts = (Array.isArray(S.directoryAlerts) ? S.directoryAlerts : [])
  .filter(a => a && P.normalizeCode(a.code).length >= 8);
S.directoryPendingClear = S.directoryPendingClear === true;
// «جهاتي فقط»: يُفعَّل تلقائيًا عند تشغيل الدليل؛ ومن كان الدليل
// مفعّلًا عنده قبل وجود الوضع يُفعَّل له عند أول فتح بعد التحديث.
S.contactsOnly = P.contactsOnlyInitialState(S.contactsOnly, S.directoryEnabled);
S.addRequests = P.normalizeAddRequests(S.addRequests, myCode());
// المجموعات (دردشة جماعية حتى 20 + مكالمة mesh حتى 6): محلية،
// والرسائل fan-out مشفرة لكل عضو على موضوع دردشته retained نفسه.
S.groups = P.normalizeGroups(S.groups);
if (!S.groupChats || typeof S.groupChats !== 'object') S.groupChats = {};
for (const g of S.groups)
  if (!Array.isArray(S.groupChats[g.groupId])) S.groupChats[g.groupId] = [];
S.groupInvites = P.normalizeGroupInvites(S.groupInvites, myCode())
  .filter(inv => !S.groups.some(g => g.groupId === inv.groupId));
if (!S.groupHandled || typeof S.groupHandled !== 'object') S.groupHandled = {};
if (!Array.isArray(S.groupOutbox)) S.groupOutbox = [];
// رفض معلّق محفوظ محليًا (v1.29): ينجو من إعادة تحميل الصفحة ويُعاد
// نشره حتى يؤكده المتصل أو يقدُم عن 60 ثانية فيُحذف وتُمْسح نسخته.
S.pendingRejects = (Array.isArray(S.pendingRejects) ? S.pendingRejects : [])
  .filter(r => r && P.normalizeCode(r.to).length >= 8 && P.isValidCallId(r.callId)
    && Number(r.ts) > 0)
  .map(r => ({ to:P.normalizeCode(r.to), callId:r.callId,
    reason:r.reason === 'busy' ? 'busy' : 'declined', ts:Number(r.ts) }));
if (!S.handledAdds || typeof S.handledAdds !== 'object') S.handledAdds = {};
// الألعاب: ألعاب نشطة/دعوات محليًا + نقاط متراكمة لكل لعبة
if (!S.games || typeof S.games !== 'object' || Array.isArray(S.games)) S.games = {};
for (const [id, g] of Object.entries(S.games))
  // لعبة مُزالة (شطرنج) تبقى محفوظة لتظهر برسالة الإزالة وزر حذف
  if (!g || (!G.isGameKind(g.kind) && !G.isRemovedGameKind(g.kind))
      || !Array.isArray(g.players)
      || g.status === 'quit') delete S.games[id];
if (!S.gameScores || typeof S.gameScores !== 'object') S.gameScores = {};
const isContact = code => P.isContactCode(S.contacts, code);
const contactName = code => (S.contacts.find(c => c.code === P.normalizeCode(code)) || {}).name || 'متصل جديد';
function upsertContact(name, code) {
  code = P.normalizeCode(code); if (!code || code === myCode()) return;
  const c = S.contacts.find(x => x.code === code);
  if (c) { if (name) c.name = name; } else S.contacts.push({ name: name || 'متصل جديد', code });
  save(); subscribePresence(code);
}
function addHistory(name, code, kind, dur=0, groupId='') {
  S.history.unshift({ name, code: P.normalizeCode(code), kind, time: Date.now(), dur,
    ...(groupId ? { groupId } : {}) });
  S.history = S.history.slice(0, 200); save();
}

// ---------- IndexedDB للرسائل الصوتية ----------
const idb = new Promise((res, rej) => {
  const r = indexedDB.open('ittisalna', 2);
  r.onupgradeneeded = () => { const db = r.result;
    if (!db.objectStoreNames.contains('voice')) db.createObjectStore('voice');
    if (!db.objectStoreNames.contains('media')) db.createObjectStore('media'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function voicePut(id, blob) { const db = await idb; return new Promise(res => {
  const tx = db.transaction('voice','readwrite'); tx.objectStore('voice').put(blob, id);
  tx.oncomplete = res; tx.onerror = res; }); }
async function voiceGet(id) { const db = await idb; return new Promise(res => {
  const q = db.transaction('voice').objectStore('voice').get(id);
  q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }); }
// وسائط الدردشة (صورة/فيديو/مستند) تُحفظ محليًا بمفتاح mediaId
async function mediaPut(id, blob) { const db = await idb; return new Promise(res => {
  const tx = db.transaction('media','readwrite'); tx.objectStore('media').put(blob, id);
  tx.oncomplete = res; tx.onerror = res; }); }
async function mediaGet(id) { const db = await idb; return new Promise(res => {
  const q = db.transaction('media').objectStore('media').get(id);
  q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }); }
const mediaUrls = {}; // mediaId -> object URL (يُبنى من IndexedDB عند الحاجة)
async function ensureMediaUrl(m) {
  if (!m.mediaId || mediaUrls[m.mediaId]) return mediaUrls[m.mediaId] || '';
  const blob = await mediaGet(m.mediaId);
  if (!blob) return '';
  mediaUrls[m.mediaId] = URL.createObjectURL(blob);
  if (ui.chatPeer === m.peer || (m.groupId && ui.chatGroup === m.groupId)) renderChat();
  return mediaUrls[m.mediaId];
}

// ---------- المظهر ----------
function applyTheme() {
  const dark = S.theme === 'dark' || (S.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);

// ---------- MQTT ----------
let mqtt = null, connected = false, reconnectTimer = null, msgQueue = Promise.resolve();
const presence = {}; // code -> {online,hidden,ts,lastSeen,receivedAt,retained,typingKind,typingUntil,known}
for (const [code, r] of Object.entries(S.presenceCache)) presence[code] = { ...r, retained:true, receivedAt:0, known:true, typingKind:'', typingUntil:0 };

let sendQueue = Promise.resolve();
function enqueueSend(run) {
  const result = sendQueue.then(run, run);
  sendQueue = result.catch(() => {});
  return result;
}
// جزء وسائط خام مشفر (بلا JSON) على موضوعه retained، بنفس تسلسل الإرسال
function sendRawEncrypted(toCode, bytes, topic) {
  return enqueueSend(async () => {
    const payload = await P.encryptBytes(toCode, bytes);
    const ok = !!(mqtt && mqtt.publish(topic, payload, true));
    P.firestoreMirror(toCode, topic, payload, true);
    return ok;
  });
}
function sendEncrypted(toCode, msg, topic, retained=false) {
  // تسلسل الإرسال: العرض/الجواب يجب أن يُنشر قبل مرشحات ICE،
  // وإلا حذفها الطرف الآخر لأنها وصلت قبل معرفة المكالمة.
  const run = async () => {
    msg.from = myCode(); msg.fromName = S.name || 'مستخدم آيفون'; msg.callId = msg.callId ?? '';
    if (!msg.ts) msg.ts = Date.now();
    const payload = await P.encryptMessage(toCode, msg);
    const ok = !!(mqtt && mqtt.publish(topic, payload, retained));
    if (msg.type !== 'typing') P.firestoreMirror(toCode, topic, payload, retained);
    return ok;
  };
  const result = sendQueue.then(run, run);
  sendQueue = result.catch(() => {});
  return result;
}
const sendInbox = (to, msg) => P.topicFor(to).then(t => sendEncrypted(to, msg, t, false));
async function clearRetained(topic) { if (mqtt && connected) mqtt.publish(topic, new Uint8Array(0), true); }
// طابور رفض معلّق محفوظ في localStorage (كأندرويد v1.29): يُكتب
// قبل النشر، ويُعاد نشره كل 5 ثوانٍ وعند عودة الاتصال حتى يصل
// bye_ack من المتصل أو يقدُم عن 60 ثانية فيُحذف وتُمْسح نسخته
// المحفوظة — فانقطاع لحظي/نصف مفتوح عند أي طرف لا يضيّع «تم الرفض».
let rejectRepeatTimer = null;
function queuePendingReject(to, cid, reason, ts) {
  if (!to || !cid) return;
  S.pendingRejects = (S.pendingRejects || []).filter(r => r.callId !== cid);
  S.pendingRejects.push({ to:P.normalizeCode(to), callId:cid,
    reason:reason === 'busy' ? 'busy' : 'declined', ts });
  save(); scheduleRejectRepeats();
}
function removePendingReject(cid) {
  const before = (S.pendingRejects || []).length;
  S.pendingRejects = (S.pendingRejects || []).filter(r => r.callId !== cid);
  if (S.pendingRejects.length !== before) save();
}
function scheduleRejectRepeats() {
  if (rejectRepeatTimer || !(S.pendingRejects || []).length) return;
  rejectRepeatTimer = setTimeout(() => {
    rejectRepeatTimer = null; flushPendingRejects();
  }, 5000);
}
function flushPendingRejects() {
  const now = Date.now();
  for (const r of [...(S.pendingRejects || [])]) {
    if (now - r.ts > P.REJECT_MAX_AGE_MS) { // قديم: احذفه وامسح نسخته
      removePendingReject(r.callId);
      P.rejectTopicFor(r.to, r.callId).then(t => { if (t) clearRetained(t); });
    } else publishRejectCopies(r.to, r.callId, r.reason, r.ts);
  }
  scheduleRejectRepeats();
}
/** مسح العرض المحفوظ لهذه المكالمة عند مستقبِله حتى لا يُعاد/يرنّ. */
function clearRetainedOffer(recipientCode, cid) {
  P.callTopicFor(recipientCode, cid).then(t => { if (t) clearRetained(t); });
}
/** نشر الرفض retained على موضوع المكالمة عند المتصل (أندرويد v1.29).
 * خارج طابور الإرسال عمدًا: لا ينتظر تشفير دردشة/وسائط سابقة، ولا
 * ترتيب يلزمه (العرض وصلنا أصلًا). */
function publishRetainedReject(to, cid, reason, ts) {
  return (async () => {
    const topic = await P.rejectTopicFor(to, cid);
    if (!topic) return false;
    const payload = await P.encryptMessage(to, P.rejectMessage({
      callId:cid, from:myCode(), fromName:S.name || 'مستخدم آيفون',
      reason, ts:ts || Date.now() }));
    return !!(mqtt && mqtt.publish(topic, payload, true));
  })().catch(() => false);
}
/** نسخ الرفض الثلاث بنفس ts الأصلي: بريد + bye محفوظ (قديم) +
 * call/<callId>/reject محفوظ (v1.29) يصل المتصل ولو أعاد الاتصال. */
function publishRejectCopies(to, cid, reason, ts) {
  const m = { type:'reject', callId:cid, reason, ts };
  sendInbox(to, { ...m });
  P.byeTopicFor(to, myCode()).then(t => sendEncrypted(to, { ...m }, t, true));
  publishRetainedReject(to, cid, reason, ts);
}
/** الرفض الوحيد لكل الحالات: يدوي declined، ومشغول/محظور/«جهاتي
 * فقط» busy. يُحفظ في الطابور أولًا ثم يُنشر ويُكرر حتى التأكيد. */
function sendReject(to, cid, reason, ts = Date.now()) {
  if (!to || !cid) return;
  queuePendingReject(to, cid, reason, ts);
  publishRejectCopies(to, cid, reason, ts);
  clearRetainedOffer(myCode(), cid); // عرض موجّه لي: عولج، لا يُعاد
}
scheduleRejectRepeats(); // رفض معلّق من جلسة سابقة
async function subscribePresence(code) {
  if (isBlocked(code)) return; // حضور المحظور مخفي: لا نشترك فيه أصلًا
  if (mqtt && connected) mqtt.subscribe([await P.presenceTopicFor(code)]);
}

// ---------- مجموعة العائلة ----------
const familyHashToGroup = new Map(); // sha256(groupCode) -> groupCode
const familyMemberHashToCode = new Map(); // groupCode|sha256(memberCode) -> memberCode
const familySyncTimers = {};
async function refreshFamilyTopicMap() {
  familyHashToGroup.clear();
  for (const g of S.familyGroups)
    familyHashToGroup.set(await P.sha256Hex(g.code), g.code);
}
function beginFamilyInitialSync(group) {
  const known = S.familyKnown[group.code]
    || (S.familyKnown[group.code] = { codes:[], initialDone:false });
  if (known.initialDone || familySyncTimers[group.code]) return;
  // الأعضاء الحاليون يصلون retained دفعة واحدة بعد الاشتراك؛ ننتظر
  // اكتمال الدفعة حتى لا يُنبَّه عن كل عضو قديم كأنه منضم جديد.
  familySyncTimers[group.code] = setTimeout(() => {
    delete familySyncTimers[group.code];
    const k = S.familyKnown[group.code];
    if (!k || k.initialDone) return;
    k.codes = [...new Set([...k.codes, myCode(),
      ...(S.familyMembers[group.code] || []).map(m => m.code)])];
    k.initialDone = true; save(); refreshContactsSettings();
  }, 5000);
}
async function publishFamilyMember(group) {
  if (!mqtt || !connected || !S.name) return false;
  const topic = await P.familyMemberTopicFor(group.code, myCode());
  const payload = await P.encryptFamilyMessage(group.code,
    { name:S.name, code:myCode(), ts:Date.now() });
  return !!(mqtt && mqtt.publish(topic, payload, true));
}
async function subscribeFamilyGroup(group) {
  await refreshFamilyTopicMap();
  if (mqtt && connected) {
    beginFamilyInitialSync(group);
    const pattern = await P.familyMemberTopicPattern(group.code);
    if (!mqtt.topics.includes(pattern)) mqtt.subscribe([pattern]);
    await publishFamilyMember(group);
  }
}
async function publishAllFamilyMembers() {
  await refreshFamilyTopicMap();
  for (const g of S.familyGroups) {
    beginFamilyInitialSync(g);
    await publishFamilyMember(g);
  }
}
async function clearPendingFamilyLeaves() {
  const pending = Array.isArray(S.familyPendingLeaves) ? S.familyPendingLeaves : [];
  if (!pending.length || !mqtt || !connected) return;
  S.familyPendingLeaves = [];
  for (const code of pending)
    if (!familyGroup(code))
      clearRetained(await P.familyMemberTopicFor(code, myCode()));
  save();
}
async function handleFamilyMember(topic, payload) {
  const parsed = P.parseFamilyMemberTopic(topic);
  if (!parsed) return;
  if (!familyHashToGroup.size) await refreshFamilyTopicMap();
  const groupCode = familyHashToGroup.get(parsed.groupHash);
  const group = groupCode && familyGroup(groupCode);
  if (!group) return; // مجموعة غادرناها: تجاهل ما يصل من اشتراك قديم
  const mapKey = groupCode + '|' + parsed.memberHash;
  if (!payload.length) { // عضو غادر: بطاقته المحفوظة مُسحت
    const code = familyMemberHashToCode.get(mapKey);
    if (code) {
      S.familyMembers[groupCode] = (S.familyMembers[groupCode] || [])
        .filter(m => m.code !== code);
      const known = S.familyKnown[groupCode];
      if (known) known.codes = known.codes.filter(c => c !== code);
      S.familyAlerts = S.familyAlerts.filter(a =>
        !(a.groupCode === groupCode && a.code === code));
      save(); refreshContactsSettings();
    }
    return;
  }
  const member = await P.decryptFamilyMessage(groupCode, payload);
  if (!member) return;
  // البطاقة يجب أن تكون على موضوع صاحبها فعلًا، لا منتحلة لرمز غيره
  if (await P.sha256Hex(member.code) !== parsed.memberHash) return;
  familyMemberHashToCode.set(mapKey, member.code);
  const members = S.familyMembers[groupCode] || (S.familyMembers[groupCode] = []);
  const old = members.find(m => m.code === member.code);
  if (old) Object.assign(old, member); else members.push(member);
  const known = S.familyKnown[groupCode]
    || (S.familyKnown[groupCode] = { codes:[], initialDone:false });
  const isNew = !known.codes.includes(member.code);
  if (isNew) known.codes.push(member.code);
  const dismissed = (S.familyDismissed[groupCode] || []).includes(member.code);
  if (isNew && known.initialDone && member.code !== myCode()
      && !S.contacts.some(c => c.code === member.code)
      && !isBlocked(member.code) && !dismissed
      && !S.familyAlerts.some(a => a.groupCode === groupCode && a.code === member.code)) {
    S.familyAlerts.push({ groupCode, groupName:group.name,
      code:member.code, name:member.name, ts:Date.now() });
    notify('👨‍👩‍👧 مجموعة العائلة',
      `انضم ${member.name} إلى مجموعة ${group.name} — هل تريد إضافته؟`,
      { tag:'family-' + groupCode + '-' + member.code, peer:'', kind:'add' });
  }
  save(); refreshContactsSettings();
}
function joinFamilyGroup(name, code) {
  code = P.normalizeCode(code);
  if (!P.isValidFamilyCode(code)) { alert('رمز المجموعة غير صحيح: 16 خانة بصيغة XXXX-XXXX-XXXX-XXXX'); return false; }
  const existing = familyGroup(code);
  if (existing) {
    if (name) existing.name = String(name).trim().slice(0, 60) || existing.name;
  } else {
    S.familyGroups.push({ name:String(name || '').trim().slice(0, 60) || 'مجموعة العائلة', code });
    S.familyMembers[code] = S.familyMembers[code] || [];
    S.familyKnown[code] = S.familyKnown[code] || { codes:[], initialDone:false };
  }
  S.familyPendingLeaves = (S.familyPendingLeaves || []).filter(c => c !== code);
  save();
  subscribeFamilyGroup(familyGroup(code));
  if (ui.tab !== 'settings') ui.tab = 'contacts';
  ui.chatPeer = null; render();
  return true;
}
async function leaveFamilyGroup(code) {
  code = P.normalizeCode(code);
  const group = familyGroup(code);
  if (!group) return;
  if (!confirm(`مغادرة مجموعة «${group.name}»؟ ستُمسح بطاقتك منها ولن تصلك اقتراحات أعضائها.`)) return;
  // امسح بطاقتي المحفوظة؛ وإن كنت غير متصل تُمسح عند أول اتصال قادم
  const topic = await P.familyMemberTopicFor(code, myCode());
  if (mqtt && connected) clearRetained(topic);
  else {
    S.familyPendingLeaves = [...new Set([...(S.familyPendingLeaves || []), code])];
  }
  clearTimeout(familySyncTimers[code]); delete familySyncTimers[code];
  S.familyGroups = S.familyGroups.filter(g => g.code !== code);
  delete S.familyMembers[code]; delete S.familyKnown[code];
  delete S.familyDismissed[code];
  S.familyAlerts = S.familyAlerts.filter(a => a.groupCode !== code);
  save(); refreshFamilyTopicMap(); render();
}
function dismissFamilySuggestion(groupCodes, code) {
  code = P.normalizeCode(code);
  for (const g of groupCodes || []) {
    const list = S.familyDismissed[g] || (S.familyDismissed[g] = []);
    if (!list.includes(code)) list.push(code);
  }
  S.familyAlerts = S.familyAlerts.filter(a => a.code !== code);
  save(); refreshContactsSettings();
}
function addFamilySuggestion(name, code) {
  code = P.normalizeCode(code);
  if (isBlocked(code)) { alert('🚫 هذا الشخص محظور عندك — ألغِ الحظر من الجهات أولًا'); return; }
  upsertContact(name, code); sendAddRequest(code);
  S.familyAlerts = S.familyAlerts.filter(a => a.code !== code);
  save(); render();
}

// ---------- دليل المسجلين العالمي ----------
// اختياري ومطفأ افتراضيًا: لا اشتراك ولا نشر إلا عند التفعيل الصريح.
// الإضافة من الاقتراح ترسل طلب إضافة عاديًا، وللطرف الآخر قبول/تجاهل.
const directoryHashToCode = new Map(); // sha256(memberCode) -> memberCode
const gatedMediaIds = new Set(); // وسائط حجبها «جهاتي فقط»: أجزاؤها تُمسح ولا تُحفظ
let directorySyncTimer = null;
function beginDirectoryInitialSync() {
  if (!S.directoryEnabled || S.directoryKnown.initialDone
      || directorySyncTimer) return;
  // البطاقات الحالية تصل retained دفعة واحدة بعد الاشتراك؛ ننتظر
  // اكتمالها (15 ثانية) حتى لا يُنبَّه عن كل مسجّل قديم كأنه جديد.
  directorySyncTimer = setTimeout(() => {
    directorySyncTimer = null;
    if (!S.directoryEnabled || S.directoryKnown.initialDone) return;
    S.directoryKnown.codes = [...new Set([...S.directoryKnown.codes,
      myCode(), ...S.directoryMembers.map(m => m.code)])];
    S.directoryKnown.initialDone = true; save(); refreshContactsSettings();
  }, P.DIRECTORY_INITIAL_SYNC_MS);
}
async function publishDirectoryMember() {
  if (!S.directoryEnabled || !mqtt || !connected || !S.name) return false;
  const topic = await P.directoryMemberTopicFor(myCode());
  const payload = await P.encryptDirectoryMessage(
    { name:S.name, code:myCode(), ts:Date.now() });
  return !!(mqtt && mqtt.publish(topic, payload, true));
}
async function subscribeDirectory() {
  if (!S.directoryEnabled || !mqtt || !connected) return;
  beginDirectoryInitialSync();
  mqtt.subscribe([P.DIRECTORY_MEMBER_PATTERN]);
  await publishDirectoryMember();
}
async function clearDirectoryCard() {
  // مسح بطاقتي المحفوظة؛ وإن كنت غير متصل تُمسح عند أول اتصال قادم
  if (mqtt && connected) {
    clearRetained(await P.directoryMemberTopicFor(myCode()));
    S.directoryPendingClear = false;
  } else S.directoryPendingClear = true;
  save();
}
async function clearPendingDirectoryClear() {
  if (!S.directoryPendingClear || S.directoryEnabled
      || !mqtt || !connected) return;
  clearRetained(await P.directoryMemberTopicFor(myCode()));
  S.directoryPendingClear = false; save();
}
async function setDirectoryEnabled(on) {
  if (on && !S.directoryEnabled
      && !confirm('تفعيل «إظهاري في دليل المسجلين»؟\n' + P.DIRECTORY_PRIVACY_TEXT))
    return;
  S.directoryEnabled = !!on;
  if (on) {
    // الدليل يعرض اسمي ورمزي: «جهاتي فقط» يُفعَّل تلقائيًا معه حتى
    // لا يتصل بي أو يراسلني مباشرة من لم أقبل إضافته.
    S.contactsOnly = true;
    S.directoryPendingClear = false; save();
    await subscribeDirectory();
  } else {
    clearTimeout(directorySyncTimer); directorySyncTimer = null;
    if (mqtt) mqtt.unsubscribe([P.DIRECTORY_MEMBER_PATTERN]);
    await clearDirectoryCard();
  }
  save(); refreshContactsSettings();
}
// ---------- وضع «جهاتي فقط» ----------
// مفتاحه في الإعدادات ⚙️؛ إيقافه والدليل مفعّل يحتاج تأكيدًا بتحذير صريح،
// وإيقافه يعيد التواصل المفتوح كما كان (المحاولات المحجوبة لا تُعاد).
function setContactsOnly(on) {
  if (!on && S.contactsOnly && S.directoryEnabled
      && !confirm(P.CONTACTS_ONLY_OFF_WARNING)) return;
  S.contactsOnly = !!on; save();
  if (on) {
    // رنين/انتظار جارٍ من غير جهة لحظة التفعيل: يُرفض بصمت ويتحول
    // لطلب معلّق، حتى لا يستمر رنين من ليس في الجهات والوضع مفعّل.
    if (waiting && !isContact(waiting.peer)) {
      const w = clearWaiting(null);
      queuePendingAddRequest(w.peer, w.peerName, Date.now(), 'call', false);
      sendReject(w.peer, w.callId, 'busy'); // «جهاتي فقط»: busy
    }
    if (call.state === 'ringing' && !isContact(call.peer)) {
      queuePendingAddRequest(call.peer, call.peerName, Date.now(), 'call', false);
      sendHangupRepeated(call.peer, call.callId, 'reject', 'busy');
      endCallLocal('', null, false); // بلا سجل: لم ترنّ فعليًا بعد التفعيل
    }
  }
  render();
}
async function handleDirectoryMember(topic, payload) {
  const parsed = P.parseDirectoryMemberTopic(topic);
  if (!parsed || !S.directoryEnabled) return;
  if (!payload.length) { // عضو أوقف الدليل: بطاقته المحفوظة مُسحت
    const code = directoryHashToCode.get(parsed.memberHash);
    if (code) {
      S.directoryMembers = S.directoryMembers.filter(m => m.code !== code);
      S.directoryKnown.codes =
        S.directoryKnown.codes.filter(c => c !== code);
      S.directoryAlerts = S.directoryAlerts.filter(a => a.code !== code);
      save(); refreshContactsSettings();
    }
    return;
  }
  const member = await P.decryptDirectoryMessage(payload);
  if (!member) return;
  // البطاقة يجب أن تكون على موضوع صاحبها فعلًا، لا منتحلة لرمز غيره
  if (await P.sha256Hex(member.code) !== parsed.memberHash) return;
  directoryHashToCode.set(parsed.memberHash, member.code);
  const old = S.directoryMembers.find(m => m.code === member.code);
  if (old) Object.assign(old, member); else S.directoryMembers.push(member);
  const isNew = !S.directoryKnown.codes.includes(member.code);
  if (isNew) S.directoryKnown.codes.push(member.code);
  if (isNew && S.directoryKnown.initialDone && S.directoryNotifyNew
      && member.code !== myCode()
      && !S.contacts.some(c => c.code === member.code)
      && !isBlocked(member.code)
      && !S.directoryDismissed.includes(member.code)
      && !S.directoryAlerts.some(a => a.code === member.code)) {
    S.directoryAlerts.push({ code:member.code, name:member.name, ts:Date.now() });
    notify('🌐 دليل المسجلين',
      `سجّل ${member.name} في اتصالنا — هل تريد إضافته؟`,
      { tag:'directory-' + member.code, peer:'', kind:'add' });
  }
  save(); refreshContactsSettings();
}
function dismissDirectorySuggestion(code) {
  code = P.normalizeCode(code);
  if (!S.directoryDismissed.includes(code)) S.directoryDismissed.push(code);
  S.directoryAlerts = S.directoryAlerts.filter(a => a.code !== code);
  save(); refreshContactsSettings();
}
function addDirectorySuggestion(name, code) {
  code = P.normalizeCode(code);
  if (isBlocked(code)) { alert('🚫 هذا الشخص محظور عندك — ألغِ الحظر من الجهات أولًا'); return; }
  // إضافة = طلب إضافة عادي؛ للطرف الآخر حرية القبول أو التجاهل
  upsertContact(name, code); sendAddRequest(code);
  S.directoryAlerts = S.directoryAlerts.filter(a => a.code !== code);
  save(); render();
}

let firestorePolling = false;
function startFirestorePoll() {
  if (firestorePolling) return;
  firestorePolling = true;
  (async () => {
    let failures = 0;
    while (firestorePolling) {
      let ok = false;
      try {
        ok = myCode() ? await P.firestorePoll(myCode(), (topic, payload, retained) => {
          msgQueue = msgQueue.then(() => handleMqttMessage(topic, payload, retained)).catch(() => {});
          return msgQueue;
        }) : true;
      } catch (e) {}
      failures = ok ? 0 : Math.min(failures + 1, 5);
      const delay = Math.min((connected ? 15000 : 3000) * (1 << failures), 120000);
      await new Promise(r => setTimeout(r, delay));
    }
  })();
}
async function connectMqtt() {
  startFirestorePoll();
  if (mqtt && (connected)) return;
  const topics = [await P.topicFor(myCode()), await P.addTopicPattern(myCode()),
    await P.byeTopicPattern(myCode()), await P.rejectTopicPattern(myCode()),
    await P.chatTopicPattern(myCode()),
    await P.readTopicPattern(myCode()), await P.mediaTopicPattern(myCode()),
    await P.gameTopicPattern(myCode()),
    await P.gameHandTopicPattern(myCode())];
  for (const c of S.contacts) if (!isBlocked(c.code)) topics.push(await P.presenceTopicFor(c.code));
  await refreshFamilyTopicMap();
  for (const g of S.familyGroups) topics.push(await P.familyMemberTopicPattern(g.code));
  if (S.directoryEnabled) topics.push(P.DIRECTORY_MEMBER_PATTERN);
  const client = new MqttWsClient(P.BROKER_WSS_URL, {
    onConnected: async () => {
      if (mqtt !== client) return; // عميل قديم، تجاهل
      connected = true; renderStatus();
      for (const code of S.outgoingAdds.splice(0)) sendAddRequest(code);
      save();
      if (hangup.callId) sendHangupOnce();
      flushPendingRejects();
      flushOutbox(); flushGameClears(); publishPresence();
      clearPendingFamilyLeaves(); publishAllFamilyMembers();
      clearPendingDirectoryClear(); subscribeDirectory();
    },
    onDisconnected: () => { if (mqtt !== client) return;
      connected = false; renderStatus();
      // أول مزامنة مجموعة لم تكتمل: أعدها عند عودة الاتصال حتى لا
      // يُنبَّه عن أعضاء قدامى وصلوا متأخرين كأنهم منضمون جدد
      for (const code of Object.keys(familySyncTimers)) {
        clearTimeout(familySyncTimers[code]); delete familySyncTimers[code];
      }
      clearTimeout(directorySyncTimer); directorySyncTimer = null;
      clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connectMqtt, 3000); },
    onMessage: (topic, payload, retained) => {
      // معالجة متسلسلة: فك التشفير غير المتزامن قد يقدّم ICE على العرض
      msgQueue = msgQueue.then(() => handleMqttMessage(topic, payload, retained)).catch(() => {});
    }
  });
  mqtt = client;
  // وصية الحضور: غير متصل بلا وقت (ts=0) كما أندرويد، لكنها تحمل
  // موضوع ntfy حتى يعرفه المتصلون بنا ونحن مغلقون فيدفعوا إشعارًا.
  const willMsg = { ...P.presenceMessage({ online:false, hidden:!S.showPresence,
      ts:0, ntfyTopic:S.ntfyTopic, pushSub:S.pushSub }),
    from:myCode(), fromName:S.name || '', callId:'' };
  mqtt.setWill(await P.presenceTopicFor(myCode()), await P.encryptMessage(myCode(), willMsg), true);
  mqtt.connectAndSubscribe(topics);
}

async function handleMqttMessage(topic, payload, retained) {
  if (P.parseDirectoryMemberTopic(topic)) { // بطاقة دليل أو مسحها عند الإيقاف
    await handleDirectoryMember(topic, payload); return;
  }
  if (P.parseFamilyMemberTopic(topic)) { // بطاقة عضو أو مسحها عند مغادرته
    await handleFamilyMember(topic, payload); return;
  }
  const rejectPart = P.parseRejectTopic(topic);
  if (rejectPart) { // رفض محفوظ لمكالمة أنا بدأتها (v1.29)
    if (!payload.length) return; // صدى مسحنا للنسخة المحفوظة
    const rmsg = await P.decryptMessage(myCode(), payload);
    if (!rmsg) { clearRetained(topic); return; }
    handleRetainedReject(rmsg, topic, rejectPart);
    return;
  }
  const gameHandPart = P.parseGameHandTopic(topic);
  if (gameHandPart) { // يدي الخاصة المحفوظة لي وحدي
    if (!payload.length) return;
    const hmsg = await P.decryptMessage(myCode(), payload);
    if (hmsg && hmsg.type === 'game') await handleGameMsg(hmsg, true);
    return;
  }
  const gamePart = P.parseGameTopic(topic);
  if (gamePart) { // آخر حالة لعبة محفوظة لي (استئناف بعد انقطاع)
    if (!payload.length) return; // صدى مسح عند quit
    const gmsg = await P.decryptMessage(myCode(), payload);
    if (gmsg && gmsg.type === 'game') await handleGameMsg(gmsg, true);
    return;
  }
  if (!payload.length) return;
  const mediaPart = P.parseMediaTopic(topic);
  if (mediaPart) { // جزء وسائط خام مشفر بمفتاح رمزي
    const bytes = await P.decryptBytes(myCode(), payload);
    if (bytes) onMediaChunk(mediaPart.mediaId, mediaPart.index, bytes);
    return;
  }
  if (topic.endsWith('/presence')) {
    for (const c of S.contacts) {
      if (isBlocked(c.code)) continue; // حضور المحظور مخفي تمامًا
      const msg = await P.decryptMessage(c.code, payload);
      if (msg && msg.type === 'presence') { handlePresence(c.code, msg, retained); return; }
    }
    return;
  }
  const msg = await P.decryptMessage(myCode(), payload);
  if (!msg) return;
  const from = P.normalizeCode(msg.from), fromName = msg.fromName || 'متصل جديد';
  // المجموعات أولًا: قرارها الخاص (محظور مخفي، دعوة غير جهة في
  // «جهاتي فقط» طلب معلّق، عضو مجموعة مقبولة يمر ولو لم يكن جهة).
  if (msg.type === 'group_msg') { await handleGroupMsg(msg, from, fromName); return; }
  if (msg.type === 'group_ack') { handleGroupAck(msg, from); return; }
  if (P.GROUP_CALL_SIGNAL_TYPES.includes(msg.type)) {
    await handleGroupCallSignal(msg, from, fromName); return; }
  if (msg.type === 'game') { await handleGameMsg(msg, false); return; }
  if ((msg.type === 'chat_chunk' || msg.type === 'media_req') && msg.groupId) {
    if (!isBlocked(from)) handleChat(msg, from, fromName);
    return; }
  if (P.incomingBlockedAction(S.blocked, from) === 'ignore'
      && ['offer','add_request','typing','contact','media','media_req','group_msg','group_offer'].includes(msg.type)
      || isBlocked(from) && msg.type && msg.type.startsWith('chat')) {
    // محظور: مكالمة تُرفض تلقائيًا بصمت (لا رنين/إشعار/سجل)، ورسائل/
    // وسائط/طلب إضافة تُتجاهل بلا إشعار ولا تأكيد استلام/قراءة.
    if (msg.type === 'offer' && msg.callId && !endedCalls.has(msg.callId)) {
      endedCalls.add(msg.callId); earlyIce.delete(msg.callId);
      sendReject(from, msg.callId, 'busy'); // محظور/«جهاتي فقط»: busy لا declined
    } else if (msg.type === 'add_request') {
      S.handledAdds[from] = Math.max(S.handledAdds[from] || 0, msg.ts || Date.now());
      save(); clearAddRequest(from);
    } else if (msg.type === 'media' && P.isMediaMessage(msg)) {
      // امسح الوصف وأجزاءه المحفوظة حتى لا تُعاد عند كل اتصال
      clearRetained(await P.chatTopicFor(myCode(), from, msg.msgId));
      for (let i = 0; i < msg.chunks; i++)
        clearRetained(await P.mediaTopicFor(myCode(), msg.mediaId, i));
      delete pendingMedia[msg.mediaId];
    } else if (msg.type === 'chat_read') {
      clearRetained(await P.readTopicFor(myCode(), from));
    } else if (msg.type === 'chat' || msg.type === 'contact' || msg.type === 'chat_chunk') {
      const id = msg.msgId || msg.id;
      if (id) clearRetained(await P.chatTopicFor(myCode(), from,
        msg.type === 'chat_chunk' ? id + '-' + msg.idx : id));
    }
    return;
  }
  // «جهاتي فقط»: محاولة تواصل من غير جهة لا ترنّ ولا تظهر ولا
  // تُشعِر ولا تُؤكَّد، بل تتحول لطلب إضافة معلّق صامت في الجهات.
  // طلبات الإضافة نفسها تمر وتظهر كالمعتاد، والجهات لا تتأثر.
  const coAction = P.incomingContactsOnlyAction({ enabled:S.contactsOnly,
    contacts:S.contacts, myCode:myCode(), from, msg });
  if (coAction !== 'allow') {
    await handleContactsOnlyBlocked(msg, from, fromName, coAction); return;
  }
  if (msg.type === 'location' || msg.type === 'location_stop'
      || msg.type === 'sos') handleLocationMsg(msg, from, fromName);
  else if (msg.type === 'typing') handleTyping(from, msg);
  else if (msg.type === 'contact' || msg.type === 'media' || msg.type === 'media_req'
      || (msg.type && msg.type.startsWith('chat'))) handleChat(msg, from, fromName);
  else if (msg.type === 'add_request') handleAddRequest(from, fromName, msg.ts || Date.now());
  else if (msg.type === 'offer') onOffer(msg, from, fromName);
  else if (msg.type === 'ringing') onRinging(msg, from);
  else if (msg.type === 'answer') onAnswer(msg, from);
  else if (msg.type === 'video_offer') onVideoOffer(msg, from);
  else if (msg.type === 'video_answer') onVideoAnswer(msg, from);
  else if (msg.type === 'video_off') onVideoOff(msg, from);
  else if (msg.type === 'ice') onIce(msg, from);
  else if (msg.type === 'reject' || msg.type === 'bye') onByeReject(msg, from, fromName);
  else if (msg.type === 'bye_ack') onByeAck(msg, from);
}

// محاولة محجوبة بـ«جهاتي فقط»: طلب معلّق صامت + رفض تلقائي للمكالمة
// + مسح النسخ المحفوظة retained حتى لا تظهر لاحقًا، وبلا أي تأكيد
// استلام/قراءة/رنين وبلا حفظ المُرسِل في الجهات وبلا سجل مكالمات.
async function handleContactsOnlyBlocked(msg, from, fromName, action) {
  if (action === 'ignore') return; // يكتب/طلب أجزاء: صمت تام، لا طلب منهما
  queuePendingAddRequest(from, fromName, msg.ts || Date.now(),
    P.contactsOnlyVia(msg), false);
  if (msg.type === 'offer' && msg.callId) {
    if (waiting && waiting.callId === msg.callId) clearWaiting(null);
    if (call.callId === msg.callId && call.state === 'ringing') {
      sendHangupRepeated(from, msg.callId, 'reject', 'busy');
      endCallLocal('', null, false);
      return;
    }
    if (!endedCalls.has(msg.callId)) {
      endedCalls.add(msg.callId); earlyIce.delete(msg.callId);
      sendReject(from, msg.callId, 'busy'); // محظور/«جهاتي فقط»: busy لا declined
    }
  } else if (msg.type === 'media' && P.isMediaMessage(msg)) {
    gatedMediaIds.add(msg.mediaId);
    clearRetained(await P.chatTopicFor(myCode(), from, msg.msgId));
    for (let i = 0; i < msg.chunks; i++)
      clearRetained(await P.mediaTopicFor(myCode(), msg.mediaId, i));
    const p = pendingMedia[msg.mediaId];
    if (p) { clearTimeout(p.reqTimer); delete pendingMedia[msg.mediaId]; }
  } else if (msg.type === 'chat' || msg.type === 'contact'
      || msg.type === 'chat_chunk') {
    const id = msg.msgId || msg.id;
    if (id) clearRetained(await P.chatTopicFor(myCode(), from,
      msg.type === 'chat_chunk' ? id + '-' + msg.idx : id));
    if (msg.type === 'chat_chunk') delete pendingChunks[msg.msgId];
  }
}

// ---------- طلبات الإضافة ----------
async function sendAddRequest(code) {
  code = P.normalizeCode(code);
  if (isBlocked(code)) return;
  const ok = await sendEncrypted(code, { type:'add_request' }, await P.addTopicFor(code, myCode()), true);
  if (ok) maybeClosedAppPush(code, 'add');
  if (!ok && !S.outgoingAdds.includes(code)) { S.outgoingAdds.push(code); save(); }
}
async function clearAddRequest(code) { clearRetained(await P.addTopicFor(myCode(), code)); }
// طلب معلّق واحد لكل شخص: طلب الإضافة الحقيقي يُشعِر كالمعتاد،
// والمحوَّل من محاولة حجبها «جهاتي فقط» صامت يظهر في الجهات فقط.
// إن وصل طلب حقيقي بعد محاولة محجوبة أُشعِر عندها كطلب إضافة عادي.
function queuePendingAddRequest(from, fromName, ts, via = 'add', notifyUser = true) {
  from = P.normalizeCode(from);
  if (!from || from === myCode() || isBlocked(from)) return false;
  if (isContact(from)) {
    upsertContact(fromName, from);
    S.handledAdds[from] = Math.max(S.handledAdds[from] || 0, ts || 0);
    S.addRequests = S.addRequests.filter(r => r.code !== from);
    save(); clearAddRequest(from); render(); return false;
  }
  const old = S.addRequests.find(r => r.code === from);
  const res = P.upsertPendingAddRequest(S.addRequests,
    { name:fromName, code:from, ts, via }, S.handledAdds, myCode());
  S.addRequests = res.list; save();
  if (!res.created && !res.updated && via === 'add') clearAddRequest(from);
  if (notifyUser && (res.created || (old && old.via !== 'add' && via === 'add')))
    notify('طلب إضافة', `أضافك ${fromName}`, { tag:'add-' + from, peer:from, kind:'add' });
  if (res.created || res.updated) render();
  return res.created || res.updated;
}
function handleAddRequest(from, fromName, ts) {
  queuePendingAddRequest(from, fromName, ts, 'add', true);
}

// ---------- الحضور ----------
let heartbeat = null;
const effectivelyOnline = () => document.visibilityState === 'visible'
  || call.state !== 'idle' || (typeof gcall !== 'undefined' && gcall.state !== 'idle');
async function publishPresence() {
  if (!mqtt || !connected) return;
  const online = effectivelyOnline();
  const msg = P.presenceMessage({ online, hidden:!S.showPresence,
    ts: S.showPresence ? Date.now() : 0, ntfyTopic:S.ntfyTopic, pushSub:S.pushSub });
  await sendEncrypted(myCode(), msg, await P.presenceTopicFor(myCode()), true);
  clearInterval(heartbeat);
  if (online) heartbeat = setInterval(publishPresence, 5000); // نبضة 5ث في الواجهة فقط
}
document.addEventListener('visibilitychange', () => {
  publishPresence();
  // iOS يوقف WebSocket في الخلفية؛ عند العودة أعد الاتصال فورًا
  // حتى لا تضيع مكالمة واردة (العرض غير محفوظ retained كالرسائل).
  if (document.visibilityState === 'visible' && !connected) {
    clearTimeout(reconnectTimer); connectMqtt();
  }
  if (document.visibilityState === 'visible' && call.state !== 'idle') acquireWakeLock();
});
window.addEventListener('online', () => { if (!connected) connectMqtt(); });
function handlePresence(code, msg, retained) {
  const now = Date.now();
  const r = presence[code] || (presence[code] = { typingKind:'', typingUntil:0 });
  r.known = true; r.online = !!msg.online; r.hidden = !!msg.hidden;
  r.ts = Math.min(msg.ts || 0, now + 120000); r.receivedAt = now; r.retained = !!retained;
  // موضوع ntfy الطرف (لدفع إشعار آيفونه وهو مغلق)؛ غيابه في رسالة
  // نسخة قديمة لا يمسح ما عرفناه من قبل.
  if (P.isValidNtfyTopic(msg.ntfyTopic)) r.ntfyTopic = msg.ntfyTopic;
  // اشتراك Web Push الطرف؛ null صريحة = ألغاه فامسحه، وغياب الحقل
  // في رسالة نسخة قديمة لا يمسح ما عرفناه من قبل.
  if ('pushSub' in msg) r.pushSub = P.normalizePushSub(msg.pushSub);
  if (r.online) r.lastSeen = Math.max(r.lastSeen || 0, r.ts || now);
  else if (r.ts > 0) r.lastSeen = r.ts;
  S.presenceCache[code] = { online:r.online, hidden:r.hidden, ts:r.ts,
    lastSeen:r.lastSeen || 0, ntfyTopic:r.ntfyTopic || '', pushSub:r.pushSub || null };
  save(); renderPresence();
}
function isOnline(code) {
  const r = presence[P.normalizeCode(code)]; if (!r || !r.online || r.hidden) return false;
  const now = Date.now(), fresh = r.retained ? r.ts : Math.max(r.ts, r.receivedAt);
  return fresh > 0 && now - fresh <= 12000; // عتبة 12ث => يختفي خلال 15ث
}
// في واجهة التطبيق الآن فعلًا (بصرف النظر عن إخفاء حالته عنا):
// إن كان كذلك فلا حاجة لدفع ntfy، المكالمة/الرسالة تصله مباشرة.
function isForegroundOnline(code) {
  const r = presence[P.normalizeCode(code)]; if (!r || !r.online) return false;
  const now = Date.now();
  // ts=0 عند إخفاء الحالة: نعتمد وقت وصول نبضة الحضور الحية نفسها
  // (لا المحفوظة retained، فقد تكون قديمة ووصلتنا للتو عند الاشتراك).
  const fresh = r.retained ? r.ts : Math.max(r.ts, r.receivedAt || 0);
  return fresh > 0 && now - fresh <= 12000;
}
function presenceLabel(code) {
  if (isBlocked(code)) return ''; // حضور المحظور و«يكتب الآن» مخفيان
  const r = presence[P.normalizeCode(code)];
  if (r && Date.now() < r.typingUntil && r.typingKind)
    return r.typingKind === 'recording' ? '🎤 يسجل صوتًا…' : '✍️ يكتب الآن…';
  if (!r || !r.known || r.hidden) return '';
  if (isOnline(code)) return '🟢 متصل الآن';
  if (!r.lastSeen) return 'غير متصل';
  const d = new Date(r.lastSeen), today = new Date(), y = new Date(Date.now() - 864e5);
  const time = d.toLocaleTimeString('ar', { hour:'numeric', minute:'2-digit' });
  if (d.toDateString() === today.toDateString()) return 'آخر ظهور اليوم ' + time;
  if (d.toDateString() === y.toDateString()) return 'آخر ظهور أمس ' + time;
  return 'آخر ظهور ' + d.toLocaleDateString('ar') + ' ' + time;
}
function handleTyping(from, msg) {
  if (isBlocked(from)) return;
  if (S.contactsOnly && !isContact(from)) return; // «يكتب» غير الجهة مخفي
  const r = presence[from] || (presence[from] = { known:false });
  r.typingKind = msg.kind || ''; r.typingUntil = r.typingKind ? Date.now() + 4000 : 0;
  renderPresence();
  setTimeout(renderPresence, 4300);
}
const typingSent = {};
function sendTyping(to, kind) {
  if (!S.showPresence || isBlocked(to)) return;
  const key = to + ':' + kind, now = Date.now();
  if (now - (typingSent[key] || 0) < 2500) return;
  typingSent[key] = now;
  sendInbox(to, { type:'typing', kind });
}
function sendTypingStop(to) { if (S.showPresence && to && !isBlocked(to)) sendInbox(to, { type:'typing', kind:'' }); }
setInterval(renderPresence, 3000); // انقلاب متصل->آخر ظهور دون رسالة جديدة

// ---------- إشعارات ntfy (آيفون مغلق/مقفل) ----------
// إن لم يكن الطرف في واجهة التطبيق، ادفع إشعارًا عامًا (بلا اسم/محتوى)
// إلى موضوعه السري فينبّهه تطبيق ntfy ليفتح «اتصالنا». ntfy يسمح
// بـCORS من المتصفح، فلا خادم وسيط ولا تكلفة.
const ntfyLastPush = {}; // peer:kind -> وقت آخر دفع (منع إزعاج متكرر)
async function publishNtfy(topic, kind) {
  // النشر على الخوادم المرآة الثلاثة بالتوازي كما أندرويد 1.60؛
  // نجاح واحد يكفي، وفشل خادم (CORS/حجب) لا يمنع البقية.
  const reqs = P.ntfyRequests(topic, kind);
  if (!reqs.length) return false;
  const rs = await Promise.allSettled(reqs.map(r => fetch(r.url, r.init)));
  return rs.some(r => r.status === 'fulfilled' && r.value.ok);
}
function maybeNtfyPush(peer, kind) {
  peer = P.normalizeCode(peer);
  const topic = (presence[peer] || {}).ntfyTopic;
  if (!P.shouldNtfyPush(topic, isForegroundOnline(peer))) return;
  const key = peer + ':' + kind, now = Date.now();
  const gap = kind === 'call' ? 20000 : 60000; // رسائل متتابعة = إشعار واحد بالدقيقة
  if (now - (ntfyLastPush[key] || 0) < gap) return;
  ntfyLastPush[key] = now;
  publishNtfy(topic, kind); // بلا انتظار: لا نعطّل المكالمة/الإرسال
}

// ---------- إشعارات الويب Web Push (داخل اتصالنا، بلا تطبيق إضافي) ----------
// جهاز المُرسِل يبني طلب الدفع بنفسه (RFC 8291/8292 في protocol.js)
// ويرسله مباشرة إلى endpoint الطرف. خدمة دفع Apple قد تحجب CORS من
// المتصفح فيفشل بصمت؛ عندها ntfy أعلاه هو الاحتياطي. لا نعطّل أبدًا
// المكالمة/الإرسال بانتظار الدفع.
const webPushLastPush = {}; // peer:kind -> وقت آخر دفع (منع إزعاج متكرر)
async function publishWebPush(sub, kind) {
  try {
    const req = await P.webPushRequest(sub, kind);
    if (!req) return false;
    const r = await fetch(req.url, req.init);
    return r.ok || r.status === 201;
  } catch (_) { return false; } // CORS/شبكة/اشتراك منتهٍ: صمت، ntfy احتياطي
}
function maybeWebPush(peer, kind) {
  peer = P.normalizeCode(peer);
  const sub = (presence[peer] || {}).pushSub;
  if (!P.shouldWebPush(sub, isForegroundOnline(peer))) return;
  const key = peer + ':' + kind, now = Date.now();
  const gap = kind === 'call' ? 20000 : 60000;
  if (now - (webPushLastPush[key] || 0) < gap) return;
  webPushLastPush[key] = now;
  publishWebPush(sub, kind);
}
/** تنبيه طرف مغلق التطبيق بالقناتين: Web Push داخل اتصالنا + ntfy احتياطيًا. */
function maybeClosedAppPush(peer, kind) {
  if (isBlocked(peer)) return;
  maybeWebPush(peer, kind);
  maybeNtfyPush(peer, kind);
}
const webPushSupported = () => 'serviceWorker' in navigator
  && 'PushManager' in window && 'Notification' in window;
const isStandalonePwa = () => !!navigator.standalone
  || matchMedia('(display-mode: standalone)').matches;
async function refreshPushSubscription() {
  // عند الفتح: إن كان اشتراك قائمًا (أو جدّده المتصفح) حدّث نسختنا
  // وشاركه مع الجهات عبر الحضور، دون طلب إذن جديد.
  if (!webPushSupported() || Notification.permission !== 'granted') return;
  try {
    const reg = swReg || await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    const clean = sub ? P.normalizePushSub(sub.toJSON()) : null;
    if (JSON.stringify(clean) !== JSON.stringify(S.pushSub)) {
      S.pushSub = clean; save(); publishPresence(); refreshContactsSettings();
    }
  } catch (_) {}
}
async function enableWebPush() {
  if (!webPushSupported())
    throw new Error('غير متاحة هنا: على آيفون تحتاج iOS 16.4+ وتثبيت «اتصالنا» على الشاشة الرئيسية وفتحه منها.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('لم يُسمح بالإشعارات؛ فعّلها من إعدادات التطبيق ثم حاول مجددًا.');
  const reg = swReg || await navigator.serviceWorker.ready;
  const options = { userVisibleOnly:true,
    applicationServerKey:P.base64UrlDecode(P.WEB_PUSH_VAPID_PUBLIC_KEY) };
  let sub;
  try { sub = await reg.pushManager.subscribe(options); }
  catch (e) {
    // اشتراك قديم بمفتاح VAPID مختلف يرفض subscribe: ألغِه وأعد المحاولة
    const old = await reg.pushManager.getSubscription().catch(() => null);
    if (!old) throw e;
    await old.unsubscribe().catch(() => {});
    sub = await reg.pushManager.subscribe(options);
  }
  S.pushSub = P.normalizePushSub(sub.toJSON());
  if (!S.pushSub) throw new Error('تعذّر قراءة اشتراك الدفع من المتصفح.');
  save(); publishPresence(); // يصل الاشتراك لجهاتك عبر الحضور المشفر
}
async function disableWebPush() {
  try {
    const reg = swReg || await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch (_) {}
  S.pushSub = null; save(); publishPresence(); // null صريحة تمسحه عند الجهات
}

// ---------- الدردشة ----------
const chatOf = code => S.chats[P.normalizeCode(code)] || (S.chats[P.normalizeCode(code)] = []);
const newMsgId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const b64encode = buf => { let s=''; const b=new Uint8Array(buf);
  for (let i=0;i<b.length;i+=8192) s += String.fromCharCode(...b.subarray(i,i+8192)); return btoa(s); };
const b64decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const pendingChunks = {}; // msgId -> {meta, parts:{}, from}

// نشر رسالة واحدة في كل مرة: الإرسال الأول وإعادة الاتصال والضغط على
// «إعادة الإرسال» قد تتزامن، والحارس يمنع نشرها مرتين.
const publishing = new Set();
function finishPublish(m, ok) {
  // لا تُخفِّض حالة وصلت أبعد (تأكيد الاستلام قد يسبق عودة النشر):
  // المنشورة retained عند الوسيط = «أُرسلت — بانتظار الاستلام» حتى لو
  // كان الطرف مغلقًا؛ الفشل الحقيقي وحده يظهر زر إعادة الإرسال.
  if (m.status === 'pending' || m.status === 'failed')
    m.status = P.chatStatusAfterPublish(ok, connected);
  save(); renderChat();
}
async function publishChatMessage(m) {
  if (isBlocked(m.peer)) return; // لا نشر لمحظور حتى لو كانت معلّقة قبل الحظر
  if (publishing.has(m.id)) return;
  publishing.add(m.id);
  try {
    if (m.kind === 'voice') { await publishVoice(m); return; }
    if (m.kind === 'media') { await publishMedia(m); return; }
    const ok = m.kind === 'contact'
      ? await sendEncrypted(m.peer,
          P.contactCardMessage({ id:m.id, cardName:m.cardName, cardCode:m.cardCode,
            ts:m.time, from:myCode(), fromName:S.name || 'مستخدم آيفون' }),
          await P.chatTopicFor(m.peer, myCode(), m.id), true)
      : await sendEncrypted(m.peer, { type:'chat', kind:'text', msgId:m.id,
            body: m.kind === 'nudge' ? '📳 أرسل لك اهتزازًا' : m.body,
            ...(m.kind === 'nudge' ? { nudge:true } : {}), ts:m.time },
          await P.chatTopicFor(m.peer, myCode(), m.id), true);
    finishPublish(m, ok);
  } finally { publishing.delete(m.id); }
}
async function publishVoice(m) {
  const blob = await voiceGet(m.id);
  if (!blob) { finishPublish(m, false); return; }
  const data = new Uint8Array(await blob.arrayBuffer());
  const total = Math.max(1, Math.ceil(data.length / P.CHUNK_BYTES));
  m.chunks = total;
  if (!await sendEncrypted(m.peer, { type:'chat', kind:'voice', msgId:m.id, duration:m.duration,
      chunks:total, size:data.length, ts:m.time },
      await P.chatTopicFor(m.peer, myCode(), m.id), true)) { finishPublish(m, false); return; }
  for (let i = 0; i < total; i++) {
    const part = data.subarray(i * P.CHUNK_BYTES, (i + 1) * P.CHUNK_BYTES);
    if (!await sendEncrypted(m.peer, { type:'chat_chunk', msgId:m.id, idx:i, total,
        ts:m.time, data:b64encode(part) },
        await P.chatTopicFor(m.peer, myCode(), m.id + '-' + i), true)) { finishPublish(m, false); return; }
    m.progress = Math.round((i + 1) / total * 100); renderChat();
  }
  finishPublish(m, true);
}

// ---------- وسائط الدردشة: صورة/فيديو/مستند (بروتوكول مشترك) ----------
const pendingMedia = {}; // mediaId -> {meta, parts:{}, from, reqTimer, reqs}
const mediaCancels = new Set(); // mediaId ألغى المستخدم إرسالها
async function clearMediaChunks(peer, m) {
  for (let i = 0; i < (m.chunks || 0); i++)
    clearRetained(await P.mediaTopicFor(peer, m.mediaId, i));
}
async function publishMedia(m, onlyIndices=null) {
  const blob = await mediaGet(m.mediaId);
  if (!blob) { if (!onlyIndices) finishPublish(m, false); return false; }
  const data = new Uint8Array(await blob.arrayBuffer());
  m.size = data.length; m.chunks = P.mediaChunkCount(data.length);
  const indices = onlyIndices || [...Array(m.chunks).keys()];
  for (const i of indices) {
    if (mediaCancels.has(m.id)) { // إلغاء: امسح ما نُشر ولا تنشر الوصف
      mediaCancels.delete(m.id); m.status = 'cancelled'; m.progress = null;
      save(); renderChat(); clearMediaChunks(m.peer, m); return false;
    }
    const part = data.subarray(i * P.MEDIA_CHUNK_BYTES, (i + 1) * P.MEDIA_CHUNK_BYTES);
    if (!await sendRawEncrypted(m.peer, part,
        await P.mediaTopicFor(m.peer, m.mediaId, i))) {
      if (!onlyIndices) finishPublish(m, false); return false;
    }
    if (!onlyIndices) {
      m.progress = Math.round((i + 1) / m.chunks * 100); renderChat();
    }
  }
  if (onlyIndices) return true; // إعادة نشر أجزاء ناقصة بطلب media_req
  // الوصف أخيرًا retained على موضوع الدردشة، وتأكيده/قراءته كالنص
  const ok = await sendEncrypted(m.peer, P.mediaMessage({
      msgId:m.id, mediaId:m.mediaId, kind:m.mediaKind, mime:m.mime,
      size:m.size, chunks:m.chunks, width:m.width, height:m.height,
      durationMs:m.durationMs, caption:m.caption, thumb:m.thumb, name:m.name,
      ts:m.time, from:myCode(), fromName:S.name || 'مستخدم آيفون' }),
    await P.chatTopicFor(m.peer, myCode(), m.id), true);
  m.progress = null; finishPublish(m, ok);
  return ok;
}
function onMediaChunk(mediaId, index, bytes) {
  if (gatedMediaIds.has(mediaId)) { // وسائط حجبها «جهاتي فقط»: امسح ولا تحفظ
    P.mediaTopicFor(myCode(), mediaId, index).then(clearRetained); return;
  }
  const p = pendingMedia[mediaId]
    || (pendingMedia[mediaId] = { parts:{}, from:'', reqs:0 });
  p.parts[index] = bytes;
  if (p.meta) {
    const m = (p.groupId ? groupChatOf(p.groupId) : chatOf(p.from))
      .find(x => x.mediaId === mediaId);
    if (m && m.status === 'receiving') {
      m.received = Object.keys(p.parts).length; save(); renderChat();
    }
  }
  tryCompleteMedia(mediaId);
}
function scheduleMediaReq(mediaId) {
  const p = pendingMedia[mediaId];
  if (!p || !p.meta || p.reqTimer || p.reqs >= 6) return;
  // الأجزاء retained وتُسلَّم عند الاشتراك غالبًا؛ إن تأخرت اطلب الناقص
  p.reqTimer = setTimeout(() => {
    p.reqTimer = null; p.reqs++;
    const missing = P.missingMediaChunks(p.parts, p.meta.chunks);
    if (missing.length && p.from)
      sendInbox(p.from, { ...P.mediaReqMessage({ mediaId, missing,
        ts:Date.now(), from:myCode(), fromName:S.name || '' }),
        ...(p.groupId ? { groupId:p.groupId } : {}) });
    scheduleMediaReq(mediaId);
  }, 4000);
}
async function tryCompleteMedia(mediaId) {
  const p = pendingMedia[mediaId];
  if (!p || !p.meta) return;
  if (P.missingMediaChunks(p.parts, p.meta.chunks).length) {
    scheduleMediaReq(mediaId); return;
  }
  clearTimeout(p.reqTimer);
  let size = 0; for (let i = 0; i < p.meta.chunks; i++) size += p.parts[i].length;
  const data = new Uint8Array(size); let off = 0;
  for (let i = 0; i < p.meta.chunks; i++) {
    data.set(p.parts[i], off); off += p.parts[i].length;
  }
  const blob = new Blob([data.subarray(0, p.meta.size)],
    { type:p.meta.mime || 'application/octet-stream' });
  await mediaPut(mediaId, blob);
  const isGroup = !!p.groupId;
  const m = (isGroup ? groupChatOf(p.groupId) : chatOf(p.from))
    .find(x => x.mediaId === mediaId);
  const isOpen = isGroup ? ui.chatGroup === p.groupId : ui.chatPeer === p.from;
  if (m) { m.status = 'done'; m.received = p.meta.chunks;
    m.read = isOpen; save(); }
  delete pendingMedia[mediaId];
  if (isGroup) sendGroupAck(p.from, p.groupId, p.meta.msgId, isOpen);
  else ackChat(p.from, p.meta.msgId); // المُرسِل يمسح الأجزاء المحفوظة عند التأكيد
  clearRetained(await P.chatTopicFor(myCode(), p.from, p.meta.msgId));
  const mediaKind = isGroup ? p.meta.mediaKind : p.meta.kind;
  if (!isOpen) {
    const label = mediaKind === 'photo' ? '📷 صورة' : mediaKind === 'video'
      ? '🎥 مقطع فيديو' : '📄 مستند: ' + (p.meta.name || '');
    if (isGroup) {
      const g = groupById(p.groupId);
      notify('👥 ' + (g ? g.name : 'مجموعة'),
        (p.meta.fromName || contactName(p.from)) + ': ' + label,
        { tag:'group-' + p.groupId, group:p.groupId, kind:'message' });
    } else notify(contactName(p.from), label,
      { tag:'chat-' + p.from, peer:p.from, kind:'message' });
  }
  if (!isGroup && ui.chatPeer === p.from) sendReadReceipt(p.from);
  renderChat(); renderTabs(); renderChatList();
}
async function sendMedia(peer, prep) {
  if (isBlocked(peer)) return; // محظور: لا مراسلة حتى إلغاء الحظر
  const m = { id:newMsgId(), mediaId:newMsgId() + newMsgId(), peer:P.normalizeCode(peer),
    mine:true, kind:'media', mediaKind:prep.kind, mime:prep.blob.type || prep.mime,
    name:prep.name || '', width:prep.width || 0, height:prep.height || 0,
    durationMs:prep.durationMs || 0, caption:prep.caption || '', thumb:prep.thumb || '',
    size:prep.blob.size, chunks:P.mediaChunkCount(prep.blob.size),
    time:Date.now(), status:'pending', progress:0 };
  await mediaPut(m.mediaId, prep.blob);
  mediaUrls[m.mediaId] = URL.createObjectURL(prep.blob);
  chatOf(peer).push(m); save(); publishChatMessage(m);
  maybeClosedAppPush(peer, 'message'); renderChat(); renderChatList();
}
// تجهيز صورة: ضغط JPEG بحد أقصى 1600px ونحو 1.5MB + مصغّرة ≤20KB
function canvasBlob(canvas, quality) {
  return new Promise(res => canvas.toBlob(res, 'image/jpeg', quality));
}
async function thumbFrom(source, w, h) {
  for (const dim of [320, 240, 160]) {
    const scale = Math.min(1, dim / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
    for (const q of [0.7, 0.55, 0.4]) {
      const blob = await canvasBlob(c, q);
      if (!blob) continue;
      const b64 = b64encode(await blob.arrayBuffer());
      if (b64.length <= P.MEDIA_THUMB_MAX_B64) return b64;
    }
  }
  return '';
}
async function preparePhoto(file) {
  let bmp = null;
  try { bmp = await createImageBitmap(file); } catch (_) {}
  if (!bmp) bmp = await new Promise((res, rej) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = rej; img.src = url;
  });
  const w0 = bmp.width || bmp.naturalWidth, h0 = bmp.height || bmp.naturalHeight;
  let dim = P.MEDIA_PHOTO_MAX_DIM, blob = null, w = w0, h = h0;
  for (let attempt = 0; attempt < 6; attempt++) {
    const scale = Math.min(1, dim / Math.max(w0, h0));
    w = Math.max(1, Math.round(w0 * scale)); h = Math.max(1, Math.round(h0 * scale));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    for (const q of [0.85, 0.75, 0.65, 0.55, 0.45]) {
      blob = await canvasBlob(c, q);
      if (blob && blob.size <= P.MEDIA_PHOTO_MAX_BYTES) break;
    }
    if (blob && blob.size <= P.MEDIA_PHOTO_MAX_BYTES) break;
    dim = Math.round(dim * 0.75);
  }
  if (!blob || blob.size > P.MEDIA_PHOTO_MAX_BYTES)
    throw new Error('الصورة كبيرة جدًا حتى بعد الضغط');
  return { kind:'photo', blob, mime:'image/jpeg', width:w, height:h,
    thumb: await thumbFrom(bmp, w0, h0) };
}
async function prepareVideo(file) {
  if (file.size > P.MEDIA_VIDEO_MAX_BYTES)
    throw new Error('المقطع أكبر من 6MB — اختر مقطعًا أقصر أو أخف');
  const url = URL.createObjectURL(file);
  try {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'metadata'; v.src = url;
    await new Promise((res, rej) => {
      v.onloadedmetadata = res; v.onerror = rej;
      setTimeout(rej, 10000);
    });
    const durationMs = Math.round((v.duration || 0) * 1000);
    if (durationMs > P.MEDIA_VIDEO_MAX_MS + 500)
      throw new Error('المقطع أطول من 30 ثانية — قصّه قبل الإرسال');
    let thumb = '';
    try { // لقطة مصغّرة من أول المقطع
      await new Promise(res => { v.onseeked = res;
        setTimeout(res, 2000); v.currentTime = Math.min(0.1, v.duration / 2); });
      if (v.videoWidth) thumb = await thumbFrom(v, v.videoWidth, v.videoHeight);
    } catch (_) {}
    return { kind:'video', blob:file, mime:file.type || 'video/mp4',
      width:v.videoWidth || 0, height:v.videoHeight || 0, durationMs, thumb };
  } finally { URL.revokeObjectURL(url); }
}
async function attachFile(file, asDocument) {
  if (!file || (!ui.chatPeer && !ui.chatGroup)
      || (ui.chatPeer && isBlocked(ui.chatPeer))) return;
  try {
    let prep;
    if (asDocument) {
      if (file.size > P.MEDIA_DOCUMENT_MAX_BYTES)
        throw new Error('المستند أكبر من 10MB — لا يمكن إرساله');
      if (!file.size) throw new Error('الملف فارغ');
      prep = { kind:'document', blob:file,
        mime:file.type || 'application/octet-stream',
        name:P.sanitizeFilename(file.name) };
    } else if ((file.type || '').startsWith('image/')) prep = await preparePhoto(file);
    else if ((file.type || '').startsWith('video/')) prep = await prepareVideo(file);
    else throw new Error('اختر صورة أو مقطع فيديو، أو أرسله كمستند');
    const caption = prompt('تعليق اختياري — اتركه فارغًا واضغط موافق للإرسال دون تعليق، أو إلغاء لعدم الإرسال');
    if (caption === null) return;
    prep.caption = caption.trim().slice(0, 500);
    if (ui.chatGroup) {
      const g = groupById(ui.chatGroup);
      if (g && !g.removed) await sendGroupMedia(g, prep);
    } else await sendMedia(ui.chatPeer, prep);
  } catch (e) { alert(e.message || 'تعذّر تجهيز الملف'); }
}
function flushOutbox() {
  // فقط ما لم يُنشر فعلًا (pending/failed). «أُرسلت» محفوظة retained عند
  // الوسيط وتنتظر الطرف، فإعادة نشرها عند كل اتصال عبث وقد تُحيي رسالة
  // استلمها الطرف ومسحها إن ضاع تأكيد الاستلام.
  for (const list of Object.values(S.chats))
    for (const m of list) if (P.shouldRepublishChat(m)) publishChatMessage(m);
  for (const list of Object.values(S.groupChats))
    for (const m of list) if (P.shouldRepublishChat(m)) publishGroupMessage(m);
  for (const m of [...S.groupOutbox])
    if (P.shouldRepublishChat(m)) publishGroupMessage(m);
}
function sendContactCard(peer, cardName, cardCode) {
  if (isBlocked(peer)) return; // محظور: لا مراسلة حتى إلغاء الحظر
  const m = { id:newMsgId(), peer:P.normalizeCode(peer), mine:true, kind:'contact',
    cardName, cardCode:P.normalizeCode(cardCode), time:Date.now(), status:'pending' };
  chatOf(peer).push(m); save(); publishChatMessage(m); maybeClosedAppPush(peer, 'message');
  renderChat(); renderChatList();
  return m;
}
function sendText(peer, body) {
  if (isBlocked(peer)) return; // محظور: لا مراسلة حتى إلغاء الحظر
  const m = { id:newMsgId(), peer:P.normalizeCode(peer), mine:true, kind:'text', body,
    time:Date.now(), status:'pending' };
  chatOf(peer).push(m); save(); publishChatMessage(m); maybeClosedAppPush(peer, 'message'); renderChat();
}
// v52 «اهتزاز» مثل المسنجر القديم: تهدئة إرسال 10ث لكل محادثة،
// وتأثير (رجّة + navigator.vibrate) مرة كل 5ث من نفس المرسل،
// والقديم من قائمة الانتظار لا يرجّ متأخرًا (طزاجة دقيقتين).
const nudgeLastSent = {}, nudgeLastEffect = {};
function nudgeCooldownOk(key) {
  const now = Date.now();
  if (now - (nudgeLastSent[key] || 0) < 10000) return false;
  nudgeLastSent[key] = now; return true;
}
function sendNudge(peer) {
  if (isBlocked(peer) || !nudgeCooldownOk(peer)) return null;
  const m = { id:newMsgId(), peer:P.normalizeCode(peer), mine:true,
    kind:'nudge', body:'📳 أرسلت اهتزازًا', time:Date.now(),
    status:'pending' };
  chatOf(peer).push(m); save(); publishChatMessage(m);
  maybeClosedAppPush(peer, 'message'); renderChat();
  return m;
}
function sendGroupNudge(group) {
  if (!group || group.removed || !nudgeCooldownOk('g:' + group.groupId))
    return null;
  return queueGroupMessage(group,
    { kind:'nudge', body:'📳 أرسلت اهتزازًا' });
}
function nudgeEffects(from, sentMs) {
  const now = Date.now();
  if (!sentMs || Math.abs(now - sentMs) > 120000) return;
  if (now - (nudgeLastEffect[from] || 0) < 5000) return;
  nudgeLastEffect[from] = now;
  try { if (navigator.vibrate) navigator.vibrate([250,100,250,100,400]); }
  catch (_) {}
  document.body.classList.remove('nudging');
  void document.body.offsetWidth; // إعادة تشغيل الحركة
  document.body.classList.add('nudging');
  setTimeout(() => document.body.classList.remove('nudging'), 700);
}
async function sendVoice(peer, blob, duration) {
  if (isBlocked(peer)) return; // محظور: لا مراسلة حتى إلغاء الحظر
  const m = { id:newMsgId(), peer:P.normalizeCode(peer), mine:true, kind:'voice', duration,
    time:Date.now(), status:'pending', progress:0 };
  await voicePut(m.id, blob);
  chatOf(peer).push(m); save(); publishChatMessage(m); maybeClosedAppPush(peer, 'message'); renderChat();
}
async function ackChat(from, msgId) {
  if (isBlocked(from)) return; // لا تأكيد استلام للمحظور
  if (S.contactsOnly && !isContact(from)) return; // ولا لغير جهة في «جهاتي فقط»
  sendInbox(from, { type:'chat_ack', msgId });
}
async function handleChat(msg, from, fromName) {
  if (msg.type === 'chat_ack') {
    const m = chatOf(from).find(x => x.id === msg.msgId);
    if (m && m.status !== 'read') { m.status = 'delivered'; save(); renderChat(); }
    if (m && m.kind === 'media') clearMediaChunks(from, m); // وصلت: امسح المحفوظ
    return;
  }
  if (msg.type === 'media_req' && P.isMediaReq(msg)) {
    // الطرف ينقصه أجزاء: أعد نشرها من نسختي المحلية
    let done = false;
    for (const list of Object.values(S.chats)) {
      const m = list.find(x => x.mine && x.kind === 'media'
        && x.mediaId === msg.mediaId);
      if (m) { publishMedia(m, msg.missing.filter(i => i < m.chunks)); done = true; break; }
    }
    if (!done) for (const list of Object.values(S.groupChats)) {
      const m = list.find(x => x.mine && x.kind === 'media'
        && x.mediaId === msg.mediaId);
      if (m) { publishGroupMediaChunksTo(m, from,
        msg.missing.filter(i => i < m.chunks)); break; }
    }
    return;
  }
  if (msg.type === 'chat_read') {
    for (const m of chatOf(from)) if (m.mine && m.time <= msg.upTo) {
      m.status = 'read';
      if (m.kind === 'media') clearMediaChunks(from, m);
    }
    save(); clearRetained(await P.readTopicFor(myCode(), from)); renderChat(); return;
  }
  if (!msg.groupId) upsertContact(fromName, from); // عضو مجموعة لا يُضاف للجهات تلقائيًا
  if (msg.type === 'chat_chunk') {
    const p = pendingChunks[msg.msgId] || (pendingChunks[msg.msgId] = { parts:{}, from });
    p.parts[msg.idx] = b64decode(msg.data); p.total = msg.total;
    if (msg.groupId) { p.groupId = String(msg.groupId).toLowerCase(); p.from = from; }
    clearRetained(await P.chatTopicFor(myCode(), from, msg.msgId + '-' + msg.idx));
    tryCompleteVoice(msg.msgId); return;
  }
  const list = chatOf(from);
  if (msg.type === 'contact' || msg.kind === 'contact') {
    const id = msg.id || msg.msgId;
    if (id && P.normalizeCode(msg.cardCode).length >= 8 && !list.some(x => x.id === id)) {
      list.push({ id, peer:from, mine:false, kind:'contact',
        cardName: msg.cardName || 'جهة اتصال', cardCode:P.normalizeCode(msg.cardCode),
        time:msg.ts, read: ui.chatPeer === from });
      list.sort((a,b) => a.time - b.time); save();
      if (ui.chatPeer !== from) notify(fromName, '👤 بطاقة جهة: ' + (msg.cardName || ''), { tag:'chat-' + from, peer:from, kind:'message' });
      renderChat(); renderTabs(); renderChatList();
    }
    if (id) { ackChat(from, id); clearRetained(await P.chatTopicFor(myCode(), from, id)); }
    if (ui.chatPeer === from) sendReadReceipt(from);
    return;
  }
  if (msg.type === 'media') {
    if (!P.isMediaMessage(msg)) return;
    const p = pendingMedia[msg.mediaId]
      || (pendingMedia[msg.mediaId] = { parts:{}, from, reqs:0 });
    p.meta = msg; p.from = from;
    if (!list.some(x => x.id === msg.msgId)) {
      list.push({ id:msg.msgId, mediaId:msg.mediaId, peer:from, mine:false,
        kind:'media', mediaKind:msg.kind, mime:msg.mime, name:msg.name || '',
        size:msg.size, chunks:msg.chunks, width:msg.width, height:msg.height,
        durationMs:msg.durationMs, caption:msg.caption || '', thumb:msg.thumb || '',
        received:Object.keys(p.parts).length, time:msg.ts, status:'receiving',
        read: ui.chatPeer === from });
      list.sort((a,b) => a.time - b.time); save();
      renderChat(); renderTabs(); renderChatList();
    }
    if (await mediaGet(msg.mediaId)) { // عندي نسخة كاملة أصلًا (تكرار الوصف)
      const m = list.find(x => x.id === msg.msgId);
      if (m && m.status === 'receiving') { m.status = 'done'; save(); renderChat(); }
      ackChat(from, msg.msgId);
      clearRetained(await P.chatTopicFor(myCode(), from, msg.msgId));
      if (ui.chatPeer === from) sendReadReceipt(from);
      return;
    }
    tryCompleteMedia(msg.mediaId); return;
  }
  if (msg.type !== 'chat') return;
  if (msg.kind === 'voice') {
    const p = pendingChunks[msg.msgId] || (pendingChunks[msg.msgId] = { parts:{}, from });
    p.meta = msg; p.total = msg.chunks;
    if (!list.some(x => x.id === msg.msgId)) {
      list.push({ id:msg.msgId, peer:from, mine:false, kind:'voice', duration:msg.duration,
        time:msg.ts, status:'receiving', read: ui.chatPeer === from });
      save(); renderChat(); renderTabs();
    }
    tryCompleteVoice(msg.msgId); return;
  }
  if (!list.some(x => x.id === msg.msgId)) {
    list.push({ id:msg.msgId, peer:from, mine:false,
      kind: msg.nudge ? 'nudge' : 'text',
      body: msg.nudge ? '📳 أرسل لك اهتزازًا' : msg.body,
      time:msg.ts, read: ui.chatPeer === from });
    list.sort((a,b) => a.time - b.time); save();
    if (ui.chatPeer !== from) notify(fromName,
      msg.nudge ? '📳 أرسل لك اهتزازًا' : msg.body,
      { tag:'chat-' + from, peer:from, kind:'message' });
    if (msg.nudge) nudgeEffects(from, msg.ts);
    renderChat(); renderTabs(); renderChatList();
  }
  ackChat(from, msg.msgId);
  clearRetained(await P.chatTopicFor(myCode(), from, msg.msgId));
  if (ui.chatPeer === from) sendReadReceipt(from);
}
async function tryCompleteVoice(msgId) {
  const p = pendingChunks[msgId]; if (!p || !p.meta) return;
  const total = p.meta.chunks;
  if (Object.keys(p.parts).length < total) return;
  let size = 0; for (let i=0;i<total;i++) size += p.parts[i].length;
  const data = new Uint8Array(size); let off = 0;
  for (let i=0;i<total;i++) { data.set(p.parts[i], off); off += p.parts[i].length; }
  // أندرويد يرسل AAC داخل MP4 (.m4a) — سفاري يشغّله مباشرة
  await voicePut(msgId, new Blob([data], { type:'audio/mp4' }));
  const isGroup = !!p.groupId;
  const m = (isGroup ? groupChatOf(p.groupId) : chatOf(p.from))
    .find(x => x.id === msgId);
  const isOpen = isGroup ? ui.chatGroup === p.groupId : ui.chatPeer === p.from;
  if (m) { m.status = 'done'; m.read = isOpen; save(); }
  delete pendingChunks[msgId];
  if (isGroup) sendGroupAck(p.from, p.groupId, msgId, isOpen);
  else ackChat(p.from, msgId);
  clearRetained(await P.chatTopicFor(myCode(), p.from, msgId));
  if (!isOpen) {
    if (isGroup) {
      const g = groupById(p.groupId);
      notify('👥 ' + (g ? g.name : 'مجموعة'),
        ((p.meta && p.meta.fromName) || contactName(p.from)) + ': 🎤 رسالة صوتية',
        { tag:'group-' + p.groupId, group:p.groupId, kind:'message' });
    } else notify(contactName(p.from), '🎤 رسالة صوتية',
      { tag:'chat-' + p.from, peer:p.from, kind:'message' });
  }
  if (!isGroup && ui.chatPeer === p.from) sendReadReceipt(p.from);
  renderChat(); renderTabs(); renderChatList();
}
async function sendReadReceipt(peer) {
  if (isBlocked(peer)) return; // لا تأكيد قراءة للمحظور
  if (S.contactsOnly && !isContact(peer)) return; // ولا لغير جهة في «جهاتي فقط»
  const list = chatOf(peer).filter(m => !m.mine);
  if (!list.length) return;
  const upTo = Math.max(...list.map(m => m.time));
  await sendEncrypted(peer, { type:'chat_read', upTo }, await P.readTopicFor(peer, myCode()), true);
}


// ---------- المجموعات: دردشة جماعية (fan-out) ----------
// كل رسالة تُنسخ مشفرة لكل عضو على موضوع دردشته retained نفسه
// chat/<msgId>، فتصل غير المتصل عند فتحه. الصوت أجزاؤه chat_chunk
// نفسها والوسائط أجزاؤها media/<mediaId>/<index> لكل مستقبِل،
// والتأكيد group_ack بعلامات بسيطة (✓ أُرسلت ثم ✓✓ عند أول تأكيد).
const groupById = id => S.groups.find(g => g.groupId === String(id || '').toLowerCase()) || null;
const groupChatOf = id => S.groupChats[id] || (S.groupChats[id] = []);
const groupUnread = id => groupChatOf(id)
  .filter(m => !m.mine && !m.read && !isBlocked(m.from)).length;
const totalGroupUnread = () => S.groups.reduce((n, g) => n + groupUnread(g.groupId), 0);
const groupMemberName = (group, code) =>
  ((group && group.members.find(m => m.code === P.normalizeCode(code))) || {}).name
  || contactName(code);
function upsertGroup(group) {
  const clean = P.normalizeGroup(group);
  if (!clean) return null;
  const old = groupById(clean.groupId);
  if (old) Object.assign(old, clean); else S.groups.push(clean);
  groupChatOf(clean.groupId);
  S.groupInvites = S.groupInvites.filter(i => i.groupId !== clean.groupId);
  save();
  return groupById(clean.groupId);
}
async function clearGroupRetained(from, msgId) {
  clearRetained(await P.chatTopicFor(myCode(), from, msgId));
}
function sendGroupAck(to, groupId, msgId, read) {
  if (isBlocked(to)) return; // لا تأكيد للمحظور
  sendInbox(to, P.groupAckMessage({ msgId, groupId, from:myCode(),
    fromName:S.name || 'مستخدم آيفون', read:!!read, ts:Date.now() }));
}
function handleGroupAck(msg, from) {
  if (!P.isGroupAck(msg) || isBlocked(from)) return;
  const m = groupChatOf(msg.groupId).find(x => x.id === msg.msgId && x.mine);
  if (!m) return;
  m.ackedBy = [...new Set([...(m.ackedBy || []), from])];
  if (msg.read) m.readBy = [...new Set([...(m.readBy || []), from])];
  if (m.kind === 'media') { // وصلت هذا العضو: امسح أجزاءه المحفوظة وحده
    for (let i = 0; i < (m.chunks || 0); i++)
      P.mediaTopicFor(from, m.mediaId, i).then(clearRetained);
  }
  save(); renderChat();
}
function sendGroupReadReceipts(groupId) {
  for (const m of groupChatOf(groupId))
    if (!m.mine && !m.read && m.from && m.kind !== 'system')
      sendGroupAck(m.from, groupId, m.id, true);
}
// نشر رسالة مجموعة لكل مستقبِل؛ الحالة sent إن نُشرت للجميع retained
async function publishGroupMessage(m) {
  const group = groupById(m.groupId) || m.groupSnapshot;
  if (!group || group.removed) return;
  const key = 'g:' + m.groupId + ':' + m.id;
  if (publishing.has(key)) return;
  publishing.add(key);
  try {
    const recipients = (m.recipients && m.recipients.length
      ? m.recipients : P.groupFanoutRecipients(group, myCode(), S.blocked))
      .filter(c => !isBlocked(c));
    m.recipients = recipients;
    let allOk = recipients.length > 0;
    for (const to of recipients) {
      let ok = true;
      if (m.kind === 'voice') ok = await publishGroupVoiceTo(m, group, to);
      else if (m.kind === 'media') ok = await publishGroupMediaTo(m, group, to);
      else ok = await sendEncrypted(to, P.groupMsgMessage({
          msgId:m.id, group, from:myCode(), fromName:S.name || 'مستخدم آيفون',
          kind: m.kind === 'nudge' ? 'text' : m.kind,
          body: m.kind === 'nudge' ? '📳 أرسل لك اهتزازًا' : m.body,
          nudge: m.kind === 'nudge',
          event:m.event, target:m.target,
          targetName:m.targetName, ts:m.time }),
        await P.chatTopicFor(to, myCode(), m.id), true);
      if (!ok) allOk = false;
      if (m.status === 'cancelled') break;
    }
    if (m.status !== 'cancelled') {
      m.progress = null;
      if (m.status === 'pending' || m.status === 'failed')
        m.status = P.chatStatusAfterPublish(allOk, connected);
    }
    if (m.status === 'sent' && S.groupOutbox.some(x => x.id === m.id)) {
      S.groupOutbox = S.groupOutbox.filter(x => x.id !== m.id);
    }
    save(); renderChat(); renderChatList();
  } finally { publishing.delete(key); }
}
async function publishGroupVoiceTo(m, group, to) {
  const blob = await voiceGet(m.id);
  if (!blob) return false;
  const data = new Uint8Array(await blob.arrayBuffer());
  const total = Math.max(1, Math.ceil(data.length / P.CHUNK_BYTES));
  m.chunks = total; m.size = data.length;
  if (!await sendEncrypted(to, P.groupMsgMessage({
      msgId:m.id, group, from:myCode(), fromName:S.name || 'مستخدم آيفون',
      kind:'voice', duration:m.duration, chunks:total, size:data.length,
      ts:m.time }), await P.chatTopicFor(to, myCode(), m.id), true))
    return false;
  for (let i = 0; i < total; i++) {
    const part = data.subarray(i * P.CHUNK_BYTES, (i + 1) * P.CHUNK_BYTES);
    if (!await sendEncrypted(to, { type:'chat_chunk', msgId:m.id,
        groupId:m.groupId, idx:i, total, ts:m.time, data:b64encode(part) },
        await P.chatTopicFor(to, myCode(), m.id + '-' + i), true))
      return false;
    m.progress = Math.round((i + 1) / total * 100); renderChat();
  }
  return true;
}
async function publishGroupMediaChunksTo(m, to, indices) {
  const blob = await mediaGet(m.mediaId);
  if (!blob) return false;
  const data = new Uint8Array(await blob.arrayBuffer());
  m.size = data.length; m.chunks = P.mediaChunkCount(data.length);
  for (const i of indices) {
    if (mediaCancels.has(m.id)) return false;
    const part = data.subarray(i * P.MEDIA_CHUNK_BYTES,
      (i + 1) * P.MEDIA_CHUNK_BYTES);
    if (!await sendRawEncrypted(to, part,
        await P.mediaTopicFor(to, m.mediaId, i))) return false;
  }
  return true;
}
async function publishGroupMediaTo(m, group, to) {
  const blob = await mediaGet(m.mediaId);
  if (!blob) return false;
  m.size = blob.size; m.chunks = P.mediaChunkCount(blob.size);
  if (!await publishGroupMediaChunksTo(m, to,
      [...Array(m.chunks).keys()])) {
    if (mediaCancels.has(m.id)) { // إلغاء: امسح ما نُشر لهذا العضو
      mediaCancels.delete(m.id); m.status = 'cancelled'; m.progress = null;
      for (let i = 0; i < m.chunks; i++)
        clearRetained(await P.mediaTopicFor(to, m.mediaId, i));
      save(); renderChat();
    }
    return false;
  }
  m.progress = 100; renderChat();
  // الوصف أخيرًا retained كما في 1:1، لكن بمغلف group_msg
  return sendEncrypted(to, P.groupMsgMessage({
      msgId:m.id, group, from:myCode(), fromName:S.name || 'مستخدم آيفون',
      kind:'media', mediaId:m.mediaId, mediaKind:m.mediaKind, mime:m.mime,
      size:m.size, chunks:m.chunks, width:m.width, height:m.height,
      durationMs:m.durationMs, caption:m.caption, thumb:m.thumb,
      name:m.name, ts:m.time }),
    await P.chatTopicFor(to, myCode(), m.id), true);
}
function queueGroupMessage(group, fields) {
  const m = { id:newMsgId(), groupId:group.groupId, mine:true,
    from:myCode(), fromName:S.name || '', time:Date.now(),
    status:'pending', ackedBy:[], readBy:[],
    recipients:P.groupFanoutRecipients(group, myCode(), S.blocked),
    ...fields };
  groupChatOf(group.groupId).push(m); save();
  publishGroupMessage(m);
  for (const to of m.recipients) maybeClosedAppPush(to, 'message');
  renderChat(); renderChatList();
  return m;
}
const sendGroupText = (group, body) =>
  queueGroupMessage(group, { kind:'text', body });
async function sendGroupVoice(group, blob, duration) {
  const m = { id:newMsgId(), groupId:group.groupId, mine:true, kind:'voice',
    from:myCode(), fromName:S.name || '', duration, time:Date.now(),
    status:'pending', progress:0, ackedBy:[], readBy:[],
    recipients:P.groupFanoutRecipients(group, myCode(), S.blocked) };
  await voicePut(m.id, blob);
  groupChatOf(group.groupId).push(m); save(); publishGroupMessage(m);
  for (const to of m.recipients) maybeClosedAppPush(to, 'message');
  renderChat(); renderChatList();
}
async function sendGroupMedia(group, prep) {
  const m = { id:newMsgId(), mediaId:newMsgId() + newMsgId(),
    groupId:group.groupId, mine:true, kind:'media', mediaKind:prep.kind,
    mime:prep.blob.type || prep.mime, name:prep.name || '',
    width:prep.width || 0, height:prep.height || 0,
    durationMs:prep.durationMs || 0, caption:prep.caption || '',
    thumb:prep.thumb || '', size:prep.blob.size,
    chunks:P.mediaChunkCount(prep.blob.size),
    from:myCode(), fromName:S.name || '', time:Date.now(),
    status:'pending', progress:0, ackedBy:[], readBy:[],
    recipients:P.groupFanoutRecipients(group, myCode(), S.blocked) };
  await mediaPut(m.mediaId, prep.blob);
  mediaUrls[m.mediaId] = URL.createObjectURL(prep.blob);
  groupChatOf(group.groupId).push(m); save(); publishGroupMessage(m);
  for (const to of m.recipients) maybeClosedAppPush(to, 'message');
  renderChat(); renderChatList();
}
// رسالة نظام مني (إنشاء/إضافة/إزالة/مغادرة/إعادة تسمية) تُحفظ عندي
// وتُنسخ للأعضاء؛ recipientsOverride لإبلاغ المُزال نفسه قبل حذفه.
function sendGroupSystem(group, event, target, targetName, recipientsOverride) {
  const body = P.groupSystemText(event, { fromName:S.name,
    targetName, groupName:group.name });
  return queueGroupMessage(group, { kind:'system', event,
    target:target || '', targetName:targetName || '', body,
    ...(recipientsOverride ? { recipients: recipientsOverride
      .filter(c => c !== myCode() && !isBlocked(c)) } : {}) });
}
// إنشاء مجموعة من الجهات (اختيار متعدد، حد 20 معي)
function createChatGroup(name, memberCodes) {
  const members = S.contacts
    .filter(c => memberCodes.includes(c.code) && !isBlocked(c.code));
  const group = P.createGroup({ name:name.trim(), members,
    createdBy:myCode(), createdByName:S.name, ts:Date.now() });
  if (!group || group.members.length < 2) return null;
  upsertGroup(group);
  sendGroupSystem(group, 'create');
  return group;
}
function renameChatGroup(group, name) {
  if (!group || group.createdBy !== myCode() || !name.trim()) return;
  group.name = name.trim().slice(0, 60); save();
  sendGroupSystem(group, 'rename');
  render();
}
function addGroupMembers(group, memberCodes) {
  if (!group || group.createdBy !== myCode()) return;
  const added = S.contacts.filter(c => memberCodes.includes(c.code)
    && !isBlocked(c.code) && !P.groupMember(group, c.code));
  for (const c of added) {
    if (group.members.length >= P.GROUP_MAX_MEMBERS) break;
    group.members.push({ code:c.code, name:c.name });
    save();
    sendGroupSystem(group, 'add', c.code, c.name);
  }
  render();
}
function removeGroupMember(group, code) {
  if (!group || group.createdBy !== myCode() || code === myCode()) return;
  const name = groupMemberName(group, code);
  const before = group.members.map(m => m.code);
  group.members = group.members.filter(m => m.code !== code);
  save();
  // أبلغ الجميع بمن فيهم المُزال (القائمة الجديدة في المغلف)
  sendGroupSystem(group, 'remove', code, name, before);
  render();
}
function leaveChatGroup(group) {
  if (!group) return;
  const before = group.members.map(m => m.code);
  group.members = group.members.filter(m => m.code !== myCode());
  save();
  // أبلغ الباقين ثم احذف محليًا (سجلّي يبقى؟ لا: مغادرة = حذف عندي)
  const m = { id:newMsgId(), groupId:group.groupId, mine:true,
    kind:'system', event:'leave', target:myCode(), targetName:S.name,
    body:P.groupSystemText('leave', { targetName:S.name }),
    from:myCode(), fromName:S.name || '', time:Date.now(),
    status:'pending', ackedBy:[], readBy:[],
    recipients:before.filter(c => c !== myCode() && !isBlocked(c)) };
  m.groupSnapshot = { ...group, members:[...group.members] };
  S.groupOutbox.push(m); save();
  publishGroupMessage(m); // يُحذف من الصادر عند نجاح النشر، أو عند إعادة الاتصال
  S.groups = S.groups.filter(g => g.groupId !== group.groupId);
  delete S.groupChats[group.groupId];
  if (ui.chatGroup === group.groupId) ui.chatGroup = null;
  save(); render();
}
function deleteChatGroupLocal(group) {
  if (!group) return;
  S.groups = S.groups.filter(g => g.groupId !== group.groupId);
  delete S.groupChats[group.groupId];
  S.groupHandled[group.groupId] = Date.now(); // لا تُعاد من رسائل قديمة
  if (ui.chatGroup === group.groupId) ui.chatGroup = null;
  save(); render();
}
function acceptGroupInvite(invite) {
  const group = upsertGroup({ groupId:invite.groupId, name:invite.groupName,
    members:invite.members, createdBy:invite.createdBy, ts:invite.ts });
  if (!group) return;
  // أعلم الأعضاء بانضمامي (رسالة نظام join)
  sendGroupSystem(group, 'join', myCode(), S.name);
  ui.tab = 'chat'; render(); openGroup(group.groupId);
}
function declineGroupInvite(invite) {
  S.groupInvites = S.groupInvites.filter(i => i.groupId !== invite.groupId);
  S.groupHandled[invite.groupId] = Date.now();
  save(); render();
}
// وارد مجموعة: محظور مخفي، دعوة غير جهة في «جهاتي فقط» طلب معلّق،
// وغير ذلك انضمام/تحديث تلقائي من قائمة الأعضاء المرفقة.
async function handleGroupMsg(msg, from, fromName) {
  if (!P.isGroupMsg(msg) || from === myCode()) return;
  const groupId = String(msg.groupId).toLowerCase();
  const known = groupById(groupId);
  const action = P.incomingGroupAction({ contactsOnly:S.contactsOnly,
    contacts:S.contacts, blocked:S.blocked, myCode:myCode(), from, msg,
    knownGroup:known });
  if (action === 'ignore') {
    // محظور/لست عضوًا: امسح النسخة المحفوظة، بلا إشعار ولا تأكيد.
    // استثناء: رسالة نظام من محظور في مجموعة معروفة تحدّث العضوية صامتًا.
    if (known && msg.kind === 'system' && isBlocked(from)) {
      const updated = P.applyGroupSystem(known, msg, myCode());
      if (updated) { upsertGroup(updated); render(); }
    }
    await clearGroupRetained(from, msg.msgId);
    if (msg.kind === 'media' && msg.mediaId)
      for (let i = 0; i < (msg.chunks || 0); i++)
        clearRetained(await P.mediaTopicFor(myCode(), msg.mediaId, i));
    return;
  }
  if (action === 'pending') {
    // دعوة من غير جهة: طلب مجموعة معلّق، لا انضمام ولا رسالة ولا تأكيد
    if ((S.groupHandled[groupId] || 0) < (msg.ts || 0)) {
      const res = P.upsertGroupInvite(S.groupInvites, {
        groupId, groupName:msg.groupName, members:msg.members,
        createdBy:msg.createdBy, from, fromName, ts:msg.ts || Date.now() },
        myCode());
      S.groupInvites = res.list; save();
      if (res.created) notify('👥 دعوة مجموعة',
        fromName + ' دعاك إلى مجموعة «' + (msg.groupName || 'مجموعة') + '»',
        { tag:'group-invite-' + groupId, kind:'add' });
      render();
    }
    await clearGroupRetained(from, msg.msgId);
    return;
  }
  // إدارة المجموعة للمنشئ فقط: إضافة/إزالة/تسمية منه وحده،
  // وانضمام/مغادرة من صاحبها وحده؛ غير ذلك يُتجاهل بلا فقاعة.
  if (known && msg.kind === 'system') {
    const creatorOnly = ['add', 'remove', 'rename'].includes(msg.event);
    const selfOnly = ['join', 'leave'].includes(msg.event);
    if ((creatorOnly && from !== known.createdBy)
        || (selfOnly && P.normalizeCode(msg.target) !== from)) {
      await clearGroupRetained(from, msg.msgId); return;
    }
  }
  // مقبولة: أنشئ/حدّث المجموعة من المغلف (الاسم والأعضاء والمنشئ)
  let group = known;
  if (msg.kind === 'system' && known) {
    group = upsertGroup(P.applyGroupSystem(known, msg, myCode()) || known);
  } else if (!known) {
    if ((S.groupHandled[groupId] || 0) >= (msg.ts || 0)) {
      await clearGroupRetained(from, msg.msgId); return; // حذفتها محليًا
    }
    group = upsertGroup({ groupId, name:msg.groupName,
      members:msg.members, createdBy:msg.createdBy, ts:msg.ts });
  }
  // رسالة عادية لا تغيّر العضوية/الاسم: التغيير برسائل النظام فقط
  if (!group) return;
  const list = groupChatOf(groupId);
  const isOpen = ui.chatGroup === groupId;
  const senderName = fromName || groupMemberName(group, from);
  const preview = msg.kind === 'voice' ? '🎤 رسالة صوتية'
    : msg.kind === 'media' ? (msg.mediaKind === 'photo' ? '📷 صورة'
      : msg.mediaKind === 'video' ? '🎥 مقطع فيديو'
      : '📄 مستند: ' + (msg.name || ''))
    : (msg.body ?? msg.text ?? '');
  const notifyGroup = () => {
    if (!isOpen && msg.kind !== 'system')
      notify('👥 ' + group.name, senderName + ': ' + preview,
        { tag:'group-' + groupId, group:groupId, kind:'message' });
  };
  if (msg.kind === 'media') {
    const p = pendingMedia[msg.mediaId]
      || (pendingMedia[msg.mediaId] = { parts:{}, from, reqs:0 });
    p.meta = msg; p.from = from; p.groupId = groupId;
    if (!list.some(x => x.id === msg.msgId)) {
      list.push({ id:msg.msgId, mediaId:msg.mediaId, groupId, mine:false,
        kind:'media', mediaKind:msg.mediaKind, mime:msg.mime,
        name:msg.name || '', size:msg.size, chunks:msg.chunks,
        width:msg.width, height:msg.height, durationMs:msg.durationMs,
        caption:msg.caption || '', thumb:msg.thumb || '',
        received:Object.keys(p.parts).length, from, fromName:senderName,
        time:msg.ts, status:'receiving', read:isOpen });
      list.sort((a, b) => a.time - b.time); save();
      renderChat(); renderTabs(); renderChatList();
    }
    if (await mediaGet(msg.mediaId)) {
      const m = list.find(x => x.id === msg.msgId);
      if (m && m.status === 'receiving') { m.status = 'done'; save(); renderChat(); }
      sendGroupAck(from, groupId, msg.msgId, isOpen);
      await clearGroupRetained(from, msg.msgId);
      return;
    }
    tryCompleteMedia(msg.mediaId); return;
  }
  if (msg.kind === 'voice') {
    const p = pendingChunks[msg.msgId]
      || (pendingChunks[msg.msgId] = { parts:{}, from });
    p.meta = msg; p.total = msg.chunks; p.from = from; p.groupId = groupId;
    if (!list.some(x => x.id === msg.msgId)) {
      list.push({ id:msg.msgId, groupId, mine:false, kind:'voice',
        duration:msg.duration, from, fromName:senderName, time:msg.ts,
        status:'receiving', read:isOpen });
      list.sort((a, b) => a.time - b.time); save();
      renderChat(); renderTabs(); renderChatList();
    }
    tryCompleteVoice(msg.msgId); return;
  }
  // نص/نظام
  if (!list.some(x => x.id === msg.msgId)) {
    list.push({ id:msg.msgId, groupId, mine:false,
      kind: msg.nudge ? 'nudge' : msg.kind,
      body: msg.nudge ? '📳 أرسل لك اهتزازًا'
        : (msg.body ?? msg.text ?? ''), event:msg.event || '',
      target:msg.target || '', targetName:msg.targetName || '',
      from, fromName:senderName, time:msg.ts, read:isOpen || msg.kind === 'system' });
    list.sort((a, b) => a.time - b.time); save();
    notifyGroup();
    if (msg.nudge) nudgeEffects(from, msg.ts);
    renderChat(); renderTabs(); renderChatList();
  }
  if (msg.kind !== 'system') sendGroupAck(from, groupId, msg.msgId, isOpen);
  await clearGroupRetained(from, msg.msgId);
  if (group.removed) render(); // أُزلت: المحادثة للقراءة فقط
}

// ---------- المكالمات (WebRTC) ----------
const call = { state:'idle', pc:null, stream:null, peer:'', peerName:'', callId:'',
  outgoing:false, pendingIce:[], remoteSet:false, timer:null, startedAt:0, dc:null,
  ringingAck:false, ackTimer:null,
  // فيديو قليل البيانات: كاميرتي/فيديو الطرف/إعادة التفاوض الجارية
  videoStream:null, videoSender:null, videoFacing:'user', remoteVideo:false,
  videoPrompt:false, videoNegotiating:false, videoOfferSent:false, remoteVideoStream:null,
  videoWanted:false, videoTimer:null };
const endedCalls = new Set();
const hangup = { callId:'', to:'', type:'bye', reason:null, timer:null, attempts:0, rejectTs:0 };
let ringtone = null;
// مكالمة انتظار واحدة: عرض وارد أثناء مكالمة حالية، بلا رفض «مشغول»
// حتى يرفضها المستخدم أو ينهي الحالية ويرد، أو يلغي المتصل/تنتهي المهلة.
let waiting = null; // {peer, peerName, callId, sdp, expiresAt, timer}
let waitingBeep = null;

function newPc() {
  const pc = new RTCPeerConnection({ iceServers: P.STUN_SERVERS });
  pc.onicecandidate = e => { if (e.candidate) sendInbox(call.peer,
    { type:'ice', callId:call.callId, mid:e.candidate.sdpMid,
      mline:e.candidate.sdpMLineIndex, candidate:e.candidate.candidate }); };
  pc.ontrack = e => {
    const stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
    if (e.track.kind === 'video') {
      // فيديو الطرف الآخر (صامت هنا؛ صوته يأتي من remoteAudio حتى لا يتكرر)
      const rv = $('#remoteVideo'); rv.srcObject = stream;
      call.remoteVideoStream = stream; // إعادة التفعيل قد لا تُطلق ontrack من جديد
      call.remoteVideo = true;
      if (!call.videoStream) call.videoPrompt = true; // كاميرتي لا تعمل إلا بموافقتي
      rv.play().catch(()=>{});
      e.track.onunmute = () => { call.remoteVideo = true;
        if (!call.videoStream) call.videoPrompt = true;
        updateVideoStage(); renderCall(); };
      e.track.onended = () => { call.remoteVideo = false; call.videoPrompt = false;
        call.remoteVideoStream = null; rv.srcObject = null;
        updateVideoStage(); renderCall(); };
      updateVideoStage(); renderCall(); return;
    }
    const a = $('#remoteAudio');
    a.srcObject = stream;
    a.play().then(() => { ui.audioBlocked = false; renderCall(); })
      .catch(() => { ui.audioBlocked = true; renderCall(); }); // زر 🔊 في شريط المكالمة
  };
  pc.onconnectionstatechange = () => {
    if (call.pc !== pc) return;
    if (pc.connectionState === 'connected') { clearTimeout(call.timer); setCallState('inCall', 'متصل'); }
    if (pc.connectionState === 'failed' && call.state !== 'idle')
      endCallLocal('فشل الاتصال الصوتي. جرّب شبكة أخرى؛ بعض الشبكات تمنع الاتصال المباشر وتحتاج TURN غير المتوفر مجانًا');
    if (pc.connectionState === 'disconnected' && call.state !== 'idle')
      setTimeout(() => { if (call.pc === pc && pc.connectionState === 'disconnected')
        endCallLocal('انقطع الاتصال بسبب الشبكة'); }, 5000);
  };
  pc.oniceconnectionstatechange = () => {
    if (call.pc !== pc) return;
    if (pc.iceConnectionState === 'failed' && call.state !== 'idle')
      endCallLocal('فشل الاتصال الصوتي (ICE). جرّب شبكة أخرى؛ بعض الشبكات تحتاج TURN غير المتوفر مجانًا');
  };
  pc.ondatachannel = e => setupDc(e.channel);
  return pc;
}
let dcPingTimer = null;
function setupDc(dc) {
  call.dc = dc;
  dc.onopen = () => {
    const ping = () => { try { dc.readyState === 'open' && dc.send(P.dcPingMessage(call.callId)); } catch(_){} };
    ping(); clearInterval(dcPingTimer); dcPingTimer = setInterval(ping, 5000);
  };
  dc.onclose = () => clearInterval(dcPingTimer);
  dc.onmessage = e => {
    const m = P.parseDcMessage(e.data);
    if (m && m.type === 'bye' && (!m.callId || m.callId === call.callId))
      endCallLocal('انتهت المكالمة');
  };
}
function micErrorMessage(e) {
  const name = e && e.name || '';
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    return 'الميكروفون غير متاح هنا: افتح الرابط في سفاري مباشرة (ليس داخل واتساب) أو من أيقونة الشاشة الرئيسية';
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return 'رفضت إذن الميكروفون: اسمح به من إعدادات سفاري (Aa ← إعدادات الموقع ← الميكروفون) ثم حاول';
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return 'لم يُعثر على ميكروفون في الجهاز (' + name + ')';
  if (name === 'NotReadableError' || name === 'AbortError')
    return 'الميكروفون مشغول بتطبيق آخر، أغلقه وحاول (' + name + ')';
  return 'تعذّر فتح الميكروفون (' + (name || e) + ')';
}
async function getMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    throw new Error('getUserMedia unsupported');
  try {
    return await navigator.mediaDevices.getUserMedia(
      { audio:{ echoCancellation:true, noiseSuppression:true, autoGainControl:true }, video:false });
  } catch (e) {
    // سفاري القديم قد يرفض بعض القيود؛ جرّب أبسط صيغة قبل الاستسلام
    if (e && (e.name === 'OverconstrainedError' || e.name === 'TypeError'))
      return navigator.mediaDevices.getUserMedia({ audio:true, video:false });
    throw e;
  }
}
// فتح قفل الصوت بلمسة المستخدم حتى يرنّ الجرس ويُسمع الطرف الآخر لاحقًا:
// سفاري يمنع تشغيل الصوت دون تفاعل سابق مع الصفحة.
let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch(_){}
  const a = $('#remoteAudio');
  if (a && !a.srcObject) a.play().catch(()=>{});
}
document.addEventListener('pointerdown', unlockAudio);

// ---------- فيديو قليل البيانات (إعادة تفاوض على نفس الاتصال) ----------
// تبدأ المكالمة صوتًا؛ تشغيل الكاميرا يرسل video_offer، والطرف يرد
// تلقائيًا video_answer ويعرض الفيديو الوارد، وكاميرته لا تعمل إلا إن
// ضغط «تشغيل كاميرتي» فيرسل عندها video_offer خاصًا به. السقف
// 320x240 و15-20 إطارًا و~250kbps (قيود الكاميرا + معلمات المُرسِل
// + b=AS:250 في SDP). ICE يستمر برسائل ice نفسها وبنفس callId.
function updateVideoStage() {
  const stage = $('#videoStage'), rv = $('#remoteVideo'), lv = $('#localVideo');
  if (!stage || !rv || !lv) return;
  if (call.remoteVideo && !rv.srcObject && call.remoteVideoStream)
    rv.srcObject = call.remoteVideoStream;
  rv.hidden = !(call.remoteVideo && rv.srcObject);
  lv.hidden = !(call.videoStream && lv.srcObject);
  lv.classList.toggle('mirror', call.videoFacing === 'user');
  stage.hidden = rv.hidden && lv.hidden;
}
function stopLocalVideoTracks() {
  try { call.videoStream && call.videoStream.getTracks().forEach(t => t.stop()); } catch(_){}
  call.videoStream = null;
  const lv = $('#localVideo'); if (lv) lv.srcObject = null;
}
function clearVideo() {
  clearTimeout(call.videoTimer);
  stopLocalVideoTracks();
  const rv = $('#remoteVideo'); if (rv) rv.srcObject = null;
  Object.assign(call, { videoSender:null, remoteVideo:false, videoPrompt:false,
    videoNegotiating:false, videoOfferSent:false, videoWanted:false,
    remoteVideoStream:null });
  updateVideoStage();
}
function cameraErrorMessage(e) {
  const name = e && e.name || '';
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    return 'الكاميرا غير متاحة هنا: افتح الرابط في سفاري مباشرة أو من أيقونة الشاشة الرئيسية';
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return 'رفضت إذن الكاميرا: اسمح بها من إعدادات سفاري (Aa ← إعدادات الموقع ← الكاميرا) ثم حاول';
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return 'لم يُعثر على كاميرا في الجهاز (' + name + ')';
  if (name === 'NotReadableError' || name === 'AbortError')
    return 'الكاميرا مشغولة بتطبيق آخر، أغلقه وحاول (' + name + ')';
  return 'تعذّر فتح الكاميرا (' + (name || e) + ')';
}
async function getCamera(facing) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    throw new Error('getUserMedia unsupported');
  try {
    return await navigator.mediaDevices.getUserMedia(P.videoConstraints(facing));
  } catch (e) {
    // سفاري قد يرفض بعض القيود (max/frameRate)؛ خفّف تدريجيًا قبل الاستسلام
    if (!e || !['OverconstrainedError','TypeError','NotFoundError'].includes(e.name)) throw e;
    try {
      return await navigator.mediaDevices.getUserMedia({ audio:false, video:{
        width:P.VIDEO_WIDTH, height:P.VIDEO_HEIGHT,
        frameRate:P.VIDEO_FPS_MAX, facingMode:facing } });
    } catch (e2) {
      if (!e2 || !['OverconstrainedError','TypeError','NotFoundError'].includes(e2.name)) throw e2;
      return navigator.mediaDevices.getUserMedia({ audio:false, video:true });
    }
  }
}
async function applyVideoCap(sender) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = P.VIDEO_MAX_BITRATE_BPS;
    params.encodings[0].maxFramerate = P.VIDEO_FPS_MAX;
    await sender.setParameters(params);
  } catch(_){} // سفاري قد يرفض بعض المعلمات؛ قيود الكاميرا وb=AS يكفيان
}
const videoTransceiver = () => call.pc && call.pc.getTransceivers().find(t =>
  !t.stopped && (t.sender === call.videoSender || t.sender.track?.kind === 'video'
  || t.receiver.track?.kind === 'video'));
function videoMessage(text) {
  ui.videoMessage = text; renderCall();
  if (text) setTimeout(() => { if (ui.videoMessage === text) { ui.videoMessage = ''; renderCall(); } }, 6000);
}
async function sendVideoOffer() {
  if (!call.pc || call.state === 'idle') return false;
  call.videoNegotiating = true; call.videoOfferSent = true;
  try {
    const offer = await call.pc.createOffer();
    await call.pc.setLocalDescription(offer);
    if (call.state === 'idle') return false;
    const sent = await sendInbox(call.peer, P.videoSignalMessage('video_offer', {
      callId:call.callId, sdp:P.mungeSdp(call.pc.localDescription.sdp),
      from:myCode(), fromName:S.name || 'مستخدم آيفون', ts:Date.now() }));
    if (!sent) throw new Error('send failed');
    // نسخة قديمة عند الطرف تتجاهل video_offer: لا نعلّق المكالمة للأبد
    clearTimeout(call.videoTimer);
    const cid = call.callId;
    call.videoTimer = setTimeout(async () => {
      if (call.state === 'idle' || call.callId !== cid || !call.videoOfferSent) return;
      try { if (call.pc?.signalingState === 'have-local-offer')
        await call.pc.setLocalDescription({ type:'rollback' }); } catch(_){}
      try { call.videoSender && call.pc?.removeTrack(call.videoSender); } catch(_){}
      call.videoSender = null; call.videoOfferSent = false; call.videoNegotiating = false;
      stopLocalVideoTracks(); updateVideoStage();
      videoMessage('الطرف الآخر لم يستجب للفيديو — قد تكون نسخته قديمة. المكالمة الصوتية مستمرة');
    }, 12000);
    return true;
  } catch (e) {
    call.videoNegotiating = false; call.videoOfferSent = false;
    videoMessage('تعذّر تفعيل الفيديو (' + (e.name || e) + ')، المكالمة الصوتية مستمرة');
    return false;
  }
}
async function enableVideo() {
  if (call.state !== 'inCall') return; // تبدأ صوتًا، والفيديو بعد اتصال الصوت
  if (call.videoStream) return;
  unlockAudio(); call.videoPrompt = false;
  let stream;
  try { stream = await getCamera(call.videoFacing); }
  catch (e) { videoMessage(cameraErrorMessage(e)); return; }
  if (call.state === 'idle' || !call.pc) { stream.getTracks().forEach(t => t.stop()); return; }
  call.videoStream = stream;
  const lv = $('#localVideo'); lv.srcObject = stream; lv.play().catch(()=>{});
  updateVideoStage(); renderCall();
  const track = stream.getVideoTracks()[0];
  if (!track) { stopLocalVideoTracks(); videoMessage('لا توجد صورة من الكاميرا'); return; }
  try {
    const tr = videoTransceiver();
    if (tr) { // مسار موجود (كنت أشاهد فقط): فعّل الإرسال عليه
      tr.direction = 'sendrecv';
      await tr.sender.replaceTrack(track);
      call.videoSender = tr.sender;
    } else {
      call.videoSender = call.pc.addTrack(track, stream);
    }
    await applyVideoCap(call.videoSender);
  } catch (e) {
    stopLocalVideoTracks(); updateVideoStage();
    videoMessage('تعذّر تفعيل الفيديو (' + (e.name || e) + ')'); return;
  }
  if (call.videoNegotiating && !call.videoOfferSent) {
    call.videoWanted = true; renderCall(); return; // بعد جواب العرض الوارد
  }
  await sendVideoOffer();
  renderCall();
}
async function disableVideo() {
  if (!call.videoStream && !call.videoSender) return;
  stopLocalVideoTracks();
  try { await call.videoSender?.replaceTrack(null); } catch(_){}
  sendInbox(call.peer, P.videoSignalMessage('video_off', {
    callId:call.callId, from:myCode(), fromName:S.name || 'مستخدم آيفون', ts:Date.now() }));
  ui.videoMessage = ''; updateVideoStage(); renderCall();
}
async function switchCamera() {
  const next = call.videoFacing === 'user' ? 'environment' : 'user';
  if (!call.videoStream) { call.videoFacing = next; renderCall(); return; }
  const prev = call.videoFacing;
  stopLocalVideoTracks(); // سفاري لا يفتح كاميرتين معًا غالبًا
  try {
    const stream = await getCamera(next);
    if (call.state === 'idle') { stream.getTracks().forEach(t => t.stop()); return; }
    call.videoFacing = next; call.videoStream = stream;
    const lv = $('#localVideo'); lv.srcObject = stream; lv.play().catch(()=>{});
    await call.videoSender?.replaceTrack(stream.getVideoTracks()[0]);
    if (call.videoSender) await applyVideoCap(call.videoSender);
  } catch (e) {
    call.videoFacing = prev;
    try { // حاول استعادة الكاميرا السابقة حتى لا تنقطع الصورة
      const stream = await getCamera(prev);
      call.videoStream = stream;
      const lv = $('#localVideo'); lv.srcObject = stream; lv.play().catch(()=>{});
      await call.videoSender?.replaceTrack(stream.getVideoTracks()[0]);
    } catch(_){}
    videoMessage(cameraErrorMessage(e));
  }
  updateVideoStage(); renderCall();
}
async function onVideoOffer(msg, from) {
  if (!P.isVideoSignal(msg) || msg.callId !== call.callId || from !== call.peer
      || call.state === 'idle' || !call.pc) return;
  if (call.videoOfferSent && call.pc.signalingState === 'have-local-offer') {
    // فعّلنا الفيديو معًا في نفس اللحظة (glare): صاحب الرمز الأصغر يتراجع
    // عن عرضه ويرد على عرض الطرف ثم يعيد إرسال عرضه، والآخر يتجاهل
    // العرض الوارد وينتظر جواب عرضه — فلا يدور الطرفان في حلقة.
    if (myCode() > call.peer) return;
    try { await call.pc.setLocalDescription({ type:'rollback' }); } catch(_){ return; }
    clearTimeout(call.videoTimer);
    call.videoOfferSent = false; call.videoWanted = !!call.videoStream;
  }
  call.videoNegotiating = true;
  try {
    await call.pc.setRemoteDescription({ type:'offer', sdp:msg.sdp });
    call.remoteSet = true; flushIce();
    call.remoteVideo = true;
    if (!call.videoStream) call.videoPrompt = true;
    const tr = videoTransceiver();
    if (tr && call.videoStream) tr.direction = 'sendrecv';
    const ans = await call.pc.createAnswer();
    await call.pc.setLocalDescription(ans);
    if (call.state === 'idle') return;
    await sendInbox(call.peer, P.videoSignalMessage('video_answer', {
      callId:call.callId, sdp:P.mungeSdp(call.pc.localDescription.sdp),
      from:myCode(), fromName:S.name || 'مستخدم آيفون', ts:Date.now() }));
    if (call.videoSender) await applyVideoCap(call.videoSender);
    ui.videoMessage = '';
  } catch (e) {
    videoMessage('تعذّر استقبال الفيديو (' + (e.name || e) + ')، المكالمة الصوتية مستمرة');
  } finally {
    call.videoNegotiating = false; updateVideoStage(); renderCall();
  }
  if (call.videoWanted && call.videoStream && call.state !== 'idle') {
    call.videoWanted = false; await sendVideoOffer(); renderCall();
  }
}
async function onVideoAnswer(msg, from) {
  if (!P.isVideoSignal(msg) || msg.callId !== call.callId || from !== call.peer
      || call.state === 'idle' || !call.pc) return;
  try {
    await call.pc.setRemoteDescription({ type:'answer', sdp:msg.sdp });
    call.remoteSet = true; flushIce();
    clearTimeout(call.videoTimer);
    call.videoOfferSent = false; call.videoNegotiating = false;
    ui.videoMessage = '';
  } catch (e) {
    call.videoOfferSent = false; call.videoNegotiating = false;
    videoMessage('تعذّر إكمال الفيديو (' + (e.name || e) + ')، المكالمة الصوتية مستمرة');
  }
  updateVideoStage(); renderCall();
}
function onVideoOff(msg, from) {
  if (msg.callId !== call.callId || from !== call.peer) return;
  call.remoteVideo = false; call.videoPrompt = false;
  const rv = $('#remoteVideo'); if (rv) rv.srcObject = null;
  updateVideoStage(); renderCall();
}

async function startCall(code, name) {
  if (call.state !== 'idle') return;
  if (gcall.state !== 'idle') { ui.callMessage = 'أنت في مكالمة جماعية الآن';
    renderCall(); setTimeout(() => { ui.callMessage=''; renderCall(); }, 4000); return; }
  if (isBlocked(code)) { ui.callMessage = '🚫 هذا الشخص محظور — ألغِ الحظر أولًا للمكالمة';
    renderCall(); setTimeout(() => { ui.callMessage=''; renderCall(); }, 4000); return; }
  unlockAudio();
  if (!connected) { ui.callMessage = 'لا يوجد اتصال بالإنترنت الآن، حاول بعد لحظات';
    renderCall(); setTimeout(() => { ui.callMessage=''; renderCall(); }, 4000); return; }
  call.peer = P.normalizeCode(code); call.peerName = name || contactName(code);
  call.callId = newMsgId(); call.outgoing = true; call.pendingIce = []; call.remoteSet = false; adoptEarlyIce();
  call.ringingAck = false; clearTimeout(call.ackTimer); ui.videoMessage = '';
  setCallState('calling', P.outgoingCallLabel(call.peerName, false, 0));
  try {
    call.stream = await getMic();
    call.pc = newPc();
    call.stream.getTracks().forEach(t => call.pc.addTrack(t, call.stream));
    setupDc(call.pc.createDataChannel('control'));
    const offer = await call.pc.createOffer();
    // سفاري صارم مع SDP معدّل محليًا: ثبّت الأصلي محليًا وأرسل المقيّد للطرف
    await call.pc.setLocalDescription(offer);
    if (call.state === 'idle') return; // أُلغيت قبل إرسال العرض
    const sent = await sendInbox(call.peer,
      { type:'offer', callId:call.callId, sdp:P.mungeSdp(call.pc.localDescription.sdp) });
    if (!sent) { endCallLocal('تعذّر إرسال طلب الاتصال، تحقق من الإنترنت'); return; }
    maybeClosedAppPush(call.peer, 'call'); // آيفون مغلق: Web Push + ntfy احتياطيًا ليفتح ويرد
    armCallTimeout(45000);
    // إن لم يصل تأكيد رنين خلال 8 ثوانٍ فالعرض لم يصل على الأرجح
    // (التطبيق مغلق/لا إنترنت عنده، أو نسخته قديمة لا ترسل التأكيد).
    const cid = call.callId;
    clearTimeout(call.ackTimer);
    call.ackTimer = setTimeout(() => {
      if (call.state === 'calling' && call.callId === cid && !call.ringingAck)
        setCallState('calling', P.outgoingCallLabel(call.peerName, false, P.RINGING_ACK_TIMEOUT_MS));
    }, P.RINGING_ACK_TIMEOUT_MS);
  } catch (e) {
    endCallLocal(call.stream ? 'تعذّر بدء المكالمة (' + (e.name || e) + ')' : micErrorMessage(e));
  }
}
// تأكيد للمتصل أن عرضه وصل ويرنّ هنا فعلًا (واجهة رنين أو شريط انتظار)
function sendRingingAck(to, cid) {
  sendInbox(to, P.ringingMessage({ callId:cid, from:myCode(),
    fromName:S.name || 'مستخدم آيفون', ts:Date.now() }));
}
function onRinging(msg, from) {
  if (call.state !== 'calling' || msg.callId !== call.callId || from !== call.peer) return;
  call.ringingAck = true; clearTimeout(call.ackTimer);
  setCallState('calling', P.outgoingCallLabel(call.peerName, true, 0));
}
function onOffer(msg, from, fromName) {
  const cid = msg.callId;
  if (gcall.state !== 'idle') { // مشغول بمكالمة جماعية
    sendReject(from, cid, 'busy');
    endedCalls.add(cid); earlyIce.delete(cid);
    addHistory(fromName, from, 'missed'); render(); return;
  }
  if (endedCalls.has(cid)) { sendAck(from, cid); return; }
  if (cid === call.callId && call.state === 'ringing') { sendRingingAck(from, cid); return; } // تكرار: التأكيد الأول قد ضاع
  if (cid === call.callId && call.state !== 'idle') return; // تكرار عرض المكالمة الحالية
  if (waiting && cid === waiting.callId) { sendRingingAck(from, cid); return; } // تكرار عرض الانتظار
  upsertContact(fromName, from);
  const action = P.callWaitingAction(call.state, !!waiting, from === call.peer);
  if (action === 'busy') {
    sendReject(from, cid, 'busy');
    endedCalls.add(cid); earlyIce.delete(cid);
    addHistory(fromName, from, 'missed'); render(); return;
  }
  if (action === 'wait') {
    // لا رفض: المتصل يبقى يرنّ عنده، وعندي شريط انتظار مع تنبيه خفيف.
    // مرشحات ICE منه تُحفظ في earlyIce برقم مكالمته حتى الرد.
    waiting = { peer:from, peerName:fromName, callId:cid, sdp:msg.sdp,
      expiresAt:Date.now() + P.WAITING_TIMEOUT_MS, timer:null };
    waiting.timer = setTimeout(() => expireWaiting(cid), P.WAITING_TIMEOUT_MS);
    notify('مكالمة واردة أثناء مكالمة', fromName, { tag:'call-' + cid, peer:from, kind:'call' });
    startWaitingBeep(); renderCall(); sendRingingAck(from, cid); return;
  }
  call.peer = from; call.peerName = fromName; call.callId = cid; call.outgoing = false;
  call.pendingOffer = msg.sdp; call.pendingIce = []; call.remoteSet = false; adoptEarlyIce();
  setCallState('ringing', '📞 مكالمة واردة من ' + fromName);
  notify('مكالمة واردة', fromName, { tag:'call-' + cid, peer:from, kind:'call' }); startRingtone();
  sendRingingAck(from, cid);
  armCallTimeout(45000);
}
// إنهاء مكالمة الانتظار محليًا (رفض/إلغاء/مهلة) مع تسجيلها في السجل
function clearWaiting(kind) {
  if (!waiting) return null;
  const w = waiting; waiting = null;
  clearTimeout(w.timer); stopWaitingBeep();
  // عند الرد/الترقية تبقى مرشحات ICE المبكرة لتُعتمد في المكالمة الجديدة
  if (kind) { endedCalls.add(w.callId); earlyIce.delete(w.callId);
    addHistory(w.peerName, w.peer, kind); }
  return w;
}
function expireWaiting(cid) {
  if (!waiting || waiting.callId !== cid) return;
  clearWaiting('missed'); render();
}
function rejectWaiting() {
  const w = clearWaiting('rejected');
  if (!w) return;
  // رفض يدوي declined بالقنوات الثلاث (بريد + bye + call/<id>/reject
  // المحفوظ)، دون احتلال قناة الإنهاء المتكرر الخاصة بالمكالمة الحالية.
  sendReject(w.peer, w.callId, 'declined');
  render();
}
async function answerWaiting() { // إنهاء الحالية والرد على المنتظرة
  if (!waiting) return;
  const w = clearWaiting(null); // بلا تسجيل: ستُسجَّل كمكالمة واردة عند انتهائها
  unlockAudio();
  if (call.state !== 'idle') {
    const { peer, callId } = call;
    try { call.dc && call.dc.readyState === 'open' && call.dc.send(P.dcByeMessage(callId)); } catch(_){}
    sendHangupRepeated(peer, callId, 'bye', null);
    endCallLocal('انتهت المكالمة');
  }
  call.peer = w.peer; call.peerName = w.peerName; call.callId = w.callId; call.outgoing = false;
  call.pendingOffer = w.sdp; call.pendingIce = []; call.remoteSet = false; adoptEarlyIce();
  ui.callMessage = '';
  setCallState('ringing', '📞 مكالمة واردة من ' + w.peerName);
  await acceptCall();
}
// إن انتهت المكالمة الحالية من نفسها وبقيت منتظرة: تصبح رنينًا عاديًا
// بمهلتها المتبقية، مع رد/رفض كأي مكالمة واردة.
function promoteWaiting() {
  if (!waiting || call.state !== 'idle') return;
  const w = clearWaiting(null);
  call.peer = w.peer; call.peerName = w.peerName; call.callId = w.callId; call.outgoing = false;
  call.pendingOffer = w.sdp; call.pendingIce = []; call.remoteSet = false; adoptEarlyIce();
  ui.callMessage = '';
  setCallState('ringing', '📞 مكالمة واردة من ' + w.peerName);
  notify('مكالمة واردة', w.peerName, { tag:'call-' + w.callId, peer:w.peer, kind:'call' }); startRingtone();
  sendRingingAck(w.peer, w.callId); // صارت رنينًا عاديًا الآن
  armCallTimeout(Math.max(1000, w.expiresAt - Date.now()));
}
async function acceptCall() {
  stopRingtone(); unlockAudio();
  const cid = call.callId;
  try {
    call.stream = await getMic();
    if (call.callId !== cid || call.state === 'idle') { // ألغى المتصل أثناء فتح الميكروفون
      call.stream.getTracks().forEach(t => t.stop()); call.stream = null; return; }
    call.pc = newPc();
    call.stream.getTracks().forEach(t => call.pc.addTrack(t, call.stream));
    await call.pc.setRemoteDescription({ type:'offer', sdp:call.pendingOffer });
    call.remoteSet = true; flushIce();
    if ((call.pendingOffer || '').includes('m=video')) {
      call.remoteVideo = true; call.videoPrompt = true; }
    const ans = await call.pc.createAnswer();
    await call.pc.setLocalDescription(ans);
    if (call.callId !== cid || call.state === 'idle') return; // أُلغيت أثناء الرد
    await sendInbox(call.peer,
      { type:'answer', callId:call.callId, sdp:P.mungeSdp(call.pc.localDescription.sdp) });
    setCallState('connecting', 'جارٍ الاتصال…');
    armCallTimeout(30000);
  } catch (e) {
    if (call.callId !== cid || call.state === 'idle') return;
    const msg = call.stream ? 'تعذّر الرد على المكالمة (' + (e.name || e) + ')' : micErrorMessage(e);
    rejectCall(); ui.callMessage = msg; renderCall();
    setTimeout(() => { ui.callMessage=''; renderCall(); }, 6000);
  }
}
async function onAnswer(msg, from) {
  if (call.state !== 'calling' || msg.callId !== call.callId || !call.pc
      || (from && from !== call.peer)) return;
  try {
    await call.pc.setRemoteDescription({ type:'answer', sdp:msg.sdp });
  } catch (e) { endCallLocal('تعذّر إكمال الاتصال (' + (e.name || e) + ')'); return; }
  call.remoteSet = true; flushIce();
  if ((msg.sdp || '').includes('m=video')) {
    call.remoteVideo = true; call.videoPrompt = true; }
  clearTimeout(call.ackTimer);
  setCallState('connecting', 'جارٍ إكمال الاتصال…');
  armCallTimeout(30000);
}
// مرشحات ICE قد تسبق العرض/الجواب: احفظها برقم المكالمة بدل حذفها
const earlyIce = new Map();
function onIce(msg, from) {
  const c = P.iceCandidateFromMsg(msg);
  if (!c || !msg.callId || endedCalls.has(msg.callId)) return;
  // «جهاتي فقط»: مرشحات غير جهة لا تُحفظ إلا لمكالمة أنا بدأتها معه
  if (S.contactsOnly && from && !isContact(from) && from !== call.peer) return;
  if (msg.callId === call.callId && call.state !== 'idle') {
    // أثناء إعادة تفاوض الفيديو تُحفظ المرشحات حتى يُثبَّت الوصف الجديد،
    // وإلا رفضها المتصفح لأن قسم الفيديو لم يُعرف بعد.
    if (call.pc && call.remoteSet && !call.videoNegotiating)
      call.pc.addIceCandidate(c).catch(()=>{});
    else call.pendingIce.push(c);
  } else {
    const list = earlyIce.get(msg.callId) || [];
    list.push(c); earlyIce.set(msg.callId, list.slice(-50));
    if (earlyIce.size > 5) earlyIce.delete(earlyIce.keys().next().value);
  }
}
function adoptEarlyIce() {
  const list = earlyIce.get(call.callId);
  if (list) { call.pendingIce.push(...list); earlyIce.delete(call.callId); }
}
function flushIce() { if (!call.pc) return; for (const c of call.pendingIce) call.pc.addIceCandidate(c).catch(()=>{}); call.pendingIce = []; }
function sendAck(to, cid) { sendInbox(to, { type:'bye_ack', callId:cid }); }
// استلام الرفض المحفوظ عند المتصل: يُؤكَّد وتُمْسح نسخه دائمًا
// (مطبَّقًا كان أم قديمًا/لغير مكالمتنا/بعد إلغائنا أو مهلتنا) حتى لا
// تُعاد عند كل إعادة اتصال؛ وسباق الإلغاء/المهلة لا يبدّل الحالة
// ولا يكرر السجل (قرار rejectReceiptDecision كأندرويد).
function handleRetainedReject(msg, topic, parsed) {
  // أكّد وامسح كل النسخ المحفوظة أولًا مهما كان القرار، حتى يتوقف
  // الرافض عن التكرار ولا يُعاد الرفض عند إعادة الاتصال.
  clearRetained(topic);
  const from = P.normalizeCode(msg.from);
  if (from && from !== myCode()) sendAck(from, msg.callId);
  if (from) P.byeTopicFor(myCode(), from).then(clearRetained);
  if (from) clearRetainedOffer(from, msg.callId);
  const decision = P.rejectReceiptDecision(msg, {
    topicCallId:parsed ? parsed.callId : '', callId:call.callId,
    waitingCallId:waiting ? waiting.callId : '',
    active:call.state !== 'idle', ended:endedCalls.has(msg.callId) });
  if (decision === 'drop-waiting') { clearWaiting('missed'); render(); return; }
  if (decision !== 'apply') return; // قديم/غير مكالمتنا/انتهت بإلغاء أو مهلة
  const outcome = P.rejectOutcome(msg.reason);
  navigator.vibrate?.([200]);
  endCallLocal(outcome.label, outcome.kind); // يوقف الرنين/المهلة ويسجّل
}
function onByeReject(msg, from, fromName) {
  // وصل الرفض بقناة قديمة (بريد/bye): امسح نسخته المحفوظة أيضًا حتى
  // لا تُعاد لاحقًا؛ وإن نُشرت بعد مسحنا وصلتنا حيّة فتُتجاهل وتُمْسح.
  if (msg.type === 'reject' && msg.callId)
    P.rejectTopicFor(myCode(), msg.callId).then(t => { if (t) clearRetained(t); });
  // «جهاتي فقط»: إنهاء/رفض من غير جهة لا علاقة له بمكالمة جارية أو
  // منتظرة عندي (كمكالمة رفضناها تلقائيًا) — بلا تأكيد ولا سجل ولا
  // حفظ في الجهات. مكالمة أنا بدأتها معه تُعالج كالمعتاد.
  if (S.contactsOnly && !isContact(from) && from !== myCode()
      && !(msg.callId === call.callId && call.state !== 'idle')
      && !(waiting && msg.callId === waiting.callId)) {
    if (msg.callId) endedCalls.add(msg.callId);
    P.byeTopicFor(myCode(), from).then(clearRetained);
    return;
  }
  sendAck(from, msg.callId);
  P.byeTopicFor(myCode(), from).then(clearRetained);
  if (isBlocked(from) && !(msg.callId === call.callId && call.state !== 'idle'))
    return; // محظور: لا سجل ولا إشعار، حتى لو ألغى بعد الرفض التلقائي
  if (msg.type === 'reject') {
    // نفس قرار النسخة المحفوظة لكل النسخ (كأندرويد): قديم >60ث أو
    // لمكالمة انتهت بإلغائنا/مهلتنا يُتجاهل بلا سجل «فائتة» مضلّل.
    clearRetainedOffer(from, msg.callId);
    const decision = P.rejectReceiptDecision(msg, { callId:call.callId,
      waitingCallId:waiting ? waiting.callId : '',
      active:call.state !== 'idle', ended:endedCalls.has(msg.callId) });
    if (decision === 'drop-waiting') { clearWaiting('missed'); render(); }
    else if (decision === 'apply') {
      const outcome = P.rejectOutcome(msg.reason);
      navigator.vibrate?.([200]);
      endCallLocal(outcome.label, outcome.kind);
    }
    return;
  }
  if (waiting && msg.callId === waiting.callId) {
    // ألغى المتصل المنتظر (أو انتهت مهلته عنده): يختفي الشريط وتُسجَّل فائتة،
    // والمكالمة الحالية لا تتأثر.
    clearWaiting('missed'); render(); return;
  }
  if (msg.callId === call.callId && call.state !== 'idle') {
    const wasRinging = call.state === 'ringing';
    endCallLocal(wasRinging ? 'مكالمة فائتة من ' + call.peerName : 'انتهت المكالمة',
      wasRinging ? 'missed' : null);
  } else if (msg.callId && !endedCalls.has(msg.callId) && from !== myCode()) {
    endedCalls.add(msg.callId);
    if (Date.now() - (msg.ts || 0) < 180000) { upsertContact(fromName, from); addHistory(fromName, from, 'missed'); render(); }
  }
}
function onByeAck(msg, from) {
  // المتصل أكّد الرفض: أخرجه من الطابور المعلّق وامسح نسخته المحفوظة
  // (هو يمسحها أيضًا؛ أيّنا بقي متصلًا يكفي) حتى لا تبقى يتيمة.
  if (msg.callId) {
    removePendingReject(msg.callId);
    if (from) P.rejectTopicFor(from, msg.callId)
      .then(t => { if (t) clearRetained(t); });
  }
  if (msg.callId === hangup.callId) {
    const to = hangup.to; cancelHangup();
    P.byeTopicFor(to, myCode()).then(clearRetained);
  }
}
async function sendHangupOnce() {
  if (!hangup.callId || !hangup.to) return;
  // الرفض عبر قناة التكرار هو نسخ الرفض الثلاث نفسها بنفس ts الأصلي،
  // حتى تبقى قاعدة «أقدم من 60 ثانية يُتجاهل» صادقة مهما تكرر النشر.
  if (hangup.type === 'reject') {
    publishRejectCopies(hangup.to, hangup.callId, hangup.reason,
      hangup.rejectTs || Date.now());
    return;
  }
  const m = { type:hangup.type, callId:hangup.callId }; if (hangup.reason) m.reason = hangup.reason;
  sendInbox(hangup.to, { ...m });
  sendEncrypted(hangup.to, { ...m }, await P.byeTopicFor(hangup.to, myCode()), true);
}
function sendHangupRepeated(to, cid, type, reason) {
  cancelHangup();
  Object.assign(hangup, { to, callId:cid, type, reason, attempts:0, rejectTs:Date.now() });
  if (type === 'reject') { // طابور معلّق محفوظ فوق تكرار الإنهاء
    queuePendingReject(to, cid, reason, hangup.rejectTs);
    clearRetainedOffer(myCode(), cid);
  }
  sendHangupOnce();
  const delays = [500,1000,2000,4000,7000,10000,15000,20000,30000,45000,60000];
  const step = () => { if (hangup.callId !== cid || hangup.attempts >= delays.length) return;
    sendHangupOnce(); hangup.attempts++;
    if (hangup.attempts < delays.length) hangup.timer = setTimeout(step, delays[hangup.attempts] - delays[hangup.attempts-1]); };
  hangup.timer = setTimeout(step, delays[0]);
}
function cancelHangup() { clearTimeout(hangup.timer); hangup.callId = ''; }
function hangupCall() { // إنهاء/إلغاء من عندي
  if (call.state === 'idle') return;
  const { peer, callId } = call;
  try { call.dc && call.dc.readyState === 'open' && call.dc.send(P.dcByeMessage(callId)); } catch(_){}
  sendHangupRepeated(peer, callId, 'bye', null);
  endCallLocal('انتهت المكالمة');
}
function rejectCall() {
  const { peer, callId } = call;
  sendHangupRepeated(peer, callId, 'reject', 'declined');
  endCallLocal('رفضت المكالمة', 'rejected');
}
function endCallLocal(message, forceKind, record = true) {
  if (call.state === 'idle') { renderCall(); return; }
  const dur = call.startedAt ? Math.round((Date.now() - call.startedAt) / 1000) : 0;
  const kind = forceKind || (call.outgoing ? 'outgoing' : (dur ? 'incoming' : 'missed'));
  if (record) addHistory(call.peerName, call.peer, kind, dur);
  endedCalls.add(call.callId);
  stopRingtone(); clearTimeout(call.timer); clearTimeout(call.ackTimer); call.ringingAck = false;
  clearVideo(); ui.videoMessage = '';
  clearInterval(dcPingTimer); ui.audioBlocked = false;
  try { call.stream && call.stream.getTracks().forEach(t => t.stop()); } catch(_){}
  try { call.pc && call.pc.close(); } catch(_){}
  Object.assign(call, { state:'idle', pc:null, stream:null, dc:null, startedAt:0, pendingOffer:null });
  if (!waiting) releaseWakeLock();
  if (waiting) { promoteWaiting(); render(); publishPresence(); return; }
  ui.callMessage = message; render(); publishPresence();
  setTimeout(() => { ui.callMessage = ''; renderCall(); }, 4000);
}
// قفل إيقاظ الشاشة أثناء المكالمة/الرنين إن دعمه المتصفح
// (iOS 16.4+ في PWA مثبّت)؛ يُحرَّر عند انتهاء المكالمة ويُعاد
// طلبه عند عودة الصفحة للواجهة لأن النظام يحرّره في الخلفية.
let wakeLock = null;
async function acquireWakeLock() {
  try {
    if (!('wakeLock' in navigator) || wakeLock) return;
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch(_){ wakeLock = null; }
}
function releaseWakeLock() {
  try { wakeLock && wakeLock.release(); } catch(_){}
  wakeLock = null;
}
function setCallState(state, label) {
  call.state = state; ui.callLabel = label;
  if (state === 'idle') releaseWakeLock(); else acquireWakeLock();
  if (state === 'inCall' && !call.startedAt) call.startedAt = Date.now();
  renderCall(); publishPresence();
}
function armCallTimeout(ms) {
  clearTimeout(call.timer);
  call.timer = setTimeout(() => { if (call.state === 'calling' || call.state === 'ringing') hangupCall(); }, ms);
}
function startRingtone() {
  stopRingtone();
  try {
    // سياق صوت مشترك يُفتح بلمسة سابقة؛ دون لمسة يبقى سفاري صامتًا
    // لكن شريط المكالمة الواردة يظهر على الشاشة.
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const ctx = audioCtx;
    const beep = () => { if (ctx.state !== 'running') return;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; g.gain.value = 0.12; o.connect(g).connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.4); };
    beep(); ringtone = setInterval(beep, 2000);
  } catch(_){}
  navigator.vibrate?.([300,200,300]);
}
function stopRingtone() { if (ringtone) { clearInterval(ringtone); ringtone = null; } }
// تنبيه انتظار خفيف أثناء المكالمة: صفارة قصيرة هادئة كل 4 ثوانٍ
// (أخف من الجرس حتى لا يزعج المكالمة الحالية) + اهتزاز قصير.
function startWaitingBeep() {
  stopWaitingBeep();
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const ctx = audioCtx;
    const beep = () => { if (!waiting || ctx.state !== 'running') return;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 660; g.gain.value = 0.04; o.connect(g).connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.15); };
    beep(); waitingBeep = setInterval(beep, 4000);
  } catch(_){}
  navigator.vibrate?.([80]);
}
function stopWaitingBeep() { if (waitingBeep) { clearInterval(waitingBeep); waitingBeep = null; } }

// ---------- مكالمة جماعية mesh (حتى 6 مشاركين) ----------
// كل مشارك متصل بكل مشارك آخر باتصال WebRTC زوجي مباشر (بلا خادم):
// البادئ يرسل group_offer دعوة (invite) لكل مدعو فيرنّ عنده، ومن
// يقبل يرد group_answer على البادئ ثم يرسل group_offer انضمام
// (join) لبقية المشاركين فيردّون تلقائيًا، فتكتمل الشبكة. من رفض
// أو كان مشغولًا يبقى عنده شريط «مكالمة جارية — انضم» فيرسل عروض
// join للمشاركين عند ضغطه. مغادرة أي مشارك group_bye للباقين،
// وتنتهي المكالمة عندي إن بقيت وحدي. الصوت Opus ~12kbps والفيديو
// 320x240 بسقف ~250kbps لكل زوج (mungeSdp + معلمات المُرسِل).
const gcall = { state:'idle', groupId:'', groupName:'', callId:'',
  initiator:'', video:false, peers:new Map(), localStream:null,
  videoStream:null, videoFacing:'user', muted:false, speaker:false,
  hostMuted:false, raised:false, modSeq:0, lastModSeq:0,
  startedAt:0, ringTimer:null, joinTimer:null, pendingOffer:null,
  outgoing:false };
const knownGroupCalls = {}; // groupId -> {callId,groupName,from,fromName,participants,video,ts}
const gEarlyIce = new Map(); // callId:from -> [candidate]
const gcallParticipants = () => [{ code:myCode(), name:S.name || '' },
  ...[...gcall.peers.values()].map(p => ({ code:p.code, name:p.name }))];
function sendGroupSignal(to, type, extra = {}) {
  const group = groupById(gcall.groupId);
  return sendInbox(to, P.groupCallSignal(type, {
    groupId:gcall.groupId, callId:gcall.callId, from:myCode(),
    fromName:S.name || 'مستخدم آيفون', groupName:gcall.groupName,
    members: group ? group.members : [],
    participants: gcallParticipants(),
    createdBy: group ? group.createdBy : '', host:gcall.initiator,
    video:gcall.video, ts:Date.now(), ...extra }));
}
function groupPeerEntry(code, name, status) {
  code = P.normalizeCode(code);
  let peer = gcall.peers.get(code);
  if (!peer) {
    peer = { code, name:name || contactName(code), status:status || 'invited',
      pc:null, pendingIce:[], remoteSet:false, audioStream:null,
      videoStream:null, videoSender:null, offerSent:false,
      hostMuted:false, raised:false, micMuted:false,
      remoteAudioTrack:null };
    const early = gEarlyIce.get(gcall.callId + ':' + code);
    if (early) { peer.pendingIce.push(...early);
      gEarlyIce.delete(gcall.callId + ':' + code); }
    gcall.peers.set(code, peer);
  } else if (name) peer.name = name;
  return peer;
}
function attachGroupAudio(peer) {
  const box = $('#groupAudios'); if (!box) return;
  let a = box.querySelector('audio[data-gpeer="' + peer.code + '"]');
  if (!a) { a = document.createElement('audio');
    a.autoplay = true; a.playsInline = true; a.dataset.gpeer = peer.code;
    box.appendChild(a); }
  if (peer.audioStream && a.srcObject !== peer.audioStream)
    a.srcObject = peer.audioStream;
  // بوابة المستقبِل: المكتوم من المضيف لا يُسمع هنا ولو تجاهل جهازه
  a.muted = !!peer.hostMuted;
  a.play().catch(() => {});
}
function newGroupPc(peer) {
  const pc = new RTCPeerConnection({ iceServers:P.STUN_SERVERS });
  peer.pc = pc; peer.remoteSet = false;
  pc.onicecandidate = e => { if (e.candidate)
    sendGroupSignal(peer.code, 'group_ice', {
      candidate:e.candidate.candidate, mid:e.candidate.sdpMid,
      mline:e.candidate.sdpMLineIndex }); };
  pc.ontrack = e => {
    const stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
    if (e.track.kind === 'video') {
      peer.videoStream = stream;
      e.track.onended = () => { peer.videoStream = null; renderGroupStage(); };
      e.track.onmute = () => renderGroupStage();
    } else {
      peer.audioStream = stream; peer.remoteAudioTrack = e.track;
      e.track.enabled = !peer.hostMuted;
      attachGroupAudio(peer);
    }
    renderGroupStage();
  };
  pc.onconnectionstatechange = () => {
    if (peer.pc !== pc || gcall.state !== 'active') return;
    if (pc.connectionState === 'connected') {
      peer.status = 'joined'; if (!gcall.startedAt) gcall.startedAt = Date.now();
      renderGroupStage();
    }
    if (pc.connectionState === 'failed') {
      // زوج NAT صارم فشل وحده؛ المكالمة تستمر مع الباقين
      peer.status = 'failed'; dropGroupPeerPc(peer);
      renderGroupStage(); checkGroupCallEnd();
    }
  };
  // مساراتي: صوت دائمًا، وفيديو إن كانت كاميرتي تعمل
  if (gcall.localStream)
    gcall.localStream.getAudioTracks().forEach(t => pc.addTrack(t, gcall.localStream));
  if (gcall.videoStream) {
    const vt = gcall.videoStream.getVideoTracks()[0];
    if (vt) { peer.videoSender = pc.addTrack(vt, gcall.videoStream);
      applyVideoCap(peer.videoSender); }
  }
  return pc;
}
function dropGroupPeerPc(peer) {
  try { peer.pc && peer.pc.close(); } catch (_) {}
  peer.pc = null; peer.remoteSet = false; peer.offerSent = false;
  peer.audioStream = null; peer.videoStream = null; peer.videoSender = null;
  const a = document.querySelector(
    '#groupAudios audio[data-gpeer="' + peer.code + '"]');
  if (a) { a.srcObject = null; a.remove(); }
}
function dropGroupPeer(code, status) {
  const peer = gcall.peers.get(P.normalizeCode(code));
  if (!peer) return;
  dropGroupPeerPc(peer);
  peer.status = status || 'left';
  if (peer.code === gcall.initiator) {
    // غادر المضيف: لا يبقى أحد مكتومًا بلا مضيف يسمح له
    gcall.hostMuted = false; gcall.raised = false; applyGroupMic();
    for (const x of gcall.peers.values()) {
      x.hostMuted = false; x.raised = false; gateGroupPeer(x);
    }
  }
  renderGroupStage(); checkGroupCallEnd();
}
async function offerToGroupPeer(peer, flags) {
  if (gcall.state !== 'active' || isBlocked(peer.code)) return false;
  const pc = peer.pc || newGroupPc(peer);
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (gcall.state !== 'active') return false;
    peer.offerSent = true;
    return await sendGroupSignal(peer.code, 'group_offer',
      { sdp:P.mungeSdp(pc.localDescription.sdp), ...flags });
  } catch (_) { peer.status = 'failed'; renderGroupStage(); return false; }
}
async function answerGroupPeer(peer, sdp) {
  const pc = peer.pc || newGroupPc(peer);
  await pc.setRemoteDescription({ type:'offer', sdp });
  peer.remoteSet = true;
  for (const c of peer.pendingIce) pc.addIceCandidate(c).catch(() => {});
  peer.pendingIce = [];
  const ans = await pc.createAnswer();
  await pc.setLocalDescription(ans);
  if (gcall.state !== 'active') return;
  peer.status = 'joined';
  if (!gcall.startedAt) gcall.startedAt = Date.now();
  await sendGroupSignal(peer.code, 'group_answer',
    { sdp:P.mungeSdp(pc.localDescription.sdp) });
  renderGroupStage();
}
async function ensureGroupLocalStream(withVideo) {
  if (!gcall.localStream) gcall.localStream = await getMic();
  gcall.localStream.getAudioTracks().forEach(t => {
    t.enabled = !gcall.muted && !gcall.hostMuted; });
  if (withVideo && !gcall.videoStream) {
    try { gcall.videoStream = await getCamera(gcall.videoFacing); }
    catch (e) { ui.callMessage = cameraErrorMessage(e); }
  }
  gcall.video = !!gcall.videoStream;
}
function resetGroupCall() {
  stopRingtone();
  clearTimeout(gcall.ringTimer); clearTimeout(gcall.joinTimer);
  for (const peer of gcall.peers.values()) dropGroupPeerPc(peer);
  try { gcall.localStream?.getTracks().forEach(t => t.stop()); } catch (_) {}
  try { gcall.videoStream?.getTracks().forEach(t => t.stop()); } catch (_) {}
  Object.assign(gcall, { state:'idle', groupId:'', groupName:'', callId:'',
    initiator:'', video:false, peers:new Map(), localStream:null,
    videoStream:null, muted:false, hostMuted:false, raised:false,
    modSeq:0, lastModSeq:0, startedAt:0, pendingOffer:null,
    outgoing:false });
  renderGroupStage(); renderCall(); publishPresence();
}
function endGroupCallLocal(message, kind) {
  if (gcall.state === 'idle') return;
  const dur = gcall.startedAt
    ? Math.round((Date.now() - gcall.startedAt) / 1000) : 0;
  if (kind) addHistory('👥 ' + gcall.groupName, '', kind, dur, gcall.groupId);
  delete knownGroupCalls[gcall.groupId];
  resetGroupCall();
  if (message) { ui.callMessage = message; renderCall();
    setTimeout(() => { ui.callMessage = ''; renderCall(); }, 5000); }
  render();
}
function checkGroupCallEnd() {
  if (gcall.state !== 'active') return;
  const peers = [...gcall.peers.values()];
  const alive = peers.filter(p =>
    ['joined', 'connecting', 'ringing', 'invited'].includes(p.status));
  // أنا + حيّ واحد على الأقل = مكالمة؛ وحدي = انتهت
  if (P.shouldEndGroupCall(1 + alive.length))
    endGroupCallLocal('انتهت المكالمة الجماعية',
      gcall.outgoing ? 'outgoing' : 'incoming');
}
async function startGroupCall(group, selectedCodes, withVideo) {
  if (!group || group.removed || gcall.state !== 'idle') return;
  if (call.state !== 'idle') { alert('أنت في مكالمة الآن'); return; }
  if (!connected) { alert('لا يوجد اتصال بالإنترنت الآن، حاول بعد لحظات'); return; }
  const chosen = P.selectGroupCallParticipants(group, selectedCodes,
    myCode(), S.blocked);
  if (!chosen.length) { alert('اختر عضوًا واحدًا على الأقل للمكالمة (المحظورون لا يُدعون)'); return; }
  unlockAudio();
  Object.assign(gcall, { state:'active', groupId:group.groupId,
    groupName:group.name, callId:newMsgId(), initiator:myCode(),
    video:!!withVideo, peers:new Map(), muted:false, hostMuted:false,
    raised:false, modSeq:0, lastModSeq:0, startedAt:0,
    outgoing:true, pendingOffer:null });
  for (const m of chosen) groupPeerEntry(m.code, m.name, 'ringing');
  try {
    await ensureGroupLocalStream(withVideo);
  } catch (e) {
    endGroupCallLocal(micErrorMessage(e), null); return;
  }
  if (gcall.state !== 'active') return;
  renderGroupStage(); renderCall(); publishPresence();
  for (const peer of [...gcall.peers.values()]) {
    await offerToGroupPeer(peer, { invite:true });
    maybeClosedAppPush(peer.code, 'call');
  }
  const cid = gcall.callId;
  clearTimeout(gcall.ringTimer);
  gcall.ringTimer = setTimeout(() => {
    if (gcall.callId !== cid || gcall.state !== 'active') return;
    for (const peer of gcall.peers.values())
      if (peer.status === 'ringing' || peer.status === 'invited') {
        peer.status = 'failed'; dropGroupPeerPc(peer);
      }
    renderGroupStage(); checkGroupCallEnd();
  }, P.GROUP_RING_TIMEOUT_MS);
}
function storeKnownGroupCall(msg, from, fromName) {
  const participants = P.normalizeGroupMembers(msg.participants)
    .filter(m => m.code !== myCode() && !isBlocked(m.code));
  if (!participants.length) return;
  knownGroupCalls[String(msg.groupId).toLowerCase()] = {
    callId:msg.callId, groupId:String(msg.groupId).toLowerCase(),
    groupName:msg.groupName || (groupById(msg.groupId) || {}).name || 'مجموعة',
    from, fromName, host:msg.host || from, participants,
    video:msg.video === true, ts:Date.now() };
  renderCall(); renderChatList();
}
async function acceptGroupCall(withVideo) {
  if (gcall.state !== 'ringing' || !gcall.pendingOffer) return;
  const pending = gcall.pendingOffer;
  unlockAudio(); stopRingtone(); clearTimeout(gcall.ringTimer);
  gcall.state = 'active'; gcall.outgoing = false;
  gcall.hostMuted = false; gcall.raised = false;
  gcall.modSeq = 0; gcall.lastModSeq = 0;
  gcall.peers = new Map();
  for (const m of pending.participants)
    if (m.code !== myCode() && !isBlocked(m.code))
      groupPeerEntry(m.code, m.name,
        m.code === pending.from ? 'connecting' : 'invited');
  try {
    await ensureGroupLocalStream(withVideo);
  } catch (e) {
    sendGroupSignal(pending.from, 'group_reject', { reason:'declined' });
    endGroupCallLocal(micErrorMessage(e), 'missed'); return;
  }
  if (gcall.state !== 'active') return;
  renderGroupStage(); renderCall(); publishPresence();
  const initiatorPeer = groupPeerEntry(pending.from, pending.fromName, 'connecting');
  try { await answerGroupPeer(initiatorPeer, pending.sdp); }
  catch (_) { initiatorPeer.status = 'failed'; }
  if (withVideo && gcall.videoStream && initiatorPeer.status === 'joined'
      && !(pending.sdp || '').includes('m=video'))
    await offerToGroupPeer(initiatorPeer, { renegotiate:true });
  gcall.pendingOffer = null;
  announceGroupMicState();
  // شبكة mesh: اعرض الانضمام على بقية المشاركين فيردّون تلقائيًا
  for (const peer of [...gcall.peers.values()])
    if (peer.code !== pending.from && peer.status === 'invited')
      await offerToGroupPeer(peer, { join:true });
  armGroupJoinTimer();
}
function declineGroupCall() {
  if (gcall.state !== 'ringing' || !gcall.pendingOffer) return;
  const pending = gcall.pendingOffer;
  stopRingtone();
  // أبلغ المشاركين بالرفض (تظهر حالتي «رفض» عندهم) وأبقِ شريط الانضمام
  for (const m of pending.participants)
    if (m.code !== myCode())
      sendInbox(m.code, P.groupCallSignal('group_reject', {
        groupId:gcall.groupId, callId:gcall.callId, from:myCode(),
        fromName:S.name || 'مستخدم آيفون', groupName:gcall.groupName,
        members:(groupById(gcall.groupId) || {}).members || [],
        participants:pending.participants, video:gcall.video,
        reason:'declined', ts:Date.now() }));
  storeKnownGroupCall({ groupId:gcall.groupId, callId:gcall.callId,
    groupName:gcall.groupName, participants:pending.participants,
    video:gcall.video }, pending.from, pending.fromName);
  addHistory('👥 ' + gcall.groupName, '', 'rejected', 0, gcall.groupId);
  resetGroupCall(); render();
}
async function joinKnownGroupCall(groupId, withVideo) {
  const known = knownGroupCalls[groupId];
  if (!known || gcall.state !== 'idle' || call.state !== 'idle') return;
  if (Date.now() - known.ts > P.GROUP_LATE_JOIN_TTL_MS) {
    delete knownGroupCalls[groupId]; renderCall(); renderChatList();
    alert('يبدو أن المكالمة الجماعية انتهت'); return;
  }
  unlockAudio();
  Object.assign(gcall, { state:'active', groupId, groupName:known.groupName,
    callId:known.callId, initiator:known.host || known.from,
    video:!!withVideo, peers:new Map(), muted:false, hostMuted:false,
    raised:false, modSeq:0, lastModSeq:0, startedAt:0, outgoing:false,
    pendingOffer:null });
  for (const m of known.participants)
    groupPeerEntry(m.code, m.name, 'connecting');
  try { await ensureGroupLocalStream(withVideo); }
  catch (e) { endGroupCallLocal(micErrorMessage(e), null); return; }
  if (gcall.state !== 'active') return;
  delete knownGroupCalls[groupId];
  renderGroupStage(); renderCall(); publishPresence();
  for (const peer of [...gcall.peers.values()])
    await offerToGroupPeer(peer, { join:true });
  armGroupJoinTimer();
}
function armGroupJoinTimer() {
  const cid = gcall.callId;
  clearTimeout(gcall.joinTimer);
  gcall.joinTimer = setTimeout(() => {
    if (gcall.callId !== cid || gcall.state !== 'active') return;
    const joined = [...gcall.peers.values()]
      .some(p => p.status === 'joined');
    if (!joined) endGroupCallLocal(
      'لم يردّ أحد — قد تكون المكالمة الجماعية انتهت', 'missed');
  }, 20000);
}
function leaveGroupCall() {
  if (gcall.state === 'ringing') { declineGroupCall(); return; }
  if (gcall.state !== 'active') return;
  for (const peer of [...gcall.peers.values()])
    if (['joined', 'connecting', 'ringing', 'invited'].includes(peer.status))
      sendGroupSignal(peer.code, 'group_bye', {});
  endGroupCallLocal('غادرت المكالمة الجماعية',
    gcall.outgoing ? 'outgoing' : 'incoming');
}
async function toggleGroupMute() {
  if (gcall.hostMuted) { raiseGroupHand(!gcall.raised); return; }
  gcall.muted = !gcall.muted;
  applyGroupMic();
  announceGroupMicState();
  renderGroupStage();
}
// ---------- v1.75 تحكّم المضيف بالمايك ----------
const isGroupHost = () => !!gcall.initiator
  && gcall.initiator === myCode();
function applyGroupMic() {
  gcall.localStream?.getAudioTracks().forEach(t => {
    t.enabled = !gcall.muted && !gcall.hostMuted; });
}
function gateGroupPeer(peer) {
  if (peer.remoteAudioTrack) peer.remoteAudioTrack.enabled = !peer.hostMuted;
  const a = document.querySelector(
    '#groupAudios audio[data-gpeer="' + peer.code + '"]');
  if (a) a.muted = !!peer.hostMuted;
}
function broadcastGroupMod(extra) {
  for (const peer of gcall.peers.values())
    if (['joined', 'connecting', 'ringing', 'invited'].includes(peer.status))
      sendGroupSignal(peer.code, 'group_mod', extra);
}
function hostSetGroupMuted(code, m) {
  if (!isGroupHost() || gcall.state !== 'active') return;
  const peer = gcall.peers.get(P.normalizeCode(code));
  if (!peer) return;
  peer.hostMuted = m;
  if (!m) peer.raised = false;
  gateGroupPeer(peer);
  broadcastGroupMod({ action:m ? 'mute' : 'unmute', target:peer.code,
    muted:m, seq:++gcall.modSeq });
  ui.callMessage = m ? '🔇 كتمت ' + peer.name
    : '🎤 سمحت لـ' + peer.name + ' بالكلام';
  renderCall(); renderGroupStage();
}
function hostMuteAllGroup() {
  if (!isGroupHost() || gcall.state !== 'active') return;
  for (const peer of gcall.peers.values()) {
    peer.hostMuted = true; gateGroupPeer(peer);
  }
  broadcastGroupMod({ action:'mute_all', seq:++gcall.modSeq });
  ui.callMessage = '🔇 كتمت الجميع — أنت المتحدث';
  renderCall(); renderGroupStage();
}
function hostOnlyGroupSpeaker(code) {
  if (!isGroupHost() || gcall.state !== 'active') return;
  const target = P.normalizeCode(code);
  let name = target === myCode() ? 'أنت' : target;
  for (const peer of gcall.peers.values()) {
    peer.hostMuted = peer.code !== target;
    if (!peer.hostMuted) { peer.raised = false; name = peer.name; }
    gateGroupPeer(peer);
  }
  broadcastGroupMod({ action:'only', target, seq:++gcall.modSeq });
  ui.callMessage = '🎤 المتحدث الآن: ' + name;
  renderCall(); renderGroupStage();
}
function raiseGroupHand(raise) {
  if (isGroupHost() || gcall.state !== 'active') return;
  gcall.raised = raise;
  broadcastGroupMod({ action:raise ? 'raise' : 'lower' });
  ui.callMessage = raise ? '✋ رفعت يدك — بانتظار سماح المضيف'
    : 'أنزلت يدك';
  renderCall(); renderGroupStage();
}
function announceGroupMicState() {
  if (gcall.state !== 'active') return;
  broadcastGroupMod({ action:'mic_state',
    muted:gcall.muted || gcall.hostMuted, selfMuted:gcall.muted,
    hostMuted:gcall.hostMuted, raised:gcall.raised });
}
function maybeSendModSnapshot(peer) {
  if (!isGroupHost() || gcall.state !== 'active') return;
  const peers = [...gcall.peers.values()];
  sendGroupSignal(peer.code, 'group_mod', { action:'snapshot',
    seq:gcall.modSeq,
    mutedCodes:peers.filter(x => x.hostMuted).map(x => x.code),
    raisedCodes:peers.filter(x => x.raised).map(x => x.code) });
}
function handleGroupMod(msg, from, fromName) {
  const action = msg.action;
  const sender = gcall.peers.get(from);
  if (!sender) return;
  if (action === 'raise' || action === 'lower') {
    sender.raised = action === 'raise';
    if (sender.raised && isGroupHost()) {
      ui.callMessage = '✋ ' + sender.name + ' يطلب الكلام';
      renderCall();
    }
    renderGroupStage(); return;
  }
  if (action === 'mic_state') {
    sender.micMuted = msg.muted === true;
    sender.raised = msg.raised === true;
    if (msg.hostMuted === true && !sender.hostMuted) {
      sender.hostMuted = true; gateGroupPeer(sender);
    }
    renderGroupStage(); return;
  }
  if (!P.isHostModCommand(action, gcall.initiator, from)) return;
  const seq = typeof msg.seq === 'number' ? msg.seq : 0;
  if (seq > 0 && seq < gcall.lastModSeq) return;
  if (seq > 0 && seq === gcall.lastModSeq && action !== 'snapshot') return;
  if (seq > gcall.lastModSeq) gcall.lastModSeq = seq;
  const target = P.normalizeCode(msg.target || '');
  const setMe = m => {
    gcall.hostMuted = m;
    if (!m) gcall.raised = false;
    applyGroupMic(); announceGroupMicState();
  };
  if (action === 'mute' || action === 'unmute') {
    const m = action === 'mute';
    if (target === myCode()) {
      setMe(m);
      ui.callMessage = m ? '🔇 كتمك المضيف — ارفع يدك ✋ لطلب الكلام'
        : '🎤 سمح لك المضيف بالكلام';
      renderCall();
    } else {
      const peer = gcall.peers.get(target);
      if (peer) { peer.hostMuted = m;
        if (!m) peer.raised = false; gateGroupPeer(peer); }
    }
  } else if (action === 'mute_all') {
    for (const peer of gcall.peers.values())
      if (peer.code !== gcall.initiator) {
        peer.hostMuted = true; gateGroupPeer(peer); }
    if (!isGroupHost()) { setMe(true);
      ui.callMessage = '🔇 كتم المضيف الجميع'; renderCall(); }
  } else if (action === 'only') {
    for (const peer of gcall.peers.values())
      if (peer.code !== gcall.initiator) {
        peer.hostMuted = peer.code !== target;
        if (!peer.hostMuted) peer.raised = false;
        gateGroupPeer(peer); }
    if (!isGroupHost()) { setMe(target !== myCode());
      ui.callMessage = gcall.hostMuted
        ? '🔇 المضيف حدّد متحدثًا آخر' : '🎤 أنت المتحدث الآن';
      renderCall(); }
  } else if (action === 'snapshot') {
    const mutedSet = new Set((msg.mutedCodes || []).map(P.normalizeCode));
    for (const peer of gcall.peers.values())
      if (peer.code !== gcall.initiator) {
        peer.hostMuted = mutedSet.has(peer.code); gateGroupPeer(peer); }
    if (!isGroupHost()) { setMe(mutedSet.has(myCode()));
      if (gcall.hostMuted) {
        ui.callMessage = '🔇 كتمك المضيف — ارفع يدك ✋ لطلب الكلام';
        renderCall(); } }
  }
  renderGroupStage();
}
async function toggleGroupCamera() {
  if (gcall.state !== 'active') return;
  if (gcall.videoStream) { // إيقاف الكاميرا عند كل زوج + إعلامهم
    try { gcall.videoStream.getTracks().forEach(t => t.stop()); } catch (_) {}
    gcall.videoStream = null; gcall.video = false;
    for (const peer of gcall.peers.values()) {
      try { await peer.videoSender?.replaceTrack(null); } catch (_) {}
      if (peer.pc && peer.status === 'joined')
        await offerToGroupPeer(peer, { renegotiate:true, cameraOff:true });
    }
    renderGroupStage(); return;
  }
  let stream;
  try { stream = await getCamera(gcall.videoFacing); }
  catch (e) { ui.callMessage = cameraErrorMessage(e); renderCall();
    setTimeout(() => { ui.callMessage = ''; renderCall(); }, 5000); return; }
  if (gcall.state !== 'active') { stream.getTracks().forEach(t => t.stop()); return; }
  gcall.videoStream = stream; gcall.video = true;
  const track = stream.getVideoTracks()[0];
  for (const peer of gcall.peers.values()) {
    if (!peer.pc || peer.status !== 'joined') continue; // الرنين: بعد جوابه
    try {
      const tr = peer.pc.getTransceivers().find(t => !t.stopped
        && (t.sender === peer.videoSender
          || t.receiver.track?.kind === 'video'));
      if (tr) { tr.direction = 'sendrecv';
        await tr.sender.replaceTrack(track); peer.videoSender = tr.sender; }
      else peer.videoSender = peer.pc.addTrack(track, stream);
      await applyVideoCap(peer.videoSender);
    } catch (_) {}
    await offerToGroupPeer(peer, { renegotiate:true });
  }
  renderGroupStage();
}
async function toggleGroupSpeaker() {
  gcall.speaker = !gcall.speaker;
  const audios = [...document.querySelectorAll('#groupAudios audio')];
  let done = false;
  try {
    if (audios.length && audios[0].setSinkId && navigator.mediaDevices?.enumerateDevices) {
      const devices = (await navigator.mediaDevices.enumerateDevices())
        .filter(d => d.kind === 'audiooutput');
      const pick = gcall.speaker
        ? devices.find(d => /speaker|مكبر/i.test(d.label)) || devices[0]
        : devices.find(d => /earpiece|receiver|سماعة/i.test(d.label)) || devices[0];
      if (pick) { for (const a of audios) await a.setSinkId(pick.deviceId);
        done = true; }
    }
  } catch (_) {}
  ui.callMessage = done
    ? (gcall.speaker ? '🔊 مكبر الصوت' : '🎧 سماعة الأذن')
    : '🔊 الصوت على مكبر الجهاز (اختيار المخرج غير متاح في هذا المتصفح)';
  renderCall(); renderGroupStage();
  setTimeout(() => { ui.callMessage = ''; renderCall(); }, 4000);
}
// إشارة مكالمة جماعية واردة: محظور مخفي، غير جهة في «جهاتي فقط»
// دعوة معلّقة لا رنين، عضو مجموعة مقبولة يرنّ ولو لم يكن جهة.
async function handleGroupCallSignal(msg, from, fromName) {
  if (!P.isGroupCallSignal(msg) || from === myCode()) return;
  const groupId = String(msg.groupId).toLowerCase();
  let group = groupById(groupId);
  if (isBlocked(from)) {
    if (msg.type === 'group_offer' && msg.invite)
      sendInbox(from, P.groupCallSignal('group_reject', {
        groupId, callId:msg.callId, from:myCode(), fromName:S.name || '',
        groupName:msg.groupName, members:msg.members,
        participants:msg.participants, video:msg.video === true,
        reason:'declined', ts:Date.now() }));
    return; // مخفي: لا رنين ولا إشعار ولا سجل
  }
  if (!group) {
    if (msg.type !== 'group_offer') return; // لا إنشاء مجموعة من bye/ice قديم
    const members = P.normalizeGroupMembers(msg.members);
    if (!members.some(m => m.code === myCode())) return;
    if (S.contactsOnly && !isContact(from)) {
      // دعوة مجموعة من غير جهة: طلب معلّق، لا رنين ولا انضمام تلقائي
      if ((S.groupHandled[groupId] || 0) < (msg.ts || 0)) {
        const res = P.upsertGroupInvite(S.groupInvites, {
          groupId, groupName:msg.groupName, members,
          createdBy:msg.createdBy || from, from, fromName,
          ts:msg.ts || Date.now() }, myCode());
        S.groupInvites = res.list; save();
        if (res.created) notify('👥 دعوة مجموعة',
          fromName + ' دعاك إلى مجموعة «' + (msg.groupName || 'مجموعة') + '»',
          { tag:'group-invite-' + groupId, kind:'add' });
        render();
      }
      return;
    }
    group = upsertGroup({ groupId, name:msg.groupName, members,
      createdBy:msg.createdBy || from, ts:msg.ts });
    if (!group) return;
  } else if (!P.groupMember(group, from)) return; // ليس عضوًا: تجاهل

  const sameCall = gcall.state !== 'idle' && gcall.callId === msg.callId
    && gcall.groupId === groupId;
  if (sameCall && !gcall.initiator && msg.host)
    gcall.initiator = P.normalizeCode(msg.host);
  if (msg.type === 'group_mod') {
    if (sameCall && gcall.state === 'active')
      handleGroupMod(msg, from, fromName);
    return;
  }
  if (msg.type === 'group_offer') {
    if (sameCall && gcall.state === 'active') {
      // انضمام مشارك جديد أو إعادة تفاوض كاميرا: ردّ تلقائي
      const peer = groupPeerEntry(from, fromName, 'connecting');
      if (msg.cameraOff) peer.videoStream = null;
      if (peer.pc && peer.offerSent
          && peer.pc.signalingState === 'have-local-offer') {
        // عرضان متزامنان (glare): صاحب الرمز الأصغر يتراجع ويردّ
        if (myCode() > from) return;
        try { await peer.pc.setLocalDescription({ type:'rollback' }); }
        catch (_) { return; }
        peer.offerSent = false;
      }
      try { await answerGroupPeer(peer, msg.sdp);
        maybeSendModSnapshot(peer); }
      catch (_) { peer.status = 'failed'; renderGroupStage(); }
      return;
    }
    if (gcall.state === 'idle' && msg.invite) {
      if (call.state !== 'idle') { // مشغول بمكالمة ثنائية: شريط انضمام لاحق
        storeKnownGroupCall(msg, from, fromName);
        notify('👥 مكالمة جماعية', fromName + ' في مجموعة «'
          + (msg.groupName || group.name) + '» — مكالمة جارية',
          { tag:'gcall-' + msg.callId, group:groupId, kind:'call' });
        return;
      }
      Object.assign(gcall, { state:'ringing', groupId,
        groupName:msg.groupName || group.name, callId:msg.callId,
        initiator:msg.host || from, video:msg.video === true,
        peers:new Map(),
        outgoing:false, pendingOffer:{ from, fromName, sdp:msg.sdp,
          participants:P.normalizeGroupMembers(msg.participants),
          video:msg.video === true } });
      notify('👥 مكالمة جماعية واردة', fromName + ' — مجموعة «'
        + gcall.groupName + '»',
        { tag:'gcall-' + msg.callId, group:groupId, kind:'call' });
      startRingtone(); renderCall(); publishPresence();
      const cid = msg.callId;
      clearTimeout(gcall.ringTimer);
      gcall.ringTimer = setTimeout(() => {
        if (gcall.state === 'ringing' && gcall.callId === cid) {
          storeKnownGroupCall(msg, from, fromName); // انضمام متأخر ممكن
          addHistory('👥 ' + gcall.groupName, '', 'missed', 0, groupId);
          resetGroupCall(); render();
        }
      }, P.GROUP_RING_TIMEOUT_MS);
      return;
    }
    // مشغول بمكالمة أخرى/رنين آخر: احفظ شريط «مكالمة جارية — انضم»
    if (!sameCall) storeKnownGroupCall(msg, from, fromName);
    return;
  }
  if (msg.type === 'group_answer') {
    if (!sameCall || gcall.state !== 'active') return;
    const peer = gcall.peers.get(from);
    if (!peer || !peer.pc) return;
    try {
      await peer.pc.setRemoteDescription({ type:'answer', sdp:msg.sdp });
      peer.remoteSet = true; peer.offerSent = false; peer.status = 'joined';
      maybeSendModSnapshot(peer);
      if (!gcall.startedAt) gcall.startedAt = Date.now();
      for (const c of peer.pendingIce) peer.pc.addIceCandidate(c).catch(() => {});
      peer.pendingIce = [];
      renderGroupStage();
      if (gcall.videoStream && !peer.videoSender?.track) {
        // فعّلت الكاميرا وهو يرنّ: أعد التفاوض الآن بعد جوابه
        const track = gcall.videoStream.getVideoTracks()[0];
        if (track) {
          peer.videoSender = peer.pc.addTrack(track, gcall.videoStream);
          await applyVideoCap(peer.videoSender);
          await offerToGroupPeer(peer, { renegotiate:true });
        }
      }
    } catch (_) { peer.status = 'failed'; renderGroupStage(); checkGroupCallEnd(); }
    return;
  }
  if (msg.type === 'group_ice') {
    const c = P.iceCandidateFromMsg(msg);
    if (!c) return;
    if (sameCall && gcall.state === 'active') {
      const peer = groupPeerEntry(from, fromName, 'connecting');
      if (peer.pc && peer.remoteSet)
        peer.pc.addIceCandidate(c).catch(() => {});
      else peer.pendingIce.push(c);
    } else {
      const key = msg.callId + ':' + from;
      const list = gEarlyIce.get(key) || [];
      list.push(c); gEarlyIce.set(key, list.slice(-50));
      if (gEarlyIce.size > 20) gEarlyIce.delete(gEarlyIce.keys().next().value);
    }
    return;
  }
  if (msg.type === 'group_reject') {
    if (sameCall && gcall.state === 'active') {
      dropGroupPeer(from, 'rejected');
      ui.callMessage = fromName + ' رفض المكالمة الجماعية';
      renderCall();
      setTimeout(() => { ui.callMessage = ''; renderCall(); }, 4000);
    }
    return;
  }
  if (msg.type === 'group_bye') {
    if (sameCall && gcall.state === 'ringing') {
      if (from !== gcall.initiator) { // غادر مشارك آخر: الرنين مستمر
        if (gcall.pendingOffer)
          gcall.pendingOffer.participants = gcall.pendingOffer.participants
            .filter(m => m.code !== from);
        return;
      }
      // ألغى البادئ قبل الرد: قد تستمر المكالمة مع الباقين
      storeKnownGroupCall(msg, from, fromName);
      addHistory('👥 ' + gcall.groupName, '', 'missed', 0, groupId);
      resetGroupCall(); render(); return;
    }
    if (sameCall && gcall.state === 'active') {
      dropGroupPeer(from, 'left'); return;
    }
    const known = knownGroupCalls[groupId];
    if (known && known.callId === msg.callId) {
      known.participants = known.participants.filter(m => m.code !== from);
      known.ts = Date.now();
      if (known.participants.length < 1) delete knownGroupCalls[groupId];
      renderCall(); renderChatList();
    }
  }
}
function renderGroupStage() {
  const stage = $('#groupStage');
  if (!stage) return;
  if (gcall.state !== 'active') { stage.hidden = true; return; }
  stage.hidden = false;
  $('#groupStageTitle').textContent = '👥 ' + gcall.groupName;
  const peers = [...gcall.peers.values()];
  const modLabel = x => x.hostMuted ? ' • 🔇 كتمه المضيف'
    : x.raised ? ' • ✋ يطلب الكلام' : x.micMuted ? ' • 🔇' : '';
  const tiles = [{ code:myCode(),
      name:(S.name || 'أنا') + ' (أنا)' + (isGroupHost() ? ' 👑 المضيف' : ''),
      stream:gcall.videoStream, status:'joined', mine:true,
      extra:gcall.hostMuted ? ' • 🔇 كتمك المضيف'
        : gcall.raised ? ' • ✋ طلبت الكلام'
        : gcall.muted ? ' • 🔇' : ' • 🎤' },
    ...peers.map(p => ({ code:p.code, name:p.name, stream:p.videoStream,
      status:p.status, mine:false, extra:modLabel(p) }))];
  $('#groupGrid').innerHTML = tiles.map(t => `<div class="gtile">
    ${t.stream ? `<video autoplay playsinline muted data-gtile="${t.code}"${t.mine && gcall.videoFacing === 'user' ? ' class="mirror"' : ''}></video>`
      : '<div class="gavatar">👤</div>'}
    <div class="gname">${esc(t.name)} — ${esc(P.groupMemberStatusLabel(t.status))}${esc(t.extra || '')}</div>
  </div>`).join('');
  for (const t of tiles) {
    if (!t.stream) continue;
    const v = document.querySelector('video[data-gtile="' + t.code + '"]');
    if (v && v.srcObject !== t.stream) { v.srcObject = t.stream; v.play().catch(() => {}); }
  }
  const host = isGroupHost();
  $('#groupMembers').innerHTML =
    (host ? '<div class="row"><b>🎛️ تحكّم المضيف — أنت تحدّد من يتكلم</b></div>'
      + '<div class="row"><button class="btn danger" id="gMuteAllBtn">🔇 كتم الجميع</button>'
      + '<button class="btn alt" id="gOnlyMeBtn">🎤 أنا فقط أتحدث</button></div>' : '')
    + (!host && gcall.hostMuted
      ? '<div class="row"><button class="btn alt" id="gRaiseBtn">'
        + (gcall.raised ? '✋ طلبك وصل للمضيف — اضغط للإلغاء'
                        : '✋ اطلب الكلام من المضيف') + '</button></div>' : '')
    + peers.map(p =>
    `<div class="row"><b>${p.raised ? '✋ ' : ''}${esc(p.name)}${p.hostMuted ? ' 🔇' : ' 🎤'}</b><span class="muted">${esc(P.groupMemberStatusLabel(p.status))}${esc(modLabel(p))}</span>`
    + (host && ['joined', 'ringing', 'connecting', 'invited'].includes(p.status)
      ? `<button class="btn ${p.hostMuted ? 'alt' : 'danger'}" data-gmod-toggle="${p.code}">${p.hostMuted ? (p.raised ? '✅ سماح' : '🎤 سماح') : '🔇 كتم'}</button>`
        + `<button class="btn alt" data-gmod-only="${p.code}">🎤 هو فقط</button>` : '')
    + '</div>').join('');
  const muteAllBtn = $('#gMuteAllBtn');
  if (muteAllBtn) muteAllBtn.onclick = hostMuteAllGroup;
  const onlyMeBtn = $('#gOnlyMeBtn');
  if (onlyMeBtn) onlyMeBtn.onclick = () => hostOnlyGroupSpeaker(myCode());
  const raiseBtn = $('#gRaiseBtn');
  if (raiseBtn) raiseBtn.onclick = () => raiseGroupHand(!gcall.raised);
  document.querySelectorAll('[data-gmod-toggle]').forEach(b => {
    b.onclick = () => {
      const peer = gcall.peers.get(b.dataset.gmodToggle);
      if (peer) hostSetGroupMuted(peer.code, !peer.hostMuted);
    };
  });
  document.querySelectorAll('[data-gmod-only]').forEach(b => {
    b.onclick = () => hostOnlyGroupSpeaker(b.dataset.gmodOnly);
  });
  $('#groupStageNote').textContent = P.GROUP_CALL_LIMITS_TEXT;
  $('#groupControls').innerHTML =
    `<button class="btn alt" id="gMuteBtn">${gcall.hostMuted ? '✋ اطلب الكلام' : gcall.muted ? '🔊 إلغاء الكتم' : '🔇 كتم'}</button>`
    + `<button class="btn alt" id="gCamBtn">${gcall.videoStream ? '📹 إيقاف الكاميرا' : '📹 تشغيل الكاميرا'}</button>`
    + '<button class="btn alt" id="gSpeakerBtn">🔊 مكبر الصوت</button>'
    + '<button class="btn danger" id="gLeaveBtn">📵 مغادرة</button>';
  $('#gMuteBtn').onclick = toggleGroupMute;
  $('#gCamBtn').onclick = toggleGroupCamera;
  $('#gSpeakerBtn').onclick = toggleGroupSpeaker;
  $('#gLeaveBtn').onclick = leaveGroupCall;
}

// إشعار نظام عند الخلفية/إخفاء الصفحة (آيفون: iOS 16.4+ والتطبيق
// مثبّت على الشاشة الرئيسية وإذن ممنوح). عبر Service Worker حتى يعمل
// الضغط عليه فيفتح التطبيق/المحادثة، وtag يمنع تكدّس المكرر.
let swReg = null;
function notify(title, body, opts = {}) {
  if (opts.peer && isBlocked(opts.peer)) return; // لا إشعار من محظور أبدًا
  // «جهاتي فقط»: لا إشعار مكالمة/رسالة من غير جهة (طلب الإضافة يمر).
  // إشعار مجموعة مقبولة يمر ولو لم يكن المُرسِل جهة (opts.group).
  if (opts.peer && !opts.group && S.contactsOnly && !isContact(opts.peer)
      && ['call', 'message', 'game'].includes(opts.kind)) return;
  if (document.visibilityState === 'visible') return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const data = { peer: opts.peer || '', group: opts.group || '', kind: opts.kind || '' };
  const options = { body, tag: opts.tag || 'ittisalna', renotify: true,
    icon:'icon-192.png', badge:'icon-192.png', data, dir:'rtl', lang:'ar' };
  if (swReg && swReg.showNotification) {
    swReg.showNotification(title, options).catch(() => {
      try { new Notification(title, options); } catch (_) {} });
  } else {
    try {
      const n = new Notification(title, options);
      n.onclick = () => { window.focus();
        if (data.group) openGroup(data.group);
        else if (data.peer) openChat(data.peer); n.close(); };
    } catch (_) {}
  }
}

// ---------- الواجهة ----------
const ui = { tab:'calls', chatPeer:null, chatGroup:null, gameId:null, gamesSection:null, callLabel:'', callMessage:'', audioBlocked:false, videoMessage:'' };
// حالة واجهة أوكي المحلية فقط (قائمة/لقطة حركة/احتفال): لا تُحفظ ولا تُرسل
const okeyUiState = new Map();
function okeyUi(game) {
  if (!okeyUiState.has(game.id))
    okeyUiState.set(game.id, { menuOpen:false, snapshot:null,
      celebratedFor:null });
  return okeyUiState.get(game.id);
}
const KIND = { incoming:'📥 واردة', outgoing:'📤 صادرة', missed:'📵 فائتة', rejected:'🚫 مرفوضة', declined:'🚫 تم الرفض', busy:'📵 مشغول' };
const fmtTime = t => new Date(t).toLocaleString('ar', { day:'numeric', month:'numeric', hour:'numeric', minute:'2-digit' });
const unread = code => chatOf(code).filter(m => !m.mine && !m.read).length;
const totalUnread = () => S.contacts.reduce((n,c) => n + (isBlocked(c.code) ? 0 : unread(c.code)), 0)
  + totalGroupUnread() + S.groupInvites.length;

function linkify(text) {
  return esc(text).replace(/(https?:\/\/[^\s<]+|www\.[^\s<]+)/g, u => {
    const href = u.startsWith('www.') ? 'https://' + u : u;
    return `<a href="${href}" target="_blank" rel="noopener">${u}</a>`;
  }).replace(/(?<![\d+])(\+?\d[\d\s-]{7,}\d)(?!\d)/g, n =>
    `<a href="tel:${n.replace(/[\s-]/g,'')}">${n}</a>`);
}
function rowButtons(code, name) {
  const blocked = isBlocked(code), u = blocked ? 0 : unread(code);
  // المحظور: زر الاتصال معطّل، والدردشة تُفتح للقراءة/إلغاء الحظر فقط
  // (الإرسال معطّل داخلها حتى إلغاء الحظر).
  return `<span class="rowbtns">
    <button class="btn small" data-call="${code}" data-name="${esc(name)}"${blocked ? ' disabled' : ''}>📞 اتصال</button>
    <button class="btn small alt" data-chat="${code}">💬 دردشة${u ? ` (${u})` : ''}</button>
    <button class="btn small alt" data-game-peer="${code}" data-name="${esc(name)}"${blocked ? ' disabled' : ''}>🎮 لعبة</button></span>`;
}
function renderStatus() {
  $('#status').textContent = connected ? '🟢 متصل وجاهز لاستقبال المكالمات' : '⏳ جارٍ الاتصال…';
  $('#status').className = connected ? 'ok' : 'wait';
}
// شريط سفلي بأيقونات فقط (طلب وائل): 📞 💬 👥 🎮 كبيرة، والشارة
// فوق الأيقونة، والاسم العربي في aria-label/title لقارئ الشاشة.
const TAB_ICONS = { calls:['📞','المكالمات'], chat:['💬','الدردشة'],
  contacts:['👥','الجهات'], games:['🎮','الألعاب'] };
function renderTabs() {
  const counts = { chat: totalUnread(), contacts: S.addRequests.length,
    games: gameBadgeCount() };
  document.querySelectorAll('#tabs button').forEach(b => {
    const [icon, label] = TAB_ICONS[b.dataset.tab] || ['•', ''];
    const n = counts[b.dataset.tab] || 0;
    b.classList.toggle('active', b.dataset.tab === ui.tab && !ui.chatPeer && !ui.chatGroup && !ui.gameId);
    b.setAttribute('aria-label', n ? `${label} (${n})` : label);
    b.title = label;
    b.innerHTML = `<span aria-hidden="true">${icon}</span>`
      + (n ? `<b class="badge" aria-hidden="true">${n}</b>` : '');
  });
}
// طلبات إضافة معلّقة (حقيقية أو محوَّلة من محاولة حجبها «جهاتي فقط»):
// قبول يضيفه للجهات فيتواصل من جديد، وتجاهل يخفي الطلب، وحظر يمنعه.
function addRequestsHtml() {
  if (!S.addRequests.length) return '';
  return `<div class="card warn"><div><b>👤 طلبات إضافة معلّقة (${S.addRequests.length})</b></div>`
    + S.addRequests.map(r => `<div style="margin-top:8px">
      <b>${esc(r.name)}</b>
      <div class="muted">${esc(P.ADD_REQUEST_VIA_LABELS[r.via] || P.ADD_REQUEST_VIA_LABELS.add)} — قبولك يضيفه إلى جهاتك فيستطيع التواصل معك.</div>
      <button class="btn small" data-accept="${r.code}">قبول</button>
      <button class="btn small alt" data-decline="${r.code}">تجاهل</button>
      <button class="btn small danger" data-block="${r.code}" data-name="${esc(r.name)}">🚫 حظر</button></div>`).join('')
    + '</div>';
}
function renderPresence() {
  const cp = $('#callPresence');
  if (cp && call.peer) cp.textContent = presenceLabel(call.peer) || 'حالة الطرف الآخر غير معروفة';
  if (!ui.chatPeer && !ui.chatGroup) { renderCalls(); renderChatList(); renderContacts(); }
  else if (ui.chatGroup) { const el = $('#chatPresence'), g = groupById(ui.chatGroup);
    if (el && g) el.textContent = g.members.length + ' عضو: '
      + g.members.map(m => m.name).join('، '); }
  else { const el = $('#chatPresence');
    if (el) el.textContent = isBlocked(ui.chatPeer) ? P.BLOCKED_BADGE : presenceLabel(ui.chatPeer); } }
function renderCalls() {
  const el = $('#callsList'); if (!el) return;
  el.innerHTML = addRequestsHtml()
    + (S.history.length ? S.history.map(h => `<div class="card">
      <div class="row"><b class="${['missed','rejected','declined','busy'].includes(h.kind)?'red':''}">${esc(h.name)}${h.groupId ? '' : blockedBadge(h.code)}</b>${h.groupId
        ? `<span class="rowbtns"><button class="btn small" data-group-call="${h.groupId}">📞 جماعية</button><button class="btn small alt" data-group-open="${h.groupId}">💬 فتح</button></span>`
        : rowButtons(h.code, h.name)}</div>
      <div class="muted">${KIND[h.kind] || h.kind} • ${fmtTime(h.time)}${h.dur ? ' • المدة ' + h.dur + ' ث' : ''}</div>
      ${h.groupId ? '' : `<div class="muted presence" data-presence="${h.code}">${esc(presenceLabel(h.code))}</div>`}</div>`).join('')
    : '<p class="muted center">لا مكالمات بعد. أضف شخصًا بعلامة + ثم اتصل به.</p>');
}
function renderChatList() {
  const el = $('#chatList'); if (!el) return;
  const rows = S.contacts.map(c => ({ c, list: chatOf(c.code) }))
    .sort((a,b) => (b.list.at(-1)?.time || 0) - (a.list.at(-1)?.time || 0));
  el.innerHTML = groupListHtml() + (rows.length ? rows.map(({c, list}) => {
    const last = list.at(-1), typing = presenceLabel(c.code);
    const preview = typing.includes('يكتب') || typing.includes('يسجل') ? typing
      : last ? (last.kind === 'voice' ? '🎤 رسالة صوتية'
        : last.kind === 'media' ? (last.mediaKind === 'photo' ? '📷 صورة'
          : last.mediaKind === 'video' ? '🎥 مقطع فيديو'
          : '📄 مستند: ' + (last.name || ''))
        : last.kind === 'contact' ? '👤 بطاقة جهة: ' + last.cardName : last.body) : '';
    return `<div class="card"><div class="row"><b>${esc(c.name)}${blockedBadge(c.code)}</b>${rowButtons(c.code, c.name)}</div>
      <div class="muted">${esc(preview)}</div>
      <div class="muted presence">${esc(typing)}</div></div>`;
  }).join('') : '<p class="muted center">لا جهات بعد.</p>');
}
// باركودي: رابط إضافة مشترك الصيغة مع أندرويد، يُولَّد محليًا ويُخزَّن مؤقتًا
let qrCache = { key:'', svg:'' };
function myQrSvg() {
  const link = P.buildAddLink(myCode(), S.name);
  if (qrCache.key !== link) {
    try {
      const qr = qrcode(0, 'M'); qr.addData(link); qr.make();
      qrCache = { key:link, svg: qr.createSvgTag({ cellSize:6, margin:24, scalable:true,
        alt:'باركود إضافة ' + (S.name || '') + ' في اتصالنا' }) };
    } catch (_) { qrCache = { key:link, svg:'' }; }
  }
  return qrCache.svg;
}
// بطاقة الإشعارات: إشعارات الويب Web Push داخل اتصالنا نفسه أولًا،
// وntfy احتياطيًا لآيفون مغلق إن حجب المتصفح/خدمة الدفع الإرسال المباشر
function notificationsCardHtml() {
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  const webPushBtn = !webPushSupported()
    ? '<div class="muted">إشعارات الويب غير متاحة هنا: على آيفون تحتاج iOS 16.4+ وتثبيت «اتصالنا» على الشاشة الرئيسية وفتحه منها (لا من سفاري مباشرة).</div>'
    : perm === 'denied'
      ? '<div class="muted">🔕 الإشعارات محظورة؛ فعّلها من إعدادات «اتصالنا» في النظام ثم أعد الفتح.</div>'
      : S.pushSub
        ? `<button class="btn small alt" disabled>🔔 إشعارات الويب مفعّلة ✓</button>
           <button class="btn small" id="testWebPush">إرسال إشعار ويب تجريبي</button>
           <button class="btn small alt" id="disableWebPush">إيقاف إشعارات الويب</button>
           <div class="note">يصلك الإشعار باسم «اتصالنا» دون تطبيق إضافي، وجهاتك تعرف اشتراكك تلقائيًا من داخل التطبيق. جرّبه والتطبيق مغلق.</div>`
        : `<button class="btn small" id="enableWebPush">🔔 تفعيل إشعارات الويب</button>
           <div class="note">إشعارات داخل «اتصالنا» نفسه دون تطبيق إضافي${isStandalonePwa() ? '' : ' — على آيفون: ثبّت «اتصالنا» على الشاشة الرئيسية أولًا وافتحه منها ثم فعّلها هنا'}.</div>`;
  const topic = S.ntfyTopic, url = P.ntfyTopicUrl(topic);
  return `<div class="card">
    <div><b>🔔 إشعارات الآيفون عند إغلاق التطبيق</b></div>
    <div style="margin:8px 0">${webPushBtn}</div>
    <div class="note"><b>احتياطي ntfy:</b> إن لم تصلك إشعارات الويب والتطبيق مغلق، حتى يصلك تنبيه بالمكالمة/الرسالة و«اتصالنا» مغلق أو الشاشة مقفلة:
    <br>1) ثبّت تطبيق <b>ntfy</b> المجاني من App Store واسمح له بالإشعارات.
    <br>2) افتحه واضغط <b>+</b> واشترك في هذا الموضوع الخاص بك (انسخه كما هو):</div>
    <div class="muted" dir="ltr" style="word-break:break-all;font-weight:bold">${esc(topic)}</div>
    <button class="btn small" id="copyNtfy">📋 نسخ الموضوع</button>
    <a class="btn small alt" href="${url}" target="_blank" rel="noopener"
      style="text-decoration:none;display:inline-block">فتح الموضوع في ntfy</a>
    <button class="btn small" id="testNtfy">إرسال إشعار تجريبي</button>
    <button class="btn small alt" id="rotateNtfy">تغيير الموضوع</button>
    <div class="note">الموضوع سرّي بمثابة كلمة سر: لا تنشره. جهاتك تعرفه تلقائيًا
    من داخل التطبيق، والإشعار عام بلا اسم المتصل ولا نص الرسالة؛ افتح «اتصالنا» للرد.
    إن غيّرت الموضوع حدّث اشتراكك في ntfy بالجديد.</div></div>`;
}
function wireNotificationsCard() {
  const ew = $('#enableWebPush');
  if (ew) ew.onclick = async () => {
    ew.disabled = true;
    try { await enableWebPush(); alert('فُعّلت إشعارات الويب ✓ جرّب الإشعار التجريبي و«اتصالنا» مغلق.'); }
    catch (e) { alert('تعذّر التفعيل: ' + (e.message || e.name || e)); }
    refreshContactsSettings();
  };
  const tw = $('#testWebPush');
  if (tw) tw.onclick = async () => {
    tw.disabled = true;
    const ok = await publishWebPush(S.pushSub, 'test');
    tw.disabled = false;
    alert(ok ? 'أُرسل إشعار الويب التجريبي. إن لم يصلك والتطبيق مغلق، فخدمة الدفع/المتصفح حجب الإرسال المباشر — أبقِ ntfy الاحتياطي مفعّلًا.'
             : 'تعذّر إرسال إشعار الويب من هذا المتصفح (قد تحجب خدمة الدفع الإرسال المباشر). ntfy الاحتياطي ما زال يعمل.');
  };
  const dw = $('#disableWebPush');
  if (dw) dw.onclick = async () => {
    if (!confirm('إيقاف إشعارات الويب داخل اتصالنا؟ سيبقى ntfy الاحتياطي كما هو.')) return;
    await disableWebPush(); refreshContactsSettings();
  };
  const cp = $('#copyNtfy');
  if (cp) cp.onclick = async () => {
    await navigator.clipboard?.writeText(S.ntfyTopic);
    alert('نُسخ الموضوع. الصقه في تطبيق ntfy عند الاشتراك.');
  };
  const te = $('#testNtfy');
  if (te) te.onclick = async () => {
    te.disabled = true;
    const ok = await publishNtfy(S.ntfyTopic, 'test');
    te.disabled = false;
    alert(ok ? 'أُرسل الإشعار التجريبي. إن لم يصلك، تأكد أنك مشترك في الموضوع داخل ntfy وأن إشعاراته مفعّلة.'
             : 'تعذّر الإرسال، تحقق من الإنترنت وحاول مجددًا.');
  };
  const ro = $('#rotateNtfy');
  if (ro) ro.onclick = async () => {
    if (!confirm('تغيير موضوع الإشعارات؟ ستحتاج الاشتراك في الموضوع الجديد داخل ntfy.')) return;
    S.ntfyTopic = P.generateNtfyTopic(); save();
    publishPresence(); // يصل الموضوع الجديد لجهاتك عبر الحضور المشفر
    refreshContactsSettings();
  };
}
function blockedListHtml() {
  if (!S.blocked.length) return '';
  return `<div class="card"><div><b>🚫 المحظورون (${S.blocked.length})</b></div>
    <div class="note">مكالماتهم تُرفض بصمت ورسائلهم لا تصلك، ولا يعلمون بالحظر.
    الحظر على رمز الدعوة الحالي؛ رمز جديد يتجاوزه.</div>`
    + S.blocked.map(e => `<div class="row" style="margin-top:8px">
      <b>${esc(e.name || contactName(e.code))}${blockedBadge(e.code)}</b>
      <button class="btn small" data-block="${e.code}" data-name="${esc(e.name || contactName(e.code))}">إلغاء الحظر</button></div>
      <div class="muted" dir="ltr">${P.formatCode(e.code)}</div>`).join('')
    + '</div>';
}
// بطاقة مجموعة العائلة: إنشاء/انضمام بالرمز أو الرابط أو الباركود،
// واقتراحات أعضاء ليسوا في جهاتي، وتنبيه منضم جديد بعد أول مزامنة.
const familyQrCache = new Map();
function familyQrSvg(group) {
  const link = P.buildFamilyLink(group.code, group.name);
  if (!familyQrCache.has(link)) {
    try {
      const qr = qrcode(0, 'M'); qr.addData(link); qr.make();
      familyQrCache.set(link, qr.createSvgTag({ cellSize:5, margin:20, scalable:true,
        alt:'باركود الانضمام إلى مجموعة ' + group.name }));
    } catch (_) { familyQrCache.set(link, ''); }
  }
  return familyQrCache.get(link);
}
function familySuggestionsHtml() {
  const suggestions = P.familySuggestions({ groups:S.familyGroups,
    membersByGroup:S.familyMembers, contacts:S.contacts,
    blocked:S.blocked, myCode:myCode(), dismissed:S.familyDismissed });
  const alerts = S.familyAlerts.filter(a =>
    !S.contacts.some(c => c.code === a.code) && !isBlocked(a.code));
  if (!alerts.length && !suggestions.length) return '';
  return `<div class="card">
    <div><b>💡 اقتراحات من مجموعة العائلة</b></div>
    ${alerts.map(a => `<div class="card warn" style="margin:8px 0">
      <div>👋 انضم <b>${esc(a.name)}</b> إلى مجموعة <b>${esc(a.groupName)}</b> — هل تريد إضافته؟</div>
      <button class="btn small" data-family-add="${a.code}" data-name="${esc(a.name)}">➕ إضافة</button>
      <button class="btn small alt" data-family-dismiss="${a.code}" data-groups="${a.groupCode}">تجاهل</button>
    </div>`).join('')}
    ${suggestions.map(s => `<div class="row" style="margin-top:8px">
          <b>${esc(s.name)}</b>
          <button class="btn small" data-family-add="${s.code}" data-name="${esc(s.name)}">➕ إضافة</button>
          <button class="btn small alt" data-family-dismiss="${s.code}"
            data-groups="${s.groupCodes.join(',')}">تجاهل</button></div>
        <div class="muted">في مجموعة ${s.groups.map(esc).join('، ')}</div>`).join('')}
  </div>`;
}
function familyCardHtml() {
  return `<div class="card">
    <div><b>👨‍👩‍👧 مجموعة العائلة</b></div>
    <div class="note">أنشئ مجموعة وشارك رابطها أو باركودها مع عائلتك،
    فيظهر أعضاؤها كاقتراحات إضافة في <b>الجهات</b>، ويصلك تنبيه عند انضمام شخص جديد.
    <br>🔒 ${esc(P.FAMILY_PRIVACY_TEXT)}</div>
    <div style="margin:8px 0">
      <button class="btn small" id="familyCreate">➕ إنشاء مجموعة</button>
      <button class="btn small alt" id="familyJoin">الانضمام برمز مجموعة</button>
    </div>
    ${S.familyGroups.map(g => {
      const members = S.familyMembers[g.code] || [];
      const others = members.filter(m => m.code !== myCode());
      return `<div class="card" style="margin:8px 0">
        <div class="row"><b>👨‍👩‍👧 ${esc(g.name)}</b>
          <span class="muted">${members.length} عضو</span></div>
        <div class="muted" dir="ltr">${P.formatFamilyCode(g.code)}</div>
        <div class="qrbox">${familyQrSvg(g)}</div>
        <div class="note center">يمسح أهلك هذا الباركود أو يفتحون رابط الدعوة للانضمام</div>
        <button class="btn small" data-family-share="${g.code}">📤 مشاركة رابط الدعوة</button>
        <button class="btn small alt" data-family-copy="${g.code}">📋 نسخ الرابط</button>
        <button class="btn small danger" data-family-leave="${g.code}">مغادرة المجموعة</button>
        ${others.length ? `<div class="muted" style="margin-top:6px">الأعضاء: ${
          others.map(m => esc(m.name)).join('، ')}</div>` : ''}
      </div>`;
    }).join('')}
  </div>`;
}
function wireFamilyCard() {
  const create = $('#familyCreate'), join = $('#familyJoin');
  if (create) create.onclick = () => {
    const name = prompt('اسم المجموعة', 'عائلتنا');
    if (!name || !name.trim()) return;
    let code = P.generateFamilyCode();
    while (familyGroup(code)) code = P.generateFamilyCode();
    if (joinFamilyGroup(name.trim(), code))
      alert('أُنشئت مجموعة «' + name.trim() + '» ✓\nشارك رابط الدعوة أو الباركود مع عائلتك من بطاقة المجموعة، ولا تنشر رمزها علنًا.');
  };
  if (join) join.onclick = () => {
    const code = prompt('رمز المجموعة (مثال: XXXX-XXXX-XXXX-XXXX)');
    if (!code) return;
    if (!P.isValidFamilyCode(code)) { alert('رمز المجموعة غير صحيح: 16 خانة'); return; }
    if (familyGroup(code)) { alert('أنت منضم لهذه المجموعة أصلًا'); return; }
    const name = prompt('اسم المجموعة', 'مجموعة العائلة');
    if (name === null) return;
    if (confirm('الانضمام إلى المجموعة؟ سيظهر اسمك ورمز دعوتك لأعضاء المجموعة كاقتراح إضافة.\n🔒 ' + P.FAMILY_PRIVACY_TEXT))
      joinFamilyGroup(name.trim() || 'مجموعة العائلة', code);
  };
}
// بطاقة «جهاتي فقط» (في الإعدادات ⚙️): يُفعَّل تلقائيًا مع الدليل،
// وإيقافه والدليل مفعّل بتحذير صريح؛ إيقافه يعيد التواصل المفتوح.
function contactsOnlyCardHtml() {
  return `<div class="card">
    <div><b>🛡️ جهاتي فقط</b></div>
    <div class="note">${esc(P.CONTACTS_ONLY_TEXT)}
    ${S.directoryEnabled
      ? '<br>🌐 دليل المسجلين مفعّل، لذا يُفعَّل هذا الوضع تلقائيًا معه لحمايتك.'
      : '<br>يُفعَّل تلقائيًا عند تشغيل دليل المسجلين، ويمكنك تفعيله بنفسك في أي وقت.'}</div>
    <div style="margin:8px 0">
      <button class="btn small${S.contactsOnly ? '' : ' alt'}"
        id="contactsOnlyToggle">🛡️ جهاتي فقط: ${S.contactsOnly ? 'مفعّل ✓' : 'مطفأ'}</button>
    </div>
    ${S.directoryEnabled && !S.contactsOnly
      ? '<div class="note">⚠️ الدليل مفعّل و«جهاتي فقط» مطفأ: يستطيع أي مفعّل للدليل الاتصال بك ومراسلتك مباشرة دون قبولك.</div>'
      : ''}
  </div>`;
}
function wireContactsOnlyCard() {
  const t = $('#contactsOnlyToggle');
  if (t) t.onclick = () => setContactsOnly(!S.contactsOnly);
}
// بطاقة دليل المسجلين: إظهاري اختياري مطفأ افتراضيًا مع تحذير خصوصية،
// وتنبيه عند تسجيل شخص جديد، واقتراحات إضافة/تجاهل.
function directorySuggestionsHtml() {
  if (!S.directoryEnabled) return '';
  const suggestions = P.directorySuggestions({ members:S.directoryMembers,
    contacts:S.contacts, blocked:S.blocked, myCode:myCode(),
    dismissed:S.directoryDismissed });
  const alerts = S.directoryAlerts.filter(a =>
    !S.contacts.some(c => c.code === a.code) && !isBlocked(a.code)
    && !S.directoryDismissed.includes(a.code));
  if (!alerts.length && !suggestions.length) return '';
  return `<div class="card">
    <div><b>💡 اقتراحات من دليل المسجلين</b></div>
    ${alerts.map(a => `<div class="card warn" style="margin:8px 0">
      <div>👋 سجّل <b>${esc(a.name)}</b> في اتصالنا — هل تريد إضافته؟</div>
      <button class="btn small" data-directory-add="${a.code}" data-name="${esc(a.name)}">➕ إضافة</button>
      <button class="btn small alt" data-directory-dismiss="${a.code}">تجاهل</button>
    </div>`).join('')}
    ${suggestions.map(s => `<div class="row" style="margin-top:8px">
          <b>${esc(s.name)}</b>
          <button class="btn small" data-directory-add="${s.code}" data-name="${esc(s.name)}">➕ إضافة</button>
          <button class="btn small alt" data-directory-dismiss="${s.code}">تجاهل</button></div>`).join('')}
  </div>`;
}
function directoryCardHtml() {
  return `<div class="card">
    <div><b>🌐 دليل المسجلين</b></div>
    <div class="note">فعّله ليظهر اسمك في دليل مستخدمي «اتصالنا»،
    وتصلك اقتراحات بمن سجّل حديثًا في <b>الجهات</b> فتضيف من تريد أو تتجاهل.
    <br>${esc(P.DIRECTORY_PRIVACY_TEXT)}</div>
    <div style="margin:8px 0">
      <button class="btn small${S.directoryEnabled ? '' : ' alt'}"
        id="directoryToggle">🌐 إظهاري في دليل المسجلين: ${S.directoryEnabled ? 'مفعّل ✓' : 'مطفأ'}</button>
      <button class="btn small alt" id="directoryNotifyToggle"
        ${S.directoryEnabled ? '' : 'disabled'}>🔔 تنبيهي عند تسجيل شخص جديد: ${S.directoryNotifyNew ? 'مفعّل' : 'مطفأ'}</button>
    </div>
  </div>`;
}
function wireDirectoryCard() {
  const t = $('#directoryToggle');
  if (t) t.onclick = () => setDirectoryEnabled(!S.directoryEnabled);
  const n = $('#directoryNotifyToggle');
  if (n) n.onclick = () => {
    S.directoryNotifyNew = !S.directoryNotifyNew; save(); refreshContactsSettings();
  };
}
// الجهات للجهات فقط: باركودي/رمزي، طلبات واقتراحات الإضافة، وقائمة
// جهاتي. كل ما عداها (المظهر، الخصوصية، الإشعارات، المجموعة، الدليل،
// المحظورون، أصوات الألعاب، عن التطبيق) في الإعدادات ⚙️ بجانب +.
function renderContacts() {
  const el = $('#contactsList'); if (!el) return;
  el.innerHTML = `<div class="card center"><div class="muted">باركودك — يمسحه صديقك بكاميرا جواله فيُضاف إلى جهاته</div>
    <div class="qrbox">${myQrSvg()}</div>
    <div><b>${esc(S.name)}</b></div>
    <div class="mycode" dir="ltr">${P.formatCode(myCode())}</div>
    <button class="btn small" id="scanQr">📷 مسح باركود صديق</button>
    <button class="btn small" id="copyCode">📋 نسخ الرمز</button>
    <button class="btn small alt" id="shareCode">مشاركة رابط الإضافة</button>
    <button class="btn small" id="sendMyCard">📤 إرسال بطاقتي</button></div>`
    + addRequestsHtml()
    + familySuggestionsHtml()
    + directorySuggestionsHtml()
    + S.contacts.map(c => `<div class="card"><div class="row"><b>${esc(c.name)}${blockedBadge(c.code)}</b>${rowButtons(c.code, c.name)}</div>
      <div class="muted" dir="ltr">${P.formatCode(c.code)}</div>
      <div class="muted presence">${esc(presenceLabel(c.code))}</div>
      <button class="btn small alt" data-sharecard="${c.code}" data-name="${esc(c.name)}"${isBlocked(c.code) ? ' disabled' : ''}>📤 اقتراح صديق</button>
      <button class="btn small danger" data-block="${c.code}" data-name="${esc(c.name)}">${isBlocked(c.code) ? 'إلغاء الحظر' : '🚫 حظر'}</button>
      <button class="btn small danger" data-del="${c.code}">حذف</button></div>`).join('');
  $('#scanQr').onclick = startScan;
  $('#copyCode').onclick = () => navigator.clipboard?.writeText(P.formatCode(myCode()));
  $('#shareCode').onclick = async () => {
    const link = P.buildAddLink(myCode(), S.name);
    if (navigator.share) { try { await navigator.share({ title:'اتصالنا', text:'أضفني في «اتصالنا»', url:link }); return; } catch (_) {} }
    await navigator.clipboard?.writeText(link); alert('نُسخ رابط الإضافة');
  };
  $('#sendMyCard').onclick = () => pickRecipient(S.name || 'بطاقتي', myCode());
}
// ===== «تواصل معنا» (ويب): ملاحظات عبر MQTT retained QoS 1 =====
// نفس موضوع/وسيط أندرويد v1.46: ahlalbayt/feedback/v1/<id> على
// broker.mqttdashboard.com (retained محقّق؛ EMQX يُسقط retained).
// من المتصفح عبر wss://mqtt-dashboard.com:8884/mqtt (نفس الوسيط،
// تحقّق حيًا). لا بيانات شخصية ولا رمز دعوة؛ الاسم اختياري ويُعبَّأ
// باسم العرض. دون اتصال تُحفظ في قائمة انتظار محلية وتُعاد عند
// الفتح/عودة الاتصال، والنجاح لا يظهر إلا بعد PUBACK.
// حد محلي: رسالة كل 30 ثانية، و5 رسائل في اليوم.
// فئات خاصة بـ«اتصالنا» (لا قنوات) وحقل «الموضوع» — كأندرويد v1.51.
const FEEDBACK_TYPES = ['مشكلة مكالمة', 'مشكلة دردشة', 'مشكلة لعبة',
  'اقتراح ميزة', 'ملاحظة'];
let fbDraft = { name:null, type:'ملاحظة', subject:'', message:'' };
let feedbackSending = false;
let fbToastTimer = null;
function feedbackToast(msg) {
  let el = $('#fbToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'fbToast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(fbToastTimer);
  fbToastTimer = setTimeout(() => el.classList.remove('show'), 4000);
}
function feedbackCardHtml() {
  if (fbDraft.name === null) fbDraft.name = S.name || '';
  return `<div class="card" id="feedbackCard">
    <div><b>✉️ تواصل معنا</b></div>
    <div class="note">أخبرنا عن مشكلة في مكالمة أو دردشة أو لعبة،
    أو اقترح ميزة جديدة، أو أرسل أي ملاحظة، وستصلنا رسالتك.</div>
    <input type="text" id="fbName" class="fbinput" maxlength="60"
      placeholder="اسمك (اختياري)" value="${esc(fbDraft.name)}">
    <div class="note" style="margin-top:8px"><b>نوع الرسالة</b></div>
    <div class="row" id="fbTypes">
      ${FEEDBACK_TYPES.map(t => `<button class="btn small${t === fbDraft.type ? '' : ' alt'}"
        data-fbtype="${esc(t)}">${esc(t)}</button>`).join('')}
    </div>
    <input type="text" id="fbSubject" class="fbinput" maxlength="80"
      placeholder="الموضوع (اختياري)" value="${esc(fbDraft.subject)}">
    <textarea id="fbMessage" class="fbinput" rows="3" maxlength="1000"
      placeholder="رسالتك…">${esc(fbDraft.message)}</textarea>
    <button class="btn" id="fbSend" style="width:100%;margin-top:8px">إرسال</button>
    <div class="note" style="margin-top:8px">الخصوصية: لا نطلب أي بيانات
    شخصية، والاسم اختياري. لا تكتب في رسالتك رمز دعوتك أو رقم هاتفك
    أو أي معلومة خاصة.</div>
  </div>`;
}
function wireFeedbackCard() {
  const name = $('#fbName'), subject = $('#fbSubject'),
        message = $('#fbMessage'), send = $('#fbSend');
  if (!send) return;
  if (name) name.oninput = () => { fbDraft.name = name.value; };
  if (subject) subject.oninput = () => { fbDraft.subject = subject.value; };
  if (message) message.oninput = () => { fbDraft.message = message.value; };
  document.querySelectorAll('[data-fbtype]').forEach(b => {
    b.onclick = () => { fbDraft.type = b.dataset.fbtype; renderSettings(); };
  });
  send.onclick = submitFeedback;
}
function submitFeedback() {
  const message = (fbDraft.message || '').trim();
  if (!message) { feedbackToast('اكتب رسالتك أولًا'); return; }
  const now = Date.now();
  if (now - S.feedbackLast < 30000) {
    feedbackToast('انتظر قليلًا قبل إرسال رسالة أخرى'); return;
  }
  const dayStart = now - (now % 86400000);
  const todayCount = S.feedbackDayStart === dayStart ? S.feedbackDayCount : 0;
  if (todayCount >= 5) {
    feedbackToast('وصلت لحد الرسائل اليوم، جرّب غدًا'); return;
  }
  const rand = new Uint8Array(8);
  crypto.getRandomValues(rand);
  const id = [...rand].map(b => b.toString(16).padStart(2, '0')).join('')
    + now.toString(16);
  S.feedbackQueue.push({
    id, ts:now,
    name:(fbDraft.name || '').trim().slice(0, 60),
    type:FEEDBACK_TYPES.includes(fbDraft.type) ? fbDraft.type : 'ملاحظة',
    subject:(fbDraft.subject || '').trim().slice(0, 80),
    message:message.slice(0, 1000),
    app:'اتصالنا', appVersion:'web',
  });
  S.feedbackLast = now;
  S.feedbackDayStart = dayStart;
  S.feedbackDayCount = todayCount + 1;
  save();
  fbDraft.message = ''; fbDraft.subject = '';
  renderSettings();
  flushFeedbackQueue(true);
}
/** نشر واحد retained QoS1 لوسيط الملاحظات؛ true فقط بعد PUBACK. */
function publishFeedbackOnce(item) {
  return new Promise(resolve => {
    let settled = false;
    const done = ok => { if (!settled) { settled = true; resolve(ok); } };
    const client = new MqttWsClient(FEEDBACK_WSS_URL, {
      onConnected: async () => {
        const ok = await client.publishWithAck(
          FEEDBACK_TOPIC_PREFIX + item.id,
          new TextEncoder().encode(JSON.stringify(item)), true, 10000);
        client.close();
        done(ok);
      },
      onDisconnected: () => done(false),
      onMessage: () => {},
    });
    setTimeout(() => { try { client.close(); } catch (_) {} done(false); }, 15000);
    client.connectAndSubscribe([]);
  });
}
async function flushFeedbackQueue(notifyUser) {
  if (feedbackSending || !S.feedbackQueue.length) return;
  feedbackSending = true;
  const queue = [...S.feedbackQueue];
  let sent = 0;
  const remaining = [];
  for (const item of queue) {
    let ok = false;
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      if (attempt > 0)
        await new Promise(r => setTimeout(r, attempt * 4000));
      ok = await publishFeedbackOnce(item);
    }
    if (ok) sent++; else remaining.push(item);
  }
  // ادمج ما أُضيف أثناء الإرسال
  const handled = new Set(queue.map(o => o.id));
  const mergedNew = S.feedbackQueue.filter(o => !handled.has(o.id));
  S.feedbackQueue = [...remaining, ...mergedNew];
  save();
  feedbackSending = false;
  if (notifyUser) {
    feedbackToast(remaining.length === 0 && sent > 0
      ? 'وصلت رسالتك، شكرًا لك 🌹'
      : 'حُفظت رسالتك وستُرسل عند عودة الاتصال');
  }
  if (mergedNew.length) flushFeedbackQueue(false);
}
window.addEventListener('online', () => flushFeedbackQueue(false));
// تحديث الجهات، والإعدادات إن كانت ظاهرة (مفاتيحها تُبدَّل منها).
function refreshContactsSettings() {
  renderContacts();
  if (ui.tab === 'settings') renderSettings();
}
// صفحة الإعدادات ⚙️: كل ما ليس جهاتٍ بذاتها، بتحذيراته كما هي.
const WEB_VERSION = 'v55'; // يوافق كاش sw.js ittisalna-v55
// ===== تحديثات الويب (v36): شريط «يوجد تحديث جديد» =====
// Service Worker الجديد يبقى waiting (لا skipWaiting تلقائي في sw.js)
// فنعرض شريطًا عربيًا؛ «تحديث الآن» يرسل skip-waiting ثم controllerchange
// يعيد التحميل بالنسخة الجديدة، و«لاحقًا» يخفي الشريط لهذه الجلسة.
// فحص يدوي من الإعدادات ⚙️ عبر reg.update()، وفحص تلقائي عند الفتح وكل
// ساعة. لا إعادة تحميل أثناء مكالمة/رنين أبدًا.
let updateWaitingWorker = null;
let updateReloading = false;
let updateBannerDismissed = false;
function webCallBusy() {
  return call.state !== 'idle' || !!waiting || gcall.state !== 'idle';
}
function showUpdateBanner(worker) {
  if (worker) updateWaitingWorker = worker;
  const el = $('#updateBanner');
  if (el && !updateBannerDismissed) el.hidden = false;
}
function applyWebUpdate() {
  if (webCallBusy()) {
    feedbackToast('أنهِ المكالمة أولًا ثم اضغط «تحديث الآن»');
    return;
  }
  const w = updateWaitingWorker || (swReg && swReg.waiting);
  if (w) {
    updateReloading = true;
    w.postMessage({ type:'skip-waiting' });
    // احتياط إن لم يصل controllerchange: إعادة تحميل بعد 3 ثوانٍ
    // (ما لم تبدأ مكالمة في الأثناء).
    setTimeout(() => {
      if (!updateReloading) return;
      if (webCallBusy()) {
        updateReloading = false;
        feedbackToast('أنهِ المكالمة أولًا ثم اضغط «تحديث الآن»');
        return;
      }
      updateReloading = false;
      location.reload();
    }, 3000);
  } else location.reload();
}
function watchSwUpdates(reg) {
  if (reg.waiting && navigator.serviceWorker.controller)
    showUpdateBanner(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const nw = reg.installing;
    if (!nw) return;
    nw.addEventListener('statechange', () => {
      if (nw.state === 'installed' && navigator.serviceWorker.controller)
        showUpdateBanner(nw);
    });
  });
}
function updateCardHtml() {
  return `<div class="card" id="updateCard">
    <div><b>🔄 التحديثات</b></div>
    <div class="note">نسخة الويب الحالية: <b>${WEB_VERSION}</b>.
    عند صدور نسخة جديدة يظهر شريط «يوجد تحديث جديد» أسفل الشاشة،
    واضغط «تحديث الآن» لتفعيلها — دون فقدان اسمك أو جهاتك أو محادثاتك.</div>
    <button class="btn small" id="checkUpdateBtn">🔄 التحقق من التحديثات</button>
    <div class="note" id="updateCheckNote"></div>
  </div>`;
}
function wireUpdateCard() {
  const btn = $('#checkUpdateBtn');
  if (btn) btn.onclick = checkWebUpdateManual;
}
async function checkWebUpdateManual() {
  const note = $('#updateCheckNote');
  if (!('serviceWorker' in navigator)) {
    if (note) note.textContent =
      'متصفحك لا يدعم التحديث التلقائي؛ أعد تحميل الصفحة للحصول على أحدث نسخة.';
    return;
  }
  feedbackToast('جارٍ التحقق من التحديثات…');
  try {
    const reg = swReg || await navigator.serviceWorker.ready;
    swReg = reg;
    await reg.update();
    if (reg.waiting) {
      updateBannerDismissed = false;
      showUpdateBanner(reg.waiting);
      if (note) note.textContent =
        'يوجد تحديث جديد 🎉 — اضغط «تحديث الآن» في الشريط أسفل الشاشة.';
    } else if (reg.installing) {
      if (note) note.textContent =
        'جارٍ تنزيل تحديث جديد… سيظهر شريط التحديث عند جاهزيته.';
    } else {
      if (note) note.textContent =
        'أنت تستخدم أحدث نسخة ✅ (' + WEB_VERSION + ')';
      feedbackToast('أنت تستخدم أحدث نسخة ✅');
    }
  } catch (_) {
    if (note) note.textContent =
      'تعذّر التحقق من التحديثات — تحقق من اتصالك بالإنترنت وحاول مرة أخرى.';
    feedbackToast('تعذّر التحقق من التحديثات، تحقق من الإنترنت');
  }
}
// ---------- v49/v50 «حساب قابل للنقل» (دردشة + وسائط مختارة) ----------
// نسخة مشفرة في Firebase (انظر protocol.js) تُفتح في أي جهاز برمز
// نقل + رمز سري. التحديث التلقائي من الويب اختياري: يتطلب بقاء
// الرمز السري في هذا المتصفح (localStorage، نفس مكان رمز الدعوة
// نفسه أصلًا)؛ الافتراضي إيقافه وإعادة الحفظ يدويًا.
function transferPayload() {
  return {
    v: 2, code: myCode(), name: S.name || '',
    contacts: S.contacts.map(c => {
      const r = presence[P.normalizeCode(c.code)] || {};
      return { name: c.name, code: P.normalizeCode(c.code),
        ntfyTopic: P.isValidNtfyTopic(r.ntfyTopic) ? r.ntfyTopic : '',
        pushSub: r.pushSub ? JSON.stringify(P.normalizePushSub(r.pushSub)) : '' };
    }),
    blocked: (S.blocked || []).map(b =>
      ({ name: b.name, code: P.normalizeCode(b.code), ts: b.ts || 0 })),
    contactsOnly: !!S.contactsOnly,
    locShare: !!S.locShare,
    locRecipients: (S.locRecipients || []).map(c => P.normalizeCode(c)),
    sosRecipients: (S.sosRecipients || []).map(c => P.normalizeCode(c)),
    groups: (S.groups || []).map(g => ({ groupId: g.groupId,
      name: g.name, createdBy: g.createdBy, ts: g.ts || 0,
      updatedTs: g.updatedTs || g.ts || 0, left: !!g.removed,
      removed: !!g.removed,
      members: (g.members || []).map(m =>
        ({ name: m.name, code: P.normalizeCode(m.code) })) })),
    ts: Date.now(),
  };
}
const transferPayloadKey = () => {
  const p = transferPayload(); delete p.ts;
  const raw = JSON.stringify(p) + '|' + JSON.stringify(S.chats || {})
    + '|' + JSON.stringify(S.groupChats || {})
    + '|' + JSON.stringify(S.transferMediaSelected || []);
  let h = 5381;
  for (let i = 0; i < raw.length; i++)
    h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  return raw.length + ':' + h.toString(36);
};
let transferAutoTimer = null;
function maybeTransferAuto() {
  if (!S.transferCode || !S.transferAuto || !S.transferPin || !S.name) return;
  if (transferPayloadKey() === S.transferPayloadKey) return;
  clearTimeout(transferAutoTimer);
  transferAutoTimer = setTimeout(async () => {
    try {
      const key = transferPayloadKey();
      if (key === S.transferPayloadKey) return;
      const result = await transferSaveFullLocal(
        S.transferCode, S.transferPin, null);
      if (result.ok) {
        S.transferTs = Date.now(); S.transferPayloadKey = key; save();
      }
    } catch (_) {}
  }, 120000); // دقيقتان: تحديث الدردشة دون إرهاق الحصة
}
// ---------- v50: دردشة أساسية + وسائط مختارة ----------
const transferSelectedIds = () =>
  new Set(Array.isArray(S.transferMediaSelected)
    ? S.transferMediaSelected : []);
async function listTransferMedia() {
  const items = [];
  const scan = async (list, conv, convLabel) => {
    for (const m of list || []) {
      const kind = m.kind === 'voice' ? 'voice'
        : m.kind === 'media' ? m.mediaKind : '';
      if (!kind) continue;
      const blob = kind === 'voice' ? await voiceGet(m.id)
        : await mediaGet(m.mediaId);
      if (!blob || !blob.size) continue;
      items.push({ msgId: m.id, conv, convLabel, kind,
        mime: m.mime || blob.type || '', name: m.name || '',
        size: blob.size, time: m.time || 0, thumb: m.thumb || '',
        blob });
    }
  };
  for (const [peer, list] of Object.entries(S.chats || {}))
    await scan(list, peer, contactName(peer));
  for (const [gid, list] of Object.entries(S.groupChats || {})) {
    const g = groupById(gid);
    await scan(list, 'G' + gid.toUpperCase(),
      '👥 ' + (g ? g.name : 'مجموعة'));
  }
  return items.sort((a, b) => b.time - a.time);
}
function unifiedTransferMessage(m, peer, groupId, selected) {
  const kind = m.kind === 'media' ? (m.mediaKind || 'document') : m.kind;
  const o = { id: m.id, mine: !!m.mine, kind,
    body: m.body || m.caption || '',
    cardName: m.cardName || '', cardCode: m.cardCode || '',
    time: m.time || 0, durationSec: m.duration || 0,
    durationMs: m.durationMs || 0, status: m.status || '',
    mediaId: m.mediaId || '', mime: m.mime || '',
    fileName: m.name || '', size: m.size || 0,
    width: m.width || 0, height: m.height || 0,
    groupId: groupId || '',
    senderCode: groupId ? (m.from || '')
      : (m.mine ? myCode() : peer),
    senderName: m.fromName || '',
    action: m.event || '', targetCode: m.target || '',
    targetName: m.targetName || '' };
  if (m.thumb && m.thumb.length <= 40000) o.thumb = m.thumb;
  if (['voice','photo','video','document'].includes(kind))
    o.mediaSelected = selected.has(m.id);
  return o;
}
function buildTransferChat(selected) {
  const rows = [];
  let total = 0;
  const add = (conv, peer, groupId, list) => {
    for (const m of list || []) {
      if (!m.id) continue;
      const o = unifiedTransferMessage(m, peer, groupId, selected);
      const approx = JSON.stringify(o).length + 1;
      rows.push({ conv, o, time: o.time, approx });
      total += approx;
    }
  };
  for (const [peer, list] of Object.entries(S.chats || {}))
    add(peer, peer, '', list);
  for (const [gid, list] of Object.entries(S.groupChats || {}))
    add('G' + gid.toUpperCase(), '', gid, list);
  let truncated = false;
  if (total > P.TRANSFER_CHAT_CAP_BYTES) {
    truncated = true;
    rows.sort((a, b) => a.time - b.time);
    while (total > P.TRANSFER_CHAT_CAP_BYTES && rows.length)
      total -= rows.shift().approx;
  }
  const byConv = new Map();
  for (const r of rows) {
    if (!byConv.has(r.conv)) byConv.set(r.conv, []);
    byConv.get(r.conv).push(r.o);
  }
  const conversations = [...byConv.entries()].map(([conv, messages]) => {
    messages.sort((a, b) => a.time - b.time);
    return conv.startsWith('G')
      ? { groupId: conv.slice(1).toLowerCase(), messages }
      : { peer: conv, messages };
  });
  return { v: 1, truncated, msgCount: rows.length, conversations };
}
async function transferSaveFullLocal(code, pin, onProgress) {
  const selected = transferSelectedIds();
  const chat = buildTransferChat(selected);
  const chatBytes = new TextEncoder().encode(JSON.stringify(chat));
  const mediaItems = [];
  for (const it of await listTransferMedia()) {
    if (!selected.has(it.msgId)) continue;
    mediaItems.push({ meta: { msgId: it.msgId, conv: it.conv,
        kind: it.kind, mime: it.mime, name: it.name },
      bytes: new Uint8Array(await it.blob.arrayBuffer()) });
  }
  const payload = transferPayload();
  payload.chat = { msgCount: chat.msgCount, truncated: chat.truncated };
  // أجزاء محفوظة برمز سري سابق يجب إعادة رفعها عند تغيير الرمز
  const fp = await P.sha256Hex('ittisalna-transfer-pinfp:'
    + code + ':' + pin);
  const force = S.transferPinFp !== fp;
  const result = await P.transferSaveFull(code, pin, payload, chatBytes,
    mediaItems, onProgress, force);
  if (result.ok) S.transferPinFp = fp;
  return result;
}
function transferProgressHtml(label) {
  return '<p class="muted" id="transferProgressLabel">' + esc(label)
    + '</p><progress id="transferProgressBar" max="100" value="0" '
    + 'style="width:100%"></progress>';
}
function updateTransferProgress(done, total, label) {
  const bar = $('#transferProgressBar');
  const tv = $('#transferProgressLabel');
  if (bar && total > 0) bar.value = Math.round(done * 100 / total);
  if (tv) tv.textContent = (label || 'جارٍ العمل…')
    + ' (' + done + '/' + total + ')';
}
async function showTransferMediaDialog() {
  const items = await listTransferMedia();
  const selected = transferSelectedIds();
  const fmtDate = t => t ? new Date(t).toLocaleDateString('ar') : '';
  const rows = items.map(it => {
    const icon = it.kind === 'photo' ? '🖼️ صورة'
      : it.kind === 'video' ? '🎬 فيديو'
      : it.kind === 'voice' ? '🎤 صوتية'
      : '📄 ' + (it.name || 'مستند');
    const thumb = it.thumb
      ? '<img src="data:image/jpeg;base64,' + it.thumb
        + '" style="width:44px;height:44px;object-fit:cover;'
        + 'border-radius:8px;vertical-align:middle" alt=""> '
      : '';
    return '<label class="checkrow">' + thumb
      + '<input type="checkbox" class="transferMediaCheck" value="'
      + esc(it.msgId) + '" data-size="' + it.size + '"'
      + (selected.has(it.msgId) ? ' checked' : '') + '> <span>'
      + esc(icon) + ' • ' + fmtSize(it.size) + '<br><small>'
      + esc(it.convLabel) + ' • ' + fmtDate(it.time)
      + '</small></span></label>';
  }).join('');
  openGroupModal('🖼️ اختيار الوسائط للنقل',
    '<p class="muted">الدردشة تُنقل دائمًا. اختر الوسائط التي تريد '
    + 'نقلها مع حسابك (صورة مهمة، فيديو، مستند، رسالة صوتية). '
    + 'الحد الإجمالي للنسخة 100MB.</p>'
    + '<p id="transferMediaTotal"></p>'
    + '<div><button class="btn small alt" id="transferMediaAll">'
    + 'تحديد الكل</button> <button class="btn small alt" '
    + 'id="transferMediaNone">إلغاء التحديد</button></div>'
    + '<div style="max-height:46vh;overflow:auto;margin-top:8px">'
    + (rows || '<p class="muted">لا توجد وسائط في محادثاتك بعد.</p>')
    + '</div>',
    [{ label: 'حفظ الاختيار', fn: () => {
      const checks = [...document.querySelectorAll(
        '.transferMediaCheck:checked')];
      const chatB = new TextEncoder().encode(JSON.stringify(
        buildTransferChat(new Set(checks.map(c => c.value))))).length;
      const sum = chatB
        + checks.reduce((a, c) => a + Number(c.dataset.size), 0);
      if (sum > P.TRANSFER_LIMIT_BYTES) {
        alert('⚠️ المختار ' + fmtSize(sum)
          + ' يتجاوز حد 100MB، قلّل الاختيار أولًا');
        return;
      }
      S.transferMediaSelected = checks.map(c => c.value);
      save(); closeGroupModal(); renderSettings();
      alert('حُفظ اختيار الوسائط (' + checks.length
        + ')، وسيُرفع مع النسخة');
    } }]);
  const chatBytes = new TextEncoder().encode(
    JSON.stringify(buildTransferChat(selected))).length;
  const refresh = () => {
    const sum = [...document.querySelectorAll(
      '.transferMediaCheck:checked')]
      .reduce((a, c) => a + Number(c.dataset.size), 0);
    const total = chatBytes + sum;
    const over = total > P.TRANSFER_LIMIT_BYTES;
    const el = $('#transferMediaTotal');
    if (el) {
      el.textContent = (over ? '⚠️ تجاوزت الحد! ' : '')
        + 'الدردشة ' + fmtSize(chatBytes) + ' + الوسائط '
        + fmtSize(sum) + ' = ' + fmtSize(total) + ' من 100MB'
        + (over ? ' — قلّل الاختيار قبل الحفظ' : '');
      el.style.color = over ? '#e57373' : '';
      el.style.fontWeight = 'bold';
    }
  };
  document.querySelectorAll('.transferMediaCheck').forEach(c =>
    c.onchange = refresh);
  const all = $('#transferMediaAll'), none = $('#transferMediaNone');
  if (all) all.onclick = () => {
    document.querySelectorAll('.transferMediaCheck')
      .forEach(c => c.checked = true); refresh(); };
  if (none) none.onclick = () => {
    document.querySelectorAll('.transferMediaCheck')
      .forEach(c => c.checked = false); refresh(); };
  refresh();
}
function transferCardHtml() {
  const code = P.normalizeTransferCode(S.transferCode || '');
  const head = '<div class="card"><div><b>🔐 حسابي في أي جهاز</b></div>';
  const openBtn = '<button class="btn small alt" id="transferOpen">📂 فتح حساب موجود</button>';
  const note = '<div class="note">فتح الحساب نفسه في جهازين معًا ممكن، '
    + 'وتصل الرسائل والمكالمات للجهازين غالبًا. الدردشة تُنسخ مشفرة '
    + 'وتُحدَّث تلقائيًا، والوسائط الجديدة لا تُضاف للنقل إلا إذا '
    + 'اخترتها بنفسك.</div></div>';
  const mediaBtn = '<button class="btn small alt" id="transferMedia">'
    + '🖼️ اختيار الوسائط للنقل</button> ';
  if (!code) {
    return head
      + '<div class="muted">احفظ حسابك ودردشتك (اسمك ورمز دعوتك وجهات '
      + 'اتصالك ومحادثاتك) مشفرة في السحابة، وافتحها بعدها في أي جهاز: '
      + 'جوال آخر، آيفون، أو متصفح — برمز نقل ورمز سري تختاره. '
      + 'الدردشة تُنقل دائمًا، والوسائط تختار منها ما تريد بحد 100MB.</div>'
      + '<div style="margin-top:8px"><button class="btn small" id="transferSave">'
      + '💾 حفظ حسابي للنقل</button> ' + mediaBtn + openBtn + '</div>' + note;
  }
  const when = S.transferTs
    ? ' (آخر حفظ: ' + new Date(S.transferTs).toLocaleString('ar') + ')' : '';
  return head
    + '<div class="muted">✅ حسابك ودردشتك محفوظة مشفرة' + when
    + '.<br>رمز النقل: <b dir="ltr">' + P.formatTransferCode(code) + '</b>'
    + '<br>⚠️ رمز النقل + رمزك السري معًا = حسابك كاملًا، فاحفظهما سرًا.</div>'
    + '<div style="margin-top:8px">'
    + '<button class="btn small" id="transferShow">📷 عرض الرمز والباركود</button> '
    + mediaBtn
    + '<button class="btn small alt" id="transferRegen">🔄 رمز نقل جديد</button> '
    + '<button class="btn small alt" id="transferDelete">🗑️ حذف النسخة</button> '
    + openBtn + '</div>'
    + '<label class="muted" style="display:block;margin-top:8px">'
    + '<input type="checkbox" id="transferAuto"'
    + (S.transferAuto ? ' checked' : '')
    + '> تحديث النسخة تلقائيًا من هذا المتصفح عند تغيّر جهاتي أو محادثاتي '
    + '(يبقي رمزك السري محفوظًا في هذا المتصفح فقط)</label>'
    + note;
}
function wireTransferCard() {
  const on = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  on('#transferSave', () => showTransferSaveDialog(false));
  on('#transferRegen', () => showTransferSaveDialog(true));
  on('#transferShow', showTransferCodeDialog);
  on('#transferOpen', () => showTransferRestoreDialog(''));
  on('#transferMedia', () => showTransferMediaDialog());
  on('#transferDelete', async () => {
    if (!confirm('حذف نسخة حسابك المشفرة من السحابة؟\nلن تستطيع فتحه '
        + 'في جهاز آخر حتى تحفظه من جديد. حسابك هنا لا يتأثر.')) return;
    try {
      if (await P.transferDeleteAll(S.transferCode)) {
        S.transferCode = ''; S.transferPin = ''; S.transferAuto = false;
        S.transferTs = 0; S.transferPayloadKey = '';
        S.transferPinFp = ''; S.transferMediaSelected = []; save();
        alert('حُذفت النسخة المشفرة من السحابة'); renderSettings();
      } else alert('تعذّر الحذف، تحقق من الإنترنت');
    } catch (_) { alert('تعذّر الحذف، تحقق من الإنترنت'); }
  });
  const auto = $('#transferAuto');
  if (auto) auto.onchange = () => {
    if (auto.checked && !S.transferPin) {
      auto.checked = false;
      alert('احفظ حسابك أولًا من «رمز نقل جديد» أو أعد الحفظ حتى يُفعَّل '
        + 'التحديث التلقائي في هذا المتصفح.');
      return;
    }
    S.transferAuto = auto.checked;
    if (!auto.checked) S.transferPin = '';
    save(); maybeTransferAuto();
  };
}
function showTransferSaveDialog(regenerate) {
  openGroupModal(regenerate ? 'رمز نقل جديد' : 'حفظ حسابي للنقل',
    '<p class="muted">اختر رمزًا سريًا (8 خانات على الأقل، حروف وأرقام '
    + 'إنجليزية دون مسافات). به يُشفَّر حسابك، وبدونه لا يستطيع أحد '
    + 'فتح النسخة — ولا نستطيع استرجاعه إن نسيته.</p>'
    + '<input id="transferPin1" type="password" placeholder="الرمز السري" '
    + 'autocomplete="new-password" style="width:100%;margin:6px 0">'
    + '<input id="transferPin2" type="password" placeholder="أعد كتابة الرمز السري" '
    + 'autocomplete="new-password" style="width:100%;margin:6px 0">'
    + '<label class="muted"><input type="checkbox" id="transferAutoOpt"> '
    + 'تحديث النسخة تلقائيًا من هذا المتصفح (يبقي الرمز السري محفوظًا '
    + 'في هذا المتصفح فقط)</label>',
    [{ label: 'حفظ مشفرًا', fn: async () => {
      const pin = $('#transferPin1').value;
      if (!P.validTransferPin(pin)) {
        alert('الرمز السري: 8 خانات على الأقل، حروف وأرقام إنجليزية دون مسافات');
        return;
      }
      if (pin !== $('#transferPin2').value) {
        alert('الرمزان غير متطابقين'); return;
      }
      const old = P.normalizeTransferCode(S.transferCode || '');
      const code = (!regenerate && old) ? old : P.generateTransferCode();
      const autoOpt = !!$('#transferAutoOpt')?.checked;
      $('#groupModalBody').innerHTML =
        transferProgressHtml('جارٍ حفظ حسابك ودردشتك مشفرة…');
      let result = null;
      try {
        result = await transferSaveFullLocal(code, pin,
          (done, total) => updateTransferProgress(done, total,
            'حفظ الدردشة والوسائط المختارة'));
      } catch (_) {}
      if (!result || !result.ok) {
        alert(result && result.error === 'over-limit'
          ? '⚠️ تجاوزت النسخة حد 100MB: قلّل الوسائط المختارة من '
            + '«اختيار الوسائط للنقل»'
          : 'تعذّر الحفظ، تحقق من الإنترنت وحاول مرة أخرى');
        closeGroupModal(); renderSettings(); return;
      }
      if (regenerate && old && old !== code)
        P.transferDeleteAll(old).catch(() => {});
      if (result.chat && result.chat.truncated)
        alert('ملاحظة: الدردشة طويلة جدًا، حُفظت أحدث الرسائل فقط');
      S.transferCode = code;
      S.transferAuto = autoOpt;
      S.transferPin = S.transferAuto ? pin : '';
      S.transferTs = Date.now();
      S.transferPayloadKey = transferPayloadKey();
      save(); closeGroupModal(); renderSettings();
      showTransferCodeDialog();
    } }]);
}
function showTransferCodeDialog() {
  const code = P.normalizeTransferCode(S.transferCode || '');
  if (!code) return;
  let svg = '';
  try {
    const qr = qrcode(0, 'M');
    qr.addData(P.transferQrContent(code)); qr.make();
    svg = qr.createSvgTag({ cellSize: 6, margin: 24, scalable: true,
      alt: 'باركود رمز نقل حساب اتصالنا' });
  } catch (_) {}
  openGroupModal('رمز نقل حسابي',
    '<div style="text-align:center">' + svg
    + '<div dir="ltr" style="font-size:22px;font-weight:bold">'
    + P.formatTransferCode(code) + '</div></div>'
    + '<p class="muted">في الجهاز الآخر: افتح «اتصالنا» ← الإعدادات ← '
    + '«فتح حساب موجود»، وامسح هذا الباركود أو اكتب الرمز، ثم أدخل '
    + 'رمزك السري. على آيفون امسحه بكاميرا الهاتف فيفتح نسخة الويب.'
    + '<br>⚠️ لا تشارك هذا الرمز مع أحد: مع رمزك السري يفتح حسابك كاملًا.</p>',
    [{ label: 'نسخ الرمز', fn: async () => {
      try { await navigator.clipboard.writeText(P.formatTransferCode(code));
        alert('تم نسخ رمز النقل'); } catch (_) {}
    } }]);
}
function showTransferRestoreDialog(prefilled) {
  openGroupModal('فتح حساب موجود',
    '<p class="muted">أدخل رمز النقل والرمز السري اللذين حفظت بهما '
    + 'حسابك في جهازك الآخر.</p>'
    + '<input id="transferCodeIn" placeholder="XXXX-XXXX-XXXX-XXXX" '
    + 'dir="ltr" style="width:100%;margin:6px 0;text-align:center" value="'
    + esc(prefilled ? P.formatTransferCode(prefilled) : '') + '">'
    + '<input id="transferPinIn" type="password" placeholder="الرمز السري" '
    + 'autocomplete="current-password" style="width:100%;margin:6px 0">',
    [{ label: 'فتح الحساب', fn: async () => {
      const code = P.normalizeTransferCode($('#transferCodeIn').value);
      const pin = $('#transferPinIn').value;
      if (!code) { alert('رمز النقل غير صحيح الشكل (16 خانة)'); return; }
      if (!P.validTransferPin(pin)) {
        alert('أدخل رمزك السري كما حفظته (8 خانات فأكثر)'); return;
      }
      $('#groupModalBody').innerHTML =
        transferProgressHtml('جارٍ فتح حسابك وتنزيل دردشتك…');
      let full = null;
      try {
        full = await P.transferFetchFull(code, pin,
          (done, total) => updateTransferProgress(done, total,
            'تنزيل الدردشة والوسائط المختارة'));
      } catch (_) {}
      if (!full || !full.payload) {
        alert('الرمز السري غير صحيح، أو لا توجد نسخة بهذا الرمز');
        closeGroupModal(); return;
      }
      confirmTransferRestore(full, code, pin);
    } },
    { label: '📷 مسح الباركود', cls: 'alt', fn: () => {
      closeGroupModal(); startScan();
    } }]);
}
function confirmTransferRestore(full, code, pin) {
  const payload = full.payload;
  const name = String(payload.name || '');
  const count = Array.isArray(payload.contacts) ? payload.contacts.length : 0;
  const same = P.normalizeCode(payload.code || '') === myCode();
  openGroupModal('فتح حساب «' + name + '»؟',
    '<p class="muted">وُجد حساب باسم «' + esc(name) + '» وفيه ' + count
    + ' من جهات الاتصال'
    + (payload.chat ? ' و' + (payload.chat.msgCount || 0)
        + ' رسالة دردشة و'
        + ((payload.chat.media || []).length) + ' من الوسائط المختارة.'
      : ' (نسخة قديمة بلا دردشة).')
    + (same ? '<br>هذا حسابك الحالي نفسه؛ ستُحدَّث جهاتك ودردشتك منه.'
      : '<br>سيصبح هذا الجهاز بحساب «' + esc(name)
        + '» بدل حسابك الحالي، وتُدمج الدردشة المنقولة مع محادثات '
        + 'هذا الجهاز.')
    + '<br>«دمج» يبقي جهات هذا الجهاز ويضيف جهات الحساب، و«استبدال» '
    + 'يجعل جهاتك جهاتِ الحساب فقط.</p>',
    [{ label: 'دمج الجهات', fn: () => applyTransferRestore(full, code, pin, true) },
     { label: 'استبدال الجهات', cls: 'alt',
       fn: () => applyTransferRestore(full, code, pin, false) }]);
}
async function applyTransferRestore(full, code, pin, merge) {
  const payload = full.payload;
  const newCode = P.normalizeCode(payload.code || '');
  const name = String(payload.name || '').trim();
  if (newCode.length !== 10 || !name) {
    alert('النسخة غير صالحة'); return;
  }
  const byCode = new Map();
  if (merge) for (const c of S.contacts) {
    const cc = P.normalizeCode(c.code);
    if (cc && cc !== newCode) byCode.set(cc, c);
  }
  for (const c of (Array.isArray(payload.contacts) ? payload.contacts : [])) {
    const cc = P.normalizeCode(c?.code || '');
    if (cc.length !== 10 || cc === newCode || byCode.has(cc)) continue;
    byCode.set(cc, { name: String(c.name || 'متصل جديد'), code: cc });
  }
  const blockedByCode = new Map();
  if (merge) for (const b of (S.blocked || []))
    blockedByCode.set(P.normalizeCode(b.code), b);
  for (const b of (Array.isArray(payload.blocked) ? payload.blocked : [])) {
    const bc = P.normalizeCode(b?.code || '');
    if (bc.length !== 10 || bc === newCode || blockedByCode.has(bc)) continue;
    blockedByCode.set(bc, { name: String(b.name || ''), code: bc,
      ts: Number(b.ts || b.time || 0) });
  }
  S.code = newCode;
  S.name = name;
  S.contacts = [...byCode.values()];
  S.blocked = P.normalizeBlockedList([...blockedByCode.values()], newCode);
  if (typeof payload.contactsOnly === 'boolean')
    S.contactsOnly = payload.contactsOnly;
    if ('locShare' in payload) S.locShare = !!payload.locShare;
    if (Array.isArray(payload.locRecipients))
      S.locRecipients = payload.locRecipients.map(c => P.normalizeCode(c));
    if (Array.isArray(payload.sosRecipients))
      S.sosRecipients = payload.sosRecipients.map(c => P.normalizeCode(c));
  // المجموعات: اتحاد بمعرّف المجموعة، نسخة الحساب تغلب
  if (Array.isArray(payload.groups)) {
    const byGid = new Map((S.groups || []).map(g => [g.groupId, g]));
    for (const g of payload.groups) {
      const clean = P.normalizeGroup({ ...g,
        removed: g.removed === true || g.left === true });
      if (clean) byGid.set(clean.groupId, clean);
    }
    S.groups = [...byGid.values()];
    for (const g of S.groups)
      if (!Array.isArray(S.groupChats[g.groupId]))
        S.groupChats[g.groupId] = [];
  }
  // الدردشة: دمج بمعرّف الرسالة، والوسائط المختارة إلى IndexedDB،
  // وغير المختارة عنصر «غير منقولة»
  if (full.chatBytes) {
    try {
      const chat = JSON.parse(new TextDecoder().decode(full.chatBytes));
      const mediaByMsg = new Map((full.media || [])
        .map(x => [x.meta.msgId, x]));
      for (const conv of chat.conversations || []) {
        const gid = conv.groupId || '';
        const list = gid ? groupChatOf(gid) : chatOf(conv.peer);
        const byId = new Map(list.map(m => [m.id, m]));
        for (const mo of conv.messages || []) {
          const got = mediaByMsg.get(mo.id);
          if (got) {
            const blob = new Blob([got.bytes],
              { type: got.meta.mime || 'application/octet-stream' });
            if (mo.kind === 'voice') await voicePut(mo.id, blob);
            else if (mo.mediaId) {
              await mediaPut(mo.mediaId, blob);
              delete mediaUrls[mo.mediaId];
            }
          }
          const existing = byId.get(mo.id);
          if (existing) {
            if (got && ['not_transferred','receiving']
                .includes(existing.status))
              existing.status = existing.kind === 'media'
                ? 'done' : 'done';
            continue;
          }
          const isMedia = ['photo','video','document'].includes(mo.kind);
          const m = { id: mo.id, mine: !!mo.mine, time: mo.time || 0,
            read: true };
          if (gid) { m.groupId = gid; m.from = mo.senderCode || '';
            m.fromName = mo.senderName || '';
            m.ackedBy = []; m.readBy = []; }
          else m.peer = P.normalizeCode(conv.peer);
          if (isMedia) {
            Object.assign(m, { kind: 'media', mediaKind: mo.kind,
              mediaId: mo.mediaId || '', mime: mo.mime || '',
              name: mo.fileName || '', size: mo.size || 0, chunks: 0,
              width: mo.width || 0, height: mo.height || 0,
              durationMs: mo.durationMs || 0, caption: mo.body || '',
              thumb: mo.thumb || '', received: 0,
              status: got ? 'done' : 'not_transferred' });
          } else if (mo.kind === 'voice') {
            Object.assign(m, { kind: 'voice',
              duration: mo.durationSec || 0,
              status: got ? 'done' : 'not_transferred' });
          } else if (mo.kind === 'contact') {
            Object.assign(m, { kind: 'contact',
              cardName: mo.cardName || '', cardCode: mo.cardCode || '' });
          } else if (mo.kind === 'system') {
            Object.assign(m, { kind: 'system', body: mo.body || '',
              event: mo.action || '', target: mo.targetCode || '',
              targetName: mo.targetName || '' });
          } else {
            Object.assign(m, { kind: 'text', body: mo.body || '',
              status: mo.mine
                ? (['read','delivered'].includes(mo.status)
                    ? mo.status : 'sent') : 'received' });
          }
          list.push(m); byId.set(m.id, m);
        }
        list.sort((a, b) => a.time - b.time);
      }
      if (payload.chat && Array.isArray(payload.chat.media))
        S.transferMediaSelected =
          payload.chat.media.map(x => x.msgId);
    } catch (_) { alert('فُتح الحساب، لكن تعذّر دمج الدردشة المنقولة'); }
  }
  S.transferCode = code;
  S.transferPinFp = await P.sha256Hex(
    'ittisalna-transfer-pinfp:' + code + ':' + pin);
  S.transferAuto = false; S.transferPin = '';
  S.transferTs = Date.now();
  S.transferPayloadKey = transferPayloadKey();
  save();
  closeGroupModal();
  $('#setup').hidden = true;
  // إعادة اتصال بهوية الحساب المفتوح واشتراك حضور جهاته
  if (mqtt) { try { mqtt.close(); } catch (_) {} connected = false; }
  setTimeout(connectMqtt, 300);
  for (const c of S.contacts) subscribePresence(c.code);
  ui.tab = 'contacts'; ui.chatPeer = null;
  render();
  alert('أهلًا بعودتك ' + name + ' 👋 فُتح حسابك في هذا الجهاز');
}
// ---------- v51 «موقع العائلة» (اختياري، مطفأ افتراضيًا) ----------
// لا يُرسل أي موقع إلا بعد تفعيل المستخدم واختياره المستلمين.
// المشاركة المستمرة في الويب تعمل والصفحة مفتوحة فقط (قيود المتصفح).
let locWatchId = null, locLastSentAt = 0, locLastSent = null;
const mapsUrl = (lat, lng) =>
  `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lng.toFixed(6)}#map=16/${lat.toFixed(6)}/${lng.toFixed(6)}`;
const locationText = loc =>
  '📍 موقعي الآن:\n' + mapsUrl(loc.coords.latitude, loc.coords.longitude);
function agoLabel(ts) {
  const d = Date.now() - ts;
  if (d < 60000) return 'الآن';
  if (d < 3600000) return 'قبل ' + Math.max(1, Math.floor(d / 60000)) + ' دقيقة';
  if (d < 86400000) return 'قبل ' + Math.floor(d / 3600000) + ' ساعة';
  return 'قبل ' + Math.floor(d / 86400000) + ' يوم';
}
function getLocationOnce() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('المتصفح لا يدعم تحديد الموقع')); return;
    }
    navigator.geolocation.getCurrentPosition(resolve, err => {
      reject(new Error(err && err.code === 1
        ? 'رفضت إذن الموقع، فلم يُرسل شيء'
        : 'تعذّر تحديد الموقع الآن، جرّب في مكان مفتوح'));
    }, { enableHighAccuracy:true, timeout:20000, maximumAge:120000 });
  });
}
function sendLocationTo(code, loc, sos = false) {
  sendInbox(code, { type: sos ? 'sos' : 'location',
    lat: loc.coords.latitude, lng: loc.coords.longitude,
    acc: loc.coords.accuracy || 0, locTs: loc.timestamp || Date.now() });
  if (sos) maybeClosedAppPush(code, 'call');
}
function refreshLocationSharing() {
  const want = S.locShare && (S.locRecipients || []).length
    && navigator.geolocation;
  if (want && locWatchId === null) {
    locWatchId = navigator.geolocation.watchPosition(loc => {
      const now = Date.now();
      if (now - locLastSentAt < 4 * 60000 && locLastSent) return;
      locLastSentAt = now; locLastSent = loc;
      for (const code of S.locRecipients) sendLocationTo(code, loc);
    }, () => {}, { enableHighAccuracy:false, maximumAge:60000 });
  } else if (!want && locWatchId !== null) {
    navigator.geolocation.clearWatch(locWatchId);
    locWatchId = null;
  }
}
function handleLocationMsg(msg, from, fromName) {
  if (!isContact(from) || isBlocked(from)) return;
  if (msg.type === 'location_stop') {
    delete S.locReceived[from]; save();
    if (ui.tab === 'settings') renderSettings();
    return;
  }
  const lat = Number(msg.lat), lng = Number(msg.lng);
  if (!isFinite(lat) || !isFinite(lng)
      || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
  S.locReceived[from] = { name: fromName, lat, lng,
    acc: Number(msg.acc) || 0,
    time: msg.locTs || msg.ts || Date.now(),
    sos: msg.type === 'sos' };
  save();
  if (msg.type === 'sos') {
    notify('🆘 طوارئ: ' + fromName,
      'أرسل تنبيه طوارئ مع موقعه — افتح الإعدادات ← موقع العائلة');
    alert('🆘 طوارئ من ' + fromName
      + '\nأرسل موقعه. افتح الإعدادات ← موقع العائلة لعرضه والاتصال به.');
  }
  if (ui.tab === 'settings') renderSettings();
}
async function sendMyLocationToChat() {
  try {
    const loc = await getLocationOnce();
    const text = locationText(loc);
    if (ui.chatGroup) {
      const g = groupById(ui.chatGroup);
      if (g && !g.removed) sendGroupText(g, text);
    } else if (ui.chatPeer && !isBlocked(ui.chatPeer)) {
      sendText(ui.chatPeer, text);
    }
  } catch (e) { alert(e.message); }
}
function sosRecipientsWeb() {
  if ((S.sosRecipients || []).length) return S.sosRecipients;
  if ((S.locRecipients || []).length) return S.locRecipients;
  return S.contacts.map(c => c.code);
}
async function sendSosWeb() {
  if (!confirm('🆘 إرسال تنبيه طوارئ مع موقعك إلى العائلة المختارين؟'))
    return;
  const to = sosRecipientsWeb();
  if (!to.length) { alert('لا توجد جهات لإرسال الطوارئ إليها'); return; }
  try {
    const loc = await getLocationOnce();
    for (const code of to) {
      sendLocationTo(code, loc, true);
      sendText(code, '🆘 طوارئ! أحتاج مساعدة. ' + locationText(loc));
    }
    alert('أُرسل تنبيه الطوارئ وموقعك إلى ' + to.length + ' من العائلة');
  } catch (e) {
    for (const code of to)
      sendText(code, '🆘 طوارئ! أحتاج مساعدة. (تعذّر تحديد موقعي)');
    alert('أُرسل تنبيه الطوارئ دون موقع: ' + e.message);
  }
}
function pickRecipientsWeb(share) {
  if (!S.contacts.length) { alert('أضف أفراد العائلة أولًا'); return; }
  const current = share ? S.locRecipients : S.sosRecipients;
  const lines = S.contacts.map((c, i) =>
    (i + 1) + ') ' + c.name
    + (current.includes(P.normalizeCode(c.code)) ? ' ✓' : '')).join('\n');
  const answer = prompt((share
    ? 'من يرى موقعك؟ اكتب أرقامهم مفصولة بفواصل:\n'
    : 'من يستلم تنبيه الطوارئ؟ اكتب أرقامهم مفصولة بفواصل (فارغ = الكل):\n')
    + lines, '');
  if (answer === null) return;
  const chosen = answer.split(/[,\s،]+/).map(x => parseInt(x, 10))
    .filter(i => i >= 1 && i <= S.contacts.length)
    .map(i => P.normalizeCode(S.contacts[i - 1].code));
  if (share) {
    if (!chosen.length) { alert('اختر شخصًا واحدًا على الأقل'); return; }
    S.locRecipients = [...new Set(chosen)];
    getLocationOnce().then(loc => {
      S.locShare = true; save(); refreshLocationSharing();
      for (const code of S.locRecipients) sendLocationTo(code, loc);
      alert('بدأت مشاركة موقعك والصفحة مفتوحة. '
        + 'إغلاق الصفحة يوقف التحديث.');
      renderSettings();
    }).catch(e => { S.locShare = false; save(); alert(e.message);
      renderSettings(); });
  } else {
    S.sosRecipients = [...new Set(chosen)]; save(); renderSettings();
  }
}
function locationCardHtml() {
  const received = Object.entries(S.locReceived || {})
    .sort((a, b) => (b[1].time || 0) - (a[1].time || 0));
  const rows = received.map(([code, r]) => {
    const stale = Date.now() - r.time > 30 * 60000;
    return `<div class="muted">${r.sos ? '🆘' : '📍'} <b>${esc(r.name || contactName(code))}</b>
      — آخر تحديث: ${agoLabel(r.time)}${stale ? ' (قديم)' : ''}
      <a href="${mapsUrl(r.lat, r.lng)}" target="_blank" rel="noopener">🗺️ الخريطة</a></div>`;
  }).join('');
  return `<div class="card">
    <div><b>📍 موقع العائلة</b></div>
    <div class="muted">شارك موقعك مع من تختارهم فقط ليطمئنوا عليك.
    مطفأ افتراضيًا، ولا يُرسل شيء إلا بتفعيلك، والموقع مشفر.
    في الويب تعمل المشاركة والصفحة مفتوحة فقط.</div>
    <div class="muted">${S.locShare
      ? '🟢 مشاركة موقعي مفعّلة مع ' + S.locRecipients.length
      : '⚪ مشاركة موقعي مطفأة'}</div>
    <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn small ${S.locShare ? 'danger' : ''}" id="locToggle">
        ${S.locShare ? 'إيقاف مشاركة موقعي فورًا' : '📍 مشاركة موقعي مع العائلة'}</button>
      <button class="btn small alt" id="locSosPick">🆘 مستلمو الطوارئ</button>
      <button class="btn small danger" id="locSos">🆘 طوارئ</button>
    </div>
    <div style="margin-top:8px"><b>من يشارك موقعه معي</b>
    ${rows || '<div class="muted">لا أحد يشارك موقعه معك بعد.</div>'}</div>
  </div>`;
}
function wireLocationCard() {
  const t = $('#locToggle'); if (!t) return;
  t.onclick = () => {
    if (S.locShare) {
      for (const code of S.locRecipients)
        sendInbox(code, { type:'location_stop' });
      S.locShare = false; save(); refreshLocationSharing();
      renderSettings();
    } else pickRecipientsWeb(true);
  };
  $('#locSosPick').onclick = () => pickRecipientsWeb(false);
  $('#locSos').onclick = sendSosWeb;
}

function renderSettings() {
  const el = $('#settingsList'); if (!el) return;
  // لا تُعد بناء الإعدادات أثناء الكتابة في «تواصل معنا» (تضيع الكتابة/التركيز)
  const ae = document.activeElement;
  if (ae && ['fbName','fbSubject','fbMessage'].includes(ae.id)
      && el.contains(ae)) return;
  el.innerHTML = `<div class="card">
      <div><b>👤 حسابي والمظهر</b></div>
      <div class="muted">اسمك: <b>${esc(S.name)}</b>
        <button class="btn small alt" id="editName">تعديل</button></div>
      <div style="margin-top:8px">
        <button class="btn small alt" id="themePick">المظهر: ${{light:'☀️ فاتح',dark:'🌙 داكن',system:'📱 حسب النظام'}[S.theme]}</button>
        <button class="btn small alt" id="presenceToggle">👁 إظهار حالتي: ${S.showPresence ? 'مفعّل' : 'مخفي'}</button>
      </div>
      <div class="note">إخفاء حالتك يخفي «متصل الآن/آخر ظهور» عن الجميع،
      ومن عنده رمز دعوتك يستطيع الاتصال بك ومراسلتك ما لم تفعّل «جهاتي فقط» أو تحظره.</div>
    </div>`
    + locationCardHtml()
    + transferCardHtml()
    + contactsOnlyCardHtml()
    + notificationsCardHtml()
    + familyCardHtml()
    + directoryCardHtml()
    + blockedListHtml()
    + updateCardHtml()
    + feedbackCardHtml()
    + `<div class="card"><div class="row">
        <b>🔊 أصوات الألعاب</b>${gameSoundBtnHtml()}</div>
        <div class="muted">أصوات تعبيرية عند الحركة والإجابة والفوز
        والخسارة وآخر 5 ثوانٍ من العدّاد.</div></div>`
    + `<div class="card note">
        <b>📞 عن «اتصالنا» — نسخة الويب ${WEB_VERSION}</b>
        <br>مكالمات صوتية وفيديو ودردشة وألعاب مجانية للعائلة والأصدقاء
        عبر الإنترنت، باستهلاك بيانات قليل جدًا وبلا رقم هاتف؛ رمز دعوتك هو هويتك.
        <br><b>تثبيت التطبيق على آيفون:</b> افتح هذه الصفحة في سفاري، اضغط زر المشاركة
        <b>⎙</b> ثم «إضافة إلى الشاشة الرئيسية». سيظهر «اتصالنا» كتطبيق على شاشتك.
        <br>ملاحظة: المكالمة ترنّ و«اتصالنا» مفتوح؛ وإن أُغلق أو قُفلت الشاشة
        فعّل <b>«🔔 تفعيل إشعارات الويب»</b> في بطاقة الإشعارات أعلاه
        ليصلك تنبيه باسم «اتصالنا» دون تطبيق إضافي (وntfy احتياطي إن
        لم تصل) فتفتح «اتصالنا» وترد،
        والرسائل تنتظرك وتصلك عند الفتح.
        <br><b>كمبيوتر وTV box:</b> افتح نفس الرابط في المتصفح؛ التنقّل
        بالأسهم (ريموت أو لوحة مفاتيح) وEnter للإرسال.
      </div>`;
  $('#editName').onclick = () => { const n = prompt('اسمك', S.name);
    if (n) { S.name = n.trim(); save(); render();
      publishAllFamilyMembers(); publishDirectoryMember(); } };
  $('#themePick').onclick = () => { S.theme = S.theme === 'system' ? 'light' : S.theme === 'light' ? 'dark' : 'system';
    save(); applyTheme(); refreshContactsSettings(); };
  $('#presenceToggle').onclick = async () => { S.showPresence = !S.showPresence; save();
    if (mqtt) { await publishPresence(); mqtt.close(); connected = false; setTimeout(connectMqtt, 300); }
    refreshContactsSettings(); };
  wireLocationCard();
  wireTransferCard();
  wireContactsOnlyCard();
  wireNotificationsCard();
  wireFamilyCard();
  wireDirectoryCard();
  wireUpdateCard();
  wireFeedbackCard();
}
function contactCardHtml(m) {
  const code = P.normalizeCode(m.cardCode);
  const own = code === myCode();
  const exists = S.contacts.some(c => c.code === code);
  const btn = own
    ? '<button class="btn small alt" disabled>بطاقتك</button>'
    : isBlocked(code)
      ? `<button class="btn small alt" disabled>${P.BLOCKED_BADGE}</button>`
      : exists
      ? '<button class="btn small alt" disabled>✓ في جهاتك</button>'
      : `<button class="btn small" data-addcard="${code}" data-name="${esc(m.cardName)}">➕ إضافة إلى جهاتي</button>`;
  return `<div class="contactcard"><div class="ccname">👤 ${esc(m.cardName)}</div>
    <div class="muted" dir="ltr">${P.formatCode(code)}</div>${btn}</div>`;
}
// ---------- إضافة صديق بالباركود/الرابط ----------
// صفحة توجيه ذكية: رابط دعوة (#add/#family) على أندرويد يعرض بطاقة
// عربية أولًا (فتح في التطبيق/تحميله/المتابعة في المتصفح)؛ آيفون
// وكمبيوتر يكملان تدفق الويب مباشرة. اختيار «المتابعة في المتصفح»
// يعيد التدفق الحالي كما هو (إعداد الاسم ثم طلب الإضافة/الانضمام).
let inviteLandingShownFor = '';
function maybeShowInviteLanding() {
  const invite = P.parseInviteHash(location.hash);
  if (!invite || P.inviteLandingKind(location.hash, navigator.userAgent) !== 'android-card')
    return false;
  const key = invite.kind + ':' + invite.code;
  if (inviteLandingShownFor === key && !$('#inviteLanding').hidden) return true;
  inviteLandingShownFor = key;
  $('#inviteLandingText').textContent = invite.kind === 'family'
    ? 'دعوة للانضمام إلى مجموعة «' + invite.name + '» في اتصالنا.'
    : 'دعوة لإضافة «' + (invite.name || 'صديق جديد') + '» إلى جهاتك في اتصالنا.';
  const open = $('#inviteOpenApp');
  open.textContent = P.INVITE_LANDING_TEXT.openApp;
  open.href = P.buildAndroidIntentUrl(invite);
  open.onclick = () => { // بديل الرابط العميق إن لم يتعامل المتصفح مع intent
    setTimeout(() => { if (!document.hidden) location.href = P.buildAppDeepLink(invite); }, 600);
  };
  const dl = $('#inviteDownload');
  dl.textContent = P.INVITE_LANDING_TEXT.download;
  dl.href = P.ANDROID_APK_URL;
  const web = $('#inviteWeb');
  web.textContent = P.INVITE_LANDING_TEXT.web;
  web.onclick = () => {
    $('#inviteLanding').hidden = true;
    processPendingAdd(); processPendingFamily();
  };
  $('#inviteLanding').hidden = false;
  return true;
}
const inviteLandingVisible = () => !$('#inviteLanding').hidden;
let pendingAdd = P.parseAddLink(location.hash);
function clearAddHash() {
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
}
function promptAddFriend(add) {
  if (!add) return;
  const name = add.name || 'صديق جديد';
  if (add.code === myCode()) { alert('هذا باركودك أنت'); return; }
  if (isBlocked(add.code)) { alert(`🚫 «${name}» محظور عندك — ألغِ الحظر من الجهات أولًا إن أردت إضافته`); return; }
  if (S.contacts.some(c => c.code === add.code)) {
    upsertContact(add.name, add.code); render();
    alert(`«${name}» موجود في جهاتك أصلًا`); return;
  }
  if (confirm(`إضافة «${name}» إلى جهاتك؟`)) {
    upsertContact(name, add.code); sendAddRequest(add.code);
    ui.tab = 'contacts'; ui.chatPeer = null; render();
  }
}
function processPendingAdd() {
  if (inviteLandingVisible()) return; // بطاقة التوجيه أولًا على أندرويد
  if (!pendingAdd || !S.name) return; // ننتظر إتمام الإعداد/الاسم أولًا
  const add = pendingAdd; pendingAdd = null; clearAddHash();
  setTimeout(() => promptAddFriend(add), 300);
}
window.addEventListener('hashchange', () => {
  const add = P.parseAddLink(location.hash);
  if (add) pendingAdd = add;
  const fam = P.parseFamilyLink(location.hash);
  if (fam) pendingFamily = fam;
  if ((add || fam) && maybeShowInviteLanding()) return;
  if (add) processPendingAdd();
  if (fam) processPendingFamily();
});
// رابط دعوة مجموعة #family=<CODE>&name=<groupName>: يُطلب الانضمام عند
// الفتح (بعد إتمام الإعداد/الاسم إن كان أول فتح).
let pendingFamily = P.parseFamilyLink(location.hash);
function promptJoinFamily(fam) {
  if (!fam) return;
  if (familyGroup(fam.code)) {
    ui.tab = 'contacts'; ui.chatPeer = null; render();
    alert('أنت منضم لمجموعة «' + familyGroup(fam.code).name + '» أصلًا');
    return;
  }
  if (confirm('الانضمام إلى مجموعة «' + fam.name + '» في اتصالنا؟\n'
      + 'سيظهر اسمك ورمز دعوتك لأعضاء المجموعة كاقتراح إضافة، '
      + 'وستصلك اقتراحات أعضائها وتنبيه عند انضمام شخص جديد.\n🔒 '
      + P.FAMILY_PRIVACY_TEXT))
    joinFamilyGroup(fam.name, fam.code);
}
function processPendingFamily() {
  if (inviteLandingVisible()) return; // بطاقة التوجيه أولًا على أندرويد
  if (!pendingFamily || !S.name) return;
  const fam = pendingFamily; pendingFamily = null; clearAddHash();
  setTimeout(() => promptJoinFamily(fam), 300);
}

// مسح بالكاميرا داخل التطبيق: BarcodeDetector مسار سريع إن توفر،
// وإلا jsQR المحلي على إطارات الكاميرا (سفاري/آيفون غالبًا بلا
// BarcodeDetector) — فلا حاجة لكاميرا الجوال الخارجية بعد الآن.
let scanStream = null, scanTimer = null, scanRaf = null, scanSeq = 0;
function stopScan() {
  scanSeq++;
  clearTimeout(scanTimer); scanTimer = null;
  if (scanRaf) cancelAnimationFrame(scanRaf); scanRaf = null;
  scanStream?.getTracks().forEach(t => t.stop()); scanStream = null;
  const v = $('#scanVideo'); if (v) v.srcObject = null;
  $('#scanner').hidden = true;
}
function scanCameraError(e) {
  const name = e?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return 'رُفض إذن الكاميرا. اسمح بالكاميرا لـ«اتصالنا» من إعدادات آيفون ← سفاري ← الكاميرا (أو إعدادات التطبيق)، ثم حاول مرة أخرى.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return 'لا توجد كاميرا متاحة على هذا الجهاز للمسح.';
  if (name === 'NotReadableError' || name === 'AbortError')
    return 'الكاميرا مشغولة بتطبيق آخر. أغلقه ثم حاول مرة أخرى.';
  return 'تعذّر فتح الكاميرا. تأكد من إذن الكاميرا ثم حاول مرة أخرى.';
}
async function startScan() {
  if (!navigator.mediaDevices?.getUserMedia) {
    alert('الكاميرا غير متاحة في هذا المتصفح.\nاستخدم كاميرا جوالك نفسها وامسح باركود صديقك، وسيفتح رابط الإضافة هنا مباشرة.');
    return;
  }
  stopScan(); // إنهاء أي مسح سابق قبل البدء من جديد
  const seq = ++scanSeq;
  let detector = null; // المسار السريع إن دعمه المتصفح فعلًا
  if ('BarcodeDetector' in window) {
    try { detector = new BarcodeDetector({ formats:['qr_code'] }); }
    catch (_) { detector = null; } // غير مدعوم فعليًا: نكمل بـjsQR
  }
  $('#scanner').hidden = false;
  $('#scanNote').textContent = 'وجّه الكاميرا إلى باركود «اتصالنا» عند صديقك.';
  try {
    scanStream = await navigator.mediaDevices.getUserMedia(
      { video:{ facingMode:'environment', width:{ ideal:1280 }, height:{ ideal:720 } },
        audio:false });
  } catch (e) {
    if (seq === scanSeq) $('#scanNote').textContent = scanCameraError(e);
    return;
  }
  if (seq !== scanSeq) { // أُغلق المسح أثناء انتظار الإذن
    scanStream.getTracks().forEach(t => t.stop()); scanStream = null; return;
  }
  const video = $('#scanVideo'); video.srcObject = scanStream;
  try { await video.play(); } catch (_) {}
  let notedForeign = false;
  const onDecoded = raw => { // يعيد true إن انتهى المسح
    const transfer = P.parseTransferQr(raw || '');
    if (transfer) { stopScan(); showTransferRestoreDialog(transfer); return true; }
    const fam = P.parseFamilyLink(raw || '');
    if (fam) { stopScan(); promptJoinFamily(fam); return true; }
    const add = P.parseScannedQr(raw || '');
    if (add) { stopScan(); promptAddFriend(add); return true; }
    if (raw && !notedForeign) {
      notedForeign = true;
      $('#scanNote').textContent = 'هذا ليس باركود «اتصالنا». جرّب باركود صديقك من قسم الجهات عنده.';
    }
    return false;
  };
  if (detector) {
    const tick = async () => {
      if (seq !== scanSeq || !scanStream) return;
      if (video.readyState < 2) { scanTimer = setTimeout(tick, 250); return; }
      try {
        for (const c of await detector.detect(video))
          if (onDecoded(c.rawValue)) return;
      } catch (_) { detector = null; } // فشل المسار السريع: أكمل بـjsQR
      if (seq !== scanSeq || !scanStream) return;
      if (detector) { scanTimer = setTimeout(tick, 250); return; }
      jsQrLoop();
    };
    tick();
    return;
  }
  jsQrLoop();
  function jsQrLoop() {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently:true });
    let last = 0;
    const frame = now => {
      if (seq !== scanSeq || !scanStream) return;
      scanRaf = requestAnimationFrame(frame);
      if (now - last < 120) return; // خنق الإطارات توفيرًا للبطارية
      if (video.readyState < 2 || !video.videoWidth) return;
      last = now;
      // تصغير الإطار إلى 640px كحد أقصى: يكفي لفك QR وأسرع بكثير
      const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const found = jsQR(img.data, img.width, img.height);
        if (found) onDecoded(found.data);
      } catch (_) {}
    };
    scanRaf = requestAnimationFrame(frame);
  }
}
$('#scanClose').onclick = stopScan;

// منتقي مستقبِل بطاقة جهة: يرسل البطاقة في دردشة الشخص المختار ويفتحها
let pendingCard = null;
function pickRecipient(cardName, cardCode) {
  if (isBlocked(cardCode)) { alert('🚫 هذا الشخص محظور — ألغِ الحظر أولًا'); return; }
  const recipients = S.contacts.filter(c => c.code !== P.normalizeCode(cardCode) && !isBlocked(c.code));
  if (!recipients.length) { alert('لا توجد جهة أخرى لإرسال البطاقة إليها بعد. أضف جهات أولًا.'); return; }
  pendingCard = { cardName, cardCode:P.normalizeCode(cardCode) };
  $('#pickerTitle').textContent = `إرسال بطاقة «${cardName}» إلى:`;
  $('#pickerList').innerHTML = recipients.map(c =>
    `<button class="btn alt pickrow" data-pick="${c.code}">👤 ${esc(c.name)}</button>`).join('');
  $('#picker').hidden = false;
  $('#pickerList button')?.focus();
}
function closePicker() { pendingCard = null; $('#picker').hidden = true; }
const fmtSize = n => n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB'
  : Math.max(1, Math.round(n / 1000)) + ' KB';
function mediaHtml(m) {
  const url = mediaUrls[m.mediaId] || '';
  const thumb = m.thumb ? 'data:image/jpeg;base64,' + m.thumb : '';
  if (m.status === 'done' || (m.mine && m.status !== 'cancelled')) ensureMediaUrl(m);
  let inner = '';
  if (m.mediaKind === 'photo') {
    const src = url || thumb;
    inner = src ? `<img class="mediaimg" src="${src}" data-media-open="${m.id}" alt="صورة">`
      : '📷 صورة';
  } else if (m.mediaKind === 'video') {
    inner = url
      ? `<video class="mediavid" src="${url}" controls playsinline preload="metadata"${thumb ? ` poster="${thumb}"` : ''}></video>`
      : (thumb ? `<img class="mediaimg" src="${thumb}" alt="مقطع فيديو">` : '🎥 مقطع فيديو');
  } else {
    inner = `<button class="btn small alt docbtn" data-media-download="${m.id}">📄 ${esc(m.name || 'مستند')}</button>`;
  }
  const info = [];
  if (m.size) info.push(fmtSize(m.size));
  if (m.mediaKind === 'video' && m.durationMs)
    info.push(Math.round(m.durationMs / 1000) + ' ث');
  if (!m.mine && m.status === 'receiving')
    info.push('جارٍ الاستلام ' + Math.round((m.received || 0) / Math.max(1, m.chunks) * 100) + '%');
  if (m.mine && m.progress != null && m.status === 'pending')
    info.push('جارٍ الإرسال ' + m.progress + '%');
  if (m.status === 'not_transferred')
    info.push('📦 غير منقولة (لم تُختر للنقل)');
  return inner
    + (m.caption ? `<div>${linkify(m.caption)}</div>` : '')
    + (info.length ? `<div class="muted">${info.join(' • ')}</div>` : '')
    + (m.status === 'done' || m.mine
      ? `<button class="btn small alt" data-media-download="${m.id}">⬇ حفظ</button>` : '')
    + (m.mine && m.status === 'pending'
      ? `<button class="btn small danger" data-media-cancel="${m.id}">إلغاء الإرسال</button>` : '');
}
function renderChat() {
  const view = $('#chatView');
  if (!ui.chatPeer && !ui.chatGroup) { view.hidden = true; $('#tabs').hidden = false; return; }
  view.hidden = false; $('#tabs').hidden = true;
  const group = ui.chatGroup ? groupById(ui.chatGroup) : null;
  if (ui.chatGroup && !group) { ui.chatGroup = null; view.hidden = true; $('#tabs').hidden = false; return; }
  const blocked = !group && isBlocked(ui.chatPeer);
  const readOnly = group ? group.removed : blocked;
  $('#chatTitle').textContent = group
    ? '👥 ' + group.name
    : contactName(ui.chatPeer) + (blocked ? ' ' + P.BLOCKED_BADGE : '');
  $('#chatPresence').textContent = group
    ? group.members.length + ' عضو: ' + group.members.map(m => m.name).join('، ')
      + (group.removed ? ' — أُزلت من المجموعة' : '')
    : blocked ? P.BLOCKED_BADGE : presenceLabel(ui.chatPeer);
  const callBtn = $('#chatCallBtn');
  callBtn.textContent = group ? '📞 جماعية' : '📞 اتصال';
  callBtn.disabled = readOnly;
  const bb = $('#chatBlockBtn');
  if (bb) { bb.hidden = !!group;
    bb.textContent = blocked ? 'إلغاء الحظر' : '🚫 حظر'; }
  const gb = $('#chatGroupBtn');
  if (gb) gb.hidden = !group;
  const gmb = $('#chatGameBtn');
  if (gmb) gmb.disabled = readOnly;
  const banner = $('#blockedBanner');
  if (banner) banner.hidden = !blocked;
  for (const id of ['nudgeBtn','attachBtn','recBtn','chatInput','sendBtn']) {
    const el = $('#' + id); if (el) el.disabled = readOnly;
  }
  if (readOnly) $('#attachMenu').hidden = true;
  const list = group ? groupChatOf(group.groupId) : chatOf(ui.chatPeer);
  $('#messages').innerHTML = list
    .filter(m => !(group && !m.mine && m.kind !== 'system' && isBlocked(m.from)))
    .map(m => `<div class="bubble ${m.kind === 'system' ? 'system' : m.mine ? 'mine' : 'theirs'}">
    ${group && !m.mine && m.kind !== 'system'
      ? `<div class="sender">${esc(m.fromName || groupMemberName(group, m.from))}</div>` : ''}
    ${m.kind === 'contact' ? contactCardHtml(m)
      : m.kind === 'media' ? mediaHtml(m)
      : m.kind === 'voice'
      ? (m.status === 'not_transferred'
          ? '🎤 رسالة صوتية 📦 غير منقولة (لم تُختر للنقل)'
        : m.status === 'receiving' ? '🎤 جارٍ استلام رسالة صوتية…'
        : `<button class="btn small alt" data-play="${m.id}">▶ تشغيل</button> 🎤 ${m.duration || ''} ث${m.mine && m.progress != null && m.status==='pending' ? ' • جارٍ الإرسال ' + m.progress + '%' : ''}`)
      : linkify(m.body || '')}
    <div class="meta">${fmtTime(m.time)} ${m.mine ? esc(group ? P.groupStatusLabel(m) : P.chatStatusLabel(m)) : ''}</div>
    ${m.mine && m.status === 'failed'
      ? `<button class="btn small alt" data-retry="${m.id}">↻ إعادة الإرسال</button>` : ''}</div>`).join('');
  $('#messages').scrollTop = $('#messages').scrollHeight;
}
function renderCall() {
  const bar = $('#callBar');
  if (gcall.state === 'ringing') {
    bar.hidden = false;
    bar.innerHTML = `<span>👥 مكالمة جماعية واردة — ${esc(gcall.pendingOffer?.fromName || '')} في مجموعة «${esc(gcall.groupName)}»${gcall.video ? ' 📹' : ''}</span>`
      + '<button class="btn green" id="gAcceptBtn">✅ انضم صوتًا</button>'
      + (gcall.video ? '<button class="btn green" id="gAcceptVideoBtn">📹 انضم بالفيديو</button>' : '')
      + '<button class="btn danger" id="gDeclineBtn">🚫 رفض</button>';
    $('#gAcceptBtn').onclick = () => acceptGroupCall(false);
    const gv = $('#gAcceptVideoBtn');
    if (gv) gv.onclick = () => acceptGroupCall(true);
    $('#gDeclineBtn').onclick = declineGroupCall;
    return;
  }
  if (call.state === 'idle' && gcall.state === 'idle') {
    const banners = knownGroupCallsHtml();
    if (banners) {
      bar.hidden = false;
      bar.innerHTML = `<div style="flex-basis:100%">${banners}</div>`
        + (ui.callMessage ? `<span>${esc(ui.callMessage)}</span>` : '');
      wireGroupBannerButtons(bar);
      return;
    }
  }
  if (call.state === 'idle') {
    bar.hidden = !ui.callMessage; bar.innerHTML = ui.callMessage ? `<span>${esc(ui.callMessage)}</span>` : '';
    return;
  }
  bar.hidden = false;
  bar.innerHTML = `<span>${esc(ui.callLabel)}</span>` +
    (call.outgoing && (call.state === 'calling' || call.state === 'connecting')
      ? `<div class="muted" id="callPresence" style="flex-basis:100%">${esc(presenceLabel(call.peer) || 'حالة الطرف الآخر غير معروفة')}</div>` : '') +
    (call.state === 'ringing'
      ? '<button class="btn green" id="acceptBtn">✅ رد</button><button class="btn danger" id="rejectBtn">🚫 رفض</button>'
      : '<button class="btn danger" id="hangBtn">📵 إنهاء</button>') +
    (call.state === 'inCall' ? '<button class="btn alt" id="muteBtn">🔇 كتم</button>' : '') +
    (call.state === 'inCall'
      ? (call.videoStream
          ? '<button class="btn alt" id="videoBtn">📹 إيقاف الكاميرا</button>' +
            '<button class="btn alt" id="switchCamBtn">🔄 تبديل الكاميرا</button>'
          : '<button class="btn alt" id="videoBtn">📹 تشغيل الفيديو</button>')
      : '') +
    (call.videoPrompt && !call.videoStream && call.state === 'inCall'
      ? '<div class="videoprompt"><span>📹 الطرف الآخر فعّل الفيديو</span>' +
        '<button class="btn green" id="camOnBtn">تشغيل كاميرتي</button>' +
        '<button class="btn alt" id="watchOnlyBtn">مشاهدة فقط</button></div>' : '') +
    ((call.videoStream || call.remoteVideo || ui.videoMessage)
      ? `<div class="videonote">${esc(ui.videoMessage || P.VIDEO_DATA_TEXT)}</div>` : '') +
    (ui.audioBlocked ? '<button class="btn green" id="audioBtn">🔊 اضغط لتشغيل الصوت</button>' : '') +
    (waiting ? `<div class="waiting"><span>📞 مكالمة واردة من ${esc(waiting.peerName)} (انتظار)</span>` +
      '<button class="btn danger" id="waitRejectBtn">رفض</button>' +
      '<button class="btn green" id="waitAnswerBtn">إنهاء الحالية والرد</button></div>' : '');
  const a = $('#acceptBtn'), r = $('#rejectBtn'), h = $('#hangBtn'), mu = $('#muteBtn');
  if (a) a.onclick = acceptCall; if (r) r.onclick = rejectCall; if (h) h.onclick = hangupCall;
  const wr = $('#waitRejectBtn'), wa = $('#waitAnswerBtn');
  if (wr) wr.onclick = rejectWaiting; if (wa) wa.onclick = answerWaiting;
  const ab = $('#audioBtn');
  if (ab) ab.onclick = () => { unlockAudio();
    $('#remoteAudio').play().then(() => { ui.audioBlocked = false; renderCall(); }).catch(()=>{}); };
  if (mu) mu.onclick = () => { const t = call.stream?.getAudioTracks()[0];
    if (t) { t.enabled = !t.enabled; mu.textContent = t.enabled ? '🔇 كتم' : '🔊 إلغاء الكتم'; } };
  const vb = $('#videoBtn'), sc = $('#switchCamBtn');
  if (vb) vb.onclick = () => call.videoStream ? disableVideo() : enableVideo();
  if (sc) sc.onclick = switchCamera;
  const co = $('#camOnBtn'), wo = $('#watchOnlyBtn');
  if (co) co.onclick = enableVideo;
  if (wo) wo.onclick = () => { call.videoPrompt = false; renderCall(); };
  updateVideoStage();
}
function render() {
  renderStatus(); renderTabs(); renderCalls(); renderChatList(); renderContacts();
  renderSettings();
  renderGames(); renderChat(); renderCall(); renderGroupStage();
  renderGameView(); renderGameBanner();
  document.querySelectorAll('section[data-view]').forEach(s =>
    s.hidden = (ui.chatPeer || ui.chatGroup || ui.gameId) ? true : s.dataset.view !== ui.tab);
}


function wireGroupBannerButtons(root) {
  root.querySelectorAll('[data-group-join]').forEach(b =>
    b.onclick = () => joinKnownGroupCall(b.dataset.groupJoin, false));
  root.querySelectorAll('[data-group-join-video]').forEach(b =>
    b.onclick = () => joinKnownGroupCall(b.dataset.groupJoinVideo, true));
  root.querySelectorAll('[data-group-join-dismiss]').forEach(b =>
    b.onclick = () => { delete knownGroupCalls[b.dataset.groupJoinDismiss];
      renderCall(); renderChatList(); });
}
// ---------- واجهة المجموعات ----------
function openGroupModal(title, bodyHtml, buttons) {
  $('#groupModalTitle').textContent = title;
  $('#groupModalBody').innerHTML = bodyHtml;
  const box = $('#groupModalBtns');
  box.innerHTML = buttons.map((b, i) =>
    `<button class="btn ${b.cls || ''}" data-gmodal="${i}">${esc(b.label)}</button>`).join('')
    + '<button class="btn danger" data-gmodal="close">إلغاء</button>';
  box.querySelectorAll('[data-gmodal]').forEach(btn => {
    btn.onclick = () => {
      if (btn.dataset.gmodal === 'close') { closeGroupModal(); return; }
      buttons[Number(btn.dataset.gmodal)].fn();
    };
  });
  $('#groupModal').hidden = false;
  $('#groupModalBody input')?.focus();
}
function closeGroupModal() { $('#groupModal').hidden = true; }
const checkedValues = selector =>
  [...document.querySelectorAll(selector + ':checked')].map(el => el.value);
function contactCheckRows(contacts, checkedCodes, name) {
  if (!contacts.length)
    return '<p class="muted">لا جهات متاحة. أضف جهات أولًا (المحظورون لا يظهرون).</p>';
  return contacts.map(c => `<label class="checkrow">
    <input type="checkbox" name="${name}" value="${c.code}"
      ${checkedCodes.includes(c.code) ? 'checked' : ''}>
    <span>👤 ${esc(c.name)}</span></label>`).join('');
}
function openCreateGroup() {
  const contacts = S.contacts.filter(c => !isBlocked(c.code));
  openGroupModal('👥 إنشاء مجموعة',
    `<input type="text" id="newGroupName" placeholder="اسم المجموعة" maxlength="60">
     <div class="note">اختر الأعضاء من جهاتك (حتى ${P.GROUP_MAX_MEMBERS - 1} عضوًا معك ${P.GROUP_MAX_MEMBERS}). ${esc(P.GROUP_LIMITS_TEXT)}</div>
     ${contactCheckRows(contacts, [], 'newGroupMember')}`,
    [{ label:'إنشاء المجموعة', fn:() => {
      const name = $('#newGroupName').value.trim();
      const codes = checkedValues('input[name=newGroupMember]');
      if (!name) { alert('اكتب اسم المجموعة'); return; }
      if (!codes.length) { alert('اختر عضوًا واحدًا على الأقل'); return; }
      if (codes.length > P.GROUP_MAX_MEMBERS - 1) {
        alert('الحد الأقصى ' + P.GROUP_MAX_MEMBERS + ' عضوًا معك'); return; }
      const group = createChatGroup(name, codes);
      closeGroupModal();
      if (group) { ui.tab = 'chat'; openGroup(group.groupId); }
    } }]);
}
function openAddGroupMembers(group) {
  const contacts = S.contacts.filter(c => !isBlocked(c.code)
    && !P.groupMember(group, c.code));
  openGroupModal('➕ إضافة أعضاء إلى «' + group.name + '»',
    `<div class="note">الأعضاء الآن ${group.members.length} من ${P.GROUP_MAX_MEMBERS}.</div>`
    + contactCheckRows(contacts, [], 'addGroupMember'),
    [{ label:'إضافة المختارين', fn:() => {
      const codes = checkedValues('input[name=addGroupMember]');
      if (!codes.length) { alert('اختر عضوًا واحدًا على الأقل'); return; }
      if (group.members.length + codes.length > P.GROUP_MAX_MEMBERS) {
        alert('الحد الأقصى ' + P.GROUP_MAX_MEMBERS + ' عضوًا'); return; }
      closeGroupModal(); addGroupMembers(group, codes);
    } }]);
}
function openGroupCallSelect(group) {
  const members = group.members.filter(m => m.code !== myCode()
    && !isBlocked(m.code));
  const preselected = members.slice(0, P.GROUP_CALL_MAX_OTHERS)
    .map(m => m.code);
  openGroupModal('📞 مكالمة جماعية — «' + group.name + '»',
    `<div class="note">اختر حتى ${P.GROUP_CALL_MAX_OTHERS} آخرين (المكالمة حتى ${P.GROUP_CALL_MAX} مشاركين معك)${members.length > P.GROUP_CALL_MAX_OTHERS ? ' — المجموعة أكبر من حد المكالمة' : ''}. المحظورون لا يُدعون.<br>${esc(P.GROUP_CALL_LIMITS_TEXT)}</div>`
    + members.map(m => `<label class="checkrow">
        <input type="checkbox" name="gcallMember" value="${m.code}"
          ${preselected.includes(m.code) ? 'checked' : ''}>
        <span>👤 ${esc(m.name)}</span></label>`).join('')
    + `<label class="checkrow"><input type="checkbox" id="gcallVideo">
        <span>📹 بدء بالفيديو (320x240، حتى ~250kbps لكل مشارك)</span></label>`,
    [{ label:'بدء المكالمة', fn:() => {
      const codes = checkedValues('input[name=gcallMember]');
      if (!codes.length) { alert('اختر مشاركًا واحدًا على الأقل'); return; }
      if (codes.length > P.GROUP_CALL_MAX_OTHERS) {
        alert('الحد الأقصى ' + P.GROUP_CALL_MAX_OTHERS
          + ' آخرين (6 مشاركين معك)'); return; }
      const withVideo = $('#gcallVideo').checked;
      closeGroupModal(); startGroupCall(group, codes, withVideo);
    } }]);
}
function openGroupMembers(group) {
  const mine = group.createdBy === myCode();
  const rows = group.members.map(m => `<div class="row" style="margin-top:8px">
      <b>${esc(m.name)}${m.code === myCode() ? ' (أنا)' : ''}${blockedBadge(m.code)}</b>
      ${m.code === group.createdBy ? '<span class="muted">المنشئ</span>' : ''}
      ${mine && m.code !== myCode()
        ? `<button class="btn small danger" data-group-remove="${m.code}">إزالة</button>` : ''}
    </div>`).join('');
  const buttons = [];
  if (mine && !group.removed) {
    buttons.push({ label:'✏️ إعادة تسمية', cls:'alt', fn:() => {
      const name = prompt('اسم المجموعة الجديد', group.name);
      if (name && name.trim()) { closeGroupModal(); renameChatGroup(group, name); }
    } });
    buttons.push({ label:'➕ إضافة أعضاء', cls:'alt',
      fn:() => openAddGroupMembers(group) });
  }
  if (!group.removed) buttons.push({ label:'👋 مغادرة المجموعة', cls:'danger',
    fn:() => { if (confirm('مغادرة مجموعة «' + group.name
        + '»؟ سيُعلم الأعضاء وستُحذف المحادثة عندك.')) {
      closeGroupModal(); leaveChatGroup(group); } } });
  buttons.push({ label:'🗑 حذف محلي', cls:'danger', fn:() => {
    if (confirm('حذف مجموعة «' + group.name
        + '» من جهازك فقط؟ لن يُعلم الأعضاء، وستتوقف رسائلها عندك.')) {
      closeGroupModal(); deleteChatGroupLocal(group); } } });
  openGroupModal('👥 أعضاء «' + group.name + '» (' + group.members.length + ')',
    (group.removed
      ? '<div class="note red">أُزلت من هذه المجموعة؛ المحادثة للقراءة فقط.</div>' : '')
    + rows
    + `<div class="note" style="margin-top:10px">${esc(P.GROUP_LIMITS_TEXT)}<br>${esc(P.GROUP_CALL_LIMITS_TEXT)}</div>`,
    buttons);
  document.querySelectorAll('[data-group-remove]').forEach(btn => {
    btn.onclick = () => {
      const name = groupMemberName(group, btn.dataset.groupRemove);
      if (confirm('إزالة «' + name + '» من المجموعة؟ سيُعلم هو والأعضاء.')) {
        closeGroupModal(); removeGroupMember(group, btn.dataset.groupRemove);
      }
    };
  });
}
function groupInvitesHtml() {
  if (!S.groupInvites.length) return '';
  return `<div class="card warn"><div><b>👥 دعوات مجموعات معلّقة (${S.groupInvites.length})</b></div>`
    + S.groupInvites.map(inv => `<div style="margin-top:8px">
      <b>👥 ${esc(inv.groupName)}</b>
      <div class="muted">دعاك ${esc(inv.fromName || 'شخص')} — الأعضاء: ${inv.members.map(m => esc(m.name)).join('، ')}. لن تنضم إلا بقبولك.</div>
      <button class="btn small" data-group-invite-accept="${inv.groupId}">قبول والانضمام</button>
      <button class="btn small alt" data-group-invite-decline="${inv.groupId}">تجاهل</button>
      <button class="btn small danger" data-block="${inv.from}" data-name="${esc(inv.fromName)}">🚫 حظر</button></div>`).join('')
    + '</div>';
}
function knownGroupCallsHtml() {
  const now = Date.now();
  for (const k of Object.values(knownGroupCalls))
    if (now - k.ts > P.GROUP_LATE_JOIN_TTL_MS) delete knownGroupCalls[k.groupId];
  return Object.values(knownGroupCalls)
    .map(k => `<div class="card warn"><div class="row">
      <b>👥 مكالمة جارية في «${esc(k.groupName)}» — انضم</b></div>
      <div class="muted">المشاركون: ${k.participants.map(m => esc(m.name)).join('، ')}</div>
      <button class="btn small green" data-group-join="${k.groupId}">انضم صوتًا</button>
      ${k.video ? `<button class="btn small" data-group-join-video="${k.groupId}">انضم بالفيديو 📹</button>` : ''}
      <button class="btn small alt" data-group-join-dismiss="${k.groupId}">تجاهل</button>
    </div>`).join('');
}
function groupListHtml() {
  const groups = [...S.groups].sort((a, b) =>
    (groupChatOf(b.groupId).at(-1)?.time || b.ts || 0)
    - (groupChatOf(a.groupId).at(-1)?.time || a.ts || 0));
  return `<div class="card"><div class="row"><b>👥 المجموعات</b>
      <button class="btn small" data-group-create="1">➕ إنشاء مجموعة</button></div>
    <div class="note">دردشة جماعية حتى ${P.GROUP_MAX_MEMBERS} عضوًا ومكالمة جماعية حتى ${P.GROUP_CALL_MAX} مشاركين.</div></div>`
    + groupInvitesHtml() + knownGroupCallsHtml()
    + groups.map(g => {
      const list = groupChatOf(g.groupId), last = list.at(-1);
      const u = groupUnread(g.groupId);
      const preview = last ? (last.kind === 'voice' ? '🎤 رسالة صوتية'
        : last.kind === 'media' ? (last.mediaKind === 'photo' ? '📷 صورة'
          : last.mediaKind === 'video' ? '🎥 مقطع فيديو'
          : '📄 مستند: ' + (last.name || ''))
        : (last.mine ? '' : (last.fromName || '') + ': ') + (last.body || '')) : '';
      return `<div class="card"><div class="row"><b>👥 ${esc(g.name)}${u ? ` <b class="badge">${u}</b>` : ''}</b>
        <span class="rowbtns">
          <button class="btn small" data-group-call="${g.groupId}"${g.removed ? ' disabled' : ''}>📞 جماعية</button>
          <button class="btn small alt" data-group-open="${g.groupId}">💬 فتح${u ? ` (${u})` : ''}</button>
          <button class="btn small alt" data-game-group="${g.groupId}"${g.removed ? ' disabled' : ''}>🎮 لعبة</button>
        </span></div>
        <div class="muted">${g.members.length} عضو${g.removed ? ' — أُزلت منها' : ''}</div>
        <div class="muted">${esc(preview)}</div></div>`;
    }).join('');
}
function openGroup(groupId) {
  const group = groupById(groupId);
  if (!group) return;
  ui.chatGroup = group.groupId; ui.chatPeer = null; ui.gameId = null;
  sendGroupReadReceipts(group.groupId); // قبل التعليم مقروءة
  for (const m of groupChatOf(group.groupId)) m.read = true;
  save(); render();
  $('#chatInput').value = S.drafts['group:' + group.groupId] || '';
}

// ---------- أحداث ----------
document.addEventListener('click', async e => {
  const callBtn = e.target.closest('[data-call]'), chatBtn = e.target.closest('[data-chat]'),
    del = e.target.closest('[data-del]'), acc = e.target.closest('[data-accept]'),
    dec = e.target.closest('[data-decline]'), play = e.target.closest('[data-play]'),
    shareCard = e.target.closest('[data-sharecard]'), addCard = e.target.closest('[data-addcard]'),
    pick = e.target.closest('[data-pick]'), retry = e.target.closest('[data-retry]'),
    mediaOpen = e.target.closest('[data-media-open]'),
    mediaDl = e.target.closest('[data-media-download]'),
    mediaCancel = e.target.closest('[data-media-cancel]'),
    blockBtn = e.target.closest('[data-block]'),
    famAdd = e.target.closest('[data-family-add]'),
    famDismiss = e.target.closest('[data-family-dismiss]'),
    famShare = e.target.closest('[data-family-share]'),
    famCopy = e.target.closest('[data-family-copy]'),
    famLeave = e.target.closest('[data-family-leave]'),
    dirAdd = e.target.closest('[data-directory-add]'),
    dirDismiss = e.target.closest('[data-directory-dismiss]'),
    gCreate = e.target.closest('[data-group-create]'),
    gOpen = e.target.closest('[data-group-open]'),
    gCall = e.target.closest('[data-group-call]'),
    gInvAcc = e.target.closest('[data-group-invite-accept]'),
    gInvDec = e.target.closest('[data-group-invite-decline]'),
    gJoin = e.target.closest('[data-group-join]'),
    gJoinVideo = e.target.closest('[data-group-join-video]'),
    gJoinDismiss = e.target.closest('[data-group-join-dismiss]');
  if (gCreate) openCreateGroup();
  if (gOpen) openGroup(gOpen.dataset.groupOpen);
  if (gCall) { const g = groupById(gCall.dataset.groupCall);
    if (g && !g.removed) openGroupCallSelect(g); }
  if (gInvAcc) { const inv = S.groupInvites
      .find(i => i.groupId === gInvAcc.dataset.groupInviteAccept);
    if (inv) acceptGroupInvite(inv); }
  if (gInvDec) { const inv = S.groupInvites
      .find(i => i.groupId === gInvDec.dataset.groupInviteDecline);
    if (inv) declineGroupInvite(inv); }
  if (gJoin) joinKnownGroupCall(gJoin.dataset.groupJoin, false);
  if (gJoinVideo) joinKnownGroupCall(gJoinVideo.dataset.groupJoinVideo, true);
  if (gJoinDismiss) { delete knownGroupCalls[gJoinDismiss.dataset.groupJoinDismiss];
    renderCall(); renderChatList(); }
  if (dirAdd) addDirectorySuggestion(dirAdd.dataset.name, dirAdd.dataset.directoryAdd);
  if (dirDismiss) dismissDirectorySuggestion(dirDismiss.dataset.directoryDismiss);
  if (famAdd) addFamilySuggestion(famAdd.dataset.name, famAdd.dataset.familyAdd);
  if (famDismiss) dismissFamilySuggestion(
    (famDismiss.dataset.groups || '').split(',').filter(Boolean),
    famDismiss.dataset.familyDismiss);
  if (famShare || famCopy) {
    const g = familyGroup((famShare || famCopy).dataset.familyShare
      || (famShare || famCopy).dataset.familyCopy);
    if (g) {
      const link = P.buildFamilyLink(g.code, g.name);
      if (famShare && navigator.share) {
        try { await navigator.share({ title:'اتصالنا',
          text:'انضم إلى مجموعة «' + g.name + '» في اتصالنا', url:link }); }
        catch (_) {}
      } else {
        await navigator.clipboard?.writeText(link);
        alert('نُسخ رابط دعوة المجموعة. شاركه مع عائلتك فقط، فمن يفتحه يستطيع الانضمام.');
      }
    }
  }
  if (famLeave) leaveFamilyGroup(famLeave.dataset.familyLeave);
  if (blockBtn) confirmToggleBlock(blockBtn.dataset.block, blockBtn.dataset.name);
  if (callBtn) startCall(callBtn.dataset.call, callBtn.dataset.name);
  if (chatBtn) openChat(chatBtn.dataset.chat);
  if (del && confirm('حذف هذه الجهة؟')) { S.contacts = S.contacts.filter(c => c.code !== del.dataset.del); save(); render(); }
  if (acc && !isBlocked(acc.dataset.accept)) { const r = S.addRequests.find(x => x.code === acc.dataset.accept);
    if (r) { upsertContact(r.name, r.code); S.handledAdds[r.code] = r.ts;
      S.addRequests = S.addRequests.filter(x => x.code !== r.code); save(); clearAddRequest(r.code);
      sendAddRequest(r.code); render(); } }
  if (dec) { const r = S.addRequests.find(x => x.code === dec.dataset.decline);
    if (r) { S.handledAdds[r.code] = r.ts; S.addRequests = S.addRequests.filter(x => x.code !== r.code);
      save(); clearAddRequest(r.code); render(); } }
  if (play) { const blob = await voiceGet(play.dataset.play);
    if (blob) { const a = new Audio(URL.createObjectURL(blob)); a.play(); } }
  if (shareCard && !isBlocked(shareCard.dataset.sharecard)) pickRecipient(shareCard.dataset.name, shareCard.dataset.sharecard);
  if (addCard && !isBlocked(addCard.dataset.addcard)) { upsertContact(addCard.dataset.name, addCard.dataset.addcard);
    sendAddRequest(addCard.dataset.addcard); render(); }
  if (pick && pendingCard) { const { cardName, cardCode } = pendingCard; closePicker();
    sendContactCard(pick.dataset.pick, cardName, cardCode); openChat(pick.dataset.pick); }
  const currentList = ui.chatGroup ? groupChatOf(ui.chatGroup)
    : ui.chatPeer ? chatOf(ui.chatPeer) : [];
  if (retry && (ui.chatPeer || ui.chatGroup)) { // إعادة نشر بنفس msgId فلا تتكرر
    const m = currentList.find(x => x.id === retry.dataset.retry);
    if (m && m.status === 'failed') { m.status = 'pending'; save(); renderChat();
      if (ui.chatGroup) publishGroupMessage(m); else publishChatMessage(m); } }
  if (mediaCancel && (ui.chatPeer || ui.chatGroup)) {
    const m = currentList.find(x => x.id === mediaCancel.dataset.mediaCancel);
    if (m && m.status === 'pending') { mediaCancels.add(m.id);
      if (!publishing.has(m.id) && !publishing.has('g:' + m.groupId + ':' + m.id)) {
        m.status = 'cancelled'; m.progress = null; save(); renderChat();
        if (ui.chatGroup) { for (const to of (m.recipients || []))
            for (let i = 0; i < (m.chunks || 0); i++)
              P.mediaTopicFor(to, m.mediaId, i).then(clearRetained); }
        else clearMediaChunks(m.peer, m); } }
  }
  if ((mediaOpen || mediaDl) && (ui.chatPeer || ui.chatGroup)) {
    const id = (mediaOpen || mediaDl).dataset.mediaOpen
      || (mediaOpen || mediaDl).dataset.mediaDownload;
    const m = currentList.find(x => x.id === id);
    if (m) {
      const url = await ensureMediaUrl(m);
      if (!url) { alert('الملف لم يكتمل استلامه بعد'); }
      else if (mediaOpen) { $('#mediaViewerImg').src = url;
        $('#mediaViewer').hidden = false; }
      else { const a = document.createElement('a'); a.href = url;
        a.download = m.mediaKind === 'document' ? P.sanitizeFilename(m.name)
          : 'ittisalna-' + m.mediaId + (m.mediaKind === 'photo' ? '.jpg' : '.mp4');
        document.body.appendChild(a); a.click(); a.remove(); }
    }
  }
  if (e.target.id === 'attachBtn') $('#attachMenu').hidden = !$('#attachMenu').hidden;
  if (e.target.id === 'attachMediaBtn') { $('#attachMenu').hidden = true; $('#mediaInput').click(); }
  if (e.target.id === 'attachDocBtn') { $('#attachMenu').hidden = true; $('#docInput').click(); }
  if (e.target.id === 'attachLocBtn') { $('#attachMenu').hidden = true; sendMyLocationToChat(); }
  if (e.target.id === 'mediaViewer' || e.target.id === 'mediaViewerClose')
    $('#mediaViewer').hidden = true;
  if (e.target.id === 'pickerClose' || e.target.id === 'picker') closePicker();
  if (e.target.id === 'groupModal') closeGroupModal();
});
function openChat(code) {
  ui.chatPeer = P.normalizeCode(code); ui.chatGroup = null; ui.gameId = null;
  for (const m of chatOf(code)) m.read = true;
  save(); sendReadReceipt(code); render();
  $('#chatInput').value = S.drafts[code] || '';
}
$('#backBtn').onclick = () => { if (ui.chatPeer) sendTypingStop(ui.chatPeer);
  ui.chatPeer = null; ui.chatGroup = null; render(); };
$('#chatCallBtn').onclick = () => {
  if (ui.chatGroup) { const g = groupById(ui.chatGroup);
    if (g && !g.removed) openGroupCallSelect(g); }
  else startCall(ui.chatPeer, contactName(ui.chatPeer));
};
const chatGroupBtn = $('#chatGroupBtn');
if (chatGroupBtn) chatGroupBtn.onclick = () => {
  const g = ui.chatGroup && groupById(ui.chatGroup);
  if (g) openGroupMembers(g);
};
const chatGameBtn = $('#chatGameBtn');
if (chatGameBtn) chatGameBtn.onclick = () => {
  if (ui.chatGroup) { const g = groupById(ui.chatGroup);
    if (g && !g.removed) openGameCreate({ group:g }); }
  else if (ui.chatPeer && !isBlocked(ui.chatPeer))
    openGameCreate({ peer:ui.chatPeer, peerName:contactName(ui.chatPeer) });
};
const chatBlockBtn = $('#chatBlockBtn');
if (chatBlockBtn) chatBlockBtn.onclick = () =>
  ui.chatPeer && confirmToggleBlock(ui.chatPeer, contactName(ui.chatPeer));
const bannerUnblock = $('#blockedUnblockBtn');
if (bannerUnblock) bannerUnblock.onclick = () =>
  ui.chatPeer && confirmToggleBlock(ui.chatPeer, contactName(ui.chatPeer));
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { ui.tab = b.dataset.tab; ui.chatPeer = null; ui.chatGroup = null; ui.gameId = null; render(); });
$('#settingsBtn').onclick = () => { ui.tab = 'settings'; ui.chatPeer = null; ui.chatGroup = null; ui.gameId = null; render(); window.scrollTo(0, 0); };
$('#addBtn').onclick = () => {
  const name = prompt('اسم الشخص'); if (!name) return;
  const code = prompt('رمز الدعوة الخاص به (مثال: ABCD-EFGH-23)'); if (!code) return;
  const c = P.normalizeCode(code);
  if (c.length < 8) { alert('الرمز غير صحيح'); return; }
  if (isBlocked(c)) { alert('🚫 هذا الرمز محظور عندك — ألغِ الحظر من الجهات أولًا'); return; }
  upsertContact(name.trim(), c); sendAddRequest(c); render();
};
$('#mediaInput').addEventListener('change', e => {
  attachFile(e.target.files[0], false); e.target.value = ''; });
$('#docInput').addEventListener('change', e => {
  attachFile(e.target.files[0], true); e.target.value = ''; });
const nudgeBtn = $('#nudgeBtn');
if (nudgeBtn) nudgeBtn.onclick = () => {
  const m = ui.chatGroup
    ? sendGroupNudge(groupById(ui.chatGroup))
    : (ui.chatPeer && !isBlocked(ui.chatPeer)
        ? sendNudge(ui.chatPeer) : null);
  if (!m) alert('انتظر قليلًا قبل إرسال اهتزاز آخر 📳');
};
$('#sendBtn').onclick = () => {
  const v = $('#chatInput').value.trim(); if (!v) return;
  if (ui.chatGroup) {
    const g = groupById(ui.chatGroup);
    if (!g || g.removed) return;
    $('#chatInput').value = ''; delete S.drafts['group:' + g.groupId]; save();
    sendGroupText(g, v); return;
  }
  if (!ui.chatPeer || isBlocked(ui.chatPeer)) return;
  $('#chatInput').value = ''; delete S.drafts[ui.chatPeer]; save();
  sendTypingStop(ui.chatPeer); sendText(ui.chatPeer, v);
};
$('#chatInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#sendBtn').click(); }
});
$('#setupName').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); $('#setupBtn').click(); }
});
// تنقّل بالأسهم (ريموت TV box / لوحة مفاتيح): التركيز ينتقل بين العناصر الظاهرة
document.addEventListener('keydown', e => {
  if (!['ArrowDown','ArrowUp','ArrowRight','ArrowLeft'].includes(e.key)) return;
  if (e.key === 'Escape') closePicker();
  const inInput = /INPUT|TEXTAREA/.test(document.activeElement?.tagName || '');
  if (inInput && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) return; // تحرير النص
  const els = [...document.querySelectorAll('button:not([disabled]), input, a[href]')]
    .filter(el => el.offsetParent !== null);
  if (!els.length) return;
  const i = els.indexOf(document.activeElement);
  const next = (e.key === 'ArrowDown' || e.key === 'ArrowLeft')
    ? els[(i + 1) % els.length] : els[(i - 1 + els.length) % els.length];
  e.preventDefault(); next.focus();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closePicker(); closeGroupModal(); stopScan(); } });
$('#chatInput').addEventListener('input', e => {
  if (ui.chatGroup) { S.drafts['group:' + ui.chatGroup] = e.target.value; save(); return; }
  if (!ui.chatPeer) return;
  S.drafts[ui.chatPeer] = e.target.value; save();
  if (e.target.value) sendTyping(ui.chatPeer, 'typing');
});

// تسجيل صوتي: سفاري يدعم audio/mp4 (AAC) فيتوافق مع أندرويد .m4a
let recorder = null, recChunks = [], recStart = 0;
$('#recBtn').onclick = async () => {
  if (ui.chatPeer && isBlocked(ui.chatPeer)) return;
  if (ui.chatGroup && (groupById(ui.chatGroup) || {}).removed) return;
  if (!ui.chatPeer && !ui.chatGroup) return;
  if (recorder && recorder.state === 'recording') { recorder.stop(); return; }
  try {
    const stream = await getMic();
    const mime = ['audio/mp4', 'audio/aac', 'audio/webm;codecs=opus', 'audio/webm']
      .find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
    recorder = new MediaRecorder(stream, mime ? { mimeType:mime, audioBitsPerSecond:24000 } : undefined);
    recChunks = []; recStart = Date.now();
    recorder.ondataavailable = e => e.data.size && recChunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      $('#recBtn').textContent = '🎤';
      if (ui.chatPeer) sendTypingStop(ui.chatPeer);
      const blob = new Blob(recChunks, { type: recorder.mimeType || 'audio/mp4' });
      const dur = Math.max(1, Math.round((Date.now() - recStart) / 1000));
      if (confirm(`إرسال الرسالة الصوتية (${dur} ثانية)؟`)) {
        if (ui.chatGroup) { const g = groupById(ui.chatGroup);
          if (g && !g.removed) sendGroupVoice(g, blob, dur); }
        else sendVoice(ui.chatPeer, blob, dur);
      }
    };
    recorder.start(); $('#recBtn').textContent = '⏹ إيقاف';
    if (ui.chatPeer) sendTyping(ui.chatPeer, 'recording');
    setTimeout(() => { if (recorder?.state === 'recording') recorder.stop(); }, 120000);
  } catch (e) { alert('تعذّر فتح الميكروفون: اسمح بالميكروفون من إعدادات سفاري'); }
};


// ---------- 🎮 الألعاب ----------
// بروتوكول type:'game' المشترك مع أندرويد (انظر protocol.js/games.js):
// دعوة/قبول/رفض/حركة/حالة/إعادة/إنهاء/يد خاصة/التزام وكشف، وآخر
// حالة محفوظة retained لكل مستقبِل على موضوعه game/<gameId> مشفرة
// لرمزه فتُستأنف بعد الانقطاع، وتُمْسح عند الإنهاء. الحظر و«جهاتي
// فقط» يسريان على الدعوات والحركات كما على المكالمات والرسائل.
let quizBank = null;
fetch('quiz-bank.json').then(r => r.ok ? r.json() : null)
  .then(b => { if (b && Array.isArray(b.questions)) { quizBank = b; renderGames(); renderGameView(); } })
  .catch(() => {});
if (!Array.isArray(S.gameClears)) S.gameClears = [];
let gameBannerMsg = '';
// شريط اللعبة العلوي: «لاحقًا» يُسكت هذا التنبيه بعينه فقط
// (لعبة + seq الحالة) فيعود عند دور/حالة جديدة، وشريط الدور
// يختفي وحده بعد ~25 ثانية والرسالة بعد ~15 ثانية من ظهورها،
// فلا يبقى شريط عالق فوق لعبة أخرى. عدّاد الشارة لا يتأثر.
let gameBannerMsgShownAt = 0;
const gameBannerSnoozed = new Set();
let gameBannerShownKey = '', gameBannerShownAt = 0;
let gameBannerTimer = null;
function setGameBannerMsg(msg) {
  gameBannerMsg = msg || '';
  gameBannerMsgShownAt = 0; // مهلة 15ث من أول ظهور فعلي
}
const gameBannerTurnKey = g =>
  'turn:' + g.id + ':' + ((g.state && g.state.seq) || 0);
const gameBannerInviteKey = g => 'invite:' + g.id;
// اسم العرض: colorcards تُعرض «أونو» مهما كان اسمها في games.js
const gameKindLabel = kind => kind === 'colorcards' ? 'أونو'
  : ((G.GAME_KINDS[kind] || G.REMOVED_GAME_KINDS[kind] || {}).label
    || 'لعبة');
const gameList = () => Object.values(S.games)
  .sort((a, b) => (b.updated || 0) - (a.updated || 0));
const gameName = (game, code) =>
  code === myCode() ? 'أنت'
  : (game.players.find(p => p.code === code) || {}).name || contactName(code);
const isMyGameTurn = game => game.status === 'playing' && game.state
  && game.state.status === 'playing'
  && (game.kind === 'huroof'
    // «حروف»: الدور للفريق كله، أي لاعب منه يستطيع الاختيار/الإجابة
    ? (game.state.teams || {})[myCode()] === game.state.turnTeam
    : game.state.turn === myCode())
  && !(game.kind === 'wordguess' && game.host === myCode());
function gameBadgeCount() {
  return gameList().filter(g => G.isGameKind(g.kind)
    && (g.status === 'invited' || isMyGameTurn(g))).length;
}
async function clearGameTopic(code, gameId) {
  const topic = await P.gameTopicFor(code, gameId);
  if (topic) clearRetained(topic);
  const handTopic = await P.gameHandTopicFor(code, gameId);
  if (handTopic) clearRetained(handTopic);
}
function queueGameClear(gameId) {
  if (!S.gameClears.includes(gameId)) { S.gameClears.push(gameId); save(); }
  clearGameTopic(myCode(), gameId);
}
function flushGameClears() {
  for (const id of S.gameClears.splice(0)) clearGameTopic(myCode(), id);
  save();
}
function dropGamesWith(code) {
  let changed = false;
  for (const game of gameList())
    if (game.players.some(p => p.code === code)) {
      delete S.games[game.id]; queueGameClear(game.id); changed = true;
      if (ui.gameId === game.id) ui.gameId = null;
    }
  if (changed) save();
}
function gameEnvelope(game, action, extra = {}) {
  return P.gameMessage({ gameId: game.id, kind: game.kind, action,
    state: extra.state !== undefined ? extra.state : null,
    move: extra.move, players: game.players, host: game.host,
    groupId: game.groupId || '', accepted: game.accepted || [],
    status: game.status || '', from: myCode(), fromName: S.name,
    ts: Date.now() });
}
async function sendGameTo(code, game, action, extra = {}) {
  if (game && game.solo) return false; // لعب وحدك: محلي فقط
  if (code === myCode() || isBlocked(code)) return false;
  return sendInbox(code, gameEnvelope(game, action, extra));
}
function publicGameState(game) {
  if (!game.state) return null;
  const { myHand, ...rest } = game.state;
  return G.canonicalizeState(game.kind, rest, game.players, game.id);
}
/** بث الحالة الموحدة: بريد فوري + نسخة محفوظة لكل لاعب (يد صاحبها
 * وحدها في نسخته) + رسالة hand خاصة (نصوص+كائنات) محفوظة لصاحبها. */
async function publishGameState(game, action = 'state', move = null) {
  if (game.solo) return; // لعب وحدك ضد الروبوت: لا شبكة أبدًا
  const pub = publicGameState(game);
  if (pub) game.state = pub;
  for (const p of game.players) {
    const hand = game.private && game.private.hands
      ? game.private.hands[p.code] : null;
    const variant = pub && hand ? { ...pub, myHand: hand } : pub;
    const topic = await P.gameTopicFor(p.code, game.id);
    if (topic) sendEncrypted(p.code,
      gameEnvelope(game, 'state', { state: variant }), topic, true);
    if (hand) {
      const handEnv = gameEnvelope(game, 'hand', {
        state: { hand, myHand: hand },
        move: { hand: G.handStrings(game.kind, hand),
          handObjects: hand } });
      const handTopic = await P.gameHandTopicFor(p.code, game.id);
      if (handTopic) sendEncrypted(p.code, handEnv, handTopic, true);
      if (p.code !== myCode())
        sendInbox(p.code, handEnv);
    }
    if (p.code !== myCode())
      sendGameTo(p.code, game, action, { state: pub, move });
  }
}
function recordGameScore(game) {
  const st = game.state;
  if (!st || st.status !== 'finished') return;
  const key = game.id + ':' + (st.round || 1);
  if (game.recordedKey === key) return;
  game.recordedKey = key;
  game.matchWins = game.matchWins || {};
  if (game.kind === 'huroof' && st.winnerTeam)
    for (const p of game.players)
      if ((st.teams || {})[p.code] === st.winnerTeam)
        game.matchWins[p.code] = (game.matchWins[p.code] || 0) + 1;
  else if (st.winner && st.winner !== 'draw')
    game.matchWins[st.winner] = (game.matchWins[st.winner] || 0) + 1;
  const rec = S.gameScores[game.kind]
    || (S.gameScores[game.kind] = { wins:0, losses:0, draws:0, points:0 });
  const iWon = game.kind === 'huroof'
    ? !!st.winnerTeam && (st.teams || {})[myCode()] === st.winnerTeam
    : st.winner === myCode();
  if (iWon) rec.wins++;
  else if (st.winner === 'draw') rec.draws++;
  else rec.losses++;
  rec.points += ['quiz','memory','wordguess','huroof'].includes(game.kind)
    ? (st.scores?.[myCode()] || 0)
    : (st.winner === myCode() ? (st.gained || 0) : 0);
  save();
}
function adoptGameState(game, state, fromCode) {
  if (!state) return false;
  const canon = G.canonicalizeState(game.kind, state, game.players,
    game.id);
  const localSeq = game.state ? game.state.seq || 0 : 0;
  const waitingUpdate = canon.status === 'waiting'
    && game.status === 'waiting';
  if ((canon.seq || 0) < localSeq && game.status === 'playing')
    return false;
  if ((canon.seq || 0) === localSeq && game.state && !waitingUpdate
      && game.status !== 'invited') return false;
  const wasMyTurn = isMyGameTurn(game);
  if (state.myHand) game.myHand = state.myHand;
  const { myHand, ...pub } = canon;
  game.state = pub;
  game.status = pub.status === 'finished' ? 'finished'
    : pub.status === 'waiting'
      ? (game.status === 'invited' ? 'invited' : 'waiting')
      : 'playing';
  if (Array.isArray(pub.accepted) && pub.accepted.length)
    game.accepted = pub.accepted;
  game.updated = Date.now();
  recordGameScore(game);
  save();
  if (!wasMyTurn && isMyGameTurn(game) && ui.gameId !== game.id) {
    notify('🎮 دورك في اللعبة',
      'دورك الآن في «' + gameKindLabel(game.kind) + '»',
      { peer: fromCode || game.host, kind:'game', tag:'game-' + game.id,
        group: game.groupId || '' });
  }
  if (pub.status === 'finished' && ui.gameId !== game.id && fromCode
      && fromCode !== myCode())
    notify('🎮 انتهت اللعبة', 'انتهت «' + gameKindLabel(game.kind) + '»',
      { peer: fromCode, kind:'game', tag:'game-' + game.id,
        group: game.groupId || '' });
  render();
  return true;
}
function createGame(kind, others, opts = {}) {
  const players = [{ code: myCode(), name: S.name || 'أنا' },
    ...others.filter(p => p.code !== myCode() && !isBlocked(p.code))];
  const meta = G.GAME_KINDS[kind];
  if (!meta) { // لعبة مُزالة/مجهولة لا تُنشأ
    alert(G.isRemovedGameKind(kind)
      ? G.REMOVED_GAME_KINDS[kind].message : 'لعبة غير متاحة');
    return null;
  }
  if (players.length < meta.min || players.length > meta.max) {
    alert('عدد اللاعبين في «' + gameKindLabel(kind) + '» من ' + meta.min
      + ' إلى ' + meta.max); return null;
  }
  const game = { id: 'g' + Date.now().toString(36)
      + Math.random().toString(36).slice(2, 8),
    kind, host: myCode(), players, groupId: opts.groupId || '',
    status:'waiting', accepted:[myCode()], state:null, private:null,
    myHand:null, pendingWord: opts.word || '', pendingCategory: opts.category || 'all',
    created: Date.now(), updated: Date.now(), matchWins:{}, recordedKey:'' };
  const wordNorm = kind === 'wordguess' && game.pendingWord
    ? G.normalizeArabicWord(game.pendingWord) : '';
  game.state = G.waitingState(players, myCode(), [myCode()], {
    kind, gameId: game.id,
    wordLength: wordNorm ? [...wordNorm].length : 0,
    wordHash: wordNorm ? G.sha256HexSync(wordNorm) : '' });
  S.games[game.id] = game; save();
  for (const p of players.slice(1)) {
    sendGameTo(p.code, game, 'invite', { state: game.state });
    P.gameTopicFor(p.code, game.id).then(topic => topic
      && sendEncrypted(p.code,
        gameEnvelope(game, 'invite', { state: game.state }),
        topic, true));
    maybeClosedAppPush(p.code, 'game');
  }
  ui.gameId = game.id; ui.chatPeer = null; ui.chatGroup = null;
  render();
  if (kind === 'okey') requestOkeyLandscape();
  return game;
}
async function hostStartGame(game, force = false) {
  if (game.host !== myCode()) return;
  const meta = G.GAME_KINDS[game.kind];
  const accepted = game.players.filter(p => game.accepted.includes(p.code));
  if (accepted.length < meta.min) return;
  if (!force && accepted.length < game.players.length) return;
  if (force && accepted.length < game.players.length) {
    // من لم يقبل يُعلم بالإنهاء وتُمْسح نسخته المحفوظة فلا يبقى معلقًا
    for (const p of game.players)
      if (!game.accepted.includes(p.code)) {
        sendGameTo(p.code, game, 'quit');
        clearGameTopic(p.code, game.id);
      }
    game.players = accepted;
  }
  if ((game.kind === 'quiz' || game.kind === 'huroof') && !quizBank) {
    try { quizBank = await (await fetch('quiz-bank.json')).json(); }
    catch (_) { alert('تعذّر تحميل بنك الأسئلة'); return; }
  }
  const prev = game.state;
  const isRematch = prev && prev.status === 'finished';
  const round = isRematch ? (prev.round || 1) + 1 : 1;
  const starterIdx = isRematch
    ? ((prev.starterIndex || 0) + 1) % game.players.length : 0;
  const made = G.createGameState(game.kind, game.players, {
    gameId: game.id,
    seed: G.randomSeed(), starterIdx,
    seq: (prev ? prev.seq || 1 : 1) + (prev ? 1 : 0),
    bank: quizBank, category: game.pendingCategory || 'all',
    word: game.pendingWord || undefined, round,
    now: Date.now(),
  });
  if (!made) return;
  game.state = made.state; game.private = made.private;
  game.myHand = made.private.hands ? made.private.hands[myCode()] : null;
  game.status = 'playing'; game.updated = Date.now();
  game.rps = null; game.quizMyAnswer = null;
  game.pendingRematchBy = ''; game.quizSecret = null;
  game.diceSecret = null;
  save(); publishGameState(game); render();
}

// حماية الألعاب: حالة قديمة/ناقصة لا تُسقط التطبيق ولا تترك شاشة
// فارغة؛ تُطبَّع المصفوفات، وأي خطأ يظهر رسالة عربية مع رجوع آمن.
function normalizeGame(game) {
  if (!game || typeof game !== 'object') return null;
  if (!Array.isArray(game.players)) game.players = [];
  game.players = game.players.filter(p => p && p.code);
  if (!Array.isArray(game.accepted)) game.accepted = [];
  return game;
}
function gameError(err) {
  try { console.error('game error', err); } catch (_) {}
  ui.gameId = null; ui.tab = 'games';
  setGameBannerMsg('⚠️ تعذّر فتح اللعبة. حدّث التطبيق عند الطرفين ثم حاول مرة أخرى.');
  try { render(); } catch (_) {
    const v = $('#gameView'); if (v) v.hidden = true;
    const t = $('#tabs'); if (t) t.hidden = false;
    alert(gameBannerMsg);
  }
}
function acceptGame(game) {
  try {
    if (game && G.isRemovedGameKind(game.kind)) {
      setGameBannerMsg(G.REMOVED_GAME_KINDS[game.kind].message);
      ui.gameId = null; ui.tab = 'games'; render(); return;
    }
    if (!normalizeGame(game) || !G.GAME_KINDS[game.kind])
      throw new Error('unknown game');
    if (!game.accepted.includes(myCode())) game.accepted.push(myCode());
    game.status = 'waiting'; game.updated = Date.now(); save();
    for (const p of game.players) sendGameTo(p.code, game, 'accept');
    ui.gameId = game.id; render();
    if (game.kind === 'okey') requestOkeyLandscape();
  } catch (err) { gameError(err); }
}
function declineGame(game) {
  for (const p of game.players) sendGameTo(p.code, game, 'decline');
  delete S.games[game.id]; queueGameClear(game.id); save(); render();
}
function quitGame(game, silent = false) {
  if (game.solo) {
    delete S.games[game.id];
    if (ui.gameId === game.id) ui.gameId = null;
    save(); if (!silent) render();
    return;
  }
  for (const p of game.players) {
    sendGameTo(p.code, game, 'quit');
    clearGameTopic(p.code, game.id); // مسح النسخ المحفوظة عند الجميع
  }
  delete S.games[game.id]; queueGameClear(game.id);
  if (ui.gameId === game.id) ui.gameId = null;
  save(); if (!silent) render();
}
function rematchGame(game) {
  if (game.solo) { startSoloGame(game, true); return; }
  // مباراة جديدة باتفاق الطرفين: اقتراح ثم قبول الآخر، والمضيف
  // يبدأ بالبادئ التالي في الدور.
  if (game.pendingRematchBy && game.pendingRematchBy !== myCode()) {
    if (game.host === myCode()) {
      if (game.kind === 'wordguess') {
        const w = prompt('كلمة الجولة الجديدة (اتركها فارغة لكلمة '
          + 'عشوائية من القائمة). الكلمة لا تُرسل للاعبين أبدًا:', '');
        if (w === null) return;
        if (w.trim() && !G.isValidGuessWord(w)) {
          alert('الكلمة عربية من حرفين إلى 10 حروف'); return;
        }
        game.pendingWord = w.trim();
      }
      hostStartGame(game, true);
    } else {
      sendGameTo(game.host, game, 'rematch',
        { move: { propose:true } });
      setGameBannerMsg('🔁 ⏳');
      render();
    }
    return;
  }
  game.pendingRematchBy = myCode(); save();
  for (const p of game.players)
    if (p.code !== myCode())
      sendGameTo(p.code, game, 'rematch', { move: { propose:true } });
  setGameBannerMsg('🔁 ⏳');
  render();
}
/** حركة محلية موحدة: حتمية تُطبق وتُبث، ومضيف-حاكم تذهب
 * للمضيف أو تُطبق عنده. action: move|commit|reveal. */
function doGameMove(game, move, action = 'move') {
  if (game.solo) return soloApplyMove(game, myCode(), move, action);
  const meta = G.GAME_KINDS[game.kind];
  const canonMove = G.canonicalMove(game.kind, move, game.myHand);
  if (!meta.hostAuth) {
    const res = G.applyGameMove(game.kind, game.state, game.players,
      myCode(), canonMove, null, Date.now(), action);
    if (!res) return false;
    game.state = res.state; game.updated = Date.now();
    game.status = res.state.status === 'finished' ? 'finished' : 'playing';
    recordGameScore(game); save();
    publishGameState(game, action, canonMove);
    playGameSound('move');
    render();
    return true;
  }
  if (game.host === myCode())
    return hostApplyMove(game, myCode(), canonMove, action);
  sendGameTo(game.host, game, action, { move: canonMove });
  return true;
}
function hostApplyMove(game, actor, move, action = 'move') {
  const canonMove = G.canonicalMove(game.kind, move,
    game.private && game.private.hands
      ? game.private.hands[actor] : null);
  // «حروف»: المضيف يختار السؤال من بنك الأسئلة عند كل اختيار خلية؛
  // البنك يُحقن مؤقتًا ولا يُحفظ في الحالة الخاصة المحلية.
  if (game.kind === 'huroof' && !quizBank) {
    fetch('quiz-bank.json').then(r => r.json())
      .then(b => { quizBank = b; hostApplyMove(game, actor, move, action); })
      .catch(() => {});
    return true;
  }
  const priv = game.kind === 'huroof'
    ? { ...(game.private || {}), bank: quizBank } : game.private;
  const res = G.applyGameMove(game.kind, game.state, game.players,
    actor, canonMove, priv, Date.now(), action);
  if (!res) return false;
  if (res.private) delete res.private.bank;
  game.state = res.state; game.private = res.private;
  game.myHand = res.private.hands ? res.private.hands[myCode()] : game.myHand;
  game.updated = Date.now();
  game.status = res.state.status === 'finished' ? 'finished' : 'playing';
  recordGameScore(game); save();
  publishGameState(game);
  if (actor === myCode()) playGameSound('move');
  render();
  return true;
}

// ---------- اللعب وحدك ضد الروبوت 🤖 (محلي بالكامل) ----------
// الروبوت لاعب محلي (BOT/BOT2) يلعب بنفس محرك الألعاب؛ لا دعوات
// ولا MQTT ولا مواضيع محفوظة. الصعوبة: سهل/متوسط/صعب.
const isBotCode = code => code === G.BOT_CODE || code === G.BOT2_CODE;
function soloPlayers(kind) {
  const me = { code: myCode(), name: S.name || 'أنا' };
  const bot = { code: G.BOT_CODE, name: 'الروبوت 🤖' };
  if (kind === 'wordguess') return [bot, me]; // الروبوت صاحب الكلمة
  if (kind === 'outsider')
    return [me, bot, { code: G.BOT2_CODE, name: 'الروبوت ٢ 🤖' }];
  return [me, bot];
}
async function createSoloGame(kind, difficulty = 'medium') {
  if (!G.isSoloGameKind(kind)) { alert('لعبة غير متاحة'); return null; }
  if (kind === 'okey') requestOkeyLandscape();
  const players = soloPlayers(kind);
  const game = { id: 'solo' + Date.now().toString(36)
      + Math.random().toString(36).slice(2, 8),
    kind, host: kind === 'wordguess' ? G.BOT_CODE : myCode(),
    players, groupId: '', status:'waiting',
    accepted: players.map(p => p.code), state:null, private:null,
    myHand:null, pendingWord:'', pendingCategory:'all',
    created: Date.now(), updated: Date.now(), matchWins:{},
    recordedKey:'', solo:true, difficulty,
    botMemory:{}, botNextAt:0 };
  S.games[game.id] = game; save();
  ui.gameId = game.id; ui.chatPeer = null; ui.chatGroup = null;
  await startSoloGame(game, false);
  return game;
}
async function startSoloGame(game, isRematch) {
  if ((game.kind === 'quiz' || game.kind === 'huroof') && !quizBank) {
    try { quizBank = await (await fetch('quiz-bank.json')).json(); }
    catch (_) { alert('تعذّر تحميل بنك الأسئلة'); return; }
  }
  const prev = game.state;
  const round = isRematch && prev ? (prev.round || 1) + 1 : 1;
  const starterIdx = isRematch && prev
    ? ((prev.starterIndex || 0) + 1) % game.players.length : 0;
  const made = G.createGameState(game.kind, game.players, {
    gameId: game.id, seed: G.randomSeed(), starterIdx,
    seq: (prev ? prev.seq || 1 : 1) + (prev ? 1 : 0),
    bank: quizBank, category: 'all', round, now: Date.now(),
  });
  if (!made) return;
  game.state = made.state; game.private = made.private;
  game.myHand = made.private.hands ? made.private.hands[myCode()] : null;
  game.status = 'playing'; game.updated = Date.now();
  game.rps = null; game.quizMyAnswer = null; game.quizSecret = null;
  game.diceSecret = null; game.pendingRematchBy = '';
  game.botMemory = {}; game.botNextAt = Date.now() + 700;
  game.selCell = null; game.battleDraft = null; game.battleShipIdx = 0;
  game.battleSalt = null; game.okeyOrder = null; game.okeySlots = null; game.okeyGroups = null; game.okeyAutoSig = null;
  save(); render();
}
/** تطبيق حركة في لعبة وحدك (حركتي أو حركة الروبوت) محليًا. */
function soloApplyMove(game, actor, move, action = 'move') {
  if (game.kind === 'huroof' && !quizBank) {
    fetch('quiz-bank.json').then(r => r.json())
      .then(b => { quizBank = b; soloApplyMove(game, actor, move, action); })
      .catch(() => {});
    return true;
  }
  const priv = game.kind === 'huroof'
    ? { ...(game.private || {}), bank: quizBank } : game.private;
  const canonMove = G.canonicalMove(game.kind, move,
    priv && priv.hands ? priv.hands[actor] : null);
  const res = G.applyGameMove(game.kind, game.state, game.players,
    actor, canonMove, priv, Date.now(), action);
  if (!res) return false;
  if (res.private) delete res.private.bank;
  game.state = res.state; game.private = res.private;
  game.myHand = res.private.hands ? res.private.hands[myCode()] : game.myHand;
  game.updated = Date.now();
  game.status = res.state.status === 'finished' ? 'finished' : 'playing';
  recordGameScore(game); save();
  if (actor === myCode()) playGameSound('move');
  render();
  return true;
}
/** خطوة روبوت واحدة عند استحقاقها (تُستدعى من مؤقت الألعاب). */
function soloBotStep(game) {
  if (!game.solo || game.status !== 'playing' || !game.state
      || game.state.status !== 'playing') return;
  const now = Date.now();
  if (game.kind === 'battleship') battleshipAuto(game); // ردّي على طلقة الروبوت/كشفي
  if (now < (game.botNextAt || 0)) return;
  // إيقاع أبطأ في ألعاب السباق حتى لا يسبقك الروبوت فورًا
  const pace = ['sudoku','crossword','race2048','drawguess'].includes(game.kind)
    ? { easy:4200, medium:2600, hard:1500 }[game.difficulty] || 2600
    : 850;
  game.botMemory = game.botMemory || {};
  for (const p of game.players) {
    if (!isBotCode(p.code)) continue;
    game.botMemory[p.code] = game.botMemory[p.code] || {};
    let step = null;
    try {
      step = G.botNextAction(game.kind, game.state, game.players,
        p.code, game.private || {}, game.difficulty || 'medium',
        Math.random, game.botMemory[p.code], now);
    } catch (err) { console.error('bot error', err); }
    if (step) {
      game.botNextAt = now + pace;
      save();
      soloApplyMove(game, step.actor, step.move, step.action);
      return;
    }
  }
  game.botNextAt = now + 400; // لا حركة الآن: أعد الفحص قريبًا
}
function openSoloCreate(kind) {
  const m = G.GAME_KINDS[kind];
  const note = kind === 'wordguess'
    ? 'الروبوت يختار كلمة سرية وأنت تخمّن حروفها.'
    : kind === 'drawguess' ? 'أنت ترسم والروبوت يخمّن.'
    : kind === 'outsider' ? 'تلعب مع روبوتين: واحد منكم برا السالفة.'
    : 'تلعب ضد الروبوت على جهازك فقط، دون إنترنت أو صديق.';
  openGroupModal('🤖 العب وحدك — ' + m.icon + ' ' + gameKindLabel(kind),
    `<div class="note">${note}<br>اختر الصعوبة:</div>`
    + Object.entries(G.SOLO_DIFFICULTIES).map(([v, d]) =>
      `<button class="btn alt pickrow" data-solo-diff="${v}"
        data-solo-kind="${kind}">${d.label}</button>`).join(''), []);
  $('#groupModalBody').onclick = e => {
    const btn = e.target.closest('[data-solo-diff]');
    if (!btn) return;
    closeGroupModal();
    createSoloGame(btn.dataset.soloKind, btn.dataset.soloDiff);
  };
}

const randomSalt = () => [...crypto.getRandomValues(new Uint8Array(12))]
  .map(b => b.toString(16).padStart(2, '0')).join('');
/** مسابقات: التزام بالإجابة أولًا، والكشف بعد التزام الجميع/المهلة. */
function quizChoose(game, choice) {
  const st = game.state;
  if (!st || st.phase !== 'question') return;
  if (game.quizSecret && game.quizSecret.qIndex === st.qIndex) return;
  const salt = randomSalt();
  game.quizSecret = { qIndex: st.qIndex, choice, salt };
  game.quizMyAnswer = { qIndex: st.qIndex, choice };
  save();
  doGameMove(game, { hash: G.quizCommitHashSync(choice, salt),
    qIndex: st.qIndex }, 'commit');
  renderGameView();
}
function quizMaybeReveal(game) {
  const st = game.state, sec = game.quizSecret;
  if (!st || !sec || st.phase !== 'question'
      || sec.qIndex !== st.qIndex) return;
  if ((st.answered || []).length < game.players.length
      && Date.now() < st.deadline) return;
  if ((st.reveals || {})[myCode()] != null) return;
  doGameMove(game, { answer: sec.choice, salt: sec.salt,
    qIndex: st.qIndex }, 'reveal');
}
/** نرد: التزام بـnonce ثم كشفه، والقيمة مشتقة حتميًا عند الطرفين. */
function diceRoll(game) {
  const st = game.state;
  if (!st || st.turn !== myCode() || st.commit) return;
  const nonce = randomSalt() + randomSalt();
  game.diceSecret = { nonce, turnCount: st.turnCount };
  save();
  if (!doGameMove(game, { hash: G.diceCommitHashSync(nonce),
      turnCount: st.turnCount }, 'commit')) return;
  setTimeout(() => {
    const g2 = S.games[game.id];
    if (!g2 || !g2.diceSecret) return;
    const n = g2.diceSecret.nonce;
    g2.diceSecret = null; save();
    doGameMove(g2, { nonce: n, turnCount: g2.state.turnCount },
      'reveal');
  }, 800);
}

async function handleGameMsg(msg, retained) {
  if (!P.isGameMessage(msg)) return;
  // لعبة مُزالة (شطرنج): دعواتها وحركاتها تُتجاهل صامتًا،
  // وتُمسح نسختها المحفوظة حتى لا تعود عند كل اتصال.
  if (G.isRemovedGameKind(msg.kind)) {
    if (retained) queueGameClear(msg.gameId);
    return;
  }
  if (!G.isGameKind(msg.kind)) return;
  const from = P.normalizeCode(msg.from);
  const players = P.normalizeGamePlayers(msg.players);
  if (!players.some(p => p.code === myCode())
      || !players.some(p => p.code === from)) return;
  if (isBlocked(from)) { // محظور: تجاهل صامت ومسح المحفوظة
    if (retained) queueGameClear(msg.gameId);
    return;
  }
  let game = S.games[msg.gameId];
  // «جهاتي فقط»: دعوة غير جهة طلب إضافة صامت، إلا عضو مجموعة معروفة
  // مقبولة أو مشارك لعبة قائمة عندي أصلًا.
  const sharedGroup = msg.groupId && S.groups.some(g =>
    g.groupId === msg.groupId && !g.removed
    && g.members.some(m => m.code === from));
  if (S.contactsOnly && !isContact(from) && from !== myCode()
      && !game && !sharedGroup) {
    queuePendingAddRequest(from, msg.fromName || 'لاعب',
      msg.ts || Date.now(), 'game', false);
    if (retained) queueGameClear(msg.gameId);
    return;
  }
  if (msg.action === 'invite') {
    if (game || from === myCode()) return;
    game = { id: msg.gameId, kind: msg.kind, host: P.normalizeCode(msg.host),
      players, groupId: msg.groupId || '', status:'invited',
      accepted: msg.accepted && msg.accepted.length ? msg.accepted
        : [P.normalizeCode(msg.host)],
      state: msg.state ? G.canonicalizeState(msg.kind, msg.state,
        players, msg.gameId) : null, private:null,
      myHand:null, created: msg.ts || Date.now(), updated: Date.now(),
      matchWins:{}, recordedKey:'' };
    S.games[game.id] = game; save();
    notify('🎮 دعوة لعبة', (msg.fromName || 'صديق') + ' يدعوك إلى «'
      + gameKindLabel(msg.kind) + '»',
      { peer: from, kind:'game', tag:'game-' + game.id,
        group: msg.groupId || '' });
    render();
    return;
  }
  if (!game) {
    // حالة محفوظة للعبة لا أعرفها (جهاز جديد/بعد مسح): استئناف منها
    if (retained && (msg.action === 'state' || msg.action === 'move'
        || msg.action === 'hand') && msg.state) {
      game = { id: msg.gameId, kind: msg.kind,
        host: P.normalizeCode(msg.host), players,
        groupId: msg.groupId || '', status:'playing',
        accepted: players.map(p => p.code), state:null, private:null,
        myHand:null, created: msg.ts || Date.now(), updated: Date.now(),
        matchWins:{}, recordedKey:'' };
      S.games[game.id] = game;
      adoptGameState(game, msg.state, from);
    }
    return;
  }
  game.players = players.length >= 2 ? players : game.players;
  if (Array.isArray(msg.accepted) && msg.accepted.length
      && game.host !== myCode())
    game.accepted = msg.accepted;
  switch (msg.action) {
    case 'accept':
      if (!game.accepted.includes(from)) game.accepted.push(from);
      game.updated = Date.now(); save();
      if (game.host === myCode() && game.status === 'waiting'
          && game.accepted.length >= game.players.length)
        hostStartGame(game);
      else {
        if (game.host === myCode() && game.state) {
          game.state = { ...game.state, accepted: game.accepted };
          publishGameState(game);
        }
        render();
      }
      break;
    case 'decline': {
      if (game.status === 'finished' || from === game.host
          && game.host !== myCode()) {
        delete S.games[game.id]; queueGameClear(game.id);
        if (ui.gameId === game.id) ui.gameId = null;
        setGameBannerMsg('أُغلقت لعبة «'
          + gameKindLabel(game.kind) + '»');
        save(); render();
        break;
      }
      if (game.host === myCode()) {
        game.players = game.players.filter(p => p.code !== from);
        game.accepted = game.accepted.filter(c => c !== from);
        setGameBannerMsg('اعتذر ' + (msg.fromName || 'لاعب') + ' عن اللعبة');
        if (game.players.length < G.GAME_KINDS[game.kind].min) {
          quitGame(game, true);
        } else if (game.status === 'waiting'
            && game.accepted.length >= game.players.length) {
          save(); hostStartGame(game); return;
        } else if (game.state) {
          game.state = { ...game.state, accepted: game.accepted };
          publishGameState(game);
        }
      } else {
        game.players = game.players.filter(p => p.code !== from);
        game.accepted = game.accepted.filter(c => c !== from);
      }
      game.updated = Date.now(); save(); render();
      break;
    }
    case 'move':
    case 'commit':
    case 'reveal': {
      if (G.GAME_KINDS[game.kind].hostAuth) {
        if (game.host === myCode() && msg.move)
          hostApplyMove(game, from, msg.move, msg.action);
        else if (msg.state) adoptGameState(game, msg.state, from);
      } else if (msg.move && game.state) {
        const res = G.applyGameMove(game.kind, game.state,
          game.players, from, msg.move, null, Date.now(),
          msg.action);
        if (res) adoptGameState(game, res.state, from);
        else if (msg.state) adoptGameState(game, msg.state, from);
      } else if (msg.state) adoptGameState(game, msg.state, from);
      if (game.kind === 'quiz') quizMaybeReveal(game);
      if (game.kind === 'rps') rpsMaybeReveal(game);
      battleshipAuto(game);
      break;
    }
    case 'state':
      if (msg.state) adoptGameState(game, msg.state, from);
      if (game.kind === 'quiz') quizMaybeReveal(game);
      if (game.kind === 'rps') rpsMaybeReveal(game);
      battleshipAuto(game);
      break;
    case 'hand': {
      const hand = (msg.state && (msg.state.hand || msg.state.myHand))
        || (msg.move && msg.move.handObjects);
      if (from === game.host && Array.isArray(hand)) {
        game.myHand = hand; game.updated = Date.now();
        save(); render();
      }
      break;
    }
    case 'rematch': {
      if (game.status !== 'finished') break;
      if (game.pendingRematchBy
          && game.pendingRematchBy !== from) {
        // قبول اقتراحي: المضيف يبدأ الجولة الجديدة
        if (game.host === myCode()) {
          game.pendingWord = '';
          hostStartGame(game, true);
        }
      } else {
        game.pendingRematchBy = from;
        setGameBannerMsg('طلب ' + (msg.fromName || 'الطرف الآخر')
          + ' جولة جديدة في «' + gameKindLabel(game.kind)
          + '» — افتح اللعبة للقبول');
        notify('🎮 جولة جديدة', gameBannerMsg,
          { peer: from, kind:'game', tag:'game-' + game.id,
            group: game.groupId || '' });
        save(); render();
      }
      break;
    }
    case 'quit':
      delete S.games[game.id]; queueGameClear(game.id);
      if (ui.gameId === game.id) ui.gameId = null;
      setGameBannerMsg('أنهى ' + (msg.fromName || 'لاعب') + ' لعبة «'
        + gameKindLabel(game.kind) + '»');
      save(); render();
      break;
  }
}
// حجرة ورقة مقص: التزام sha256(choice+salt) في الحالة الموحدة،
// ثم كشف بعد وصول التزامي الطرفين، فيحسب المحرك النتيجة عند كليهما.
function rpsChoose(game, choice) {
  const st = game.state;
  if (!st || st.status !== 'playing') return;
  if (game.rps && game.rps.round === st.rpsRound
      && game.rps.myChoice) return;
  const salt = randomSalt();
  game.rps = { round: st.rpsRound, myChoice: choice, mySalt: salt,
    revealed: false };
  save();
  doGameMove(game, { hash: G.rpsCommitHashSync(choice, salt),
    round: st.rpsRound }, 'commit');
  rpsMaybeReveal(game);
}
function rpsMaybeReveal(game) {
  const st = game.state, r = game.rps;
  if (!st || !r || !r.myChoice || r.revealed) return;
  if (r.round !== st.rpsRound) return;
  if (game.players.some(p => !(st.commits || {})[p.code])) return;
  r.revealed = true; save();
  doGameMove(game, { choice: r.myChoice, salt: r.mySalt,
    round: r.round }, 'reveal');
}

// ---------- أصوات الألعاب التعبيرية (WebAudio، بلا ملفات) ----------
// تُفتح بلمسة المستخدم (unlockAudio على pointerdown) كما يطلب سفاري؛
// مفتاح 🔊/🔇 محفوظ في S.gameSound. نغمات قصيرة مولّدة محليًا.
// v44 (يوافق أندرويد v1.55): أصوات تشجيعية معبّرة أثناء اللعب —
// حركة/اختيار/دورك/صح/تشجيع/فوز/خسارة/تكة. كلها WebAudio محلية
// قصيرة وتحترم مفتاح الكتم S.gameSound (playGameSound يفحصه أولًا).
const GAME_TONES = {
  move:    [[520, 0, .07, 'sine'], [780, .05, .08, 'sine']],
  select:  [[740, 0, .06, 'triangle'], [990, .05, .09, 'triangle']],
  pop:     [[420, 0, .05, 'square'], [840, .04, .09, 'sine']],
  turn:    [[880, 0, .1, 'triangle'], [1175, .09, .16, 'triangle']],
  correct: [[660, 0, .12, 'sine'], [880, .1, .16, 'sine'],
            [1320, .22, .18, 'triangle']],
  cheer:   [[659, 0, .12, 'triangle'], [784, .1, .12, 'triangle'],
            [1047, .2, .16, 'triangle'], [1319, .34, .24, 'sine']],
  wrong:   [[220, 0, .16, 'sawtooth'], [165, .12, .2, 'sawtooth']],
  win:     [[523, 0, .14, 'triangle'], [659, .13, .14, 'triangle'],
            [784, .26, .14, 'triangle'], [1047, .39, .3, 'triangle'],
            [1319, .55, .38, 'sine']],
  lose:    [[392, 0, .18, 'triangle'], [330, .16, .18, 'triangle'],
            [262, .32, .32, 'triangle']],
  tick:    [[1047, 0, .05, 'square']],
};
function playGameSound(name) {
  if (S.gameSound === false || !GAME_TONES[name]) return;
  try {
    audioCtx = audioCtx
      || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    if (audioCtx.state !== 'running') return; // قبل أول لمسة: صمت
    const t0 = audioCtx.currentTime;
    for (const [freq, at, dur, type] of GAME_TONES[name]) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = type; o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + at);
      g.gain.exponentialRampToValueAtTime(0.14, t0 + at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0 + at); o.stop(t0 + at + dur + 0.02);
    }
  } catch (_) {}
}
function gameSoundBtnHtml() {
  const on = S.gameSound !== false;
  return `<button class="btn small alt" data-game-sound-toggle="1"
    aria-label="${on ? 'كتم أصوات الألعاب' : 'تشغيل أصوات الألعاب'}"
    title="أصوات الألعاب">${on ? '🔊' : '🔇'}</button>`;
}
function syncGameSoundBtn() {
  const b = $('#gameSoundBtn'); if (!b) return;
  const on = S.gameSound !== false;
  b.textContent = on ? '🔊' : '🔇';
  b.setAttribute('aria-label', on ? 'كتم أصوات الألعاب' : 'تشغيل أصوات الألعاب');
}
// صوت عند تغيّر حالة اللعبة المفتوحة (محلي أو وارد): توقيع يمنع التكرار
// عند إعادة الرسم، فلا يرنّ الصوت إلا مرة لكل حدث.
const gameSoundSeen = {};
const gameTurnSeen = {}; // آخر دور وصلني (لصوت «دورك»)
function maybeGameOutcomeSound(game) {
  const st = game && game.state; if (!st) return;
  const me = myCode(); let sig = null, sound = null;
  if (st.status === 'finished') {
    const iWon = game.kind === 'huroof' && st.winnerTeam
      ? (st.teams || {})[me] === st.winnerTeam : st.winner === me;
    sig = 'fin:' + (st.winnerTeam || st.winner || '');
    sound = st.winner === 'draw' ? 'cheer' : iWon ? 'win' : 'lose';
  } else if (game.kind === 'quiz' && st.phase === 'reveal' && st.reveal) {
    sig = 'quiz:' + st.qIndex;
    sound = (st.reveal.gained[me] || 0) > 0 ? 'cheer' : 'wrong';
  } else if (game.kind === 'huroof' && st.lastResult
      && st.phase === 'pick') {
    const lr = st.lastResult;
    sig = 'huroof:' + lr.letter + ':' + (st.owner || []).join('');
    const myTeam = (st.teams || {})[me];
    sound = lr.correct && lr.team === myTeam ? 'cheer'
      : lr.correct ? 'wrong' : lr.team === myTeam ? 'wrong' : 'correct';
  }
  // تنبيه تشجيعي عند وصول الدور إليّ (مرة لكل انتقال دور)
  const turnSig = st.status === 'playing' && isMyGameTurn(game)
    ? 'turn:' + (st.turn || st.turnTeam || '') + ':' + (st.seq || '')
      + ':' + (st.phase || '') : null;
  if (turnSig && gameTurnSeen[game.id] !== turnSig) {
    const firstTurn = !(game.id in gameTurnSeen);
    gameTurnSeen[game.id] = turnSig;
    if (!firstTurn && !sig) playGameSound('turn');
  } else if (!turnSig) gameTurnSeen[game.id] = '';
  if (!sig || gameSoundSeen[game.id] === sig) return;
  const first = !(game.id in gameSoundSeen);
  gameSoundSeen[game.id] = sig;
  if (!first) playGameSound(sound); // فتح لعبة منتهية قديمة: بلا صوت
}
// عدّاد تنازلي في مكانه: يحدّث نص عنصر العدّاد فقط دون إعادة رسم
// الشاشة (كانت تهتز كل نصف ثانية)، مع تكة في آخر 5 ثوانٍ.
const countdownTicked = {};
function countdownHtml(deadline, fmt = 'secs', totalSecs = 0) {
  const secs = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  const label = fmt === 'mmss'
    ? Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0')
    : secs + ' ثانية';
  const bar = totalSecs > 0
    ? `<div class="timerbar"><div class="timerfill${secs <= 5 ? ' urgent' : ''}"
        data-deadline="${deadline}" data-total="${totalSecs}"
        style="width:${Math.min(100, secs / totalSecs * 100)}%"></div></div>` : '';
  return `<span class="game-countdown${secs <= 5 ? ' urgent' : ''}"
    data-deadline="${deadline}" data-fmt="${fmt}">⏱ ${label}</span>` + bar;
}
function updateGameCountdowns() {
  const els = document.querySelectorAll('.game-countdown[data-deadline]');
  for (const el of els) {
    const deadline = Number(el.dataset.deadline) || 0;
    const secs = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const label = el.dataset.fmt === 'mmss'
      ? '⏱ ' + Math.floor(secs / 60) + ':'
        + String(secs % 60).padStart(2, '0')
      : '⏱ ' + secs + ' ثانية';
    if (el.textContent !== label) el.textContent = label; // النص فقط
    el.classList.toggle('urgent', secs <= 5);
    // شريط الوقت المرافق يُحدَّث عرضه في مكانه أيضًا (بلا إعادة رسم)
    for (const fill of document.querySelectorAll(
        '.timerfill[data-deadline="' + deadline + '"]')) {
      const total = Number(fill.dataset.total) || 0;
      if (total > 0) fill.style.width =
        Math.max(0, Math.min(100, (deadline - Date.now()) / 1000
          / total * 100)) + '%';
      fill.classList.toggle('urgent', secs <= 5);
    }
    if (secs >= 1 && secs <= 5
        && countdownTicked[deadline] !== secs) {
      countdownTicked[deadline] = secs;
      playGameSound('tick');
    }
    // عند الصفر: رسم واحد أخير (إظهار زر إنهاء/انتهاء الوقت)
    if (secs === 0 && countdownTicked[deadline] !== 0) {
      countdownTicked[deadline] = 0;
      setTimeout(() => { try { renderGameView(); } catch (_) {} }, 60);
    }
  }
}
// مؤقتات: مسابقات (كشف إجابتي/كشف المضيف/التالي)، قلب ذاكرة، عدّاد
setInterval(() => {
  const now = Date.now();
  for (const game of gameList()) {
    const st = game.state;
    if (!st || st.status !== 'playing') continue;
    if (game.kind === 'quiz') {
      quizMaybeReveal(game);
      if (game.host === myCode()) {
        if (st.phase === 'question' && now > st.deadline + 2000)
          hostApplyMove(game, myCode(), { reveal:true });
        else if (st.phase === 'reveal' && now >= (st.revealUntil || 0))
          hostApplyMove(game, myCode(), { next:true });
      }
    }
    if (game.kind === 'rps') rpsMaybeReveal(game);
    // «حروف»: المضيف يعلن انتهاء وقت السؤال (30 ثانية) فينتقل الدور
    if (game.kind === 'huroof' && game.host === myCode()
        && st.phase === 'question' && st.question
        && now >= st.question.deadlineTs)
      hostApplyMove(game, myCode(), { action:'timeout' });
    if (game.solo) soloBotStep(game);
    if (game.solo && game.kind === 'drawguess'
        && now >= st.deadline) {
      // انتهاء وقت الرسم وحدك: تعادل وكشف الكلمة
      game.state = { ...st, status:'finished', winner:'draw',
        winnerCode:null, draw:true, revealedWord: game.private?.word || '',
        message:'انتهى الوقت 🎨' };
      game.status = 'finished'; recordGameScore(game); save(); render();
    }
    if (game.kind === 'memory' && st.flipped.length === 2
        && now >= st.revealUntil
        && (st.turn === myCode() || game.host === myCode()))
      doGameMove(game, { flipBack:true });
  }
  updateGameCountdowns(); // عدّاد حي في مكانه بلا إعادة رسم/اهتزاز
}, 500);

function gameStatusText(game) {
  if (G.isRemovedGameKind(game.kind))
    return G.REMOVED_GAME_KINDS[game.kind].message;
  const meta = G.GAME_KINDS[game.kind];
  if (game.status === 'invited')
    return '🎮 ' + gameName(game, game.host);
  if (game.status === 'waiting')
    return '⏳ ' + game.accepted.length + '/' + game.players.length;
  const st = game.state;
  if (!st) return gameKindLabel(game.kind);
  if (st.status === 'finished') {
    if (game.kind === 'huroof' && st.winnerTeam)
      return (st.winnerTeam === 1 ? '🟢' : '🔴') + ' ✓';
    return st.winner === 'draw' ? '🤝'
      : '✓ ' + gameName(game, st.winner);
  }
  if (game.kind === 'huroof')
    return (st.turnTeam === 1 ? '🟢' : '🔴')
      + (isMyGameTurn(game) ? ' 🎯 دورك' : '');
  if (game.kind === 'quiz')
    return (st.qIndex + 1) + '/' + st.questionIds.length;
  if (game.kind === 'rps') return '' + st.rpsRound;
  return isMyGameTurn(game) ? '🎯 دورك'
    : '⏳ ' + gameName(game, st.turn);
}
function renderGames() {
  const el = $('#gamesList'); if (!el) return;
  const KIND_HUES = [174, 16, 4, 45, 262, 200, 96, 330, 28, 140,
    222, 280, 36, 190, 120, 250, 55, 310, 160, 8, 130];
  const kinds = '<div class="gamekindgrid">' + G.GAME_KIND_LIST.map((kind, i) => {
    const m = G.GAME_KINDS[kind], rec = S.gameScores[kind];
    return `<div class="gamekindcard" style="--hue:${KIND_HUES[i % KIND_HUES.length]}">
      <div class="kindhead"><span class="kindicon">${m.icon}</span>
      <span class="kindname">${esc(gameKindLabel(kind))}</span>
      <button class="kindplay" data-game-new="${kind}">🎮 العب</button></div>
      <button class="btn small green kindsolo"
        data-game-solo="${kind}">العب وحدك 🤖</button>
      <div class="kinddesc">${m.desc} • ${m.min === m.max ? m.min + ' لاعبين'
        : m.min + '-' + m.max + ' لاعبين'}</div>
      <button class="btn small alt kindrules"
        data-game-rules="${kind}">؟ طريقة اللعب</button>
      ${rec ? `<div class="kindrec">🏆 نقاطي: فوز ${rec.wins} • خسارة ${rec.losses}
        • تعادل ${rec.draws} • نقاط ${rec.points}</div>` : ''}</div>`;
  }).join('') + '</div>';
  const active = gameList()
    .filter(g => normalizeGame(g)
      && (G.GAME_KINDS[g.kind] || G.isRemovedGameKind(g.kind)))
    .map(game => {
    if (G.isRemovedGameKind(game.kind)) {
      const rm = G.REMOVED_GAME_KINDS[game.kind];
      return `<div class="card">
        <div class="row"><b>${rm.icon} ${rm.label}</b>
        <span class="rowbtns">
        <button class="btn small danger" data-game-remove="${game.id}">حذف</button>
        </span></div>
        <div class="muted">${game.players.map(p => esc(gameName(game, p.code))).join('، ')}</div>
        <div class="muted">${esc(rm.message)}</div></div>`;
    }
    const m = G.GAME_KINDS[game.kind];
    return `<div class="card gameactivecard${game.status === 'invited' ? ' warn' : ''}">
      <div class="row"><b>${m.icon} ${esc(gameKindLabel(game.kind))}</b>
      <span class="rowbtns">
      ${game.status === 'invited'
        ? `<button class="btn small green" data-game-accept="${game.id}">قبول</button>
           <button class="btn small danger" data-game-decline="${game.id}">رفض</button>`
        : `<button class="btn small" data-game-open="${game.id}">فتح</button>`}
      </span></div>
      <div class="muted">${game.solo
        ? '🤖 وحدك ضد الروبوت • ' + (G.SOLO_DIFFICULTIES[game.difficulty]?.label || '')
        : game.players.map(p => esc(gameName(game, p.code))).join('، ')}</div>
      <div class="muted">${esc(gameStatusText(game))}</div></div>`;
  }).join('');
  const mineCount = gameList().filter(g => normalizeGame(g)
    && (G.GAME_KINDS[g.kind] || G.isRemovedGameKind(g.kind))).length;
  const showMine = ui.gamesSection == null ? mineCount > 0
    : ui.gamesSection === 'mine';
  const tabs = `<div class="gamestabs" role="tablist">
    <button class="btn ${showMine ? '' : 'alt'}" data-games-section="mine">
      🎯 ألعابي${mineCount ? ' (' + mineCount + ')' : ''}</button>
    <button class="btn ${showMine ? 'alt' : ''}" data-games-section="new">
      ✨ ألعاب جديدة</button></div>`;
  el.innerHTML = tabs + (showMine
    ? '<p class="muted">ألعاب بدأتها ولم تكتمل — اضغط «فتح» '
      + 'للإكمال من حيث توقفت.</p>'
      + (active || '<div class="card note">لا توجد ألعاب جارية الآن. '
        + 'ابدأ من «ألعاب جديدة» ✨</div>')
    : '<p class="muted">اختر لعبة وابدأ مع صديق أو وحدك 🤖</p>' + kinds)
    + `<div class="card note">${esc(P.GAME_LIMITS_TEXT)}</div>`;
}
function renderGameBanner() {
  const bar = $('#gameBanner'); if (!bar) return;
  const now = Date.now();
  const schedule = ms => {
    clearTimeout(gameBannerTimer);
    gameBannerTimer = ms == null ? null
      : setTimeout(renderGameBanner, Math.max(50, ms));
  };
  if (call.state !== 'idle' || gcall.state !== 'idle') {
    bar.hidden = true; // شريط المكالمة أولى من شريط اللعبة
    gameBannerShownKey = ''; schedule(null); return;
  }
  // دعوة غير مُسكتة أولًا (تبقى في قائمة الألعاب بعد «لاحقًا»)
  const invite = gameList().find(g => g.status === 'invited'
    && G.GAME_KINDS[g.kind] && ui.gameId !== g.id
    && !gameBannerSnoozed.has(gameBannerInviteKey(g)));
  if (invite) {
    gameBannerShownKey = gameBannerInviteKey(invite);
    gameBannerMsgShownAt = 0; schedule(null);
    bar.hidden = false;
    bar.innerHTML = `<span>🎮 ${esc(gameName(invite, invite.host))}
      يدعوك إلى «${esc(gameKindLabel(invite.kind))}»</span>
      <button class="btn green" data-game-accept="${invite.id}">قبول واللعب</button>
      <button class="btn alt"
        data-game-banner-dismiss="${esc(gameBannerInviteKey(invite))}">لاحقًا</button>
      <button class="btn danger" data-game-decline="${invite.id}">رفض</button>`;
    return;
  }
  // دوري في لعبة أخرى: يختفي وحده بعد ~25ث من ظهوره (يُسكت
  // هذا الـseq فقط) ثم يظهر التنبيه التالي إن وُجد.
  for (;;) {
    const myTurn = gameList().find(g => G.GAME_KINDS[g.kind]
      && isMyGameTurn(g) && ui.gameId !== g.id
      && !gameBannerSnoozed.has(gameBannerTurnKey(g)));
    if (!myTurn) break;
    const key = gameBannerTurnKey(myTurn);
    if (gameBannerShownKey !== key) {
      gameBannerShownKey = key; gameBannerShownAt = now;
    }
    const left = 25000 - (now - gameBannerShownAt);
    if (left <= 0) { gameBannerSnoozed.add(key); continue; }
    gameBannerMsgShownAt = 0; schedule(left + 50);
    bar.hidden = false;
    bar.innerHTML = `<span>🎯 دورك في «${esc(gameKindLabel(myTurn.kind))}»</span>
      <button class="btn green" data-game-open="${myTurn.id}">العب الآن</button>
      <button class="btn alt"
        data-game-banner-dismiss="${esc(key)}">لاحقًا</button>`;
    return;
  }
  gameBannerShownKey = '';
  if (gameBannerMsg) {
    if (!gameBannerMsgShownAt) gameBannerMsgShownAt = now;
    const left = 15000 - (now - gameBannerMsgShownAt);
    if (left <= 0) { setGameBannerMsg(''); schedule(null); bar.hidden = true; return; }
    schedule(left + 50);
    bar.hidden = false;
    bar.innerHTML = `<span>${esc(gameBannerMsg)}</span>
      <button class="btn alt" data-game-banner-dismiss="msg">حسنًا</button>`;
    return;
  }
  schedule(null); bar.hidden = true;
}
// إنشاء لعبة: اختيار اللعبة ثم اللاعبين (جهة/دردشة/مجموعة/قسم الألعاب)
function openGameCreate(opts = {}) {
  let kind = opts.kind || null;
  const stepKind = () => openGroupModal('🎮 اختر لعبة',
    G.GAME_KIND_LIST.map(k => {
      const m = G.GAME_KINDS[k];
      return `<button class="btn alt pickrow" data-game-kind="${k}">
        ${m.icon} ${esc(gameKindLabel(k))} — ${m.desc}</button>`;
    }).join(''), []);
  const stepPlayers = () => {
    const m = G.GAME_KINDS[kind];
    const pool = opts.group
      ? opts.group.members.filter(x => x.code !== myCode() && !isBlocked(x.code))
      : S.contacts.filter(c => !isBlocked(c.code));
    const preselect = opts.peer ? [opts.peer]
      : pool.slice(0, m.max - 1).map(p => p.code);
    const extra = kind === 'wordguess'
      ? `<input type="text" id="gameWord" maxlength="10"
           placeholder="كلمتك السرية (عربية حرفان-10 حروف، أو اتركها لكلمة من القائمة)">
         <div class="note">أنت المضيف صاحب الكلمة، والباقون يخمنون.
         الكلمة لا تُرسل لهم أبدًا.</div>`
      : kind === 'huroof'
      ? `<div class="note">⬢ فريقان بالتناوب بترتيب اختيارك: أنت
         والمختارون في المواضع الفردية <b>🟢 أخضر</b> (يصل أعلى
         اللوحة بأسفلها)، والباقون <b>🔴 أحمر</b> (يصل يمينها
         بيسارها). أنت المضيف والحكم. من 2 إلى 8 لاعبين.</div>`
      : kind === 'quiz'
      ? `<div class="note">قسم الأسئلة:</div>
         ${Object.entries(G.QUIZ_CATEGORIES).map(([v, label]) =>
           `<label class="checkrow"><input type="radio" name="gameCat"
             value="${v}"${v === 'all' ? ' checked' : ''}><span>${label}</span></label>`).join('')}`
      : '';
    openGroupModal(m.icon + ' ' + gameKindLabel(kind) + ' — اختر اللاعبين',
      `<div class="note">${m.desc}. عدد اللاعبين معك من ${m.min} إلى ${m.max}.
       المحظورون لا يُدعون.</div>` + extra
      + (pool.length ? pool.map(p => `<label class="checkrow">
          <input type="checkbox" name="gamePlayer" value="${p.code}"
            data-name="${esc(p.name)}"
            ${preselect.includes(p.code) ? 'checked' : ''}>
          <span>👤 ${esc(p.name)}</span></label>`).join('')
        : '<p class="muted">لا جهات متاحة. أضف جهات أولًا.</p>'),
      [{ label:'إرسال الدعوة 🎮', fn:() => {
        const chosen = [...document.querySelectorAll(
          'input[name=gamePlayer]:checked')];
        const others = chosen.map(el =>
          ({ code: el.value, name: el.dataset.name }));
        if (others.length < m.min - 1 || others.length > m.max - 1) {
          alert('اختر من ' + (m.min - 1) + ' إلى ' + (m.max - 1)
            + ' لاعبين آخرين'); return;
        }
        const word = kind === 'wordguess'
          ? ($('#gameWord')?.value || '').trim() : '';
        if (word && !G.isValidGuessWord(word)) {
          alert('الكلمة عربية من حرفين إلى 10 حروف'); return;
        }
        const category = kind === 'quiz'
          ? document.querySelector('input[name=gameCat]:checked')?.value
          : 'all';
        closeGroupModal();
        createGame(kind, others,
          { groupId: opts.group?.groupId || '', word, category });
      } }]);
  };
  if (kind) stepPlayers(); else stepKind();
  // أزرار اختيار اللعبة داخل النافذة (تفويض لمرة واحدة لكل فتح)
  $('#groupModalBody').onclick = e => {
    const btn = e.target.closest('[data-game-kind]');
    if (btn) { kind = btn.dataset.gameKind; stepPlayers(); }
  };
}
function openGame(gameId) {
  try {
    const game = normalizeGame(S.games[gameId]);
    if (!game) return;
    if (!G.GAME_KINDS[game.kind] && !G.isRemovedGameKind(game.kind))
      throw new Error('unknown game kind');
    ui.gameId = gameId; ui.chatPeer = null; ui.chatGroup = null;
    setGameBannerMsg('');
    render();
    if (game.kind === 'okey') requestOkeyLandscape();
  } catch (err) { gameError(err); }
}
function huroofTeamsHtml(game) {
  const st = game.state || {};
  const teams = st.teams && Object.keys(st.teams).length
    ? st.teams : G.huroofTeams(game.players);
  const counts = st.teamScores || { 1:0, 2:0 };
  return '<div class="scoreboard">' + [1, 2].map(team => {
    const names = game.players.filter(p => teams[p.code] === team)
      .map(p => esc(gameName(game, p.code))
        + (game.accepted.includes(p.code) ? '' : ' ⏳')).join('، ');
    const turn = st.status === 'playing' && st.turnTeam === team;
    const won = st.status === 'finished' && st.winnerTeam === team;
    const lost = st.status === 'finished' && st.winnerTeam
      && st.winnerTeam !== team;
    return `<span class="chip huroofteam${team}${turn ? ' turn' : ''}${
      won ? ' won' : lost ? ' lost' : ''}">
      ${team === 1 ? '🟢' : '🔴'}
      <span class="cellcount">${counts[team] || 0}</span>${won
        ? '<span class="winbadge">✓</span>' : ''}<br>
      <small>${names}</small></span>`;
  }).join('') + '</div>';
}
function scoreboardHtml(game) {
  const st = game.state || {};
  if (game.kind === 'huroof') return huroofTeamsHtml(game);
  if (game.kind === 'baloot') return balootTeamsHtml(game);
  return '<div class="scoreboard">' + game.players.map(p => {
    const pts = st.scores ? (st.scores[p.code] || 0) : 0;
    const won = st.status === 'finished' && st.winner === p.code;
    const lost = st.status === 'finished' && st.winner
      && st.winner !== 'draw' && st.winner !== p.code;
    return `<span class="chip${st.turn === p.code
      && st.status === 'playing' ? ' turn' : ''}${
      won ? ' won' : lost ? ' lost' : ''}">
      ${esc(gameName(game, p.code))} ${pts}${won
        ? '<span class="winbadge">✓</span>' : ''}${game.accepted
        .includes(p.code) ? '' : ' ⏳'}</span>`;
  }).join('') + '</div>';
}
// v1.37: شرح «؟ طريقة اللعب» لكل لعبة (النصوص في games.js
// GAME_RULES) — نافذة بخط كبير وزر إغلاق واضح.
function showGameRules(kind) {
  const meta = G.GAME_KINDS[kind] || G.REMOVED_GAME_KINDS[kind];
  const body = G.GAME_RULES[kind];
  if (!meta || !body) return;
  $('#groupModalTitle').textContent =
    '؟ طريقة لعب ' + meta.icon + ' ' + gameKindLabel(kind);
  $('#groupModalBody').innerHTML =
    `<div class="gamerules">${esc(body)}</div>`;
  const box = $('#groupModalBtns');
  box.innerHTML = '<button class="btn" data-gmodal="close">إغلاق</button>';
  box.querySelector('[data-gmodal]').onclick = closeGroupModal;
  $('#groupModal').hidden = false;
}
let okeyDragActive = false, renderDeferredForDrag = false;
function renderGameView() {
  // v1.48: never rebuild the rack mid-drag (flicker/vanishing).
  if (okeyDragActive) { renderDeferredForDrag = true; return; }
  try { renderGameViewInner(); } catch (err) { gameError(err); }
}
function renderGameViewInner() {
  const view = $('#gameView'); if (!view) return;
  const game = normalizeGame(ui.gameId && S.games[ui.gameId]);
  const okeyBefore = game && game.kind === 'okey'
    ? captureOkeyLayout() : null;
  syncGameHeader(game);
  if (!game) { view.hidden = true; return; }
  if (G.isRemovedGameKind(game.kind)) {
    const rm = G.REMOVED_GAME_KINDS[game.kind];
    view.hidden = false; $('#tabs').hidden = true;
    $('#gameTitle').textContent = rm.icon + ' ' + rm.label;
    $('#gameSub').textContent = rm.message;
    $('#gameBody').innerHTML = `<div class="gamefit"><div class="gamefit-inner">
      <div class="card center">
      <p>${esc(rm.message)}</p>
      <button class="btn danger" data-game-remove="${game.id}">حذف هذه اللعبة</button>
      </div></div></div>`;
    fitGameToScreen();
    return;
  }
  if (!G.GAME_KINDS[game.kind]) throw new Error('unknown game kind');
  view.hidden = false; $('#tabs').hidden = true;
  const m = G.GAME_KINDS[game.kind];
  $('#gameTitle').textContent = m.icon + ' ' + gameKindLabel(game.kind);
  $('#gameSub').textContent = (game.solo
    ? '🤖 ' + (G.SOLO_DIFFICULTIES[game.difficulty]?.label || '') + ' • '
    : '') + gameStatusText(game);
  if (game.kind === 'okey') { // الترويسة مخفية بصريًا في وضع الطاولة
    $('#gameTitle').textContent = '🀄';
    $('#gameSub').textContent = '';
  }
  const body = $('#gameBody');
  // أوكي: الأسماء والنقاط على لوحات الطاولة، بلا شريط نصي فوقها
  let html = game.kind === 'okey' && game.state
    && (game.state.status === 'playing'
      || game.state.status === 'finished')
    ? '' : scoreboardHtml(game);
  if (game.status === 'invited') {
    html += `<div class="card center"><p>${m.icon} ${game.players.map(p =>
        esc(gameName(game, p.code))).join('، ')}</p>
      <button class="btn green" data-game-accept="${game.id}">✓ قبول</button>
      <button class="btn danger" data-game-decline="${game.id}">✗ رفض</button></div>`;
  } else if (game.status === 'waiting') {
    html += `<div class="card center"><p>⏳
      ${game.accepted.length}/${game.players.length}</p>
      ${game.host === myCode() && game.accepted.length >= m.min
        && game.accepted.length < game.players.length
        ? `<button class="btn" data-game-start="${game.id}">
           ▶️ بدء</button>` : ''}</div>`;
  } else {
    html += gameBoardHtml(game);
    const st = game.state;
    if (st && st.status === 'finished' && game.kind !== 'okey') {
      const draw = st.winner === 'draw' && !st.winnerTeam;
      const iWon = game.kind === 'huroof' && st.winnerTeam
        ? (st.teams || {})[myCode()] === st.winnerTeam
        : game.kind === 'baloot' && st.winner && st.winner !== 'draw'
        ? game.players.findIndex(p => p.code === st.winner) % 2
          === game.players.findIndex(p => p.code === myCode()) % 2
        : st.winner === myCode();
      const icon = draw ? '🤝'
        : game.kind === 'huroof' && st.winnerTeam
          ? (st.winnerTeam === 1 ? '🟢' : '🔴')
            + '<span class="winbadge">✓</span>'
          : '<span class="winbadge">✓</span> <span class="winname">'
            + esc(game.kind === 'baloot'
              ? game.players.filter((p, i) => i % 2
                  === game.players.findIndex(
                    x => x.code === st.winner) % 2)
                  .map(p => gameName(game, p.code)).join('، ')
              : gameName(game, st.winner)) + '</span>';
      html += `<div class="card center gamefinish${
        draw ? '' : iWon ? ' won' : ' lost'}">
        <div class="finishicon">${icon}</div>
        ${!game.solo && game.pendingRematchBy && game.pendingRematchBy !== myCode()
          ? '<p>🔁؟</p>' : ''}
        <button class="btn green" data-game-rematch="${game.id}"
          aria-label="جولة جديدة" title="جولة جديدة">🔁</button>
        ${game.pendingRematchBy && game.pendingRematchBy !== myCode()
          ? `<button class="btn danger" data-game-decline="${game.id}"
             aria-label="رفض" title="رفض">✗</button>` : ''}</div>`;
    }
  }
  // v43: كل لعبة على شاشة واحدة — المحتوى داخل gamefit ويُصغَّر
  // عند الحاجة (fitGameToScreen) بدل تمرير الصفحة. طاولة الأوكي
  // أثناء اللعب/الانتهاء بملء الشاشة أصلًا فلا تُغلَّف ولا تُصغَّر.
  const okeyTable = game.kind === 'okey' && game.state
    && (game.state.status === 'playing'
      || game.state.status === 'finished');
  body.innerHTML = okeyTable ? html
    : `<div class="gamefit"><div class="gamefit-inner">${html}</div></div>`;
  if (!okeyTable) fitGameToScreen();
  syncGameSoundBtn();
  maybeGameOutcomeSound(game);
  if (game.kind === 'okey') animateOkeyTransition(game, okeyBefore);
  wireOkeyDrag(game);
  bindDrawCanvas(game);
  bindCarromAim(game);
}
function gameBoardHtml(game) {
  const st = game.state;
  if (!st) return '';
  switch (game.kind) {
    case 'tictactoe': {
      const myMark = st.marks[myCode()];
      const markCls = m => m === 'X' ? 'mark-x' : m === 'O' ? 'mark-o' : '';
      const turnMark = st.status === 'playing' ? st.marks[st.turn] : '';
      return `<p class="center"><b class="ttt-mark ${markCls(myMark)}">${myMark}</b>${turnMark
        ? ` <span class="ttt-turn ${markCls(turnMark)}">دور ${turnMark}</span>` : ''}</p>
        <div class="gamegrid tttgrid" style="grid-template-columns:repeat(3,1fr)">
        ${st.board.map((v, i) => `<button data-gmove="cell" data-v="${i}"
          class="${markCls(v)}${st.line?.includes(i) ? ' win' : ''}"
          aria-label="${v ? v : 'خلية فارغة'}"
          ${v || !isMyGameTurn(game) ? 'disabled' : ''}>${v || ''}</button>`).join('')}
        </div>`;
    }
    case 'connect4': {
      return `<p class="center">${st.marks[myCode()] === 'R' ? '🔴' : '🟡'}</p>
        <div class="gamegrid c4grid">
        ${st.board.map((v, i) => `<button data-gmove="col"
          data-v="${i % G.C4_COLS}" class="${st.line?.includes(i) ? 'win' : ''}"
          ${!isMyGameTurn(game) ? 'disabled' : ''}>${v === 'R' ? '🔴' : v === 'Y' ? '🟡' : '⚪'}</button>`).join('')}
        </div>`;
    }
    case 'memory': {
      const board = G.memoryBoard(st.seed);
      return `<p class="center">🧩 ${st.matched.length / 2}</p>
        <div class="gamegrid memgrid">
        ${board.map((sym, i) => {
          const open = st.matched.includes(i) || st.flipped.includes(i);
          return `<button data-gmove="mem" data-v="${i}"
            class="${st.matched.includes(i) ? 'win' : ''}"
            ${open || !isMyGameTurn(game) ? 'disabled' : ''}>${open ? sym : '❔'}</button>`;
        }).join('')}</div>`;
    }
    case 'rps': {
      const r = game.rps;
      const me = myCode();
      const opp = game.players.find(p => p.code !== me);
      const handOf = c => ({ rock:'✊', paper:'✋', scissors:'✌️' }[c] || '❔');
      const nameOf = c => ({ rock:'حجرة', paper:'ورقة', scissors:'مقص' }[c] || '');
      const badge = code => st.lastRound && st.lastRound.winner === code
        ? '<span class="winbadge">✓</span>' : '';
      const sideCls = code => !st.lastRound
        || st.lastRound.winner === 'draw' ? ''
        : st.lastRound.winner === code ? ' win' : ' lose';
      const last = st.lastRound ? `<div class="rpsversus">
        <div class="rpsside opp${sideCls(opp && opp.code)}">${badge(opp && opp.code)}
          <b>${esc(opp ? gameName(game, opp.code) : '')}</b>
          <span class="rpshand">${handOf(opp && st.lastRound.choices[opp.code])}</span></div>
        ${st.lastRound.winner === 'draw'
          ? '<span class="rpsvs">🤝</span>' : ''}
        <div class="rpsside mine${sideCls(me)}">${badge(me)}
          <span class="rpshand">${handOf(st.lastRound.choices[me])}</span>
          <b>${esc(gameName(game, me))}</b></div></div>` : '';
      const waiting = r && r.myChoice
        ? `<div class="rpsversus">
           <div class="rpsside opp">
           <b>${esc(opp ? gameName(game, opp.code) : '')}</b>
           <span class="rpshand">⏳</span></div>
           <div class="rpsside mine">
           <span class="rpshand">${handOf(r.myChoice)}</span>
           <b>${esc(gameName(game, me))}</b></div></div>` : '';
      return last + waiting + (st.status === 'playing' && !(r && r.myChoice)
        ? `<div class="rpschoices">${G.RPS_CHOICES.map(c =>
            `<button class="btn rpschoice" data-gmove="rps" data-v="${c}"
             aria-label="${nameOf(c)}">
             <span class="rpshand">${handOf(c)}</span>${nameOf(c)}</button>`).join('')}</div>` : '');
    }
    case 'dice': {
      return game.players.map(p => {
        const pos = st.positions[p.code] || 0;
        return `<div class="dicetrack"><div class="lane">
          <b style="min-width:90px">${esc(gameName(game, p.code))}</b>
          <div class="bar"><div class="fill" style="width:${pos / G.DICE_TARGET * 100}%"></div></div>
          <span>${pos}/${G.DICE_TARGET}</span></div></div>`;
      }).join('')
      + (st.lastRoll ? `<p class="center">🎲 ${st.lastRoll.value}${st.lastRoll.value === 6 ? ' ⭐' : ''}</p>` : '')
      + (isMyGameTurn(game)
        ? '<div class="bigbtns"><button class="btn" data-gmove="roll" aria-label="ارمِ النرد">🎲</button></div>'
        : '');
    }
    case 'wordguess': return wordguessHtml(game);
    case 'quiz': return quizHtml(game);
    case 'huroof': return huroofHtml(game);
    case 'colorcards': return colorcardsHtml(game);
    case 'okey': return okeyHtml(game);
    case 'mathrace': return mathraceHtml(game);
    case 'numguess': return numguessHtml(game);
    case 'highcard': return highcardHtml(game);
    case 'baloot': return balootHtml(game);
    case 'carrom': return carromHtml(game);
    default: return newGameHtml(game);
  }
}
function wordguessHtml(game) {
  const st = game.state;
  const isHost = game.host === myCode();
  const pattern = isHost && game.private?.word
    ? [...game.private.word].map(ch =>
        st.guessed.includes(ch) ? ch : 'ـ').join(' ')
    : Array.from({ length: st.wordLength }, (_, i) => 'ـ').join(' ');
  // النمط الحقيقي يأتي من الحروف الصحيحة المخمنة ومواضعها عند المضيف؛
  // عند المخمّن نعرض الحروف الصحيحة المعروفة دون ترتيب الكلمة الكامل
  // إن لم يبث المضيف المواضع. المضيف يبث pattern في الحالة العامة.
  const shown = st.pattern || pattern;
  const letters = 'ابتثجحخدذرزسشصضطظعغفقكلمنهويةؤئءآأإ';
  const gallows = ['😀','😐','😟','😧','😨','😱','💀'][st.wrong.length] || '💀';
  return `<p class="center">${gallows} ${st.wrong.length}/${G.WORDGUESS_MAX_WRONG}
    ${st.wrong.length ? '✗ ' + st.wrong.join(' ') : ''}</p>
    <div class="wordpattern">${esc(shown)}</div>
    ${isHost ? `<p class="center">🔒 ${esc(game.private?.word || '')}</p>`
    : st.status === 'playing' ? (isMyGameTurn(game)
      ? '<p class="center">🎯 دورك</p>'
      : `<p class="center">⏳ ${esc(gameName(game, st.turn))}</p>`) : ''}
    ${!isHost && st.status === 'playing'
      ? `<div class="lettergrid">${[...letters].map(ch =>
          `<button data-gmove="letter" data-v="${ch}"
            ${st.guessed.includes(ch) || st.wrong.includes(ch)
              || !isMyGameTurn(game) ? 'disabled' : ''}>${ch}</button>`).join('')}
         </div>` : ''}`;
}
function quizHtml(game) {
  const st = game.state;
  if (!quizBank) return '<p class="center">⏳</p>';
  if (st.bankVersion !== quizBank.bankVersion)
    return '<p class="center">⚠️ حدّث التطبيق</p>';
  const qid = st.questionIds[Math.min(st.qIndex, st.questionIds.length - 1)];
  const q = quizBank.questions.find(x => x.id === qid);
  if (!q) return '<p class="center">⚠️</p>';
  const order = G.quizChoiceOrder(st.seed, q);
  const myAns = game.quizMyAnswer && game.quizMyAnswer.qIndex === st.qIndex
    ? game.quizMyAnswer.choice : null;
  let head = `<div class="center">${st.qIndex + 1}/${st.questionIds.length}
    • ${esc(G.QUIZ_CATEGORIES[q.cat] || '')}
    ${st.phase === 'question' ? '• ' + countdownHtml(st.deadline, 'secs', 15) : ''}</div>
    <div class="card quizq"><b>${esc(q.q)}</b></div>
    ${st.answered.length ? `<p class="muted center answeredline">✓ ${st.answered.map(c =>
      esc(gameName(game, c))).join('، ')}</p>` : ''}`;
  const opts = order.map(origIdx => {
    let cls = 'btn alt quizopt';
    if (st.phase === 'reveal' || st.status === 'finished') {
      if (origIdx === q.answer) cls = 'btn quizopt correct';
      else if (origIdx === myAns) cls = 'btn quizopt wrong';
    } else if (origIdx === myAns) cls = 'btn quizopt';
    return `<button class="${cls}" data-gmove="quiz" data-v="${origIdx}"
      ${myAns != null || st.phase !== 'question' ? 'disabled' : ''}>
      ${esc(q.choices[origIdx])}${origIdx === myAns ? ' ✓' : ''}</button>`;
  }).join('');
  let tail = '';
  if (st.phase === 'reveal' && st.reveal)
    tail = `<p class="center">${game.players.map(p =>
      esc(gameName(game, p.code)) + ' +' + (st.reveal.gained[p.code] || 0))
      .join(' • ')}</p>`;
  return head + `<div class="quizopts">${opts}</div>` + tail;
}

function huroofHtml(game) {
  const st = game.state, me = myCode();
  const myTurn = isMyGameTurn(game);
  let html = '', side = '';
  if (st.status === 'playing')
    html += `<div class="huroofturn team${st.turnTeam}">${
      st.turnTeam === 1 ? '🟢' : '🔴'}${myTurn ? ' 🎯 دورك' : ''}</div>`;
  // خلية نحل حقيقية v45: dir=ltr لمطابقة إحداثيات (r,c) والجيران.
  // pitch أفقي = hexw تمامًا وعمودي = ‎0.75*hexh (متلامسة، والخط
  // الأسود من تصغير ‎97% في CSS). الحدود سداسيات كاملة في نفس
  // الشبكة المائلة x=(c+r/2+1)*hexw، y=(r+1)*0.75*hexh:
  // أخضر صف r=-1 (c=0..5) وr=5 (c=-1..4)، أحمر عمود c=-1 وc=5
  // (r=0..4 لكلٍّ) — فيصل كل فريق جهتَيه بصريًا كما في القواعد.
  const qCell = st.question ? st.question.cell : -1;
  const hexPos = (r, c) => `left:calc(${c + (r & 1 ? 0.5 : 0) + 1} * var(--hexw));`
    + `top:calc(${r + 1} * var(--hexh) * 0.75)`;
  const borders = [
    ...[0, 1, 2, 3, 4].map(c => [-1, c, 'green']),
    ...[0, 1, 2, 3, 4].map(c => [5, c, 'green']),
    ...[0, 1, 2, 3, 4].map(r => [r, -1, 'red']),
    ...[0, 1, 2, 3, 4].map(r => [r, 5, 'red']),
  ].map(([r, c, cls]) => `<div class="hexborder ${cls}" aria-hidden="true"
      style="${hexPos(r, c)}"></div>`).join('');
  const boardHtml = '<div class="huroofwrap"><div class="huroofboard" dir="ltr">'
    + borders
    + st.board.map((letter, i) => {
    const r = Math.floor(i / 5), c = i % 5;
    const owner = st.owner[i];
    const canPick = st.status === 'playing' && st.phase === 'pick'
      && myTurn && owner === 0;
    return `<button class="hexcell${owner ? ' team' + owner : ''}${
        i === qCell ? ' asking' : ''}${canPick ? ' pickable' : ''}"
      data-gmove="huroofpick"
      data-v="${i}" ${canPick ? '' : 'disabled'}
      style="${hexPos(r, c)}"
      aria-label="حرف ${esc(letter)}">${esc(letter)}</button>`;
  }).join('') + '</div></div>';
  if (st.lastResult && st.phase === 'pick') {
    const lr = st.lastResult;
    side += `<div class="huroofresult ${lr.correct ? 'ok' : 'bad'}">${lr.correct ? '✓' : '✗'}
      <b>${esc(lr.choices[lr.correctIndex] || '')}</b></div>`;
  }
  if (st.phase === 'question' && st.question) {
    const q = st.question;
    side += `<div class="huroofq"><div class="qhead">
        <span class="qletter">${esc(q.letter)}</span>
        <span class="qtext">${esc(q.text)}</span></div>
      ${countdownHtml(q.deadlineTs, 'secs', G.HUROOF_SECONDS || 30)}
      <div class="huroofopts">`
      + q.choices.map((choice, i) =>
        `<button class="huroofopt" data-gmove="huroofanswer"
          data-v="${i}" ${myTurn ? '' : 'disabled'}>
          <span class="optchip">${'أبجد'[i] || i + 1}</span>
          <span>${esc(choice)}</span></button>`
        ).join('') + '</div></div>';
    if (game.host === me && !game.solo)
      side += `<div class="card center huroofjudge"><b>⚖️</b>
        <div class="bigbtns">
          <button class="btn green" data-gmove="huroofjudge" data-v="1"
            aria-label="صحيحة">✓</button>
          <button class="btn danger" data-gmove="huroofjudge" data-v="0"
            aria-label="خاطئة">✗</button></div></div>`;
  }
  // v43: اللوحة والسؤال جنبًا إلى جنب بالعرض، ومكدّسان مضغوطين بالطول
  return html + `<div class="huroofmain${st.phase === 'question'
      && st.question ? ' hasq' : ''}">${boardHtml}`
    + (side ? `<div class="huroofside">${side}</div>` : '') + '</div>';
}
function cardLabel(card) {
  return G.CARD_VALUE_LABELS[card.value] || card.value;
}
// ---------- أونو: بطاقات واقعية (واجهة فقط، الحركات كما هي) ----------
// وجه البطاقة: إطار أبيض، لون مشبع، بيضاوي أبيض مائل كبير،
// رقم/رمز كبير مفرّغ بمحيط، ومؤشرا ركنين. البرية سوداء
// بأربعة ألوان، +٤ و+٢ وتخطي ⊘ وعكس ⇄.
const UNO_SYMBOL = { skip:'⊘', reverse:'⇄', '+2':'+2', '+4':'+4',
  wild:'' };
const unoSymbol = card => UNO_SYMBOL[card.value] !== undefined
  ? UNO_SYMBOL[card.value] : String(card.value);
const unoAria = card => (G.CARD_COLOR_LABELS[card.color] || '')
  + ' ' + ({ skip:'تخطي', reverse:'عكس', '+2':'+٢', '+4':'برية +٤',
    wild:'برية' }[card.value] || card.value);
function unoFaceInner(card) {
  const sym = unoSymbol(card);
  const corner = card.value === 'wild'
    ? '<span class="uno-quad"></span>' : esc(sym);
  return `<span class="uno-corner tl">${corner}</span>
    <span class="uno-oval"><span class="uno-main">${esc(sym)}</span></span>
    <span class="uno-corner br">${corner}</span>`;
}
function unoBackInner() {
  return '<span class="uno-back-oval"><span class="uno-back-text">'
    + 'ONO</span></span>';
}
function colorcardsHtml(game) {
  const st = game.state;
  const me = myCode();
  const myTurn = isMyGameTurn(game);
  const top = st.discardTop;
  const playing = st.status === 'playing';
  // اليد مرتبة: لون ثم قيمة، والبرية أخيرًا
  const colorOrd = { red:0, yellow:1, green:2, blue:3, wild:4 };
  const valOrd = v => /^[0-9]$/.test(v) ? Number(v)
    : { skip:10, reverse:11, '+2':12, wild:13, '+4':14 }[v] ?? 15;
  const hand = [...(game.myHand || [])].sort((a, b) =>
    (colorOrd[a.color] ?? 9) - (colorOrd[b.color] ?? 9)
    || valOrd(a.value) - valOrd(b.value));
  const canDraw = playing && myTurn && !st.drawnPending;
  // الخصوم: ظهور بطاقات ONO وعددها، وتوهج صاحب الدور
  const opponents = game.players.filter(pl => pl.code !== me)
    .map(pl => {
      const n = (st.counts || {})[pl.code] ?? 0;
      const backs = Array.from({ length: Math.min(3, Math.max(1, n)) },
        (_, i) => `<span class="uno-miniback" style="--i:${i}">`
          + unoBackInner() + '</span>').join('');
      return `<div class="uno-opp${st.turn === pl.code && playing
          ? ' turn' : ''}">
        <div class="uno-opp-backs" dir="ltr">${n ? backs : '—'}</div>
        <div class="uno-opp-name">${esc(gameName(game, pl.code))}
          <span class="uno-count${n === 1 ? ' last' : ''}">${n}${
            n === 1 ? ' أونو!' : ''}</span></div></div>`;
    }).join('');
  let html = `<div class="unotable">
    <div class="uno-opponents">${opponents}</div>
    <div class="uno-piles" dir="ltr">
      <div class="uno-pilewrap">
        <button class="playcard unocard uno-drawpile" data-gmove="drawcard"
          ${canDraw ? '' : 'disabled'}
          aria-label="اسحب بطاقة من الرزمة">${unoBackInner()}
          <span class="uno-deckcount">${st.deckCount ?? 0}</span></button>
        <div class="uno-pilelabel">${canDraw ? 'اسحب 👆' : 'الرزمة'}</div>
      </div>
      <div class="uno-mid">
        <div class="uno-current ${st.currentColor}">
          <span class="uno-dot"></span>اللون: ${
            G.CARD_COLOR_LABELS[st.currentColor] || ''}</div>
        <div class="uno-direction" title="اتجاه اللعب">
          <span class="uno-dir-arrow">${st.direction === 1 ? '↻' : '↺'}</span>
          الاتجاه</div>
        <div class="uno-turnnote">${playing
          ? (myTurn ? '🎯 دورك — العب بطاقة مضيئة'
            : '⏳ دور ' + esc(gameName(game, st.turn)))
          : ''}</div>
      </div>
      <div class="uno-pilewrap">
        <div class="uno-discardstack">
          <span class="playcard unocard uno-under"></span>
          <span class="playcard unocard ${top.color} uno-top"
            role="img" aria-label="أعلى بطاقة: ${esc(unoAria(top))}">${
            unoFaceInner(top)}</span>
        </div>
        <div class="uno-pilelabel">المرمية</div>
      </div>
    </div>`;
  if (playing) {
    if (game.pendingWild) {
      html += `<div class="uno-wildpick"><b>🎨 اختر اللون الجديد</b>
        <div class="uno-wildcolors">${G.CARD_COLORS.map(c =>
          `<button class="uno-colorbtn ${c}" data-gmove="wildcolor"
            data-v="${c}" aria-label="${G.CARD_COLOR_LABELS[c]}">
            ${G.CARD_COLOR_LABELS[c]}</button>`).join('')}</div></div>`;
    }
    html += `<div class="uno-handlabel">بطاقاتك (${hand.length})${
        myTurn && !game.pendingWild
          ? ' — المضيئة قابلة للعب' : ''}</div>
      <div class="hand unohand" dir="ltr">${hand.map((card, i) => {
        const playable = myTurn
          && G.cardPlayable(card, top, st.currentColor);
        return `<button class="playcard unocard ${card.color}${
            myTurn ? (playable ? ' playable' : ' unplayable') : ''}"
          style="z-index:${playable ? 40 + i : i + 1}"
          data-gmove="card" data-v="${card.id}"
          ${playable ? '' : 'disabled'}
          aria-label="${esc(unoAria(card))}">${unoFaceInner(card)}</button>`;
      }).join('') || '<p class="muted">—</p>'}</div>`;
    const actions = [];
    if (myTurn && st.drawnPending)
      actions.push('<span class="uno-drawnnote">سحبت بطاقة: '
        + 'العبها إن أضاءت أو مرّر</span>'
        + '<button class="btn alt" data-gmove="passcard">تمرير ⏭</button>');
    if (hand.length > 0 && hand.length <= 2
        && !(st.calledLast || []).includes(me))
      actions.push('<button class="btn danger uno-calllast" '
        + 'data-gmove="calllast">أونو! 🃏</button>');
    if (actions.length)
      html += `<div class="bigbtns uno-actions">${actions.join('')}</div>`;
  }
  return html + '</div>';
}
// ---------- أوكي بالعرض: ملء شاشة + حركة بلاطات ----------
// كلها واجهة محلية: لا تغيير في القواعد أو البروتوكول أو الحركات.
const okeyReducedMotion = () => window.matchMedia
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// v43: تصغير محتوى اللعبة ليناسب ارتفاع الشاشة تمامًا بلا تمرير.
// اللوحات والأزرار مضغوطة ومقاسة بـ--vvh في CSS أصلًا، وهذا
// شبكة أمان أخيرة للحالات الطويلة (سؤال حروف، يد بطاقات كبيرة،
// لاعبون كثر، لوحة مفاتيح مفتوحة): يُقاس الارتفاع الطبيعي
// ويُصغَّر بتحويل transform فقط (لا إعادة تخطيط ولا فقد إدخال).
function fitGameToScreen() {
  const body = $('#gameBody');
  const inner = body && body.querySelector('.gamefit-inner');
  if (!body || !inner || $('#gameView')?.hidden) return;
  inner.style.transform = 'none';
  inner.style.marginTop = '0px';
  const cs = getComputedStyle(body);
  const availH = body.clientHeight
    - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const natH = inner.scrollHeight;
  if (!availH || !natH) return;
  const scale = Math.min(1, availH / natH);
  inner.style.transform = scale < 1 ? `scale(${scale})` : 'none';
  inner.style.marginTop =
    Math.max(0, (availH - natH * scale) / 2) + 'px';
  inner.dataset.fitScale = scale.toFixed(3);
}
function syncGameHeader(game) {
  const view = $('#gameView'); if (!view) return;
  document.body.classList.toggle('game-open', !!game);
  const okey = !!game && game.kind === 'okey';
  view.classList.toggle('okey-mode', okey);
  const back = $('#gameBackBtn'), menu = $('#gameMenuBtn'),
    fs = $('#gameFullscreenBtn');
  if (back) {
    back.textContent = okey ? '‹' : 'رجوع';
    back.setAttribute('aria-label', 'رجوع');
    back.title = 'رجوع';
  }
  if (menu) menu.hidden = !okey;
  if (fs) {
    fs.hidden = !okey;
    const full = !!(document.fullscreenElement
      || document.webkitFullscreenElement);
    fs.textContent = full ? '⤢' : '⛶';
    fs.setAttribute('aria-label',
      full ? 'الخروج من ملء الشاشة' : 'ملء الشاشة بالعرض');
  }
}
/** طلب ملء الشاشة ثم قفل الاتجاه عرضيًا (يحتاج ضغطة مستخدم).
 * إن لم يدعمه المتصفح (سفاري آيفون) تبقى الطاولة بملء النافذة
 * مع زر ↻⛶ يذكّر بتدوير الجوال. */
async function requestOkeyLandscape() {
  try {
    const el = document.documentElement;
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
      if (el.requestFullscreen) await el.requestFullscreen();
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    }
  } catch (_) {}
  try {
    if (screen.orientation && screen.orientation.lock)
      await screen.orientation.lock('landscape');
  } catch (_) {}
  syncGameHeader(ui.gameId && S.games[ui.gameId]);
}
async function toggleOkeyFullscreen() {
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    try { screen.orientation && screen.orientation.unlock
      && screen.orientation.unlock(); } catch (_) {}
    try {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen)
        document.webkitExitFullscreen();
    } catch (_) {}
    syncGameHeader(ui.gameId && S.games[ui.gameId]);
  } else await requestOkeyLandscape();
}
function exitOkeyLandscape() {
  try { screen.orientation && screen.orientation.unlock
    && screen.orientation.unlock(); } catch (_) {}
  try {
    if (document.fullscreenElement && document.exitFullscreen)
      document.exitFullscreen();
    else if (document.webkitFullscreenElement
        && document.webkitExitFullscreen)
      document.webkitExitFullscreen();
  } catch (_) {}
}
document.addEventListener('fullscreenchange', () =>
  syncGameHeader(ui.gameId && S.games[ui.gameId]));
document.addEventListener('webkitfullscreenchange', () =>
  syncGameHeader(ui.gameId && S.games[ui.gameId]));

/** لقطة حالة خفيفة لاكتشاف السحب/الرمي/الترتيب بين رسمين. */
function okeySnapshot(game) {
  const st = game.state; if (!st) return null;
  return {
    seq: st.seq || 0, status: st.status, winner: st.winner || '',
    pileCount: st.pileCount || 0,
    counts: { ...(st.counts || {}) },
    discards: game.players.map((p, i) => {
      const pile = (st.discards || [])[i] || [];
      return { code: p.code, len: pile.length,
        last: pile.length ? pile[pile.length - 1] : '' };
    }),
    hand: Object.fromEntries((game.myHand || [])
      .map(t => [t.id, G.tileFaceStr(t)])),
  };
}
/** مواضع البلاطات/الرزمة/المقاعد قبل استبدال DOM (نسبية للطاولة). */
function captureOkeyLayout() {
  const felt = document.querySelector('#gameBody .okeyfelt');
  if (!felt) return null;
  const base = felt.getBoundingClientRect(), rects = {};
  felt.querySelectorAll('[data-okey-anim]').forEach(el => {
    const r = el.getBoundingClientRect();
    rects[el.dataset.okeyAnim] = { x: r.left - base.left,
      y: r.top - base.top, w: r.width, h: r.height };
  });
  return { rects };
}
function okeyRelRect(el, felt) {
  if (!el || !felt) return null;
  const r = el.getBoundingClientRect(), b = felt.getBoundingClientRect();
  return { x: r.left - b.left, y: r.top - b.top,
    w: r.width, h: r.height };
}
/** بلاطة طائرة من موضع قديم إلى عنصر الوجهة الحالي. */
function flyOkeyTile(game, source, destEl, face) {
  const felt = document.querySelector('#gameBody .okeyfelt');
  const view = $('#gameView');
  if (!source || !destEl || !felt || !view || okeyReducedMotion())
    return;
  const base = felt.getBoundingClientRect();
  const dest = destEl.getBoundingClientRect();
  const clone = document.createElement('div');
  if (face) {
    const tile = G.tileObject(face, 'fly');
    clone.className = 'okeytile okeyfly ' + tile.color
      + (G.isOkeyTile(tile, game.state.okeyFace) ? ' okeymark' : '');
    clone.innerHTML = G.isFalseJoker(tile) ? '★'
      : tile.num + '<span class="dot">●</span>';
  } else {
    clone.className = 'okeypileback okeyfly';
    clone.textContent = '🀄';
  }
  clone.style.left = (base.left + source.x) + 'px';
  clone.style.top = (base.top + source.y) + 'px';
  clone.style.width = source.w + 'px';
  clone.style.height = source.h + 'px';
  clone.style.fontSize = Math.max(15, source.w * .5) + 'px';
  view.appendChild(clone);
  destEl.style.visibility = 'hidden';
  const dx = dest.left - (base.left + source.x);
  const dy = dest.top - (base.top + source.y);
  const done = () => {
    clone.remove();
    if (destEl.isConnected) destEl.style.visibility = '';
  };
  try {
    const anim = clone.animate([
      { transform: 'translate(0,0) rotate(-4deg) scale(1)' },
      { transform: `translate(${dx * .55}px,${dy * .55 - 34}px)`
          + ' rotate(3deg) scale(1.12)', offset: .55 },
      { transform: `translate(${dx}px,${dy}px) rotate(0deg)`
          + ` scale(${dest.width / source.w},${dest.height / source.h})` },
    ], { duration: 540, easing: 'cubic-bezier(.2,.8,.3,1)',
      fill: 'forwards' });
    anim.onfinish = done; anim.oncancel = done;
    setTimeout(done, 800);
  } catch (_) { done(); }
}
/** بعد كل رسم: FLIP للترتيب + طيران السحب/الرمي + احتفال الفوز. */
function animateOkeyTransition(game, before) {
  const uiState = okeyUi(game);
  const prev = uiState.snapshot;
  const cur = okeySnapshot(game);
  uiState.snapshot = cur;
  const felt = document.querySelector('#gameBody .okeyfelt');
  if (!felt || !cur) return;
  if (cur.status === 'finished'
      && uiState.celebratedFor !== cur.seq)
    uiState.celebratedFor = cur.seq;
  if (okeyReducedMotion()) return;
  const handEls = {};
  felt.querySelectorAll('[data-okey-tile]').forEach(el =>
    handEls[el.dataset.okeyTile] = el);
  if (!prev) { // توزيع أول: البلاطات تدخل بتتابع
    if (cur.status === 'playing')
      Object.values(handEls).forEach((el, i) => {
        el.classList.add('okeydeal');
        el.style.animationDelay = (i * 35) + 'ms';
      });
    return;
  }
  const old = before ? before.rects : {};
  const me = myCode();
  const pileShrank = cur.pileCount < prev.pileCount;
  const discardShrank = cur.discards.find((d, i) =>
    d.len < (prev.discards[i] ? prev.discards[i].len : 0));
  const drawSource = () => pileShrank ? old.pile
    : discardShrank ? old['discard:' + discardShrank.code]
    : old.pile;
  const drawFace = () => !pileShrank && discardShrank
    ? prev.discards.find(d => d.code === discardShrank.code)?.last
    : '';
  const flownTo = new Set();
  let flights = 0;
  const fly = (source, destEl, face) => {
    if (!source || !destEl || flights >= 3) return;
    flights++; flownTo.add(destEl);
    flyOkeyTile(game, source, destEl, face);
  };
  // بلاطة جديدة في يدي: تطير من الرزمة/المرمية إلى مكانها بالرف
  for (const id of Object.keys(cur.hand))
    if (!(id in prev.hand))
      fly(drawSource(), handEls[id], cur.hand[id]);
  // بلاطة غادرت يدي: تطير إلى مرميتي بجانبي
  const myIdx = game.players.findIndex(p => p.code === me);
  const myDiscardGrew = cur.discards[myIdx]
    && prev.discards[myIdx]
    && cur.discards[myIdx].len > prev.discards[myIdx].len;
  for (const id of Object.keys(prev.hand))
    if (!(id in cur.hand))
      fly(old['tile:' + id],
        felt.querySelector('[data-okey-anim="discard:' + me + '"]'),
        prev.hand[id]);
  // الخصوم/الروبوت: سحبهم يطير لمقعدهم ورميهم يطير لمرميتهم
  game.players.forEach((p, i) => {
    if (p.code === me) return;
    const grew = (cur.counts[p.code] || 0) > (prev.counts[p.code] || 0);
    const shrank = (cur.counts[p.code] || 0)
      < (prev.counts[p.code] || 0);
    const discardGrew = cur.discards[i] && prev.discards[i]
      && cur.discards[i].len > prev.discards[i].len;
    if (grew)
      fly(drawSource(),
        felt.querySelector('[data-okey-anim="seat:' + p.code + '"]'),
        drawFace());
    else if (shrank && discardGrew)
      fly(old['seat:' + p.code],
        felt.querySelector('[data-okey-anim="discard:' + p.code + '"]'),
        cur.discards[i].last);
  });
  // v1.53: no FLIP — fixed slots never slide.

}

// ---------- أوكي: رف خشبي بصفين ----------
function okeyTileHtml(tile, game, opts = {}) {
  const st = game.state;
  const isOkey = G.isOkeyTile(tile, st.okeyFace);
  const label = G.isFalseJoker(tile) ? '★' : tile.num;
  const suggested = opts.drag && game.okeySuggested === tile.id
    && !game.okeyWinningDiscard;
  const winDiscard = opts.drag && game.okeyWinningDiscard === tile.id;
  const tag = opts.plain ? 'span' : 'button';
  return `<${tag} class="okeytile ${tile.color}${opts.small ? ' small' : ''}
    ${isOkey ? ' okeymark' : ''}${game.okeySelected === tile.id ? ' selected' : ''}
    ${suggested ? ' suggested' : ''}${winDiscard ? ' windiscard' : ''}${opts.meld ? ' meld' : ''}"
    ${opts.drag ? `data-okey-tile="${tile.id}" data-okey-anim="tile:${tile.id}"` : opts.plain ? '' : 'disabled'}
    title="${G.OKEY_COLOR_LABELS[tile.color]} ${G.isFalseJoker(tile) ? '' : tile.num}${isOkey ? ' — أوكي' : ''}${suggested ? ' — المقترح رميها' : ''}${winDiscard ? ' — بلاطة الإنهاء' : ''}">
    ${label}${G.isFalseJoker(tile) ? '' : '<span class="dot">●</span>'}${suggested
      ? '<span class="okeybadge">👆</span>' : ''}${winDiscard
      ? '<span class="okeybadge">🏁</span>' : ''}</${tag}>`;
}
/** ترتيب تلقائي محلي: مجموعات مفصولة بفراغات + فضلات + مقترح رمي.
 * يعمل وحده كلما تغيّرت اليد (سحب/أخذ/توزيع)، ولا يمس البروتوكول. */
// v1.53 fixed 2x8 slots: analysis (groups/suggested) updates on
// hand change but NEVER moves tiles. Only explicit sort (force)
// rearranges. Drawn tile -> first empty slot, discard -> empty.
function okeySlotsOf(game) {
  repairOkeyHand(game);
  return game.okeySlots;
}
function okeySlotsFromGroups(groups) {
  const slots = Array(16).fill(null);
  const units = (groups || []).filter(g => g && g.length);
  const flat = units.flat();
  const spaced = flat.length + Math.max(0, units.length - 1) <= 16;
  let pos = 0;
  units.forEach((g, i) => {
    if (spaced && i) pos++;
    g.forEach(id => { if (pos < 16) slots[pos++] = id; });
  });
  return slots;
}
function okeyAutoArrange(game, force) {
  const hand = game.myHand || [];
  const sig = hand.map(t => t.id).sort().join(',')
    + '|' + G.tileFaceStr(game.state.okeyFace);
  if (!force && game.okeyAutoSig === sig) { repairOkeyHand(game); return; }
  const a = G.arrangeOkeyHand(hand, game.state.okeyFace);
  game.okeyAutoSig = sig;
  game.okeyGroups = a.groups.map(g => g.map(t => t.id));
  game.okeyLeftovers = a.leftovers.map(t => t.id);
  game.okeySuggested = a.suggestedDiscard?.id || null;
  game.okeyWinning = a.winning;
  game.okeyWinningDiscard = a.winningDiscard?.id || null;
  repairOkeyHand(game);
  if (force) {
    game.okeySlots = okeySlotsFromGroups(
      [...game.okeyGroups, game.okeyLeftovers]);
    game.okeyOrder = game.okeySlots.filter(Boolean);
  }
  if (isMyGameTurn(game) && game.state.phase === 'discard'
      && game.okeySuggested && !game.okeyWinningDiscard)
    game.okeySelected = game.okeySuggested;
  save();
}
function okeyDiscardTile(game, tile) {
  if (!tile) return;
  game.okeySelected = null;
  game.okeyHint = null;
  doGameMove(game, { discard: G.tileFaceStr(tile), discardId: tile.id });
}
// v1.49: arrangement (okeyOrder) is display-only, derived from
// the hand; it never mutates/loses tiles. A lost myHand is
// restored from the host secret; an invalid/empty arrangement
// is rebuilt from the hand (corrupted game recovers).
function repairOkeyHand(game) {
  if (!game || game.kind !== 'okey') return;
  const secret = game.private && game.private.hands
    ? game.private.hands[myCode()] : null;
  if (Array.isArray(secret) && secret.length) {
    if (!Array.isArray(game.myHand)
        || game.myHand.length !== secret.length
        || game.myHand.some((t, i) => !t || t.id !== secret[i].id))
      game.myHand = secret;
  }
  const hand = game.myHand || [];
  const ids = hand.map(t => t.id);
  const remaining = [...ids];
  const slots = Array(16).fill(null);
  const saved = Array.isArray(game.okeySlots)
      && game.okeySlots.length === 16 ? game.okeySlots
    : (game.okeyOrder || []);
  if (saved.length === 16) {
    saved.forEach((id, i) => {
      const k = remaining.indexOf(id);
      if (id && k >= 0) { slots[i] = id; remaining.splice(k, 1); }
    });
  } else {
    let pos = 0;
    for (const id of saved) {
      const k = remaining.indexOf(id);
      if (k >= 0 && pos < 16) {
        slots[pos++] = id; remaining.splice(k, 1);
      }
    }
  }
  for (const id of remaining) {
    const e = slots.indexOf(null);
    if (e < 0) break;
    slots[e] = id;
  }
  game.okeySlots = slots;
  game.okeyOrder = slots.filter(Boolean);
  game.okeyUserGaps = [];
}
function okeyOrderedHand(game) {
  repairOkeyHand(game);
  const byId = Object.fromEntries(
    (game.myHand || []).map(t => [t.id, t]));
  return game.okeySlots.filter(Boolean).map(id => byId[id])
    .filter(Boolean);
}
function okeyHtml(game) {
  const st = game.state;
  if (st.status === 'playing') okeyAutoArrange(game);
  const hand = okeyOrderedHand(game);
  const myTurn = isMyGameTurn(game);
  const canDraw = myTurn && st.phase === 'draw' && st.status === 'playing';
  const half = Math.ceil(hand.length / 2);
  const rows = [hand.slice(0, half), hand.slice(half)];
  // مقاعد حول الطاولة بنسب المرجع: أنا أسفل، والخصوم يمين/أعلى/يسار
  const meIdx = Math.max(0, game.players.findIndex(p => p.code === myCode()));
  const others = game.players.map((p, i) => ({ p, i }))
    .filter(x => x.i !== meIdx)
    .sort((a, b) => ((a.i - meIdx + game.players.length) % game.players.length)
      - ((b.i - meIdx + game.players.length) % game.players.length));
  const seatPos = others.length === 1 ? ['top']
    : others.length === 2 ? ['right', 'left'] : ['right', 'top', 'left'];
  const posOf = {};
  others.forEach((x, k) => { posOf[x.p.code] = seatPos[k]; });
  posOf[myCode()] = 'bottom';
  const prevCode = game.players[(meIdx - 1 + game.players.length)
    % game.players.length]?.code;
  const discardHtml = (player, idx, pos) => {
    const pile = (st.discards || [])[idx] || [];
    const last = pile.length ? G.tileObject(pile[pile.length - 1],
      'seat-' + player.code) : null;
    const takeable = canDraw && player.code === prevCode && st.discardTop;
    if (!last)
      return `<span class="seatdiscard discard-${pos} empty"${pos==='bottom'?' data-okey-mydiscard="1"':''}
          data-okey-anim="discard:${player.code}"></span>`;
    return takeable
      ? `<button class="okeytake seatdiscard discard-${pos} takeable"
          data-gmove="okeytake" data-okey-anim="discard:${player.code}"
          aria-label="خذ آخر مرمية" title="خذها 👆">${okeyTileHtml(last,
            game, { small:true, plain:true })}</button>`
      : `<span class="seatdiscard discard-${pos}"${pos==='bottom'?' data-okey-mydiscard="1"':''}
          data-okey-anim="discard:${player.code}"
          >${okeyTileHtml(last, game,
            { small:true, plain:true })}</span>`;
  };
  // مقعد الخصم: رف خشبي ولوحة اسم كريمية فقط، بلا نقاط أو عدّادات
  const seatHtml = (player, pos) => `
    <div class="okeyseat seat-${pos}${st.turn === player.code
        && st.status === 'playing' ? ' turn' : ''}">
      <div class="okeyoprack" aria-hidden="true"></div>
      <div class="okeyplate" data-okey-anim="seat:${player.code}"
        title="${esc(gameName(game, player.code))}">
        <b>${st.winner === player.code ? '👑 ' : ''}${esc(gameName(game, player.code))}</b>
      </div>
    </div>`;
  const arrowPos = posOf[st.turn] || 'bottom';
  const arrow = { top:'⬆️', left:'⬅️', right:'➡️', bottom:'⬇️' }[arrowPos];
  const uiState = okeyUi(game);
  const soundOn = S.gameSound !== false;
  let html = `<div class="okeyfelt">
    <button class="okeyrotatehint" data-okey-action="fullscreen"
      aria-label="ملء الشاشة بالعرض" title="↻ ⛶">↻⛶</button>
    ${uiState.menuOpen ? `<div class="okeymenu" role="menu">
      <button data-gmove="okeyauto" aria-label="ترتيب تلقائي" title="🪄">🪄</button>
      <button data-gmove="okeysort" data-v="color" aria-label="فرز بالألوان" title="🎨">🎨</button>
      <button data-gmove="okeysort" data-v="num" aria-label="فرز بالأرقام" title="🔢">🔢</button>
      <button data-okey-action="rules" aria-label="طريقة اللعب" title="؟">؟</button>
      <button data-okey-action="sound" aria-label="${soundOn ? 'كتم الصوت' : 'تشغيل الصوت'}" title="🔊">${soundOn ? '🔊' : '🔇'}</button>
      <button data-okey-action="fullscreen" aria-label="ملء الشاشة بالعرض" title="⛶">⛶</button>
      <button data-okey-action="back" aria-label="رجوع" title="‹">‹</button>
      <button data-okey-action="quit" aria-label="إنهاء اللعبة" title="✕">✕</button>
    </div>` : ''}
    <div class="okeyarena">
      ${others.map((x, k) => seatHtml(x.p, seatPos[k])
        + discardHtml(x.p, x.i, seatPos[k])).join('')}
      ${discardHtml(game.players[meIdx], meIdx, 'bottom')}
      <div class="okeycenter">
        ${canDraw ? '<div class="okeydrawarrow" aria-hidden="true">👇</div>' : ''}
        <div class="okeyturnarrow arrow-${arrowPos}" aria-hidden="true">${st.status === 'playing' ? arrow : '🏁'}</div>
        <div class="okeycenterrow">
          <div class="center" data-okey-anim="indicator">
            ${okeyTileHtml(st.indicator, game, { small:true })}</div>
          <div class="center">
            <button class="okeypileback${canDraw ? ' drawready' : ''}"
              data-gmove="okeydraw" data-okey-anim="pile"
              ${canDraw ? '' : 'disabled'}
              aria-label="اسحب من الرزمة" title="👆">${st.pileCount}</button>
          </div>
        </div>
      </div>
    </div>`;
  if (st.status === 'playing') {
    if (game.okeyWinning && myTurn && st.phase === 'discard')
      html += `<div class="okeywinbanner okeywinpop" role="alert">
        <b>🏆 يمكنك الفوز الآن!</b>
        <span class="okeywinarrow" aria-hidden="true">👇</span>
        <button class="btn green okeyfinishglow" data-gmove="okeyfinish"
          aria-label="إنهاء الآن والفوز" title="🏁">🏁</button></div>`;
    const canGosterme = !st.gostermeCode && !st.discardCount
      && hand.some(t => t.color === st.indicator.color
        && t.num === st.indicator.num);
    const suggested = hand.find(t => t.id === game.okeySuggested);
    const actions = [];
    if (canGosterme)
      actions.push(`<button data-gmove="gosterme"
        aria-label="gösterme: عندي المؤشر، زائد خمسين" title="✨+50">✨</button>`);
    if (myTurn && st.phase === 'discard' && suggested
        && !game.okeyWinningDiscard)
      actions.push(`<button data-gmove="okeydiscardsuggested"
        aria-label="ارمِ البلاطة المقترحة" title="👆">👆</button>`);
    if (myTurn && st.phase === 'discard')
      actions.push(`<button data-gmove="okeyfinish"
        class="${game.okeyWinning ? 'okeyfinishready okeyfinishglow' : ''}"
        aria-label="${game.okeyWinning ? 'إنهاء الآن والفوز' : 'إنهاء'}"
        title="🏁">🏁</button>`);
    if (actions.length)
      html += `<div class="okeyactions">${actions.join('')}</div>`;
  }
  const byId = Object.fromEntries(hand.map(t => [t.id, t]));
  const meldIds = new Set((game.okeyGroups || []).flat());
  const slots = okeySlotsOf(game);
  html += `<div class="okeyrack${myTurn && st.status === 'playing'
      ? ' myturn' : ''}">${[0, 1].map(r =>
    `<div class="okeyrow">${slots.slice(r * 8, r * 8 + 8)
      .map((id, c) => {
        const i = r * 8 + c;
        return `<span class="okeyslot${id ? '' : ' empty'}"
          data-okey-slot="${i}">${id && byId[id]
            ? okeyTileHtml(byId[id], game,
                { drag: st.status === 'playing',
                  meld: meldIds.has(id) }) : ''}</span>`;
      }).join('')}</div>`).join('')}</div>`;
  if (st.status === 'finished') {
    const iWon = st.winner === myCode();
    const showCelebration = uiState.celebratedFor !== st.seq;
    if (iWon && showCelebration) {
      const colors = ['#ffd600', '#00c853', '#ff1744', '#29b6f6',
        '#ab47bc', '#ff9100'];
      html += `<div class="okeycelebrate" aria-hidden="true">
        <div class="trophy">🏆</div>
        ${Array.from({ length: 42 }, (_, i) =>
          `<span class="okeyconfetti" style="left:${(i * 37) % 100}%;
            background:${colors[i % colors.length]};
            animation-delay:${(i % 14) * .12}s"></span>`).join('')}
      </div>`;
    }
    const fi = st.finishInfo;
    const pending = !game.solo && game.pendingRematchBy
      && game.pendingRematchBy !== myCode();
    html += `<div class="okeyfinishpanel">
      <div style="font-size:34px">${st.winner === 'draw' ? '🤝'
        : iWon ? '🏆🎉' : '👑 ' + esc(gameName(game, st.winner))}</div>
      ${fi ? `<div class="finishrow">${fi.melds.map(group =>
        `<span class="finishgroup">${group.map(t =>
          okeyTileHtml(t, game, { small:true })).join('')}</span>`).join('')}
        <span class="finishgroup">${okeyTileHtml(fi.discard, game,
          { small:true })}</span></div>` : ''}
      <button class="btn green" data-game-rematch="${game.id}"
        aria-label="${game.solo ? 'العب مرة أخرى ضد الروبوت'
          : pending ? 'قبول الجولة الجديدة' : 'جولة جديدة'}"
        title="🔁">🔁${game.solo ? '🤖' : ''}</button>
      ${pending ? `<button class="btn danger" data-game-decline="${game.id}"
        aria-label="رفض الجولة" title="✕">✕</button>` : ''}
    </div>`;
  }
  return html + '</div>';
}
/** v1.48 سحب قطع الأوكي: نسخة ثابتة تتبع الإصبع، الأصلية مكانها
 *  شفاف، إبراز أقرب خانة، الإفلات يُدخل فيها (صفان)، والإلغاء أو
 *  الإفلات خارج الرف يعيد القطعة كما هي. لا إعادة رسم أثناء السحب. */
function okeySlotMove(slots, from, to) {
  if (!Array.isArray(slots) || slots.length !== 16) return null;
  if (from < 0 || from > 15 || to < 0 || to > 15 || from === to)
    return null;
  if (!slots[from]) return null;
  const next = [...slots];
  [next[from], next[to]] = [next[to], next[from]];
  const a = slots.filter(Boolean).sort();
  const b = next.filter(Boolean).sort();
  return a.join(',') === b.join(',') ? next : null;
}
function wireOkeyDrag(game) {
  if (!game || game.kind !== 'okey') return;
  const tiles = [...document.querySelectorAll('[data-okey-tile]')];
  const slotEls = [...document.querySelectorAll('[data-okey-slot]')];
  const myDiscardEl = document.querySelector('[data-okey-mydiscard]');
  const canDiscardNow = isMyGameTurn(game)
    && game.state?.phase === 'discard'
    && game.state?.status === 'playing';
  tiles.forEach((el, index) => {
    el.onpointerdown = e => {
      const startX = e.clientX, startY = e.clientY;
      let dragging = false, overlay = null, target = -1, discardZone = null;
      const overDiscard = (x, y) => {
        if (!myDiscardEl) return false;
        const r = myDiscardEl.getBoundingClientRect(), pad = 26;
        return x >= r.left - pad && x <= r.right + pad
          && y >= r.top - pad && y <= r.bottom + pad;
      };
      const rects = slotEls.map(t => t.getBoundingClientRect());
      const nearest = (x, y) => {
        let best = -1, bestD = Infinity;
        rects.forEach((r, i) => {
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          const d = (cx - x) ** 2 + (cy - y) ** 2;
          if (d < bestD) { bestD = d; best = i; }
        });
        if (best >= 0) {
          const r = rects[best];
          const maxD = Math.max(r.width, r.height) * 1.6;
          if (bestD > maxD * maxD) return -1;
        }
        return best;
      };
      const highlight = t => {
        target = t;
        // ALL slots/gaps glow while dragging; nearest strongest.
        slotEls.forEach((slotEl, i) => {
          slotEl.classList.toggle('okeydropslot', dragging);
          slotEl.classList.toggle('okeydroptarget',
            dragging && i === t);
        });
        discardZone?.classList.toggle('okeydroptarget', t === -2);
      };
      const cleanup = () => {
        overlay?.remove(); overlay = null;
        const dz = discardZone; discardZone = null;
        dragging = false;
        el.classList.remove('dragging');
        highlight(-1);
        dz?.remove();
        okeyDragActive = false;
        renderDeferredForDrag = false;
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', cancel);
      };
      const move = ev => {
        if (!dragging && Math.hypot(ev.clientX - startX,
            ev.clientY - startY) > 10) {
          dragging = true;
          okeyDragActive = true;
          const r = el.getBoundingClientRect();
          overlay = el.cloneNode(true);
          overlay.removeAttribute('data-okey-tile');
          overlay.className += ' okeydragoverlay';
          Object.assign(overlay.style, {
            position: 'fixed', left: r.left + 'px',
            top: r.top + 'px', width: r.width + 'px',
            height: r.height + 'px', margin: '0',
            zIndex: '9999', pointerEvents: 'none',
          });
          document.body.appendChild(overlay);
          el.classList.add('dragging'); // placeholder stays in slot
          if (myDiscardEl) {
            const dr = myDiscardEl.getBoundingClientRect();
            discardZone = document.createElement('div');
            discardZone.className = 'okeydiscardzone'
              + (canDiscardNow ? '' : ' disabled');
            discardZone.textContent = canDiscardNow
              ? (game.okeyWinningDiscard === el.dataset.okeyTile
                  ? '🏆' : '👉') : '🚫';
            Object.assign(discardZone.style, {
              position: 'fixed', left: (dr.left - 18) + 'px',
              top: (dr.top - 18) + 'px',
              width: (dr.width + 36) + 'px',
              height: (dr.height + 36) + 'px', zIndex: '9998',
              pointerEvents: 'none',
            });
            document.body.appendChild(discardZone);
          }
          highlight(index);
        }
        if (dragging) {
          const r = el.getBoundingClientRect();
          overlay.style.left = (r.left + ev.clientX - startX) + 'px';
          overlay.style.top = (r.top + ev.clientY - startY) + 'px';
          highlight(overDiscard(ev.clientX, ev.clientY) ? -2
            : nearest(ev.clientX, ev.clientY));
          ev.preventDefault();
        }
      };
      const up = ev => {
        if (!dragging) { cleanup(); return; }
        if (overDiscard(ev.clientX, ev.clientY)) {
          const tileId = el.dataset.okeyTile;
          cleanup();
          game._justDragged = true;
          if (canDiscardNow) {
            const tile = (game.myHand || []).find(t => t.id === tileId);
            if (game.okeyWinningDiscard === tileId) okeyTryFinish(game);
            else if (tile) okeyDiscardTile(game, tile);
          } else {
            alert('لا يمكن الرمي الآن — ليس دور الرمي');
          }
          renderGameView();
          return;
        }
        const drop = nearest(ev.clientX, ev.clientY);
        const slots = okeySlotsOf(game);
        const from = slots.indexOf(el.dataset.okeyTile);
        const next = okeySlotMove(slots, from, drop);
        cleanup();
        if (next) {
          game.okeySlots = next;
          game.okeyOrder = next.filter(Boolean);
          game.okeySelected = el.dataset.okeyTile;
          save();
        }
        game._justDragged = true;
        renderGameView();
      };
      const cancel = () => { // tile returns, order unchanged
        const was = dragging;
        cleanup();
        if (was) { game._justDragged = true; renderGameView(); }
      };
      document.addEventListener('pointermove', move, { passive: false });
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', cancel);
    };
  });
}
function okeySwap(game, aId, bId) {
  const slots = okeySlotsOf(game);
  const next = okeySlotMove(slots,
    slots.indexOf(aId), slots.indexOf(bId));
  if (!next) return;
  game.okeySlots = next;
  game.okeyOrder = next.filter(Boolean);
  save();
}
function okeyTapTile(game, tileId) {
  if (game._justDragged) { game._justDragged = false; return; }
  const myDiscard = isMyGameTurn(game)
    && game.state.phase === 'discard' && game.state.status === 'playing';
  if (myDiscard) {
    // لمسة تحدد، ولمسة ثانية على نفسها ترميها (والمقترحة محددة سلفًا
    // فلمسة واحدة عليها تكفي). بلاطة الإنهاء تفتح الإنهاء لا الرمي.
    if (game.okeySelected === tileId) {
      if (game.okeyWinningDiscard === tileId) { okeyTryFinish(game); return; }
      okeyDiscardTile(game,
        (game.myHand || []).find(t => t.id === tileId));
      return;
    }
    game.okeySelected = tileId;
    save(); renderGameView();
    return;
  }
  if (game.okeySelected && game.okeySelected !== tileId) {
    okeySwap(game, game.okeySelected, tileId);
    game.okeySelected = tileId;
  } else {
    game.okeySelected = game.okeySelected === tileId ? null : tileId;
  }
  save(); renderGameView();
}
function okeyTryFinish(game) {
  const hand = game.myHand || [];
  if (hand.length !== 15) { alert('الإنهاء يحتاج 15 قطعة قبل الرمي الأخير'); return; }
  // جرّب كل قطعة أخيرة: الحلّال يبحث تقسيم الباقي مجموعات/أزواج
  const candidates = game.okeySelected
    ? [hand.find(t => t.id === game.okeySelected), ...hand]
    : hand;
  for (const discard of candidates) {
    if (!discard) continue;
    const rest = hand.filter(t => t.id !== discard.id);
    const melds = G.solveOkeyHand(rest, game.state.okeyFace);
    if (melds) {
      if (!confirm('ترتيب صحيح! الإنهاء برمي '
        + (G.isFalseJoker(discard) ? 'الجوكر الكاذب'
          : G.OKEY_COLOR_LABELS[discard.color] + ' ' + discard.num) + '؟'))
        return;
      game.okeyHint = melds;
      doGameMove(game, { finish:{ discard: G.tileFaceStr(discard),
          discardId: discard.id,
          melds: melds.map(g => g.map(t => t.id)) },
        finishTile: G.tileFaceStr(discard) });
      return;
    }
  }
  alert('لا يوجد ترتيب صحيح كامل بعد. رتّب قطعك مجموعات/سلاسل أو 7 أزواج ثم حاول.');
}
// ---------- أحداث الألعاب (تفويض واحد) ----------
document.addEventListener('click', e => {
  const tile = e.target.closest('[data-okey-tile]');
  const open = ui.gameId && S.games[ui.gameId];
  if (tile && open && open.kind === 'okey') {
    okeyTapTile(open, tile.dataset.okeyTile); return;
  }
  const emptySlot = e.target.closest('[data-okey-slot].empty');
  if (emptySlot && open && open.kind === 'okey'
      && open.okeySelected) {
    const slots = okeySlotsOf(open);
    const next = okeySlotMove(slots,
      slots.indexOf(open.okeySelected),
      Number(emptySlot.dataset.okeySlot));
    if (next) {
      open.okeySlots = next;
      open.okeyOrder = next.filter(Boolean);
      save(); renderGameView();
    }
    return;
  }
  const outq = e.target.closest('[data-outq]');
  if (outq) { // سؤال جاهز بضغطة: يملأ خانة السؤال فقط
    const input = document.getElementById('askInput');
    if (input) input.value = outq.dataset.outq;
    document.querySelectorAll('.outreadybtn').forEach(b =>
      b.classList.toggle('picked', b === outq));
    return;
  }
  const secBtn = e.target.closest('[data-games-section]');
  if (secBtn) { ui.gamesSection = secBtn.dataset.gamesSection;
    renderGames(); return; }
  const sndBtn = e.target.closest('[data-game-sound-toggle]');
  if (sndBtn) {
    S.gameSound = S.gameSound === false; save();
    unlockAudio(); syncGameSoundBtn(); renderGames(); refreshContactsSettings();
    if (S.gameSound) playGameSound('correct');
    return;
  }
  const okeyAction = e.target.closest('[data-okey-action]');
  if (okeyAction && open && open.kind === 'okey') {
    const action = okeyAction.dataset.okeyAction;
    if (action === 'fullscreen') toggleOkeyFullscreen();
    else if (action === 'rules') {
      okeyUi(open).menuOpen = false; showGameRules('okey');
    } else if (action === 'sound') {
      S.gameSound = S.gameSound === false; save();
      unlockAudio(); syncGameSoundBtn(); renderGameView();
      if (S.gameSound) playGameSound('correct');
    } else if (action === 'back') {
      okeyUi(open).menuOpen = false;
      ui.gameId = null; ui.tab = 'games'; exitOkeyLandscape(); render();
    } else if (action === 'quit') {
      okeyUi(open).menuOpen = false; quitCurrentGame();
    }
    return;
  }
  const btn = e.target.closest('[data-game-new],[data-game-peer],'
    + '[data-game-group],[data-game-open],[data-game-accept],'
    + '[data-game-decline],[data-game-start],[data-game-rematch],'
    + '[data-game-remove],[data-game-banner-dismiss],[data-gmove],'
    + '[data-game-rules],[data-game-solo]');
  if (!btn) return;
  const d = btn.dataset;
  if (d.gameRules) { showGameRules(d.gameRules); return; }
  if (d.gameNew) { openGameCreate({ kind: d.gameNew }); return; }
  if (d.gameSolo) { openSoloCreate(d.gameSolo); return; }
  if (d.gamePeer) {
    openGameCreate({ peer: d.gamePeer, peerName: d.name }); return;
  }
  if (d.gameGroup) {
    const g = groupById(d.gameGroup);
    if (g && !g.removed) openGameCreate({ group: g });
    return;
  }
  if (d.gameBannerDismiss) {
    // «لاحقًا»: إسكات هذا التنبيه بعينه (دعوة/دور+seq) لا الرسالة
    if (/^(turn|invite):/.test(d.gameBannerDismiss))
      gameBannerSnoozed.add(d.gameBannerDismiss);
    else setGameBannerMsg('');
    gameBannerShownKey = '';
    renderGameBanner(); return;
  }
  if (d.gameRemove) { // حذف محلي للعبة مُزالة (شطرنج) بلا إرسال
    delete S.games[d.gameRemove]; queueGameClear(d.gameRemove);
    if (ui.gameId === d.gameRemove) { ui.gameId = null; ui.tab = 'games'; }
    save(); render(); return;
  }
  const game = S.games[d.gameOpen || d.gameAccept || d.gameDecline
    || d.gameStart || d.gameRematch] || open;
  if (d.gameOpen) { openGame(d.gameOpen); return; }
  if (!game) return;
  if (d.gameAccept) { acceptGame(game); return; }
  if (d.gameDecline) { declineGame(game); return; }
  if (d.gameStart) { hostStartGame(game, true); return; }
  if (d.gameRematch) { rematchGame(game); return; }
  if (!d.gmove) return;
  playGameSound('select'); // نقرة اختيار معبّرة (تحترم الكتم)
  const v = d.v;
  switch (d.gmove) {
    case 'cell': doGameMove(game, { cell: Number(v) }); break;
    case 'col': doGameMove(game, { col: Number(v) }); break;
    case 'mem': doGameMove(game, { index: Number(v) }); break;
    case 'rps': rpsChoose(game, v); break;
    case 'roll': diceRoll(game); break;
    case 'letter': doGameMove(game, { letter: v }); break;
    case 'quiz': quizChoose(game, Number(v)); break;
    case 'huroofpick':
      doGameMove(game, { action:'pick', cell: Number(v) }); break;
    case 'huroofanswer':
      doGameMove(game, { action:'answer', choice: Number(v) }); break;
    case 'huroofjudge':
      doGameMove(game, { action:'judge', correct: v === '1' }); break;
    case 'card': {
      const card = (game.myHand || []).find(c => c.id === v);
      if (card && card.color === 'wild') {
        game.pendingWild = v; renderGameView();
      } else doGameMove(game, { play: G.cardFace(card),
          playId: card.id });
      break;
    }
    case 'wildcolor': {
      const cardId = game.pendingWild; game.pendingWild = null;
      const wild = (game.myHand || []).find(c => c.id === cardId);
      if (wild) doGameMove(game, { play: G.cardFace(wild),
        playId: wild.id, color: v });
      break;
    }
    case 'drawcard': doGameMove(game, { draw:true }); break;
    case 'passcard': doGameMove(game, { pass:true }); break;
    case 'calllast': doGameMove(game, { callLast:true }); break;
    case 'okeydraw': doGameMove(game, { draw:'pile', drawPile:true }); break;
    case 'okeytake': doGameMove(game, { draw:'discard', takeDiscard:true }); break;
    case 'okeydiscard':
      okeyDiscardTile(game, (game.myHand || [])
        .find(t => t.id === game.okeySelected));
      break;
    case 'okeydiscardsuggested':
      okeyDiscardTile(game, (game.myHand || [])
        .find(t => t.id === game.okeySuggested));
      break;
    case 'okeyauto':
      okeyUi(game).menuOpen = false;
      okeyAutoArrange(game, true); renderGameView();
      break;
    case 'okeyfinish': okeyTryFinish(game); break;
    case 'gosterme': doGameMove(game, { gosterme:true }); break;
    case 'selcell': {
      const cell = Number(v);
      if (game.selCell != null && game.selCell !== cell) {
        const from = game.selCell; game.selCell = null;
        if (!doGameMove(game, { from, to: cell })) {
          game.selCell = cell; renderGameView();
        }
      } else {
        game.selCell = game.selCell === cell ? null : cell;
        renderGameView();
      }
      break;
    }
    case 'token': doGameMove(game, { token: Number(v) }); break;
    case 'ludopass': doGameMove(game, { pass:true }); break;
    case 'dir2048': doGameMove(game, { dir: v }); break;
    case 'finish2048': doGameMove(game, { finish:true }); break;
    case 'domtile': {
      const st = game.state;
      const [a, b] = v.split('-').map(Number);
      if (!st.ends) doGameMove(game, { play: v, side:'R' });
      else {
        const canL = a === st.ends[0] || b === st.ends[0];
        const canR = a === st.ends[1] || b === st.ends[1];
        if (canL && canR && st.ends[0] !== st.ends[1]) {
          game.pendingDomino = v; renderGameView();
        } else if (canL || canR)
          doGameMove(game, { play: v, side: canL ? 'L' : 'R' });
        else alert('هذه القطعة لا تطابق أي طرف');
      }
      break;
    }
    case 'domino': {
      const face = game.pendingDomino; game.pendingDomino = null;
      if (face) doGameMove(game, { play: face, side: v });
      break;
    }
    case 'domdraw': doGameMove(game, { draw:true }); break;
    case 'dompass': doGameMove(game, { pass:true }); break;
    case 'sudcell': game.selCell = Number(v); renderGameView(); break;
    case 'suddigit':
      if (game.selCell != null)
        doGameMove(game, { cell: game.selCell, digit: Number(v) });
      break;
    case 'crosscell': game.selCell = Number(v); renderGameView(); break;
    case 'crossletter':
      if (game.selCell != null)
        doGameMove(game, { cell: game.selCell, letter: v });
      break;
    case 'battleorient':
      game.battleHoriz = game.battleHoriz === false;
      renderGameView(); break;
    case 'battlereset':
      game.battleDraft = '.'.repeat(64); game.battleShipIdx = 0;
      save(); renderGameView(); break;
    case 'battleplace': {
      const lengths = [3, 3, 2];
      const idx = game.battleShipIdx || 0;
      if (idx >= 3) break;
      const start = Number(v), len = lengths[idx];
      const horiz = game.battleHoriz !== false;
      const draft = [...(game.battleDraft || '.'.repeat(64))];
      const cells = [];
      for (let i = 0; i < len; i++) {
        const r = Math.floor(start / 8) + (horiz ? 0 : i);
        const c = start % 8 + (horiz ? i : 0);
        if (r > 7 || c > 7) { cells.length = 0; break; }
        cells.push(r * 8 + c);
      }
      // لا تلامس مع سفينة سابقة
      const touches = cells.some(cell => {
        const r = Math.floor(cell / 8), c = cell % 8;
        return [[0,0],[-1,0],[1,0],[0,-1],[0,1]].some(([dr, dc]) => {
          const r2 = r + dr, c2 = c + dc;
          return r2 >= 0 && r2 < 8 && c2 >= 0 && c2 < 8
            && draft[r2 * 8 + c2] === 'S';
        });
      });
      if (!cells.length || touches) {
        alert('موضع غير صالح: السفينة تخرج عن اللوحة أو تلامس أخرى');
        break;
      }
      for (const cell of cells) draft[cell] = 'S';
      game.battleDraft = draft.join('');
      game.battleShipIdx = idx + 1;
      save(); renderGameView();
      break;
    }
    case 'battlecommit': {
      game.battleSalt = randomSalt();
      save();
      doGameMove(game, { hash: G.sha256HexSync(
        game.battleDraft + ':' + game.battleSalt) }, 'commit');
      break;
    }
    case 'battleshot': doGameMove(game, { cell: Number(v) }); break;
    case 'drawclear': doGameMove(game, { clear:true }); break;
    case 'ask': {
      const input = document.getElementById('askInput');
      doGameMove(game, { ask: v,
        text: input ? input.value.trim() : '' });
      break;
    }
    case 'skipquestions':
      doGameMove(game, { skipQuestions:true }); break;
    case 'vote': doGameMove(game, { vote: v }); break;
    case 'outguess': doGameMove(game, { guess: v }); break;
    case 'guess': {
      const input = document.getElementById('guessInput');
      const text = input ? input.value.trim() : '';
      if (text) doGameMove(game, { guess: text });
      break;
    }
    case 'mathans': doGameMove(game, { answer: Number(v) }); break;
    case 'numguess': {
      const input = document.getElementById('numGuessInput');
      const guess = input ? Number(input.value) : NaN;
      if (!Number.isInteger(guess) || guess < 1 || guess > 100) {
        alert('أدخل رقمًا من 1 إلى 100'); break;
      }
      doGameMove(game, { guess });
      break;
    }
    case 'highdraw': doGameMove(game, { draw:true }); break;
    case 'balootcard': doGameMove(game, { card: v }); break;
    case 'balootbid':
      // bid2: v نوع الحكم؛ bid1: v هي pass|sun|hokm
      doGameMove(game, ['S', 'H', 'D', 'C'].includes(v)
        ? { bid:'hokm', suit: v } : { bid: v });
      break;
    case 'carromshot': {
      const xIn = document.getElementById('carromX');
      const aIn = document.getElementById('carromAngle');
      const pIn = document.getElementById('carromPower');
      if (!xIn || !aIn || !pIn) break;
      const myIdx = game.players.findIndex(p => p.code === myCode());
      const dispAngle = Number(aIn.value); // سالبة للأعلى على الشاشة
      doGameMove(game, { strikerX: Number(xIn.value),
        angle: myIdx === 1 ? -dispAngle : dispAngle,
        power: Number(pIn.value) });
      break;
    }
    case 'okeysort': {
      const hand = [...(game.myHand || [])];
      const colorIdx = c => G.OKEY_COLORS.indexOf(c);
      hand.sort((a, b) => v === 'color'
        ? colorIdx(a.color) - colorIdx(b.color) || a.num - b.num
        : a.num - b.num || colorIdx(a.color) - colorIdx(b.color));
      game.okeySlots = okeySlotsFromGroups([hand.map(t => t.id)]);
      game.okeyOrder = hand.map(t => t.id);
      okeyUi(game).menuOpen = false;
      save(); renderGameView();
      break;
    }
    case 'okeyhint':
      okeyAutoArrange(game, true); renderGameView();
      break;
  }
});
$('#gameBackBtn').onclick = () => {
  const game = ui.gameId && S.games[ui.gameId];
  if (game && game.kind === 'okey') exitOkeyLandscape();
  ui.gameId = null; ui.tab = 'games'; render();
};
const _gmb = $('#gameMenuBtn');
if (_gmb) _gmb.onclick = () => {
  const game = ui.gameId && S.games[ui.gameId];
  if (!game || game.kind !== 'okey') return;
  okeyUi(game).menuOpen = !okeyUi(game).menuOpen;
  renderGameView();
};
const _gfb = $('#gameFullscreenBtn');
if (_gfb) _gfb.onclick = () => toggleOkeyFullscreen();
const _grb = $('#gameRulesBtn');
if (_grb) _grb.onclick = () => {
  const game = ui.gameId && S.games[ui.gameId];
  if (game) showGameRules(game.kind);
};
const _gsb = $('#gameSoundBtn');
if (_gsb) _gsb.onclick = () => {
  S.gameSound = S.gameSound === false; save();
  unlockAudio(); syncGameSoundBtn();
  if (S.gameSound) playGameSound('correct');
};
syncGameSoundBtn();
function quitCurrentGame() {
  const game = ui.gameId && S.games[ui.gameId];
  if (!game) return;
  const label = gameKindLabel(game.kind);
  if (confirm(game.solo
      ? 'إنهاء لعبة «' + label + '» ضد الروبوت؟'
      : 'إنهاء لعبة «' + label
        + '» عند جميع اللاعبين ومسح حالتها المحفوظة؟')) {
    if (game.kind === 'okey') exitOkeyLandscape();
    quitGame(game);
  }
}
$('#gameQuitBtn').onclick = quitCurrentGame;

// ---------- واجهات الألعاب الإضافية ----------
const CHESS_GLYPH = { K:'♔',Q:'♕',R:'♖',B:'♗',N:'♘',P:'♙',
  k:'♚',q:'♛',r:'♜',b:'♝',n:'♞',p:'♟' };
function gridHtml(cols, cells, cls = '') {
  return `<div class="gamegrid smallgrid ${cls}"
    style="grid-template-columns:repeat(${cols},1fr)">${cells}</div>`;
}
// ---------- برا السالفة: واجهة مبسطة موجّهة (الحركات كما هي) ----------
const OUTSIDER_READY_QUESTIONS = [
  'هل تستخدمه كل يوم؟',
  'هل هو كبير أم صغير؟',
  'هل تجده داخل البيت أم خارجه؟',
  'هل هو حيّ؟',
  'هل يمكن أكله أو شربه؟',
  'ما لونه أو شكله غالبًا؟',
];
function outsiderHtml(game) {
  const st = game.state, me = myCode();
  const myTurn = isMyGameTurn(game);
  const hand = (game.myHand || [])[0] || {};
  const finished = st.status === 'finished';
  const step = finished ? 3
    : st.phase === 'vote' ? 2 : st.phase === 'guess' ? 3 : 1;
  const steps = ['١ أسئلة', '٢ تصويت', '٣ كشف وتخمين'].map((label, i) =>
    `<span class="outstep${step === i + 1 ? ' now'
      : step > i + 1 ? ' done' : ''}">${step > i + 1 ? '✓ ' : ''}${
      label}</span>`).join('<span class="outstep-arrow">←</span>');
  // بطاقة الدور البارزة: حمراء لمن برا، خضراء لصاحب الكلمة
  const role = hand.outsider
    ? `<div class="outrole out">
        <div class="outrole-icon">🕵️</div>
        <div class="outrole-title">أنت برا السالفة!</div>
        <div class="outrole-sub">لا تعرف الكلمة السرية. القسم فقط:
          <b>${esc(st.categoryLabel || '')}</b><br>
          اسأل وأجب بثقة كأنك تعرفها، ولا تنكشف!</div></div>`
    : hand.word
    ? `<div class="outrole in">
        <div class="outrole-icon">🔒</div>
        <div class="outrole-sub">كلمتك السرية (${esc(
          st.categoryLabel || '')})</div>
        <div class="outrole-word">${esc(hand.word)}</div>
        <div class="outrole-sub">لا تقلها صراحة! لمّح فقط،
          واكشف من لا يعرفها.</div></div>`
    : `<div class="outrole wait"><div class="outrole-icon">⏳</div>
        <div class="outrole-sub">بانتظار بطاقتك… القسم:
          <b>${esc(st.categoryLabel || '')}</b></div></div>`;
  let html = `<div class="outsider">${role}
    <div class="outsteps">${steps}</div>`;
  const qs = st.questions || [];
  if (qs.length)
    html += '<div class="outquestions">'
      + qs.slice(-4).map(q => `<div class="outquestion">
          <b>${esc(gameName(game, q.from))}</b> ← سأل
          <b>${esc(gameName(game, q.to))}</b>${
          q.text ? ': «' + esc(q.text) + '»' : ' (سؤال شفهي)'}
          </div>`).join('') + '</div>';
  if (finished) {
    html += `<div class="outresult">
      <div class="outresult-title">${esc(st.message || 'انتهت اللعبة')}</div>
      <div>🕵️ اللي برا السالفة: <b>${esc(gameName(game,
        st.outsiderCode))}</b></div>
      <div>🔒 الكلمة السرية: <b class="outresult-word">${esc(
        st.revealedWord || hand.word || '')}</b></div>
      ${st.winner && st.winner !== 'draw'
        ? `<div>🏆 الفائز: <b>${esc(gameName(game, st.winner))}</b></div>`
        : ''}</div>`;
  } else if (st.phase === 'question') {
    html += `<p class="center outprogress">الأسئلة: ${qs.length}/${
      game.players.length}</p>`;
    if (myTurn) {
      html += `<div class="outguide">🎯 <b>دورك تسأل!</b>
          اختر سؤالًا جاهزًا بضغطة أو اكتب سؤالك،
          ثم اضغط اسم من تسأله.</div>
        <div class="outready">${OUTSIDER_READY_QUESTIONS.map(q =>
          `<button class="btn alt outreadybtn" data-outq="${esc(q)}">${
            esc(q)}</button>`).join('')}</div>
        <input type="text" id="askInput" class="gameinput"
          maxlength="120" placeholder="سؤالك… (أو اتركه فارغًا لسؤال شفهي)">
        <div class="bigbtns outaskbtns">${game.players
          .filter(pl => pl.code !== me).map(pl =>
            `<button class="btn green" data-gmove="ask"
              data-v="${pl.code}">اسأل ${esc(gameName(game, pl.code))} 👈</button>`).join('')}</div>`;
    } else {
      html += `<div class="outguide wait">⏳ دور <b>${esc(
          gameName(game, st.turn))}</b> يسأل الآن.
          اسمع سؤاله وإجابة من سأله، ولاحظ من يتهرّب!</div>`;
    }
    if (game.host === me)
      html += `<div class="bigbtns"><button class="btn alt"
        data-gmove="skipquestions">⏭️ إنهاء الأسئلة والتصويت الآن</button></div>`;
  } else if (st.phase === 'vote') {
    const voted = st.voted || [];
    html += `<div class="outguide">🗳️ <b>وقت التصويت السرّي!</b>
        من تظنه برا السالفة؟ صوتك لا يظهر لأحد،
        ولا يمكنك التصويت لنفسك.</div>
      <p class="center outprogress">صوّت ${voted.length}/${
        game.players.length}: ${game.players.map(pl =>
          (voted.includes(pl.code) ? '✓ ' : '⏳ ')
          + esc(gameName(game, pl.code))).join(' • ')}</p>`;
    if (!voted.includes(me))
      html += `<div class="outvotegrid">${game.players
        .filter(pl => pl.code !== me).map(pl =>
          `<button class="btn alt outvotebtn" data-gmove="vote"
            data-v="${pl.code}"><span class="outvote-icon">🕵️</span>
            ${esc(gameName(game, pl.code))}</button>`).join('')}</div>`;
    else
      html += '<div class="outguide wait">✓ صوّتت! بانتظار بقية '
        + 'اللاعبين…</div>';
  } else if (st.phase === 'guess') {
    const caughtName = esc(gameName(game, st.outsiderCode));
    html += `<div class="outguide">🎉 <b>انكشف ${caughtName}!</b>
        هو اللي برا السالفة، وعنده فرصة أخيرة: يخمّن الكلمة
        السرية من ٤ خيارات. إن أصاب أخذ +١٠٠،
        وإن أخطأ أخذ الباقون +٥٠ لكل واحد.</div>`;
    if (me === st.outsiderCode)
      html += `<div class="outguide out">🕵️ <b>دورك تخمّن!</b>
          ما الكلمة السرية برأيك؟</div>
        <div class="outguessgrid">${(st.options || []).map(w =>
          `<button class="btn green outguessbtn" data-gmove="outguess"
            data-v="${esc(w)}">${esc(w)}</button>`).join('')}</div>`;
    else
      html += `<div class="outguide wait">⏳ بانتظار تخمين
          <b>${caughtName}</b>… لا تلمّح له!</div>`;
  }
  return html + '</div>';
}
// ---------- v55: سباق الحساب / تخمين الرقم / الرقم الأكبر /
// بلوت / كيرم (واجهة فقط؛ المنطق والحركات في games.js كما هي) ----------
const gameTurnNote = game => game.state.status === 'playing'
  ? (isMyGameTurn(game) ? '<p class="center gameturn">🎯 دورك</p>'
    : `<p class="center gameturn">⏳ دور ${
        esc(gameName(game, game.state.turn))}</p>`) : '';
const gameLastResult = st => st.lastResult
  ? `<p class="center gameresult">${esc(st.lastResult)}</p>` : '';

function mathraceHtml(game) {
  const st = game.state, myTurn = isMyGameTurn(game);
  const total = G.MATH_QUESTIONS || 20;
  const qi = Math.min(st.qIndex || 0, total);
  let html = `<p class="center gameprogress">➗ السؤال ${
      Math.min(qi + 1, total)}/${total}</p>`
    + gameTurnNote(game) + gameLastResult(st);
  if (st.status !== 'playing' || qi >= total)
    return html + '<p class="center gameprogress">🏁</p>';
  const q = G.mathQuestion(st.seed, qi);
  return html + `<div class="matheq" dir="ltr">${q.a} ${
      G.mathOpSymbol(q.op)} ${q.b} = ?</div>
    <div class="mathchoices" dir="ltr">${q.choices.map(c =>
      `<button class="btn alt mathchoice" data-gmove="mathans"
        data-v="${c}" ${myTurn ? '' : 'disabled'}>${c}</button>`)
      .join('')}</div>`;
}

function numguessHtml(game) {
  const st = game.state, myTurn = isMyGameTurn(game);
  const finished = st.status === 'finished';
  let lo = 1, hi = 100;
  for (const g of st.guesses || []) {
    if (String(g.hint).includes('أكبر')) lo = Math.max(lo, g.value + 1);
    else if (String(g.hint).includes('أصغر'))
      hi = Math.min(hi, g.value - 1);
    else if (g.hint === '=') { lo = g.value; hi = g.value; }
  }
  let html = gameTurnNote(game) + gameLastResult(st)
    + `<p class="center gameprogress">🎯 الرقم بين
       <b dir="ltr">${lo} – ${hi}</b></p>`;
  if (finished && st.secret != null)
    html += `<div class="numsecret">🔓 الرقم السري:
      <b>${st.secret}</b></div>`;
  else if (st.status === 'playing')
    html += `<div class="row numguessrow">
      <input type="number" id="numGuessInput" class="gameinput"
        min="1" max="100" inputmode="numeric"
        placeholder="خمّن رقمًا من 1 إلى 100"
        ${myTurn ? '' : 'disabled'}>
      <button class="btn green" data-gmove="numguess"
        ${myTurn ? '' : 'disabled'}>خمّن 🎯</button></div>`;
  const guesses = [...(st.guesses || [])].reverse();
  html += guesses.length
    ? `<div class="numhistory">${guesses.map(g =>
        `<div class="numguessline"><b>${
          esc(gameName(game, g.code))}</b>
          <span class="numval">${g.value}</span>
          <span>${esc(g.hint)}</span></div>`).join('')}</div>`
    : '<p class="center muted">لا تخمينات بعد</p>';
  return html;
}

const HIGH_RANK = v => ({ 1:'A', 11:'J', 12:'Q', 13:'K' }[v] || v);
function highcardHtml(game) {
  const st = game.state, me = myCode(), myTurn = isMyGameTurn(game);
  const rounds = G.HIGHCARD_ROUNDS || 7;
  const round = Math.min(st.roundNo || 1, rounds);
  const draws = st.draws || {};
  const showingLast = !Object.keys(draws).length && !!st.lastDraws;
  const shown = showingLast ? st.lastDraws : draws;
  const suits = ['♠', '♥'];
  const cards = game.players.map((p, i) => {
    const v = shown[p.code];
    return `<div class="highside${p.code === me ? ' mine' : ''}">
      <b>${esc(gameName(game, p.code))}</b>
      <div class="highcard${i % 2 ? ' red' : ''}${
        v == null ? ' back' : ''}">${v == null
        ? '<span class="highback">🂠</span>'
        : `<span class="highcorner">${HIGH_RANK(v)}${suits[i % 2]}</span>
           <span class="highrank">${HIGH_RANK(v)}</span>
           <span class="highsuit">${suits[i % 2]}</span>`}</div></div>`;
  }).join('<span class="highvs">⚔️</span>');
  let html = `<p class="center gameprogress">🂡 الجولة ${
      round}/${rounds}</p>`
    + gameTurnNote(game) + gameLastResult(st)
    + (showingLast && st.status === 'playing'
      ? '<p class="center muted">بطاقات الجولة السابقة</p>' : '')
    + `<div class="highcards" dir="ltr">${cards}</div>`;
  if (st.status === 'playing')
    html += `<div class="bigbtns"><button class="btn green"
      data-gmove="highdraw"
      ${myTurn && draws[me] == null ? '' : 'disabled'}>
      🂡 اسحب بطاقة</button></div>`;
  return html;
}

// ---------- بلوت: شركاء متقابلون (0+2 ضد 1+3) حتى 152 ----------
const BALOOT_SUIT_SYMBOL = { S:'♠', H:'♥', D:'♦', C:'♣' };
const BALOOT_SUIT_NAME = { S:'سبيت', H:'هاص', D:'ديمن', C:'كلفس' };
const balootSuitLabel = s => (BALOOT_SUIT_SYMBOL[s] || '')
  + ' ' + (BALOOT_SUIT_NAME[s] || '');
function balootCardInner(card) {
  const suit = card.slice(0, 1), rank = card.slice(1);
  return `<span class="balootcorner">${rank}<small>${
      BALOOT_SUIT_SYMBOL[suit] || ''}</small></span>
    <span class="balootsuit">${BALOOT_SUIT_SYMBOL[suit] || ''}</span>`;
}
const balootRed = card => 'HD'.includes(card.slice(0, 1));
function balootTeamsHtml(game) {
  const st = game.state || {};
  const myIdx = Math.max(0,
    game.players.findIndex(p => p.code === myCode()));
  const myTeam = myIdx % 2;
  const match = [st.match0 || 0, st.match1 || 0];
  const turnTeam = st.status === 'playing'
    ? game.players.findIndex(p => p.code === st.turn) % 2 : -1;
  const wonTeam = st.status === 'finished' && st.winner
      && st.winner !== 'draw'
    ? game.players.findIndex(p => p.code === st.winner) % 2 : -1;
  return '<div class="scoreboard">' + [0, 1].map(team => {
    const names = game.players.filter((p, i) => i % 2 === team)
      .map(p => esc(gameName(game, p.code))
        + (game.accepted.includes(p.code) ? '' : ' ⏳')).join('، ');
    return `<span class="chip balootteam${
        turnTeam === team ? ' turn' : ''}${
        wonTeam === team ? ' won'
          : wonTeam >= 0 ? ' lost' : ''}">
      ${team === myTeam ? '🟢 نحن' : '🔴 هم'}
      <span class="cellcount">${match[team]}</span>${
        wonTeam === team ? '<span class="winbadge">✓</span>' : ''}
      <small>/152 • ${names}</small></span>`;
  }).join('') + '</div>';
}
function balootHtml(game) {
  const st = game.state, me = myCode(), myTurn = isMyGameTurn(game);
  const players = game.players;
  const myIdx = Math.max(0, players.findIndex(p => p.code === me));
  const myTeam = myIdx % 2;
  const partnerIdx = (myIdx + 2) % 4;
  const playing = st.status === 'playing';
  const suitOrd = { S:0, H:1, D:2, C:3 };
  const hand = [...(game.myHand || [])]
    .map(x => typeof x === 'string' ? x
      : x && (x.card || ((x.suit || '') + (x.rank || ''))))
    .filter(c => /^[SHDC](7|8|9|10|J|Q|K|A)$/.test(c || ''))
    .sort((a, b) => suitOrd[a[0]] - suitOrd[b[0]]
      || G.balootStrength(b, st.trump || '')
        - G.balootStrength(a, st.trump || ''));
  const legal = playing && myTurn && st.phase === 'play'
    ? G.balootLegal(hand, st.trick || [], st.trump || '') : [];
  const seatHtml = (idx, pos) => {
    const p = players[idx];
    if (!p) return `<div class="balootseat ${pos}"></div>`;
    const count = (st.counts || {})[p.code]
      ?? (idx === myIdx ? hand.length : 0);
    const backs = Array.from(
      { length: Math.min(Math.max(count, 0), 8) },
      () => '<span class="balootback"></span>').join('');
    const badges = [
      idx === partnerIdx ? '🤝 شريكك' : '',
      st.dealer === idx ? '🃏 الموزع' : '',
      st.buyer === p.code ? '👑 المشتري' : '',
    ].filter(Boolean).join(' • ');
    return `<div class="balootseat ${pos}${
        playing && st.turn === p.code ? ' turn' : ''}">
      <div class="balootname">${esc(gameName(game, p.code))}</div>
      <div class="balootbacks" dir="ltr">${backs || '—'}
        <span class="balootcount">×${count}</span></div>
      ${badges ? `<div class="balootbadges">${badges}</div>` : ''}
      </div>`;
  };
  // الوسط: المكشوفة أثناء الشراء، أو أوراق الأكلة بمواضع أصحابها
  let center = '';
  if ((st.phase === 'bid1' || st.phase === 'bid2') && st.flipCard)
    center = `<div class="balootflip">
      <div class="balootcardface${balootRed(st.flipCard) ? ' red' : ''}">
        ${balootCardInner(st.flipCard)}</div>
      <div class="balootcenterlabel">المكشوفة</div></div>`;
  else if ((st.trick || []).length)
    center = (st.trick || []).map((card, i) => {
      const idx = players.findIndex(
        p => p.code === (st.trickCodes || [])[i]);
      const rel = ['bottom', 'right', 'top', 'left'][
        ((idx - myIdx) % 4 + 4) % 4];
      return `<div class="baloottrickcard ${rel}">
        <div class="balootcardface${balootRed(card) ? ' red' : ''}">
          ${balootCardInner(card)}</div>
        <div class="baloottrickname">${
          esc(gameName(game, (st.trickCodes || [])[i]))}</div></div>`;
    }).join('');
  else
    center = `<div class="balootcenterlabel">${
      st.contract === 'sun' ? '☀️ صن'
        : st.contract === 'hokm'
        ? 'حكم ' + balootSuitLabel(st.trump)
        : st.lastTrick
        ? 'آخر أكلة: ' + esc(gameName(game, st.lastTrick))
        : '♠️'}</div>`;
  const phaseLabel = { bid1:'الشراء الأول', bid2:'الشراء الثاني',
    play:'اللعب', finished:'انتهت المباراة' }[st.phase] || '';
  const info = [
    phaseLabel ? phaseLabel + ' • نشرة ' + (st.handNo || 1) : '',
    players[st.dealer]
      ? 'الموزع: ' + esc(gameName(game, players[st.dealer].code)) : '',
    st.buyer ? 'المشتري: ' + esc(gameName(game, st.buyer)) + ' ('
      + (st.contract === 'sun' ? 'صن ☀️'
        : 'حكم ' + balootSuitLabel(st.trump)) + ')' : '',
    st.phase === 'play'
      ? 'الأكلة ' + Math.min((st.trickNo || 0) + 1, 8) + '/8'
        + ' • نقاط النشرة: نحن '
        + (myTeam === 0 ? st.handPoints0 || 0 : st.handPoints1 || 0)
        + ' — هم '
        + (myTeam === 0 ? st.handPoints1 || 0 : st.handPoints0 || 0)
      : '',
    st.projectName ? 'مشروع: ' + esc(st.projectName)
      + ' (+' + Math.max(st.project0 || 0, st.project1 || 0) + ')' : '',
    (st.balootTeam ?? -1) >= 0
      ? 'بلوت K+Q الحكم (+20) لفريق ' + (st.balootTeam + 1) : '',
    st.lastHandScore ? 'آخر نشرة (فريق 1–2): '
      + esc(st.lastHandScore)
      + (st.lastHandBuyerWon ? ' ✓ كسب المشتري' : ' ✗ خسران') : '',
  ].filter(Boolean).join(' • ');
  let html = `<div class="baloottable" dir="ltr">
      ${seatHtml(partnerIdx, 'top')}
      ${seatHtml((myIdx + 3) % 4, 'left')}
      <div class="balootcenter">${center}</div>
      ${seatHtml((myIdx + 1) % 4, 'right')}
      ${seatHtml(myIdx, 'bottom')}
    </div>`
    + (info ? `<p class="center balootinfo">${info}</p>` : '')
    + gameTurnNote(game);
  if (playing && myTurn
      && (st.phase === 'bid1' || st.phase === 'bid2')) {
    const flipSuit = (st.flipCard || '').slice(0, 1);
    const hokmBtns = st.phase === 'bid1'
      ? `<button class="btn green" data-gmove="balootbid"
           data-v="hokm">حكم ${balootSuitLabel(flipSuit)}</button>`
      : (G.BALOOT_SUITS || ['S', 'H', 'D', 'C'])
          .filter(s => s !== flipSuit).map(s =>
            `<button class="btn green" data-gmove="balootbid"
              data-v="${s}">حكم ${balootSuitLabel(s)}</button>`)
          .join('');
    html += `<div class="bigbtns balootbids">${hokmBtns}
      <button class="btn" data-gmove="balootbid"
        data-v="sun">صن ☀️</button>
      <button class="btn alt" data-gmove="balootbid"
        data-v="pass">بس ⏭</button></div>`;
  }
  html += `<div class="baloothandlabel">أوراقك (${hand.length})${
      legal.length ? ' — المضيئة ذهبيًا قابلة للعب' : ''}</div>
    <div class="baloothand" dir="ltr">${hand.map(card => {
      const can = legal.includes(card);
      return `<button class="balootcard${balootRed(card) ? ' red' : ''}${
          st.trump && card[0] === st.trump ? ' trump' : ''}${
          can ? ' legal' : legal.length ? ' unplayable' : ''}"
        data-gmove="balootcard" data-v="${card}"
        ${can ? '' : 'disabled'}
        aria-label="${card.slice(1)} ${BALOOT_SUIT_NAME[card[0]] || ''}">
        ${balootCardInner(card)}</button>`;
    }).join('') || '<p class="muted">—</p>'}</div>`;
  return html;
}

// ---------- كيرم: لوحة مربعة، خطي الأسفل دائمًا أسفل الشاشة ----------
// للاعب 1 تُقلب اللوحة عموديًا (y ← 100-y) فيظهر خطه (y=16)
// أسفل؛ زاوية العرض سالبة للأعلى، وتُحوَّل عند الضرب إلى زاوية
// حقيقية (للاعب 1: عكس الإشارة). إعادة تشغيل الحركة من
// lastShot غير منفذة (تظهر النتيجة مباشرة مع رسالة الضربة).
const carromAngleLabel = angle => {
  const dev = Math.round(angle + 90);
  return dev === 0 ? 'مستقيم ⬆️'
    : dev > 0 ? 'يمين ' + dev + '°' : 'يسار ' + (-dev) + '°';
};
function carromHtml(game) {
  const st = game.state, me = myCode(), myTurn = isMyGameTurn(game);
  const myIdx = Math.max(0,
    game.players.findIndex(p => p.code === me));
  const flip = myIdx === 1;
  const aim = game.carromAim || { x:50, angle:-90, power:55 };
  const discs = (st.discs || []).map(d =>
    `<span class="carromdisc t${d.t}" style="left:${d.x}%;top:${
      flip ? 100 - d.y : d.y}%"></span>`).join('');
  const rad = aim.angle * Math.PI / 180;
  const len = 12 + aim.power * 0.28;
  const arrow = myTurn && st.status === 'playing'
    ? `<svg class="carromaim" viewBox="0 0 100 100"
         preserveAspectRatio="none" aria-hidden="true">
         <line id="carromAimLine" x1="${aim.x}" y1="84"
           x2="${aim.x + len * Math.cos(rad)}"
           y2="${84 + len * Math.sin(rad)}"/>
         <circle id="carromAimDot" r="1.6"
           cx="${aim.x + len * Math.cos(rad)}"
           cy="${84 + len * Math.sin(rad)}"/></svg>
       <span class="carromstriker" id="carromStriker"
         style="left:${aim.x}%;top:84%"></span>` : '';
  let html = gameTurnNote(game)
    + (st.message
      ? `<p class="center gameresult">${esc(st.message)}</p>` : '')
    + (st.queenPending === myIdx
      ? '<p class="center carromqueen">👑 غطِّ الملكة: أسقط قرصًا '
        + 'آخر في هذه الضربة وإلا عادت للوسط!</p>'
      : st.queenPending >= 0
      ? `<p class="center carromqueen">👑 ${
          esc(gameName(game,
            (game.players[st.queenPending] || {}).code))}
          يجب أن يغطي الملكة</p>` : '')
    + `<div class="carromboard" id="carromBoard" dir="ltr">
        <span class="carrompocket tl"></span>
        <span class="carrompocket tr"></span>
        <span class="carrompocket bl"></span>
        <span class="carrompocket br"></span>
        <span class="carromcenter"></span>
        <span class="carrombase top"></span>
        <span class="carrombase bottom"></span>
        ${discs}${arrow}</div>`
    + `<p class="center muted carrommeta">أقراص باقية: ${
        (st.discs || []).length} • ضربات: ${st.shotCount || 0}</p>`;
  if (myTurn && st.status === 'playing')
    html += `<div class="carromcontrols">
      <label class="carromrow"><span>المضرب ↔</span>
        <input type="range" id="carromX" dir="ltr" min="22" max="78"
          step="1" value="${aim.x}">
        <b id="carromXVal">${Math.round(aim.x)}</b></label>
      <label class="carromrow"><span>الاتجاه 🧭</span>
        <input type="range" id="carromAngle" dir="ltr" min="-165"
          max="-15" step="1" value="${aim.angle}">
        <b id="carromAngleVal">${carromAngleLabel(aim.angle)}</b></label>
      <label class="carromrow"><span>القوة 💪</span>
        <input type="range" id="carromPower" dir="ltr" min="10"
          max="100" step="1" value="${aim.power}">
        <b id="carromPowerVal">${Math.round(aim.power)}%</b></label>
      <p class="center muted carromhint">اسحب على اللوحة للتصويب
        (الاتجاه والقوة)، واسحب المضرب على خطه لتحريكه</p>
      <div class="bigbtns"><button class="btn green"
        data-gmove="carromshot">🎯 اضرب</button></div></div>`;
  return html;
}
function bindCarromAim(game) {
  const board = document.getElementById('carromBoard');
  if (!board || board.dataset.bound) return;
  board.dataset.bound = '1';
  const xIn = document.getElementById('carromX');
  const aIn = document.getElementById('carromAngle');
  const pIn = document.getElementById('carromPower');
  if (!xIn || !aIn || !pIn) return; // ليست ضربتي: لا تحكم
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const update = () => {
    const aim = { x:Number(xIn.value), angle:Number(aIn.value),
      power:Number(pIn.value) };
    game.carromAim = aim;
    const striker = document.getElementById('carromStriker');
    if (striker) striker.style.left = aim.x + '%';
    const rad = aim.angle * Math.PI / 180;
    const len = 12 + aim.power * 0.28;
    const x2 = aim.x + len * Math.cos(rad);
    const y2 = 84 + len * Math.sin(rad);
    const line = document.getElementById('carromAimLine');
    const dot = document.getElementById('carromAimDot');
    if (line) {
      line.setAttribute('x1', aim.x); line.setAttribute('x2', x2);
      line.setAttribute('y2', y2);
    }
    if (dot) { dot.setAttribute('cx', x2); dot.setAttribute('cy', y2); }
    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    set('carromXVal', Math.round(aim.x));
    set('carromAngleVal', carromAngleLabel(aim.angle));
    set('carromPowerVal', Math.round(aim.power) + '%');
  };
  [xIn, aIn, pIn].forEach(el =>
    el.addEventListener('input', update));
  let mode = null;
  const pos = e => {
    const r = board.getBoundingClientRect();
    return { x:(e.clientX - r.left) / r.width * 100,
      y:(e.clientY - r.top) / r.height * 100 };
  };
  const move = e => {
    if (!mode) return;
    const p = pos(e);
    if (mode === 'striker') {
      xIn.value = Math.round(clamp(p.x, 22, 78));
    } else {
      const dx = p.x - Number(xIn.value), dy = p.y - 84;
      const dist = Math.hypot(dx, dy);
      if (dist > 2) {
        // التصويب للأعلى فقط (sin الزاوية الحقيقية > 0.2 بالمنطق)
        const ang = dy >= -2 ? (dx >= 0 ? -15 : -165)
          : clamp(Math.atan2(dy, dx) * 180 / Math.PI, -165, -15);
        aIn.value = Math.round(ang);
        pIn.value = Math.round(clamp(dist * 1.7, 10, 100));
      }
    }
    update();
  };
  board.addEventListener('pointerdown', e => {
    const p = pos(e);
    mode = p.y > 74 && Math.abs(p.x - Number(xIn.value)) < 12
      ? 'striker' : 'aim';
    try { board.setPointerCapture(e.pointerId); } catch (_) {}
    move(e);
    e.preventDefault();
  });
  board.addEventListener('pointermove', move);
  const end = () => { mode = null; };
  board.addEventListener('pointerup', end);
  board.addEventListener('pointercancel', end);
  update();
}

function newGameHtml(game) {
  const st = game.state, me = myCode(), myTurn = isMyGameTurn(game);
  const turnNote = st.status === 'playing'
    ? (myTurn ? '<p class="center">🎯 دورك</p>'
      : `<p class="center">⏳ ${esc(gameName(game, st.turn))}</p>`) : '';
  switch (game.kind) {
    case 'gomoku':
      return turnNote + gridHtml(15, [...st.boardText].map((v, i) =>
        `<button data-gmove="cell" data-v="${i}"
          class="${i === st.lastCell ? 'win' : ''}"
          ${v !== '.' || !myTurn ? 'disabled' : ''}>${v === 'X' ? '⚫'
            : v === 'O' ? '⚪' : ''}</button>`).join(''), 'board15');
    case 'snakes':
      return game.players.map(p => `<div class="dicetrack"><div class="lane">
        <b style="min-width:90px">${esc(gameName(game, p.code))}</b>
        <div class="bar"><div class="fill"
          style="width:${(st.positions[p.code] || 0)}%"></div></div>
        <span>${st.positions[p.code] || 0}/100</span></div></div>`).join('')
        + (st.lastRoll ? `<p class="center">🎲 ${st.lastRoll.value}</p>` : '')
        + (myTurn ? '<div class="bigbtns"><button class="btn" data-gmove="roll" aria-label="ارمِ النرد">🎲</button></div>' : turnNote);
    case 'checkers':
    case 'chess': {
      const isChess = game.kind === 'chess';
      const legal = myTurn ? (isChess
        ? G.chessLegalMoves(st.boardText, me === st.whiteCode)
        : G.checkersMoves(st.boardText, st.marks[me], st.mustFrom)) : [];
      const dests = legal.filter(m => m.from === game.selCell)
        .map(m => m.to);
      const label = v => isChess ? (CHESS_GLYPH[v] || '')
        : v === 'r' ? '🔴' : v === 'R' ? '👑' : v === 'b' ? '⚫'
        : v === 'B' ? '♛' : '';
      return turnNote + (isChess && st.check
          ? '<p class="center">⚠️ كش!</p>' : '')
        + gridHtml(8, [...st.boardText].map((v, i) => {
          const dark = (Math.floor(i / 8) + i % 8) % 2 === 1;
          return `<button data-gmove="selcell" data-v="${i}"
            class="${dests.includes(i) ? 'win' : ''}"
            style="${dark ? 'background:var(--border)' : ''}
              ${i === game.selCell ? 'outline:3px solid var(--accent)' : ''}"
            ${myTurn ? '' : 'disabled'}>${label(v)}</button>`;
        }).join(''), 'board8');
    }
    case 'ludo':
      return game.players.map(p => `<p class="center ludoline">
        ${esc(gameName(game, p.code))}: ${(st.tokens[p.code] || [])
          .map(t => t === -1 ? '🏠' : t === 40 ? '🏁' : '📍' + t)
          .join(' ')}</p>`).join('')
        + (st.lastRoll ? `<p class="center">🎲 ${st.lastRoll.value}</p>` : '')
        + (myTurn && !st.pendingRoll
          ? '<div class="bigbtns"><button class="btn" data-gmove="roll" aria-label="ارمِ النرد">🎲</button></div>'
          : myTurn && st.pendingRoll
          ? `<p class="center">🎲 ${st.pendingRoll}</p>
             <div class="bigbtns">${[0,1].map(i =>
               `<button class="btn" data-gmove="token" data-v="${i}">📍 ${i + 1}</button>`).join('')}
             <button class="btn alt" data-gmove="ludopass">تمرير</button></div>`
          : turnNote);
    case 'race2048': {
      const secs = Math.max(0, Math.ceil((st.deadline - Date.now()) / 1000));
      const myGrid = st.grids[me] || Array(16).fill(0);
      return `<p class="center">${countdownHtml(st.deadline, 'mmss')}
        • ${st.scores[me] || 0}</p>`
        + gridHtml(4, myGrid.map(v =>
          `<button disabled>${v || ''}</button>`).join(''), 'grid2048')
        + `<div class="dpad">
          <button class="btn up" data-gmove="dir2048" data-v="U">⬆️</button>
          <button class="btn" data-gmove="dir2048" data-v="L">⬅️</button>
          <button class="btn" data-gmove="dir2048" data-v="D">⬇️</button>
          <button class="btn" data-gmove="dir2048" data-v="R">➡️</button></div>`
        + (secs === 0 && st.status === 'playing'
          ? '<div class="bigbtns"><button class="btn green" data-gmove="finish2048" aria-label="إنهاء">🏁</button></div>' : '');
    }
    case 'dominoes': {
      const hand = game.myHand || [];
      return `<p class="chainbox">${st.chain.join(' | ') || '—'}
        ${st.ends ? `• ${st.ends[0]} | ${st.ends[1]}` : ''}
        • 🁢 ${st.boneyardCount}</p>`
        + '<div class="countsrow">' + game.players.map(p =>
          `<p class="center muted">${esc(gameName(game, p.code))} ${st.counts[p.code]}</p>`).join('') + '</div>'
        + turnNote
        + (game.pendingDomino
          ? `<p class="center">${game.pendingDomino}؟</p>
             <div class="bigbtns">
             <button class="btn" data-gmove="domino" data-v="L">⬅️ ${st.ends[0]}</button>
             <button class="btn" data-gmove="domino" data-v="R">${st.ends[1]} ➡️</button></div>` : '')
        + `<div class="hand">${hand.map(t =>
            `<button class="playcard" data-gmove="domtile"
              data-v="${t.a}-${t.b}" ${myTurn ? '' : 'disabled'}>
              ${t.a}•${t.b}</button>`).join('')
            || '<p class="muted">—</p>'}</div>`
        + (myTurn ? `<div class="bigbtns">
            <button class="btn alt" data-gmove="domdraw" aria-label="اسحب">🁢</button>
            <button class="btn alt" data-gmove="dompass">تمرير</button></div>` : '');
    }
    case 'sudoku': {
      const mine = {};
      for (const o of game.myHand || []) mine[o.cell] = o.digit;
      return `<p class="center">✓ ${Object.keys(mine).length}/${st.totalBlanks}</p>`
        + gridHtml(9, [...st.puzzle].map((v, i) =>
          `<button data-gmove="sudcell" data-v="${i}"
            class="${i === game.selCell ? 'win' : ''}"
            style="${(Math.floor(i / 27) + Math.floor(i % 9 / 3)) % 2
              ? 'background:var(--border)' : ''}">
            ${v !== '0' ? v : mine[i] || ''}</button>`).join(''), 'board9')
        + `<div class="sudpad">${[1,2,3,4,5,6,7,8,9].map(d =>
            `<button class="btn alt" data-gmove="suddigit"
              data-v="${d}">${d}</button>`).join('')}</div>`;
    }
    case 'crossword':
      return `<div class="clues">${st.clues.map(c =>
          `<span>${esc(c)}</span>`).join('')}</div>`
        + gridHtml(5, [...st.grid].map((v, i) =>
          `<button data-gmove="crosscell" data-v="${i}"
            class="${i === game.selCell ? 'win' : ''}"
            ${v === '#' ? 'disabled style="background:var(--border)"' : ''}>
            ${v === '.' || v === '#' ? '' : v}</button>`).join(''), 'board5')
        + `<div class="lettergrid">${[...'ابتثجحخدذرزسشصضطظعغفقكلمنهوية']
            .map(ch => `<button data-gmove="crossletter"
              data-v="${ch}">${ch}</button>`).join('')}</div>`;
    case 'battleship': {
      const foe = game.players.find(p => p.code !== me);
      const myShots = st.shots[me] || [], myHits = st.hits[me] || [];
      const foeShots = foe ? st.shots[foe.code] || [] : [];
      const foeHits = foe ? st.hits[foe.code] || [] : [];
      const draft = game.battleDraft || '.'.repeat(64);
      let html = '';
      if (st.phase === 'place') {
        html += `<div class="battleplace"><p class="center">🚢 ${game.battleShipIdx || 0}/3
          ${st.commits[me] ? '✓ ⏳' : ''}</p>
          <div class="bigbtns"><button class="btn alt"
            data-gmove="battleorient" aria-label="اتجاه">${game.battleHoriz === false
              ? '↕️' : '↔️'}</button>
          <button class="btn alt" data-gmove="battlereset">مسح</button>
          <button class="btn green" data-gmove="battlecommit"
            ${(game.battleShipIdx || 0) < 3 || st.commits[me]
              ? 'disabled' : ''} aria-label="تأكيد">⚓</button></div>`
          + gridHtml(8, [...draft].map((v, i) =>
            `<button data-gmove="battleplace" data-v="${i}"
              ${st.commits[me] ? 'disabled' : ''}>${v === 'S'
                ? '🚢' : ''}</button>`).join(''), 'battlegrid') + '</div>';
      } else {
        html += turnNote
          + '<div class="battleboards"><div class="battlecol">'
          + `<p class="center">🔴 💥 ${myHits.length}/8</p>`
          + gridHtml(8, Array.from({ length:64 }, (_, i) =>
            `<button data-gmove="battleshot" data-v="${i}"
              ${myTurn && !st.pendingShot && !myShots.includes(i)
                ? '' : 'disabled'}>${myHits.includes(i) ? '💥'
                : myShots.includes(i) ? '•' : ''}</button>`).join(''), 'battlegrid')
          + '</div><div class="battlecol">'
          + `<p class="center">🟢 💥 ${foeHits.length}/8</p>`
          + gridHtml(8, [...draft].map((v, i) =>
            `<button disabled>${foeHits.includes(i) ? '💥'
              : foeShots.includes(i) ? '•'
              : v === 'S' ? '🚢' : ''}</button>`).join(''), 'battlegrid')
          + '</div></div>';
        if (st.phase === 'reveal')
          html += '<p class="center">⏳</p>';
      }
      return html;
    }
    case 'drawguess': {
      const isDrawer = st.drawerCode === me;
      const svg = `<svg viewBox="0 0 1000 1000" class="drawsvg">
        ${st.strokes.map(s => `<polyline fill="none"
          stroke="${esc(s.color)}" stroke-width="${s.width * 4}"
          stroke-linecap="round" points="${s.points.reduce(
            (acc, n, i) => acc + (i % 2 ? n + ' ' : n + ','), '')}"/>`)
          .join('')}</svg>`;
      return `<p class="center">${isDrawer
          ? '🎨 <b>' + esc(game.private?.word || '') + '</b>'
          : '🔤 ' + st.wordLength}
        • ${countdownHtml(st.deadline)}</p>`
        + `<div class="drawstage">${svg}${isDrawer
            && st.status === 'playing'
            ? '<canvas id="drawCanvas" width="420" height="420"></canvas>'
            : ''}</div>`
        + (isDrawer && st.status === 'playing'
          ? `<div class="bigbtns"><button class="btn alt"
               data-gmove="drawclear">مسح</button></div>`
          : st.status === 'playing'
          ? `<div class="row"><input type="text" id="guessInput"
               class="gameinput" placeholder="تخمينك…" maxlength="20">
             <button class="btn" data-gmove="guess">تخمين</button></div>` : '')
        + st.guesses.slice(-4).map(g => `<p class="center muted guessline">
            ${esc(gameName(game, g.code))}: ${esc(g.text)}
            ${g.correct ? '✅' : ''}</p>`).join('')
        + (st.revealedWord
          ? `<p class="center"><b>${esc(st.revealedWord)}</b></p>` : '');
    }
    case 'outsider': return outsiderHtml(game);
    default: return '';
  }
}
function bindDrawCanvas(game) {
  const canvas = document.getElementById('drawCanvas');
  if (!canvas || canvas.dataset.bound) return;
  canvas.dataset.bound = '1';
  const ctx = canvas.getContext('2d');
  let drawing = false, points = [];
  const pos = e => {
    const r = canvas.getBoundingClientRect();
    return [Math.round((e.clientX - r.left) / r.width * 1000),
      Math.round((e.clientY - r.top) / r.height * 1000)];
  };
  canvas.addEventListener('pointerdown', e => {
    drawing = true; points = pos(e);
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (!drawing) return;
    const p = pos(e);
    const last = points.slice(-2);
    if (Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]) < 12)
      return;
    points.push(...p);
    ctx.strokeStyle = '#000'; ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(last[0] / 1000 * 420, last[1] / 1000 * 420);
    ctx.lineTo(p[0] / 1000 * 420, p[1] / 1000 * 420);
    ctx.stroke();
    if (points.length >= 200) {
      doGameMove(game, { stroke:{ points, color:'#000', width:4 } });
      points = p;
    }
  });
  const end = () => {
    if (!drawing) return;
    drawing = false;
    if (points.length >= 4)
      doGameMove(game, { stroke:{ points, color:'#000', width:4 } });
    points = [];
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
}
/** سفن حربية: رد تلقائي على طلقة الخصم وكشف تلقائي في النهاية. */
function battleshipAuto(game) {
  const st = game.state;
  if (!st || game.kind !== 'battleship') return;
  if (st.phase === 'battle' && st.pendingShot
      && st.pendingShot.by !== myCode() && game.battleDraft) {
    const cell = st.pendingShot.cell;
    doGameMove(game, { answer:true,
      hit: game.battleDraft[cell] === 'S' });
  }
  if (st.phase === 'reveal' && game.battleDraft && game.battleSalt
      && !(st.reveals || {})[myCode()]) {
    doGameMove(game, { placement: game.battleDraft,
      salt: game.battleSalt });
  }
}

// ---------- بدء ----------
{ const b = $('#setupOpenExisting');
  if (b) b.onclick = () => showTransferRestoreDialog(''); }
// رابط نقل #transfer=CODE (باركود من جهاز آخر/كاميرا آيفون)
function processTransferHash() {
  const code = P.parseTransferQr(location.hash || '');
  if (!code || !(location.hash || '').includes('transfer=')) return;
  history.replaceState(null, '', location.pathname + location.search);
  setTimeout(() => showTransferRestoreDialog(code), 300);
}
window.addEventListener('hashchange', processTransferHash);
if (!S.name) {
  $('#setup').hidden = false;
  $('#setupBtn').onclick = () => {
    const n = $('#setupName').value.trim(); if (!n) return;
    S.name = n; save(); $('#setup').hidden = true; render(); connectMqtt();
    // إذن الإشعارات من بطاقة الإشعارات في الإعدادات ⚙️ (لا مفاجأة هنا)
    processPendingAdd(); // رابط باركود فُتح قبل الإعداد
    processPendingFamily(); // رابط دعوة مجموعة فُتح قبل الإعداد
  };
} else connectMqtt();
applyTheme(); render();
flushFeedbackQueue(false); // «تواصل معنا»: إعادة محاولة المنتظر
maybeShowInviteLanding(); // دعوة على أندرويد: بطاقة التوجيه قبل أي طلب
processTransferHash(); // v49 رابط فتح حساب منقول
processPendingAdd();
processPendingFamily();
// ارتفاع المنطقة المرئية فعليًا (سفاري/PWA + لوحة المفاتيح) حتى لا يُقصّ شريط الكتابة أسفل الشاشة
let lastVvh = 0;
const setVvh = () => { const vv = window.visualViewport, st = document.documentElement.style;
  const h = vv?.height || window.innerHeight;
  st.setProperty('--vvh', h + 'px');
  st.setProperty('--vvtop', (vv?.offsetTop || 0) + 'px');
  // تدوير/تغيير حجم/لوحة مفاتيح: أعد ملاءمة اللعبة للشاشة
  if (h !== lastVvh) { lastVvh = h; fitGameToScreen(); } };
setVvh();
window.visualViewport?.addEventListener('resize', setVvh);
window.visualViewport?.addEventListener('scroll', setVvh);
window.addEventListener('resize', setVvh);
window.addEventListener('orientationchange', () => setTimeout(setVvh, 250));
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js')
    .then(reg => {
      swReg = reg;
      watchSwUpdates(reg); // v36: شريط «يوجد تحديث جديد»
      refreshPushSubscription();
      reg.update().catch(()=>{});
      setInterval(() => reg.update().catch(()=>{}), 60 * 60 * 1000);
    }).catch(()=>{});
  // بعد skip-waiting من زر «تحديث الآن» فقط نعيد التحميل بالنسخة الجديدة
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (updateReloading) { updateReloading = false; location.reload(); }
  });
  const updateNowBtn = $('#updateNowBtn');
  if (updateNowBtn) updateNowBtn.onclick = applyWebUpdate;
  const updateLaterBtn = $('#updateLaterBtn');
  if (updateLaterBtn) updateLaterBtn.onclick = () => {
    updateBannerDismissed = true;
    $('#updateBanner').hidden = true;
  };
  // ضغط إشعار النظام: Service Worker يركّز النافذة ويرسل هنا لفتح المحادثة
  navigator.serviceWorker.addEventListener('message', e => {
    const d = e.data || {};
    if (d.type === 'open-notification' && d.group && S.name) openGroup(d.group);
    else if (d.type === 'open-notification' && d.peer && S.name) openChat(d.peer);
    else if (d.type === 'open-notification') render();
    else if (d.type === 'push-subscription-changed') refreshPushSubscription();
  });
}
// فتح من إشعار/رابط #chat=<CODE>: افتح محادثة تلك الجهة مباشرة
function processChatHash() {
  const m = /^#chat=([A-Za-z0-9-]+)/.exec(location.hash || '');
  if (!m || !S.name) return;
  const code = P.normalizeCode(m[1]);
  history.replaceState(null, '', location.pathname + location.search);
  if (code && code !== myCode()) openChat(code);
}
window.addEventListener('hashchange', processChatHash);
processChatHash();
// فتح من إشعار مجموعة #group=<groupId>
function processGroupHash() {
  const m = /^#group=([0-9a-f-]{36})/i.exec(location.hash || '');
  if (!m || !S.name) return;
  history.replaceState(null, '', location.pathname + location.search);
  openGroup(m[1].toLowerCase());
}
window.addEventListener('hashchange', processGroupHash);
processGroupHash();

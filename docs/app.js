// «اتصالنا» — نسخة آيفون (ويب/PWA) متوافقة مع أندرويد v1.16+
// نفس البروتوكول: رمز دعوة، MQTT مشفر AES-GCM، WebRTC صوت Opus ~12kbps
// وفيديو اختياري قليل البيانات (~250kbps) بإعادة تفاوض video_offer/answer،
// دردشة نصية/صوتية محفوظة retained، حضور/يكتب، وضع داكن.
import * as P from './protocol.js';
import { MqttWsClient } from './mqtt.js';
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
  directoryAlerts:[], directoryPendingClear:false
};
const save = () => localStorage.setItem(LS, JSON.stringify(S));
if (!S.code) { S.code = P.generateCode(); save(); }
// موضوع ntfy السري لإشعارات آيفون عند إغلاق التطبيق (يُشارك مع الجهات
// فقط داخل الحضور المشفر؛ انظر بطاقة الإشعارات في قسم الجهات)
if (!P.isValidNtfyTopic(S.ntfyTopic)) { S.ntfyTopic = P.generateNtfyTopic(); save(); }
// اشتراك Web Push الخاص بي (إن فعّلته) — يُشارك مع الجهات داخل الحضور المشفر
S.pushSub = P.normalizePushSub(S.pushSub);
const myCode = () => P.normalizeCode(S.code);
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
      sendInbox(code, { type:'reject', callId:w.callId, reason:'declined' });
    }
    if (call.peer === code && call.state !== 'idle') hangupCall(); // إنهاء أي مكالمة جارية معه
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
const contactName = code => (S.contacts.find(c => c.code === P.normalizeCode(code)) || {}).name || 'متصل جديد';
function upsertContact(name, code) {
  code = P.normalizeCode(code); if (!code || code === myCode()) return;
  const c = S.contacts.find(x => x.code === code);
  if (c) { if (name) c.name = name; } else S.contacts.push({ name: name || 'متصل جديد', code });
  save(); subscribePresence(code);
}
function addHistory(name, code, kind, dur=0) {
  S.history.unshift({ name, code: P.normalizeCode(code), kind, time: Date.now(), dur });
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
  if (ui.chatPeer === m.peer) renderChat();
  return mediaUrls[m.mediaId];
}

// ---------- المظهر ----------
function applyTheme() {
  const dark = S.theme === 'dark' || (S.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('#themeBtn').textContent = dark ? '☀️' : '🌙';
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
    return !!(mqtt && mqtt.publish(topic, payload, true));
  });
}
function sendEncrypted(toCode, msg, topic, retained=false) {
  // تسلسل الإرسال: العرض/الجواب يجب أن يُنشر قبل مرشحات ICE،
  // وإلا حذفها الطرف الآخر لأنها وصلت قبل معرفة المكالمة.
  const run = async () => {
    msg.from = myCode(); msg.fromName = S.name || 'مستخدم آيفون'; msg.callId = msg.callId ?? '';
    if (!msg.ts) msg.ts = Date.now();
    const payload = await P.encryptMessage(toCode, msg);
    return !!(mqtt && mqtt.publish(topic, payload, retained));
  };
  const result = sendQueue.then(run, run);
  sendQueue = result.catch(() => {});
  return result;
}
const sendInbox = (to, msg) => P.topicFor(to).then(t => sendEncrypted(to, msg, t, false));
async function clearRetained(topic) { if (mqtt && connected) mqtt.publish(topic, new Uint8Array(0), true); }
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
    k.initialDone = true; save(); renderContacts();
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
      save(); renderContacts();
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
  save(); renderContacts();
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
  ui.tab = 'contacts'; ui.chatPeer = null; render();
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
  save(); renderContacts();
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
    S.directoryKnown.initialDone = true; save(); renderContacts();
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
    S.directoryPendingClear = false; save();
    await subscribeDirectory();
  } else {
    clearTimeout(directorySyncTimer); directorySyncTimer = null;
    if (mqtt) mqtt.unsubscribe([P.DIRECTORY_MEMBER_PATTERN]);
    await clearDirectoryCard();
  }
  save(); renderContacts();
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
      save(); renderContacts();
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
  save(); renderContacts();
}
function dismissDirectorySuggestion(code) {
  code = P.normalizeCode(code);
  if (!S.directoryDismissed.includes(code)) S.directoryDismissed.push(code);
  S.directoryAlerts = S.directoryAlerts.filter(a => a.code !== code);
  save(); renderContacts();
}
function addDirectorySuggestion(name, code) {
  code = P.normalizeCode(code);
  if (isBlocked(code)) { alert('🚫 هذا الشخص محظور عندك — ألغِ الحظر من الجهات أولًا'); return; }
  // إضافة = طلب إضافة عادي؛ للطرف الآخر حرية القبول أو التجاهل
  upsertContact(name, code); sendAddRequest(code);
  S.directoryAlerts = S.directoryAlerts.filter(a => a.code !== code);
  save(); render();
}

async function connectMqtt() {
  if (mqtt && (connected)) return;
  const topics = [await P.topicFor(myCode()), await P.addTopicPattern(myCode()),
    await P.byeTopicPattern(myCode()), await P.chatTopicPattern(myCode()),
    await P.readTopicPattern(myCode()), await P.mediaTopicPattern(myCode())];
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
      flushOutbox(); publishPresence();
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
  if (P.incomingBlockedAction(S.blocked, from) === 'ignore'
      && ['offer','add_request','typing','contact','media','media_req'].includes(msg.type)
      || isBlocked(from) && msg.type && msg.type.startsWith('chat')) {
    // محظور: مكالمة تُرفض تلقائيًا بصمت (لا رنين/إشعار/سجل)، ورسائل/
    // وسائط/طلب إضافة تُتجاهل بلا إشعار ولا تأكيد استلام/قراءة.
    if (msg.type === 'offer' && msg.callId && !endedCalls.has(msg.callId)) {
      endedCalls.add(msg.callId); earlyIce.delete(msg.callId);
      const m = { type:'reject', callId:msg.callId, reason:'declined' };
      sendInbox(from, { ...m });
      P.byeTopicFor(from, myCode()).then(t => sendEncrypted(from, { ...m }, t, true));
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
  if (msg.type === 'typing') handleTyping(from, msg);
  else if (msg.type === 'contact' || msg.type === 'media' || msg.type === 'media_req'
      || (msg.type && msg.type.startsWith('chat'))) handleChat(msg, from, fromName);
  else if (msg.type === 'add_request') handleAddRequest(from, fromName, msg.ts || Date.now());
  else if (msg.type === 'offer') onOffer(msg, from, fromName);
  else if (msg.type === 'ringing') onRinging(msg, from);
  else if (msg.type === 'answer') onAnswer(msg);
  else if (msg.type === 'video_offer') onVideoOffer(msg, from);
  else if (msg.type === 'video_answer') onVideoAnswer(msg, from);
  else if (msg.type === 'video_off') onVideoOff(msg, from);
  else if (msg.type === 'ice') onIce(msg);
  else if (msg.type === 'reject' || msg.type === 'bye') onByeReject(msg, from, fromName);
  else if (msg.type === 'bye_ack') onByeAck(msg);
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
function handleAddRequest(from, fromName, ts) {
  if (!from || from === myCode() || isBlocked(from)) return;
  if (ts <= (S.handledAdds[from] || 0)) { clearAddRequest(from); return; }
  if (S.contacts.some(c => c.code === from)) {
    upsertContact(fromName, from); S.handledAdds[from] = ts; save(); clearAddRequest(from); render(); return;
  }
  if (!S.addRequests.some(r => r.code === from)) {
    S.addRequests.push({ name: fromName, code: from, ts }); save();
    notify('طلب إضافة', `أضافك ${fromName}`, { tag:'add-' + from, peer:from, kind:'add' });
  }
  render();
}

// ---------- الحضور ----------
let heartbeat = null;
const effectivelyOnline = () => document.visibilityState === 'visible' || call.state !== 'idle';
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
  const req = P.ntfyRequest(topic, kind);
  if (!req) return false;
  try { const r = await fetch(req.url, req.init); return r.ok; }
  catch (_) { return false; }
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
      S.pushSub = clean; save(); publishPresence(); renderContacts();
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
      : await sendEncrypted(m.peer, { type:'chat', kind:'text', msgId:m.id, body:m.body, ts:m.time },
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
  const p = pendingMedia[mediaId]
    || (pendingMedia[mediaId] = { parts:{}, from:'', reqs:0 });
  p.parts[index] = bytes;
  if (p.meta) {
    const m = chatOf(p.from).find(x => x.mediaId === mediaId);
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
      sendInbox(p.from, P.mediaReqMessage({ mediaId, missing,
        ts:Date.now(), from:myCode(), fromName:S.name || '' }));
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
  const m = chatOf(p.from).find(x => x.mediaId === mediaId);
  if (m) { m.status = 'done'; m.received = p.meta.chunks;
    m.read = ui.chatPeer === p.from; save(); }
  delete pendingMedia[mediaId];
  ackChat(p.from, p.meta.msgId); // المُرسِل يمسح الأجزاء المحفوظة عند التأكيد
  clearRetained(await P.chatTopicFor(myCode(), p.from, p.meta.msgId));
  if (ui.chatPeer !== p.from)
    notify(contactName(p.from),
      p.meta.kind === 'photo' ? '📷 صورة' : p.meta.kind === 'video'
        ? '🎥 مقطع فيديو' : '📄 مستند: ' + (p.meta.name || ''),
      { tag:'chat-' + p.from, peer:p.from, kind:'message' });
  if (ui.chatPeer === p.from) sendReadReceipt(p.from);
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
  if (!file || !ui.chatPeer || isBlocked(ui.chatPeer)) return;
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
    await sendMedia(ui.chatPeer, prep);
  } catch (e) { alert(e.message || 'تعذّر تجهيز الملف'); }
}
function flushOutbox() {
  // فقط ما لم يُنشر فعلًا (pending/failed). «أُرسلت» محفوظة retained عند
  // الوسيط وتنتظر الطرف، فإعادة نشرها عند كل اتصال عبث وقد تُحيي رسالة
  // استلمها الطرف ومسحها إن ضاع تأكيد الاستلام.
  for (const list of Object.values(S.chats))
    for (const m of list) if (P.shouldRepublishChat(m)) publishChatMessage(m);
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
async function sendVoice(peer, blob, duration) {
  if (isBlocked(peer)) return; // محظور: لا مراسلة حتى إلغاء الحظر
  const m = { id:newMsgId(), peer:P.normalizeCode(peer), mine:true, kind:'voice', duration,
    time:Date.now(), status:'pending', progress:0 };
  await voicePut(m.id, blob);
  chatOf(peer).push(m); save(); publishChatMessage(m); maybeClosedAppPush(peer, 'message'); renderChat();
}
async function ackChat(from, msgId) {
  if (isBlocked(from)) return; // لا تأكيد استلام للمحظور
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
    for (const list of Object.values(S.chats)) {
      const m = list.find(x => x.mine && x.kind === 'media'
        && x.mediaId === msg.mediaId);
      if (m) { publishMedia(m, msg.missing.filter(i => i < m.chunks)); break; }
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
  upsertContact(fromName, from);
  if (msg.type === 'chat_chunk') {
    const p = pendingChunks[msg.msgId] || (pendingChunks[msg.msgId] = { parts:{}, from });
    p.parts[msg.idx] = b64decode(msg.data); p.total = msg.total;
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
    list.push({ id:msg.msgId, peer:from, mine:false, kind:'text', body:msg.body,
      time:msg.ts, read: ui.chatPeer === from });
    list.sort((a,b) => a.time - b.time); save();
    if (ui.chatPeer !== from) notify(fromName, msg.body, { tag:'chat-' + from, peer:from, kind:'message' });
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
  const m = chatOf(p.from).find(x => x.id === msgId);
  if (m) { m.status = 'done'; m.read = ui.chatPeer === p.from; save(); }
  delete pendingChunks[msgId];
  ackChat(p.from, msgId);
  clearRetained(await P.chatTopicFor(myCode(), p.from, msgId));
  if (ui.chatPeer !== p.from) notify(contactName(p.from), '🎤 رسالة صوتية', { tag:'chat-' + p.from, peer:p.from, kind:'message' });
  if (ui.chatPeer === p.from) sendReadReceipt(p.from);
  renderChat(); renderTabs(); renderChatList();
}
async function sendReadReceipt(peer) {
  if (isBlocked(peer)) return; // لا تأكيد قراءة للمحظور
  const list = chatOf(peer).filter(m => !m.mine);
  if (!list.length) return;
  const upTo = Math.max(...list.map(m => m.time));
  await sendEncrypted(peer, { type:'chat_read', upTo }, await P.readTopicFor(peer, myCode()), true);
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
const hangup = { callId:'', to:'', type:'bye', reason:null, timer:null, attempts:0 };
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
  if (endedCalls.has(cid)) { sendAck(from, cid); return; }
  if (cid === call.callId && call.state === 'ringing') { sendRingingAck(from, cid); return; } // تكرار: التأكيد الأول قد ضاع
  if (cid === call.callId && call.state !== 'idle') return; // تكرار عرض المكالمة الحالية
  if (waiting && cid === waiting.callId) { sendRingingAck(from, cid); return; } // تكرار عرض الانتظار
  upsertContact(fromName, from);
  const action = P.callWaitingAction(call.state, !!waiting, from === call.peer);
  if (action === 'busy') {
    sendInbox(from, { type:'reject', callId:cid, reason:'busy' });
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
  // reject عادية (declined) في البريد + محفوظة على موضوع bye كالرفض العادي،
  // دون احتلال قناة الإنهاء المتكرر الخاصة بالمكالمة الحالية.
  const m = { type:'reject', callId:w.callId, reason:'declined' };
  sendInbox(w.peer, { ...m });
  P.byeTopicFor(w.peer, myCode()).then(t => sendEncrypted(w.peer, { ...m }, t, true));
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
async function onAnswer(msg) {
  if (call.state !== 'calling' || msg.callId !== call.callId || !call.pc) return;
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
function onIce(msg) {
  const c = P.iceCandidateFromMsg(msg);
  if (!c || !msg.callId || endedCalls.has(msg.callId)) return;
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
function onByeReject(msg, from, fromName) {
  sendAck(from, msg.callId);
  P.byeTopicFor(myCode(), from).then(clearRetained);
  if (isBlocked(from) && !(msg.callId === call.callId && call.state !== 'idle'))
    return; // محظور: لا سجل ولا إشعار، حتى لو ألغى بعد الرفض التلقائي
  if (waiting && msg.callId === waiting.callId) {
    // ألغى المتصل المنتظر (أو انتهت مهلته عنده): يختفي الشريط وتُسجَّل فائتة،
    // والمكالمة الحالية لا تتأثر.
    clearWaiting('missed'); render(); return;
  }
  if (msg.callId === call.callId && call.state !== 'idle') {
    const wasRinging = call.state === 'ringing';
    if (msg.type === 'reject') {
      // «تم الرفض» واضحة للمتصل ومميزة عن «مشغول» في الشاشة والسجل
      const outcome = P.rejectOutcome(msg.reason);
      navigator.vibrate?.([200]);
      endCallLocal(outcome.label, outcome.kind);
    } else {
      endCallLocal(wasRinging ? 'مكالمة فائتة من ' + call.peerName : 'انتهت المكالمة',
        wasRinging ? 'missed' : null);
    }
  } else if (msg.callId && !endedCalls.has(msg.callId) && from !== myCode()) {
    endedCalls.add(msg.callId);
    if (Date.now() - (msg.ts || 0) < 180000) { upsertContact(fromName, from); addHistory(fromName, from, 'missed'); render(); }
  }
}
function onByeAck(msg) {
  if (msg.callId === hangup.callId) {
    const to = hangup.to; cancelHangup();
    P.byeTopicFor(to, myCode()).then(clearRetained);
  }
}
async function sendHangupOnce() {
  if (!hangup.callId || !hangup.to) return;
  const m = { type:hangup.type, callId:hangup.callId }; if (hangup.reason) m.reason = hangup.reason;
  sendInbox(hangup.to, { ...m });
  sendEncrypted(hangup.to, { ...m }, await P.byeTopicFor(hangup.to, myCode()), true);
}
function sendHangupRepeated(to, cid, type, reason) {
  cancelHangup();
  Object.assign(hangup, { to, callId:cid, type, reason, attempts:0 });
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
function endCallLocal(message, forceKind) {
  if (call.state === 'idle') { renderCall(); return; }
  const dur = call.startedAt ? Math.round((Date.now() - call.startedAt) / 1000) : 0;
  const kind = forceKind || (call.outgoing ? 'outgoing' : (dur ? 'incoming' : 'missed'));
  addHistory(call.peerName, call.peer, kind, dur);
  endedCalls.add(call.callId);
  stopRingtone(); clearTimeout(call.timer); clearTimeout(call.ackTimer); call.ringingAck = false;
  clearVideo(); ui.videoMessage = '';
  clearInterval(dcPingTimer); ui.audioBlocked = false;
  try { call.stream && call.stream.getTracks().forEach(t => t.stop()); } catch(_){}
  try { call.pc && call.pc.close(); } catch(_){}
  Object.assign(call, { state:'idle', pc:null, stream:null, dc:null, startedAt:0, pendingOffer:null });
  if (waiting) { promoteWaiting(); render(); publishPresence(); return; }
  ui.callMessage = message; render(); publishPresence();
  setTimeout(() => { ui.callMessage = ''; renderCall(); }, 4000);
}
function setCallState(state, label) {
  call.state = state; ui.callLabel = label;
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
// إشعار نظام عند الخلفية/إخفاء الصفحة (آيفون: iOS 16.4+ والتطبيق
// مثبّت على الشاشة الرئيسية وإذن ممنوح). عبر Service Worker حتى يعمل
// الضغط عليه فيفتح التطبيق/المحادثة، وtag يمنع تكدّس المكرر.
let swReg = null;
function notify(title, body, opts = {}) {
  if (opts.peer && isBlocked(opts.peer)) return; // لا إشعار من محظور أبدًا
  if (document.visibilityState === 'visible') return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const data = { peer: opts.peer || '', kind: opts.kind || '' };
  const options = { body, tag: opts.tag || 'ittisalna', renotify: true,
    icon:'icon-192.png', badge:'icon-192.png', data, dir:'rtl', lang:'ar' };
  if (swReg && swReg.showNotification) {
    swReg.showNotification(title, options).catch(() => {
      try { new Notification(title, options); } catch (_) {} });
  } else {
    try {
      const n = new Notification(title, options);
      n.onclick = () => { window.focus(); if (data.peer) openChat(data.peer); n.close(); };
    } catch (_) {}
  }
}

// ---------- الواجهة ----------
const ui = { tab:'calls', chatPeer:null, callLabel:'', callMessage:'', audioBlocked:false, videoMessage:'' };
const KIND = { incoming:'📥 واردة', outgoing:'📤 صادرة', missed:'📵 فائتة', rejected:'🚫 مرفوضة', declined:'🚫 تم الرفض', busy:'📵 مشغول' };
const fmtTime = t => new Date(t).toLocaleString('ar', { day:'numeric', month:'numeric', hour:'numeric', minute:'2-digit' });
const unread = code => chatOf(code).filter(m => !m.mine && !m.read).length;
const totalUnread = () => S.contacts.reduce((n,c) => n + (isBlocked(c.code) ? 0 : unread(c.code)), 0);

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
    <button class="btn small alt" data-chat="${code}">💬 دردشة${u ? ` (${u})` : ''}</button></span>`;
}
function renderStatus() {
  $('#status').textContent = connected ? '🟢 متصل وجاهز لاستقبال المكالمات' : '⏳ جارٍ الاتصال…';
  $('#status').className = connected ? 'ok' : 'wait';
}
function renderTabs() {
  const u = totalUnread();
  document.querySelectorAll('#tabs button').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === ui.tab && !ui.chatPeer);
    if (b.dataset.tab === 'chat') b.innerHTML = `💬 الدردشة${u ? ` <b class="badge">${u}</b>` : ''}`;
  });
}
function renderPresence() {
  const cp = $('#callPresence');
  if (cp && call.peer) cp.textContent = presenceLabel(call.peer) || 'حالة الطرف الآخر غير معروفة';
  if (!ui.chatPeer) { renderCalls(); renderChatList(); renderContacts(); }
  else { const el = $('#chatPresence');
    if (el) el.textContent = isBlocked(ui.chatPeer) ? P.BLOCKED_BADGE : presenceLabel(ui.chatPeer); } }
function renderCalls() {
  const el = $('#callsList'); if (!el) return;
  el.innerHTML = (S.addRequests.length ? `<div class="card warn">طلبات إضافة: ${S.addRequests.map(r =>
    `<div>${esc(r.name)} <button class="btn small" data-accept="${r.code}">قبول</button>
     <button class="btn small danger" data-decline="${r.code}">رفض</button>
     <button class="btn small danger" data-block="${r.code}" data-name="${esc(r.name)}">🚫 حظر</button></div>`).join('')}</div>` : '')
    + (S.history.length ? S.history.map(h => `<div class="card">
      <div class="row"><b class="${['missed','rejected','declined','busy'].includes(h.kind)?'red':''}">${esc(h.name)}${blockedBadge(h.code)}</b>${rowButtons(h.code, h.name)}</div>
      <div class="muted">${KIND[h.kind] || h.kind} • ${fmtTime(h.time)}${h.dur ? ' • المدة ' + h.dur + ' ث' : ''}</div>
      <div class="muted presence" data-presence="${h.code}">${esc(presenceLabel(h.code))}</div></div>`).join('')
    : '<p class="muted center">لا مكالمات بعد. أضف شخصًا بعلامة + ثم اتصل به.</p>');
}
function renderChatList() {
  const el = $('#chatList'); if (!el) return;
  const rows = S.contacts.map(c => ({ c, list: chatOf(c.code) }))
    .sort((a,b) => (b.list.at(-1)?.time || 0) - (a.list.at(-1)?.time || 0));
  el.innerHTML = rows.length ? rows.map(({c, list}) => {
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
  }).join('') : '<p class="muted center">لا جهات بعد.</p>';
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
    renderContacts();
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
    await disableWebPush(); renderContacts();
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
    renderContacts();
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
function familyCardHtml() {
  const suggestions = P.familySuggestions({ groups:S.familyGroups,
    membersByGroup:S.familyMembers, contacts:S.contacts,
    blocked:S.blocked, myCode:myCode(), dismissed:S.familyDismissed });
  const alerts = S.familyAlerts.filter(a =>
    !S.contacts.some(c => c.code === a.code) && !isBlocked(a.code));
  return `<div class="card">
    <div><b>👨‍👩‍👧 مجموعة العائلة</b></div>
    <div class="note">أنشئ مجموعة وشارك رابطها أو باركودها مع عائلتك،
    فيظهر أعضاؤها هنا كاقتراحات إضافة، ويصلك تنبيه عند انضمام شخص جديد.
    <br>🔒 ${esc(P.FAMILY_PRIVACY_TEXT)}</div>
    ${alerts.map(a => `<div class="card warn" style="margin:8px 0">
      <div>👋 انضم <b>${esc(a.name)}</b> إلى مجموعة <b>${esc(a.groupName)}</b> — هل تريد إضافته؟</div>
      <button class="btn small" data-family-add="${a.code}" data-name="${esc(a.name)}">➕ إضافة</button>
      <button class="btn small alt" data-family-dismiss="${a.code}" data-groups="${a.groupCode}">تجاهل</button>
    </div>`).join('')}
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
    ${suggestions.length ? `<div><b>💡 اقتراحات إضافة</b></div>`
      + suggestions.map(s => `<div class="row" style="margin-top:8px">
          <b>${esc(s.name)}</b>
          <button class="btn small" data-family-add="${s.code}" data-name="${esc(s.name)}">➕ إضافة</button>
          <button class="btn small alt" data-family-dismiss="${s.code}"
            data-groups="${s.groupCodes.join(',')}">تجاهل</button></div>
        <div class="muted">في مجموعة ${s.groups.map(esc).join('، ')}</div>`).join('')
      : (S.familyGroups.length
        ? '<div class="muted">لا اقتراحات جديدة الآن.</div>' : '')}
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
// بطاقة دليل المسجلين: إظهاري اختياري مطفأ افتراضيًا مع تحذير خصوصية،
// وتنبيه عند تسجيل شخص جديد، واقتراحات إضافة/تجاهل.
function directoryCardHtml() {
  const suggestions = S.directoryEnabled
    ? P.directorySuggestions({ members:S.directoryMembers,
        contacts:S.contacts, blocked:S.blocked, myCode:myCode(),
        dismissed:S.directoryDismissed }) : [];
  const alerts = S.directoryEnabled ? S.directoryAlerts.filter(a =>
    !S.contacts.some(c => c.code === a.code) && !isBlocked(a.code)
    && !S.directoryDismissed.includes(a.code)) : [];
  return `<div class="card">
    <div><b>🌐 دليل المسجلين</b></div>
    <div class="note">فعّله ليظهر اسمك في دليل مستخدمي «اتصالنا»،
    وتصلك اقتراحات بمن سجّل حديثًا فتضيف من تريد أو تتجاهل.
    <br>${esc(P.DIRECTORY_PRIVACY_TEXT)}</div>
    <div style="margin:8px 0">
      <button class="btn small${S.directoryEnabled ? '' : ' alt'}"
        id="directoryToggle">🌐 إظهاري في دليل المسجلين: ${S.directoryEnabled ? 'مفعّل ✓' : 'مطفأ'}</button>
      <button class="btn small alt" id="directoryNotifyToggle"
        ${S.directoryEnabled ? '' : 'disabled'}>🔔 تنبيهي عند تسجيل شخص جديد: ${S.directoryNotifyNew ? 'مفعّل' : 'مطفأ'}</button>
    </div>
    ${alerts.map(a => `<div class="card warn" style="margin:8px 0">
      <div>👋 سجّل <b>${esc(a.name)}</b> في اتصالنا — هل تريد إضافته؟</div>
      <button class="btn small" data-directory-add="${a.code}" data-name="${esc(a.name)}">➕ إضافة</button>
      <button class="btn small alt" data-directory-dismiss="${a.code}">تجاهل</button>
    </div>`).join('')}
    ${S.directoryEnabled
      ? (suggestions.length ? `<div><b>💡 اقتراحات من الدليل</b></div>`
          + suggestions.map(s => `<div class="row" style="margin-top:8px">
              <b>${esc(s.name)}</b>
              <button class="btn small" data-directory-add="${s.code}" data-name="${esc(s.name)}">➕ إضافة</button>
              <button class="btn small alt" data-directory-dismiss="${s.code}">تجاهل</button></div>`).join('')
        : '<div class="muted">لا اقتراحات جديدة الآن.</div>')
      : ''}
  </div>`;
}
function wireDirectoryCard() {
  const t = $('#directoryToggle');
  if (t) t.onclick = () => setDirectoryEnabled(!S.directoryEnabled);
  const n = $('#directoryNotifyToggle');
  if (n) n.onclick = () => {
    S.directoryNotifyNew = !S.directoryNotifyNew; save(); renderContacts();
  };
}
function renderContacts() {
  const el = $('#contactsList'); if (!el) return;
  el.innerHTML = `<div class="card center"><div class="muted">باركودك — يمسحه صديقك بكاميرا جواله فيُضاف إلى جهاته</div>
    <div class="qrbox">${myQrSvg()}</div>
    <div><b>${esc(S.name)}</b></div>
    <div class="mycode" dir="ltr">${P.formatCode(myCode())}</div>
    <button class="btn small" id="scanQr">📷 مسح باركود صديق</button>
    <button class="btn small" id="copyCode">📋 نسخ الرمز</button>
    <button class="btn small alt" id="shareCode">مشاركة رابط الإضافة</button>
    <button class="btn small" id="sendMyCard">📤 إرسال بطاقتي</button>
    <div class="muted">اسمك: <b>${esc(S.name)}</b> <button class="btn small alt" id="editName">تعديل</button></div>
    <div><button class="btn small alt" id="themePick">المظهر: ${{light:'☀️ فاتح',dark:'🌙 داكن',system:'📱 حسب النظام'}[S.theme]}</button>
    <button class="btn small alt" id="presenceToggle">👁 إظهار حالتي: ${S.showPresence ? 'مفعّل' : 'مخفي'}</button></div></div>`
    + notificationsCardHtml()
    + familyCardHtml()
    + directoryCardHtml()
    + S.contacts.map(c => `<div class="card"><div class="row"><b>${esc(c.name)}${blockedBadge(c.code)}</b>${rowButtons(c.code, c.name)}</div>
      <div class="muted" dir="ltr">${P.formatCode(c.code)}</div>
      <div class="muted presence">${esc(presenceLabel(c.code))}</div>
      <button class="btn small alt" data-sharecard="${c.code}" data-name="${esc(c.name)}"${isBlocked(c.code) ? ' disabled' : ''}>📤 اقتراح صديق</button>
      <button class="btn small danger" data-block="${c.code}" data-name="${esc(c.name)}">${isBlocked(c.code) ? 'إلغاء الحظر' : '🚫 حظر'}</button>
      <button class="btn small danger" data-del="${c.code}">حذف</button></div>`).join('')
    + blockedListHtml();
  $('#scanQr').onclick = startScan;
  $('#copyCode').onclick = () => navigator.clipboard?.writeText(P.formatCode(myCode()));
  $('#shareCode').onclick = async () => {
    const link = P.buildAddLink(myCode(), S.name);
    if (navigator.share) { try { await navigator.share({ title:'اتصالنا', text:'أضفني في «اتصالنا»', url:link }); return; } catch (_) {} }
    await navigator.clipboard?.writeText(link); alert('نُسخ رابط الإضافة');
  };
  $('#sendMyCard').onclick = () => pickRecipient(S.name || 'بطاقتي', myCode());
  $('#editName').onclick = () => { const n = prompt('اسمك', S.name);
    if (n) { S.name = n.trim(); save(); render();
      publishAllFamilyMembers(); publishDirectoryMember(); } };
  $('#themePick').onclick = () => { S.theme = S.theme === 'system' ? 'light' : S.theme === 'light' ? 'dark' : 'system';
    save(); applyTheme(); renderContacts(); };
  $('#presenceToggle').onclick = async () => { S.showPresence = !S.showPresence; save();
    if (mqtt) { await publishPresence(); mqtt.close(); connected = false; setTimeout(connectMqtt, 300); }
    renderContacts(); };
  wireNotificationsCard();
  wireFamilyCard();
  wireDirectoryCard();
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
  if (!pendingAdd || !S.name) return; // ننتظر إتمام الإعداد/الاسم أولًا
  const add = pendingAdd; pendingAdd = null; clearAddHash();
  setTimeout(() => promptAddFriend(add), 300);
}
window.addEventListener('hashchange', () => {
  const add = P.parseAddLink(location.hash);
  if (add) { pendingAdd = add; processPendingAdd(); }
  const fam = P.parseFamilyLink(location.hash);
  if (fam) { pendingFamily = fam; processPendingFamily(); }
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
  if (!ui.chatPeer) { view.hidden = true; $('#tabs').hidden = false; return; }
  view.hidden = false; $('#tabs').hidden = true;
  const blocked = isBlocked(ui.chatPeer);
  $('#chatTitle').textContent = contactName(ui.chatPeer) + (blocked ? ' ' + P.BLOCKED_BADGE : '');
  $('#chatPresence').textContent = blocked ? P.BLOCKED_BADGE : presenceLabel(ui.chatPeer);
  $('#chatCallBtn').disabled = blocked;
  const bb = $('#chatBlockBtn');
  if (bb) bb.textContent = blocked ? 'إلغاء الحظر' : '🚫 حظر';
  const banner = $('#blockedBanner');
  if (banner) banner.hidden = !blocked;
  for (const id of ['attachBtn','recBtn','chatInput','sendBtn']) {
    const el = $('#' + id); if (el) el.disabled = blocked;
  }
  if (blocked) $('#attachMenu').hidden = true;
  const list = chatOf(ui.chatPeer);
  $('#messages').innerHTML = list.map(m => `<div class="bubble ${m.mine ? 'mine' : 'theirs'}">
    ${m.kind === 'contact' ? contactCardHtml(m)
      : m.kind === 'media' ? mediaHtml(m)
      : m.kind === 'voice'
      ? (m.status === 'receiving' ? '🎤 جارٍ استلام رسالة صوتية…'
        : `<button class="btn small alt" data-play="${m.id}">▶ تشغيل</button> 🎤 ${m.duration || ''} ث${m.mine && m.progress != null && m.status==='pending' ? ' • جارٍ الإرسال ' + m.progress + '%' : ''}`)
      : linkify(m.body)}
    <div class="meta">${fmtTime(m.time)} ${m.mine ? esc(P.chatStatusLabel(m)) : ''}</div>
    ${m.mine && m.status === 'failed'
      ? `<button class="btn small alt" data-retry="${m.id}">↻ إعادة الإرسال</button>` : ''}</div>`).join('');
  $('#messages').scrollTop = $('#messages').scrollHeight;
}
function renderCall() {
  const bar = $('#callBar');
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
  renderStatus(); renderTabs(); renderCalls(); renderChatList(); renderContacts(); renderChat(); renderCall();
  document.querySelectorAll('section[data-view]').forEach(s =>
    s.hidden = ui.chatPeer ? true : s.dataset.view !== ui.tab);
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
    dirDismiss = e.target.closest('[data-directory-dismiss]');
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
  if (retry && ui.chatPeer) { // إعادة نشر بنفس msgId/الموضوع فلا تتكرر عند الطرف
    const m = chatOf(ui.chatPeer).find(x => x.id === retry.dataset.retry);
    if (m && m.status === 'failed') { m.status = 'pending'; save(); renderChat(); publishChatMessage(m); } }
  if (mediaCancel && ui.chatPeer) {
    const m = chatOf(ui.chatPeer).find(x => x.id === mediaCancel.dataset.mediaCancel);
    if (m && m.status === 'pending') { mediaCancels.add(m.id);
      if (!publishing.has(m.id)) { m.status = 'cancelled'; m.progress = null;
        save(); renderChat(); clearMediaChunks(m.peer, m); } }
  }
  if ((mediaOpen || mediaDl) && ui.chatPeer) {
    const id = (mediaOpen || mediaDl).dataset.mediaOpen
      || (mediaOpen || mediaDl).dataset.mediaDownload;
    const m = chatOf(ui.chatPeer).find(x => x.id === id);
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
  if (e.target.id === 'mediaViewer' || e.target.id === 'mediaViewerClose')
    $('#mediaViewer').hidden = true;
  if (e.target.id === 'pickerClose' || e.target.id === 'picker') closePicker();
});
function openChat(code) {
  ui.chatPeer = P.normalizeCode(code);
  for (const m of chatOf(code)) m.read = true;
  save(); sendReadReceipt(code); render();
  $('#chatInput').value = S.drafts[code] || '';
}
$('#backBtn').onclick = () => { sendTypingStop(ui.chatPeer); ui.chatPeer = null; render(); };
$('#chatCallBtn').onclick = () => startCall(ui.chatPeer, contactName(ui.chatPeer));
const chatBlockBtn = $('#chatBlockBtn');
if (chatBlockBtn) chatBlockBtn.onclick = () =>
  ui.chatPeer && confirmToggleBlock(ui.chatPeer, contactName(ui.chatPeer));
const bannerUnblock = $('#blockedUnblockBtn');
if (bannerUnblock) bannerUnblock.onclick = () =>
  ui.chatPeer && confirmToggleBlock(ui.chatPeer, contactName(ui.chatPeer));
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { ui.tab = b.dataset.tab; ui.chatPeer = null; render(); });
$('#themeBtn').onclick = () => { S.theme = S.theme === 'dark' ? 'light' : 'dark'; save(); applyTheme(); renderContacts(); };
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
$('#sendBtn').onclick = () => {
  const v = $('#chatInput').value.trim(); if (!v || !ui.chatPeer || isBlocked(ui.chatPeer)) return;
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
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closePicker(); stopScan(); } });
$('#chatInput').addEventListener('input', e => {
  if (!ui.chatPeer) return;
  S.drafts[ui.chatPeer] = e.target.value; save();
  if (e.target.value) sendTyping(ui.chatPeer, 'typing');
});

// تسجيل صوتي: سفاري يدعم audio/mp4 (AAC) فيتوافق مع أندرويد .m4a
let recorder = null, recChunks = [], recStart = 0;
$('#recBtn').onclick = async () => {
  if (ui.chatPeer && isBlocked(ui.chatPeer)) return;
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
      $('#recBtn').textContent = '🎤'; sendTypingStop(ui.chatPeer);
      const blob = new Blob(recChunks, { type: recorder.mimeType || 'audio/mp4' });
      const dur = Math.max(1, Math.round((Date.now() - recStart) / 1000));
      if (confirm(`إرسال الرسالة الصوتية (${dur} ثانية)؟`)) sendVoice(ui.chatPeer, blob, dur);
    };
    recorder.start(); $('#recBtn').textContent = '⏹ إيقاف';
    sendTyping(ui.chatPeer, 'recording');
    setTimeout(() => { if (recorder?.state === 'recording') recorder.stop(); }, 120000);
  } catch (e) { alert('تعذّر فتح الميكروفون: اسمح بالميكروفون من إعدادات سفاري'); }
};

// ---------- بدء ----------
if (!S.name) {
  $('#setup').hidden = false;
  $('#setupBtn').onclick = () => {
    const n = $('#setupName').value.trim(); if (!n) return;
    S.name = n; save(); $('#setup').hidden = true; render(); connectMqtt();
    // إذن الإشعارات من زر «🔔 تفعيل الإشعارات» في الجهات (لا مفاجأة هنا)
    processPendingAdd(); // رابط باركود فُتح قبل الإعداد
    processPendingFamily(); // رابط دعوة مجموعة فُتح قبل الإعداد
  };
} else connectMqtt();
applyTheme(); render();
processPendingAdd();
processPendingFamily();
// ارتفاع المنطقة المرئية فعليًا (سفاري/PWA + لوحة المفاتيح) حتى لا يُقصّ شريط الكتابة أسفل الشاشة
const setVvh = () => { const vv = window.visualViewport, st = document.documentElement.style;
  st.setProperty('--vvh', (vv?.height || window.innerHeight) + 'px');
  st.setProperty('--vvtop', (vv?.offsetTop || 0) + 'px'); };
setVvh();
window.visualViewport?.addEventListener('resize', setVvh);
window.visualViewport?.addEventListener('scroll', setVvh);
window.addEventListener('resize', setVvh);
window.addEventListener('orientationchange', () => setTimeout(setVvh, 250));
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js')
    .then(reg => { swReg = reg; refreshPushSubscription(); }).catch(()=>{});
  // ضغط إشعار النظام: Service Worker يركّز النافذة ويرسل هنا لفتح المحادثة
  navigator.serviceWorker.addEventListener('message', e => {
    const d = e.data || {};
    if (d.type === 'open-notification' && d.peer && S.name) openChat(d.peer);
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

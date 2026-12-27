// عميل MQTT 3.1.1 بسيط مكتوب خصيصًا لهذا التطبيق فوق WebSocket —
// بلا أي مكتبة خارجية. يطابق عميل أندرويد (MqttClient.java):
// جلسة نظيفة، keepalive 15 ثانية (v1.11)، اشتراك ونشر QoS 1، نشر محفوظ retained
// عند الطلب (وحمولة فارغة محفوظة تمسح الرسالة المحفوظة عند الوسيط)،
// وPINGREQ كل 10 ثوانٍ. يعمل في المتصفح وفي Node (لاختبار الوسيط الحقيقي).

function encodeRemainingLength(len) {
  const out = [];
  do {
    let digit = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) digit |= 0x80;
    out.push(digit);
  } while (len > 0);
  return out;
}

function encodeUtf(s) {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function packet(header, body) {
  const rl = encodeRemainingLength(body.length);
  const out = new Uint8Array(1 + rl.length + body.length);
  out[0] = header;
  out.set(rl, 1);
  out.set(body, 1 + rl.length);
  return out;
}

function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// دوال بناء الحزم مُصدَّرة للاختبار الآلي.
export function buildConnectPacket(clientId, will) {
  // أعلام: جلسة نظيفة 0x02؛ مع وصية: Will flag 0x04 + Will QoS1 0x08 + Will retain 0x20
  const flags = will ? 0x02 | 0x04 | 0x08 | (will.retained ? 0x20 : 0) : 0x02;
  const parts = [
    encodeUtf('MQTT'),
    new Uint8Array([4, flags, 0, 15]), // 3.1.1، keepalive 15s كما v1.11
    encodeUtf(clientId),
  ];
  if (will) {
    parts.push(encodeUtf(will.topic));
    const wp = will.payload instanceof Uint8Array ? will.payload : new Uint8Array(will.payload);
    parts.push(new Uint8Array([(wp.length >> 8) & 0xff, wp.length & 0xff]), wp);
  }
  return packet(0x10, concat(parts));
}

export function buildSubscribePacket(packetId, topic) {
  const body = concat([
    new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]),
    encodeUtf(topic),
    new Uint8Array([1]), // QoS 1
  ]);
  return packet(0x82, body);
}

export function buildUnsubscribePacket(packetId, topic) {
  const body = concat([
    new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]),
    encodeUtf(topic),
  ]);
  return packet(0xa2, body); // UNSUBSCRIBE
}

export function buildPublishPacket(packetId, topic, payload, retained) {
  const body = concat([
    encodeUtf(topic),
    new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]),
    payload,
  ]);
  // PUBLISH QoS1 = 0x32، وعلم RETAIN = 0x01
  return packet(retained ? 0x33 : 0x32, body);
}

/** محلّل تدفقي: يغذّى بقطع بايتات ويعيد الحزم الكاملة {header, body}. */
export class PacketParser {
  constructor() { this.buf = new Uint8Array(0); }
  push(chunk) {
    this.buf = concat([this.buf, chunk]);
    const packets = [];
    for (;;) {
      if (this.buf.length < 2) break;
      let multiplier = 1, remaining = 0, idx = 1, digit;
      do {
        if (idx >= this.buf.length) { digit = 0x80; break; }
        digit = this.buf[idx++];
        remaining += (digit & 0x7f) * multiplier;
        multiplier *= 128;
      } while ((digit & 0x80) !== 0);
      if ((digit & 0x80) !== 0) break; // طول غير مكتمل بعد
      if (this.buf.length < idx + remaining) break; // جسم غير مكتمل بعد
      packets.push({ header: this.buf[0], body: this.buf.slice(idx, idx + remaining) });
      this.buf = this.buf.slice(idx + remaining);
    }
    return packets;
  }
}

// «تواصل معنا» (v1.46/ويب): نفس وسيط أندرويد broker.mqttdashboard.com
// (retained محقّق هناك؛ EMQX العام يُسقط retained فلا يُستخدم للملاحظات).
// من المتصفح: wss://mqtt-dashboard.com:8884/mqtt — تحقّق حيًا أن
// retained المنشور عبره يُقرأ من broker.mqttdashboard.com (نفس الوسيط)،
// بينما ws://broker.mqttdashboard.com:8000/mqtt يُحجب من صفحة HTTPS
// (mixed content) وwss على broker.mqttdashboard.com:8884 لا يرد.
export const FEEDBACK_WSS_URL = 'wss://mqtt-dashboard.com:8884/mqtt';
export const FEEDBACK_TOPIC_PREFIX = 'ahlalbayt/feedback/v1/';

export class MqttWsClient {
  /**
   * @param {string} url  مثل wss://broker.emqx.io:8084/mqtt
   * @param {{onConnected:Function,onDisconnected:Function,onMessage:Function}} listener
   */
  constructor(url, listener) {
    this.url = url;
    this.listener = listener;
    this.ws = null;
    this.connected = false;
    this.closed = false;
    this.packetId = 1;
    this.pinger = null;
    this.parser = new PacketParser();
    this.subAcksNeeded = 0;
    this.topics = [];
    this.will = null;
    this.pendingAcks = new Map(); // packetId -> resolve(bool) لـPUBACK
  }

  setWill(topic, payload, retained) { this.will = { topic, payload, retained: !!retained }; }

  isConnected() { return this.connected; }

  connectAndSubscribe(topics) {
    this.closed = false;
    this.topics = topics;
    let ws;
    try {
      // بروتوكول فرعي 'mqtt' كما تقتضي مواصفة MQTT فوق WebSocket.
      ws = new WebSocket(this.url, 'mqtt');
    } catch (e) {
      this.listener.onDisconnected(String(e && e.message || e));
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      const rand = new Uint8Array(8);
      globalThis.crypto.getRandomValues(rand);
      const cid = 'fc-' + [...rand].map(b => b.toString(16).padStart(2, '0')).join('');
      this.sendRaw(buildConnectPacket(cid, this.will));
    };
    ws.onmessage = async (ev) => {
      let data = ev.data;
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        data = await data.arrayBuffer();
      }
      if (typeof data === 'string') data = new TextEncoder().encode(data);
      const packets = this.parser.push(new Uint8Array(data));
      for (const p of packets) this.handlePacket(p.header, p.body);
    };
    ws.onerror = () => { /* يتبعه onclose عادة */ };
    ws.onclose = () => {
      this.failPendingAcks();
      const was = this.connected || !this.closed;
      this.connected = false;
      this.stopPinger();
      if (!this.closed && was) this.listener.onDisconnected('انقطع الاتصال بالوسيط');
    };
  }

  handlePacket(header, body) {
    const type = (header >> 4) & 0x0f;
    const flags = header & 0x0f;
    if (type === 2) { // CONNACK
      if (body.length >= 2 && body[1] === 0) {
        this.markConnected(); // جاهز للنشر عند CONNACK كما أندرويد v1.6
        for (const topic of this.topics) {
          this.sendRaw(buildSubscribePacket(this.nextId(), topic));
        }
      } else {
        this.listener.onDisconnected('رفض الخادم الاتصال');
        this.close();
      }
    } else if (type === 9) { // SUBACK
      /* SUBACK: لا إجراء */
    } else if (type === 3) { // PUBLISH
      const qos = (flags >> 1) & 0x03;
      let idx = 0;
      const tlen = (body[idx++] << 8) | body[idx++];
      const topic = new TextDecoder().decode(body.slice(idx, idx + tlen));
      idx += tlen;
      let pid = 0;
      if (qos > 0) pid = (body[idx++] << 8) | body[idx++];
      const payload = body.slice(idx);
      if (qos === 1) {
        this.sendRaw(packet(0x40, new Uint8Array([(pid >> 8) & 0xff, pid & 0xff])));
      }
      this.listener.onMessage(topic, payload, (flags & 0x01) !== 0);
    } else if (type === 4) { // PUBACK: أكمل publishWithAck المنتظر
      const pid = body.length >= 2 ? (body[0] << 8) | body[1] : 0;
      const resolve = this.pendingAcks.get(pid);
      if (resolve) { this.pendingAcks.delete(pid); resolve(true); }
    }
    // PINGRESP وغيره: لا إجراء.
  }

  markConnected() {
    this.connected = true;
    this.startPinger();
    this.listener.onConnected();
  }

  publish(topic, payload, retained) {
    if (!this.connected || !this.ws || this.ws.readyState !== 1) return false;
    try {
      this.sendRaw(buildPublishPacket(this.nextId(), topic,
        payload instanceof Uint8Array ? payload : new Uint8Array(payload), !!retained));
      return true;
    } catch (e) {
      return false;
    }
  }

  /** نشر QoS1 ينتظر PUBACK؛ true فقط عند وصوله (نجاح «تواصل معنا»). */
  publishWithAck(topic, payload, retained, timeoutMs = 10000) {
    if (!this.connected || !this.ws || this.ws.readyState !== 1)
      return Promise.resolve(false);
    const pid = this.nextId();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(pid); resolve(false);
      }, timeoutMs);
      this.pendingAcks.set(pid, ok => { clearTimeout(timer); resolve(ok); });
      try {
        this.sendRaw(buildPublishPacket(pid, topic,
          payload instanceof Uint8Array ? payload : new Uint8Array(payload),
          !!retained));
      } catch (e) {
        this.pendingAcks.delete(pid); clearTimeout(timer); resolve(false);
      }
    });
  }

  failPendingAcks() {
    for (const resolve of this.pendingAcks.values()) resolve(false);
    this.pendingAcks.clear();
  }

  nextId() {
    this.packetId = (this.packetId % 65535) + 1;
    return this.packetId;
  }

  sendRaw(bytes) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(bytes);
  }

  startPinger() {
    this.stopPinger();
    this.pinger = setInterval(() => {
      if (this.connected) this.sendRaw(packet(0xc0, new Uint8Array(0)));
    }, 10000);
  }

  stopPinger() {
    if (this.pinger) { clearInterval(this.pinger); this.pinger = null; }
  }

  subscribe(topics) {
    for (const t of topics) {
      if (this.topics.includes(t)) continue;
      this.topics.push(t);
      if (this.connected) this.sendRaw(buildSubscribePacket(this.nextId(), t));
    }
  }

  unsubscribe(topics) {
    for (const t of topics) {
      this.topics = this.topics.filter(x => x !== t);
      if (this.connected) this.sendRaw(buildUnsubscribePacket(this.nextId(), t));
    }
  }

  close() {
    this.failPendingAcks();
    try { if (this.ws && this.ws.readyState === 1) this.sendRaw(packet(0xe0, new Uint8Array(0))); } catch (e) {}
    this.closed = true;
    this.connected = false;
    this.stopPinger();
    try { if (this.ws) this.ws.close(); } catch (e) { /* تجاهل */ }
  }
}

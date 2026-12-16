// 맥과 폰이 함께 쓰는 암호화 연결. Supabase에는 암호문만 지나간다.
(() => {
'use strict';
// publishable key는 웹페이지에 공개해도 되는 값이다.
const CONFIG = { host: 'dqpkqvarpxrhdgwynmye.supabase.co', key: 'sb_publishable_qa4lAevEMEppueM6e6sx1g_ROy2DXFk' };
const ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const text = new TextEncoder(), untext = new TextDecoder();
const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const random = n => b64(crypto.getRandomValues(new Uint8Array(n))).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c]));
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {   // 60비트 가까운 일회용 코드. 헷갈리는 글자는 뺐다.
  let out = '';
  while (out.length < 12) for (const b of crypto.getRandomValues(new Uint8Array(16)))
    if (b < 248 && out.length < 12) out += ALPHABET[b % 31];
  return out;
}
const cleanCode = s => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

async function split(bytes) {   // 48바이트 → 채널 이름과 AES 키
  return { name: 'sg-' + hex(bytes.slice(0, 16)),
    key: await crypto.subtle.importKey('raw', bytes.slice(16, 48), 'AES-GCM', false, ['encrypt', 'decrypt']) };
}
async function fromCode(code) {
  const base = await crypto.subtle.importKey('raw', text.encode(code), 'PBKDF2', false, ['deriveBits']);
  return split(new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: text.encode('seat-guard pairing v1'), iterations: 300000 }, base, 384)));
}
async function fromSecret(secret) {
  const base = await crypto.subtle.importKey('raw', unb64(secret), 'HKDF', false, ['deriveBits']);
  return split(new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: text.encode('seat-guard channel v1') }, base, 384)));
}
// QR을 나중에 누가 보더라도 키를 알 수 없도록 양쪽이 새 키를 합의한다.
const newPair = () => crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
const publicOf = async pair => b64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
async function agree(pair, theirs, code, phonePub, macPub) {
  const pub = await crypto.subtle.importKey('raw', unb64(theirs), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, pair.privateKey, 256);
  const base = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  return b64(new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: text.encode(code), info: text.encode(`seat-guard v1|${phonePub}|${macPub}`) }, base, 256)));
}

/** 끊기면 스스로 다시 잇는 암호화 채널. 메시지는 {t, ...} 객체와 선택적인 바이너리. */
class Channel {
  constructor({ name, key }, role, onMessage, onState = () => {}) {
    Object.assign(this, { topic: 'realtime:' + name, key, role, onMessage, onState });
    this.session = random(12);
    this.count = 0; this.seen = new Map(); this.retry = 0; this.closed = false; this.ready = false;
    this.inbox = Promise.resolve();
    this.open();
  }
  open() {
    const ws = this.ws = new WebSocket(`wss://${CONFIG.host}/realtime/v1/websocket?apikey=${CONFIG.key}&vsn=1.0.0`);
    let beat, alive = true;
    ws.onopen = () => {
      ws.send(JSON.stringify({ topic: this.topic, event: 'phx_join', ref: '1', join_ref: '1', payload: { config: {
        broadcast: { ack: false, self: false }, presence: { enabled: false }, postgres_changes: [], private: false } } }));
      beat = setInterval(() => {
        if (!alive) return ws.close();
        alive = false;
        ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: 'h' }));
      }, 20000);
    };
    ws.onmessage = e => {
      alive = true;
      const m = JSON.parse(e.data);
      if (m.topic !== this.topic) return;
      if (m.event === 'phx_reply' && m.ref === '1') {
        if (m.payload.status !== 'ok') return ws.close();
        this.ready = true; this.retry = 0; this.onState(true);
      } else if (m.event === 'phx_error' || m.event === 'phx_close') ws.close();
      else if (m.event === 'broadcast' && typeof m.payload?.payload?.d === 'string')
        this.inbox = this.inbox.then(() => this.receive(m.payload.payload.d)).catch(() => {});
    };
    ws.onclose = () => {
      clearInterval(beat);
      if (this.ws !== ws) return;
      if (this.ready) { this.ready = false; this.onState(false); }
      if (!this.closed) this.timer = setTimeout(() => this.open(), Math.min(15000, 1000 * 2 ** this.retry++));
    };
  }
  close() { this.closed = true; this.ready = false; clearTimeout(this.timer); this.ws.close(); }
  reconnect() { if (!this.closed && !this.ready) { clearTimeout(this.timer); this.retry = 0; const old = this.ws; this.open(); old.close(); } }

  async send(message, bytes) {
    if (!this.ready) return false;
    const head = text.encode(JSON.stringify({ ...message, s: this.session, n: ++this.count }));
    const plain = new Uint8Array(2 + head.length + (bytes?.length ?? 0));
    plain.set([head.length >> 8, head.length & 255]); plain.set(head, 2);
    if (bytes) plain.set(bytes, 2 + head.length);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(this.role) }, this.key, plain));
    const out = new Uint8Array(12 + sealed.length); out.set(iv); out.set(sealed, 12);
    if (!this.ready || this.ws.bufferedAmount > 400000) return false;
    this.ws.send(JSON.stringify({ topic: this.topic, event: 'broadcast', ref: '2', join_ref: '1',
      payload: { type: 'broadcast', event: 'm', payload: { d: b64(out) } } }));
    return true;
  }
  async receive(data) {
    const raw = unb64(data), other = this.role === 'mac' ? 'phone' : 'mac';
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: text.encode(other) }, this.key, raw.subarray(12)));
    const size = plain[0] << 8 | plain[1];
    const message = JSON.parse(untext.decode(plain.subarray(2, 2 + size)));
    // 예전 메시지를 다시 보내는 공격을 막는다. 세션이 바뀐 뒤의 재전송은 받는 쪽이 to로 거른다.
    if (!(message.n > (this.seen.get(message.s) ?? 0))) return;
    this.seen.set(message.s, message.n);
    if (this.seen.size > 50) this.seen.delete(this.seen.keys().next().value);
    await this.onMessage(message, plain.subarray(2 + size));
  }
}

const gathered = pc => new Promise(done => {
  if (pc.iceGatheringState === 'complete') return done();
  const timer = setTimeout(done, 2500);
  pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); done(); } });
});

// 화면 하나(1바이트 종류 + 데이터)를 작은 조각으로 나눠 보내고 다시 합친다.
const PIECE = 16000;
function sendFrame(dc, id, bytes) {
  const total = Math.ceil(bytes.length / PIECE);
  if (total > 255) return;
  for (let i = 0; i < total; i++) {
    const part = bytes.subarray(i * PIECE, (i + 1) * PIECE), out = new Uint8Array(4 + part.length);
    out.set([id >> 8 & 255, id & 255, i, total]); out.set(part, 4);
    dc.send(out);
  }
}
function frameReader(onFrame) {
  let id = -1, parts = [], got = 0;
  return data => {
    const b = new Uint8Array(data), n = b[0] << 8 | b[1];
    if (n !== id) { id = n; parts = []; got = 0; }
    if (!parts[b[2]]) { parts[b[2]] = b.subarray(4); got++; }
    if (got === b[3]) {
      const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0; for (const p of parts) { whole.set(p, at); at += p.length; }
      onFrame(whole);
    }
  };
}
globalThis.SG = { ICE, b64, unb64, newCode, cleanCode, fromCode, fromSecret, newPair, publicOf, agree, Channel, gathered, sendFrame, frameReader };
})();

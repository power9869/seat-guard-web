'use strict';
const $ = id => document.getElementById(id);
const store = { get secret() { return localStorage.getItem('secret'); }, set secret(v) { v ? localStorage.setItem('secret', v) : localStorage.removeItem('secret'); } };
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const isPhone = /iPhone|iPad/.test(navigator.userAgent);
const RELAY_LIMIT = 15 * 60000;
const GUARD = { off: '감시 꺼짐', arming: '곧 감시 시작', armed: '감시 중', entry: '누군가 만짐, 잠금 해제 대기', alarm: '🚨 경보 중', paused: '덮개가 닫혀 일시정지' };
let seen = false, link, mac = null, state = null, stateAt = 0, frameAt = 0, pc = null, direct = false, offerId = 0, relayFrom = 0, relayPaused = false, audio = null, beeping = null, decoder = null, stamp = 0, asked = 0;

function show(id) { for (const s of ['pair', 'install', 'live']) $(s).hidden = s !== id; }

// ---- 등록
async function pair(raw) {
  const code = SG.cleanCode(raw);
  if (code.length !== 12) { $('pairStatus').textContent = '코드 12자리를 모두 넣어 주세요.'; return; }
  $('pairGo').disabled = true;
  $('pairStatus').textContent = '맥을 찾는 중…';
  const keys = await SG.newPair(), pub = await SG.publicOf(keys);
  let done = false, timer;
  const channel = new SG.Channel(await SG.fromCode(code), 'phone', async m => {
    if (m.t !== 'paired' || m.to !== channel.session || done) return;
    done = true;
    store.secret = await SG.agree(keys, m.pub, code, pub, m.pub);
    finish(); history.replaceState(null, '', location.pathname); live();
  }, online => { if (online) ask(); });
  const ask = () => channel.send({ t: 'pair', pub });
  const finish = () => { clearInterval(timer); clearTimeout(limit); channel.close(); $('pairGo').disabled = false; };
  timer = setInterval(ask, 2000);
  const limit = setTimeout(() => { finish(); $('pairStatus').textContent = '맥을 찾지 못했습니다. 맥에 코드 창이 열려 있는지, 코드가 맞는지 확인하세요.'; }, 25000);
}

// ---- 실시간 보기
async function live() {
  show('live'); render();
  link = new SG.Channel(await SG.fromSecret(store.secret), 'phone', receive, online => {
    if (online) link.send({ t: 'hi' }); else { mac = null; render(); }
  });
}
function receive(m, bytes) {
  if (m.to !== link.session) return;
  if (m.t === 'state') {
    const fresh = mac !== m.s;
    mac = m.s; state = m; stateAt = Date.now();
    const was = seen; seen = watching();
    if (fresh || (seen && !was)) { closePeer(); decoder = null; view(); if (seen) connectPeer(); }
    else if (was && !seen) view();
    if (fresh) refreshPush();
    render();
  } else if (m.t === 'answer' && pc && m.id === offerId) pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => {});
  else if (m.t === 'frames' && !direct) { let at = 0; for (const n of m.sizes) { play(bytes.subarray(at, at + n)); at += n; } }
}
const watching = () => !document.hidden && state?.live && state.guard !== 'paused';
const command = c => link.send({ t: 'cmd', c, to: mac });
function view() {
  if (!mac) return;
  const on = watching() && (direct || !relayPaused);
  if (on && !direct) {
    relayFrom ||= Date.now();
    if (Date.now() - relayFrom > RELAY_LIMIT) { relayPaused = true; render(); return view(); }
  }
  link.send({ t: 'view', on: !!on, mode: direct ? 'p2p' : 'relay', to: mac });
}
function closePeer() { direct = false; const old = pc; pc = null; old?.close(); }
async function connectPeer() {
  closePeer();
  const peer = pc = new RTCPeerConnection({ iceServers: SG.ICE }), channel = peer.createDataChannel('frames');
  channel.binaryType = 'arraybuffer';
  const read = SG.frameReader(play);
  channel.onopen = () => { if (pc === peer) { direct = true; relayFrom = 0; relayPaused = false; view(); render(); } };
  channel.onmessage = e => { if (pc === peer) read(e.data); };
  const lost = () => { if (pc === peer) { closePeer(); view(); render(); } };
  channel.onclose = lost;
  peer.onconnectionstatechange = () => { if (['failed', 'disconnected'].includes(peer.connectionState)) lost(); };
  await peer.setLocalDescription();
  await SG.gathered(peer);
  if (pc === peer) link.send({ t: 'offer', id: ++offerId, sdp: peer.localDescription.sdp, to: mac });
}
// 첫 바이트는 키프레임 여부, 나머지는 H.264
function play(frame) {
  const key = frame[0] === 1, data = frame.subarray(1);
  if (!('VideoDecoder' in window)) return note('이 브라우저는 실시간 영상을 지원하지 않습니다. iOS를 업데이트해 주세요.');
  if (decoder?.state !== 'configured') {
    if (!key) return askKey();
    // 시작 코드(4) + SPS 머리(1) 다음 3바이트가 코덱 종류다.
    const codec = 'avc1.' + [...data.subarray(5, 8)].map(b => b.toString(16).padStart(2, '0')).join('');
    const mine = decoder = new VideoDecoder({ output: paint, error: () => { if (decoder === mine) { decoder = null; askKey(); } } });
    decoder.configure({ codec, optimizeForLatency: true });
  }
  if (key && decoder.decodeQueueSize > 30) decoder.reset(), decoder = null, askKey();
  else try { decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: stamp += 1000, data })); } catch { decoder = null; askKey(); }
}
function paint(frame) {
  const canvas = $('picture');
  if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
  canvas.getContext('2d').drawImage(frame, 0, 0);
  frame.close();
  const stale = Date.now() - frameAt > 1500;
  frameAt = Date.now();
  if (stale) render();
}
function askKey() { if (mac && Date.now() - asked > 1000) { asked = Date.now(); command('key'); } }
function render() {
  const online = mac && Date.now() - stateAt < 20000, flowing = Date.now() - frameAt < 4000 && online && watching();
  $('guard').textContent = !link?.ready ? '연결하는 중…' : !online ? '맥이 꺼져 있거나 연결되지 않음' : state.guard === 'off' && state.live ? '카메라 보는 중' : GUARD[state.guard] ?? state.guard;
  $('guard').className = online && state.guard === 'alarm' ? 'alarm' : '';
  $('detail').textContent = online ? [state.battery != null && `배터리 ${state.battery}%`, state.ac ? '충전 중' : '충전기 없음', flowing && (direct ? '직접 연결' : '예비 연결')].filter(Boolean).join(' · ') : '';
  $('picture').hidden = !flowing;
  $('empty').hidden = flowing;
  $('empty').textContent = !online ? '맥에서 자리지킴이가 켜져 있는지 확인하세요.' : state.lid ? '덮개가 닫혀 있습니다.' : !watching() ? (state.canLive ? '카메라 켜기를 누르면 영상이 나옵니다.' : '맥 메뉴에서 감시하지 않을 때도 폰에서 보기를 켜세요.')
    : state.liveError ? '맥의 카메라를 켜지 못했습니다. 맥에서 카메라 권한을 확인하세요.' : relayPaused ? '' : '영상을 불러오는 중…';
  $('more').hidden = !(relayPaused && online && watching() && !direct);
  $('camera').hidden = !(online && state.canLive);
  $('camera').textContent = state?.live ? '카메라 끄기' : '카메라 켜기';
  $('stop').disabled = !(online && state.guard === 'alarm');
  $('off').disabled = !(online && state.guard !== 'off');
  renderRecordings(online && state.rec);
  beep(online && state.guard === 'alarm');
}
const size = bytes => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)}GB` : `${Math.ceil(bytes / 1e6)}MB`;
function renderRecordings(rec) {
  $('rec').hidden = !rec;
  $('record').hidden = !(rec && (state.live || !['off', 'paused'].includes(state.guard)));
  if (!rec) return;
  $('record').textContent = rec.manual ? '■ 녹화 멈추기' : '● 녹화하기';
  $('recUsage').textContent = `${rec.failed ? '⚠️ 저장 실패 · ' : ''}${rec.now ? '🔴 녹화 중 · ' : ''}${rec.count}개, ${size(rec.bytes)} / ${rec.limit}GB`;
  $('recToggle').textContent = rec.on ? '자동 녹화 끄기' : '자동 녹화 켜기';
  $('recClear').disabled = !rec.count;
  const limit = $('recLimit');
  if (limit.options.length !== rec.limits.length) limit.replaceChildren(...rec.limits.map(n => new Option(`${n}GB`, n)));
  if (document.activeElement !== limit) limit.value = rec.limit;   // 고르는 중에는 바꾸지 않는다
}
function beep(on) {
  if (!on || !audio) { clearInterval(beeping); beeping = null; return; }
  if (beeping) return;
  const once = () => {
    const tone = audio.createOscillator(), gain = audio.createGain();
    tone.type = 'square'; gain.gain.value = 0.5;
    tone.frequency.setValueAtTime(900, audio.currentTime); tone.frequency.setValueAtTime(1300, audio.currentTime + 0.25);
    tone.connect(gain).connect(audio.destination); tone.start(); tone.stop(audio.currentTime + 0.5);
  };
  once(); beeping = setInterval(once, 700);
}

// ---- 잠긴 화면 알림
const pushReady = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
async function subscribe() {
  const worker = await navigator.serviceWorker.ready, key = SG.unb64(state.vapid);
  let sub = await worker.pushManager.getSubscription();
  // 다른 맥 키로 만든 예전 등록은 쓸 수 없다.
  if (sub && SG.b64(new Uint8Array(sub.options.applicationServerKey ?? [])) !== SG.b64(key)) { await sub.unsubscribe(); sub = null; }
  sub ??= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const { endpoint, keys } = sub.toJSON();
  return link.send({ t: 'sub', endpoint, ...keys, to: mac });
}
async function refreshPush() {
  const granted = pushReady() && Notification.permission === 'granted';
  $('push').textContent = granted ? '알림 시험' : '알림 켜기';
  $('push').hidden = isPhone && !standalone;
  if (granted && state?.vapid) await subscribe().catch(() => {});
}
async function pushButton() {
  if (!pushReady()) return note('이 브라우저에서는 잠금 화면 알림을 쓸 수 없습니다. 홈 화면에 추가한 뒤 여세요.');
  if (!mac) return note('맥과 연결된 뒤에 눌러 주세요.');
  if (await Notification.requestPermission() !== 'granted') return note('아이폰 설정 > 알림에서 자리지킴이를 허용해 주세요.');
  try { await subscribe(); await command('test'); note('맥에 시험 알림을 요청했습니다.'); } catch { note('알림을 켜지 못했습니다. 잠시 뒤 다시 시도하세요.'); }
  refreshPush();
}
let noteTimer;
function note(message) { $('note').textContent = message; clearTimeout(noteTimer); noteTimer = setTimeout(() => { $('note').textContent = ''; }, 6000); }

// ---- 시작
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
$('camera').onclick = () => command(state?.live ? 'unlive' : 'live');
$('stop').onclick = () => command('stop');
$('off').onclick = () => { if (confirm('감시를 끌까요? 맥 화면은 잠긴 채로 있습니다.')) command('off'); };
$('sound').onclick = async () => {
  if (audio) { await audio.close(); audio = null; } else { audio = new AudioContext(); await audio.resume(); }
  $('sound').textContent = audio ? '경보음 켜짐' : '경보음 켜기'; render();
};
$('push').onclick = pushButton;
$('record').onclick = () => command(state?.rec?.manual ? 'recStop' : 'recStart');
$('recToggle').onclick = () => command(state?.rec?.on ? 'recOff' : 'recOn');
$('recClear').onclick = () => { if (confirm('맥북에 저장된 감시 녹화 영상을 모두 지울까요? 되돌릴 수 없습니다.')) command('recClear'); };
$('recLimit').onchange = e => {
  const limit = e.target.value;
  e.target.blur();
  if (+limit < state.rec.limit && state.rec.bytes > limit * 1e9 && !confirm(`지금 쓰는 용량이 ${limit}GB보다 많아 오래된 영상이 지워집니다. 바꿀까요?`)) return render();
  command('recLimit' + limit);
};
$('more').onclick = () => { relayPaused = false; relayFrom = 0; view(); render(); };
$('forget').onclick = () => { if (confirm('이 폰의 등록을 지울까요? 다시 쓰려면 맥에서 새 코드가 필요합니다.')) { store.secret = null; location.replace(location.pathname); } };
$('pairForm').onsubmit = e => { e.preventDefault(); pair($('code').value); };
$('paste').onclick = async () => { try { $('code').value = SG.cleanCode(await navigator.clipboard.readText()).slice(0, 12); } catch { $('pairStatus').textContent = '입력칸을 길게 눌러 붙여 넣으세요.'; } };
$('copy').onclick = async () => { try { await navigator.clipboard.writeText(code); $('copy').textContent = '복사됨 ✓'; } catch { $('copy').textContent = code; } };
$('here').onclick = () => { show('pair'); $('code').value = code; pair(code); };
document.addEventListener('visibilitychange', () => {
  if (!link) return;
  view();
  if (document.hidden) return;
  if (!link.ready) link.reconnect(); else link.send({ t: 'hi' });
  relayFrom = 0;
});
let ticks = 0;
setInterval(() => {
  if (!link) return;
  ticks++;
  if (mac && Date.now() - stateAt > 20000) { mac = null; closePeer(); }
  if (!mac && link.ready && ticks % 5 === 0) link.send({ t: 'hi' });
  if (ticks % 5 === 0) view();
  if (ticks % 30 === 0 && mac && watching() && !direct) connectPeer();
  render();
}, 1000);

const code = SG.cleanCode(new URLSearchParams(location.hash.slice(1)).get('p') ?? '');
if (code) {   // 새 QR을 찍으면 예전 등록을 바꾼다
  $('shown').textContent = code.match(/.{1,4}/g).join(' ');
  if (isPhone && !standalone) show('install'); else { show('pair'); $('code').value = code; pair(code); }
} else if (store.secret) live(); else show('pair');

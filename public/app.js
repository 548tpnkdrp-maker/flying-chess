import { createRtcRoom } from './rtc-room.js';
import * as rules from './game-rules.js';

const $ = id => document.getElementById(id);
const names = { red: '红', yellow: '黄', blue: '蓝', green: '绿' };
const colorsOf = player => player?.colors ?? [];
let game, playerId, busy = false;
function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function toast(text) {
  $('toast').textContent = text; $('toast').classList.add('show');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => $('toast').classList.remove('show'), 2800);
}
let pendingAction, connected = false;
const approvals = new Map();
const room = createRtcRoom({ onResumeRequest(id, request, decide) {
    approvals.get(id)?.remove(); approvals.delete(id);
    if (!request) return;
    const row = node('div');
    row.append(node('p', `有人请求以「${request.name}」恢复客席 ${request.playerId.slice(6)}。请先核实对方身份。`));
    for (const [label, approved] of [['确认恢复',true], ['拒绝',false]]) {
      const button = node('button', label); row.append(button);
      button.onclick = () => { row.remove(); approvals.delete(id); decide(approved); };
    }
    approvals.set(id,row); $('resumeRequests').append(row);
  }, onState(snapshot) {
    const action = pendingAction;
    if (action && (snapshot.roomId !== action.roomId || snapshot.revision !== action.revision ||
        snapshot.status !== 'playing' || paused(snapshot))) pendingAction = null;
    game = snapshot; render();
  }, onConnection(status) {
    connected = status === 'online';
    if (!connected) { pendingAction = null; approvals.clear(); $('resumeRequests').replaceChildren(); }
    $('approvalWait').hidden = status !== 'waitingApproval';
    if (game && game.status !== 'waiting') renderGame(true);

    $('connectionBadge').textContent = status === 'online' ? '已连接' : status === 'offline' ? '已断开' : '连接中';
    $('connectionBadge').className = `connection ${status}`;
  }, onError(error) { toast(error.message); } });
const paused = state => state && ['waiting', 'playing'].includes(state.status) && (state.reconnecting || state.missing?.length > 0);
function pauseMessage() {
  const who = game.missing?.map(id => game.players?.[id]?.name || id).join('、') || '断线玩家';
  const until = Number.isFinite(game.deadline) ? `（截至 ${new Date(game.deadline).toLocaleTimeString()}）` : '';
  return `已暂停，等待${who}重新连接${until}`;
}
async function send(fn) {
  if (busy || paused(game)) return;
  busy = true;
  try { await fn(); } catch (error) { toast(error.message); } finally { busy = false; render(); }
}
function inviteUrl(roomId) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', roomId);
  return url.href;
}

function isLocalAddress() {
  return ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
}

const fullscreenButton = $('fullscreenButton');
function syncFullscreen() {
  const label = document.fullscreenElement ? '退出全屏' : document.body.classList.contains('immersive') ? '退出沉浸' : '全屏';
  fullscreenButton.textContent = label;
  fullscreenButton.setAttribute('aria-label', label);
}
fullscreenButton.onclick = async () => {
  const body = document.body;
  fullscreenButton.disabled = true;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (body.classList.contains('immersive')) body.classList.remove('immersive');
    else {
      try { await document.documentElement.requestFullscreen(); }
      catch { if (body.classList.contains('in-game')) body.classList.add('immersive'); }
    }
  } catch { toast('无法退出全屏，请使用系统全屏控件'); }
  finally { fullscreenButton.disabled = false; syncFullscreen(); }
};
document.addEventListener('fullscreenchange', syncFullscreen);

function render() {
  if (!game) return;
  const lobby = game.status === 'waiting';
  $('homeView').classList.add('hidden'); $('lobbyView').classList.toggle('hidden', !lobby); $('gameView').classList.toggle('hidden', lobby);
  $('lobbyRoomId').textContent = $('gameRoomId').textContent = game.roomId;
  document.body.classList.toggle('in-game', !lobby);
  if (lobby) {
    if (boardRoom) {
      stopMotion(); stopDie(); selectedFormation.clear(); boardRoom = renderedGame = null;
      document.querySelector('.rules-note').open = false;
    }
    document.body.classList.remove('immersive');
    if (document.fullscreenElement === document.documentElement) document.exitFullscreen().catch(() => {});
    syncFullscreen(); renderLobby();
  } else renderGame();
}
function renderLobby() {
  const entries = Object.entries(game.players ?? {}), me = game.players?.[playerId];
  const mine = colorsOf(me), cards = [], choices = [];
  for (let i = 0; i < game.capacity; i++) {
    const [id, p] = entries[i] ?? [];
    const card = node('div', null, `player-card${p?.ready ? ' ready' : ''}`);
    const dots = node('div', null, 'team-colors'), details = node('div');
    for (const c of colorsOf(p)) dots.append(node('i', null, `player-color ${c}`));
    details.append(node('strong', p ? `${p.name}${id === playerId ? '（你）' : ''}` : '等待加入'),
      node('span', p ? `${colorsOf(p).map(c => names[c]).join('、') || '尚未选色'} · ${p.connected === false ? '未连接' : p.ready ? '已准备' : '未准备'}` : `空席 ${i + 1}`));
    card.append(dots, details); cards.push(card);
  }
  $('players').replaceChildren(...cards);
  const free = rules.COLORS.filter(c => !rules.ownerOf(game, c)).length;
  const reserved = game.capacity - entries.length + entries.filter(([id,p]) => id !== playerId && !colorsOf(p).length).length;
  for (const c of rules.COLORS) {
    const checked = mine.includes(c), owner = rules.ownerOf(game, c);
    const input = node('input'); input.type = 'checkbox'; input.checked = checked;
    input.disabled = paused(game) || !me || me.ready || (!checked && (Boolean(owner) || free <= reserved));
    input.onchange = () => send(() => room.setColors(checked ? mine.filter(x => x !== c) : [...mine, c], game.revision));
    const label = node('label', null, 'choice-label'); label.append(input, node('i', null, `player-color ${c}`), `${names[c]}色`); choices.push(label);
  }
  $('colorChoices').replaceChildren(...choices);
  $('readyButton').disabled = paused(game) || !me || !mine.length; $('readyButton').textContent = me?.ready ? '取消准备' : '准备';
  $('lobbyHint').textContent = paused(game) ? pauseMessage() : `已加入 ${entries.length}/${game.capacity} 人。每席至少保留一种颜色，满员且所有人准备后开局。`;
}
const actionFor = members => ({ type: members.length === 1 ? 'single' : 'formation', members });
const pieces = new Map();
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
const animations = new Set();
const selectedFormation = new Set();
let boardRoom, eventId = 0, die, renderedGame, renderedPlayer;
function stopMotion() {
  for (const animation of animations) animation.cancel();
  animations.clear();
  for (const source of activeSounds) if (source !== dieSound) source.stop();
}
motion.addEventListener('change', () => { if (motion.matches) stopMotion(); });
function animate(el, frames, timing, cleanup) {
  if (motion.matches || !el.animate) { cleanup?.(); return; }
  const animation = el.animate(frames, timing);
  animations.add(animation);
  animation.onfinish = animation.oncancel = () => { animations.delete(animation); cleanup?.(); };
}
// Orthographic cube: side 48, so every rotated vertex stays within 42 reference
// pixels of its center. Ground centers have another 50 px of headroom for lift.
const pipSlots = ['', '5', '19', '159', '1379', '13579', '134679'];
let cube, localToss, dieAnimations = [];
let dieAudio, dieSound;
const activeSounds = new Set(); // Includes sources scheduled to start later.
const muteKey = 'ludo.soundMuted';
let muted = false;
try { muted = localStorage.getItem(muteKey) === 'true'; } catch { /* Storage is optional. */ }
const soundToggle = $('soundToggleButton');
const dieTone = $('dieTone'), previewDie = $('previewDie');
const toneKey = 'ludo.dieTone';
try {
  const saved = localStorage.getItem(toneKey);
  if (Array.from(dieTone.options).some(option => option.value === saved)) dieTone.value = saved;
} catch { /* The default remains available without storage. */ }
dieTone.onchange = () => {
  try { localStorage.setItem(toneKey, dieTone.value); } catch { /* Keep the current selection. */ }
};
previewDie.onclick = async () => {
  await unlockDieAudio();
  soundDie(0);
};
function syncMuteButton() {
  previewDie.disabled = muted;
  soundToggle.textContent = `本机静音：${muted ? '开' : '关'}`;
  soundToggle.setAttribute('aria-pressed', String(muted));
}
syncMuteButton();
soundToggle.onclick = () => {
  muted = !muted;
  if (muted) {
    for (const source of activeSounds) source.stop();
  } else unlockDieAudio();
  syncMuteButton();
  try { localStorage.setItem(muteKey, String(muted)); } catch { /* Keep the in-memory preference. */ }
};
function playSound(buffer, when) {
  const source = dieAudio.createBufferSource();
  source.buffer = buffer;
  source.connect(soundGain);
  source.onended = () => {
    activeSounds.delete(source);
    source.disconnect();
    if (dieSound === source) dieSound = null;
  };
  source.start(when);
  activeSounds.add(source);
  return source;
}
let soundGain;
const volumeSlider = $('soundVolume'), volumeKey = 'ludo.soundVolume';
try {
  const saved = localStorage.getItem(volumeKey);
  if (saved !== null && /^\d+$/.test(saved)) volumeSlider.value = saved;
} catch { /* 无法保存时仍可调节本次音量。 */ }
function updateVolume() {
  $('volumeLevel').value = `${volumeSlider.value}%`;
  if (soundGain) soundGain.gain.setTargetAtTime(2 * volumeSlider.valueAsNumber / 100, dieAudio.currentTime, .01);
}
updateVolume();
volumeSlider.oninput = updateVolume;
volumeSlider.onchange = () => {
  try { localStorage.setItem(volumeKey, volumeSlider.value); } catch { /* 仅保留本次设置。 */ }
};
function unlockDieAudio() {
  try {
    if (muted || !window.AudioContext) return;
    if (!dieAudio) {
      dieAudio = new window.AudioContext();
      soundGain = dieAudio.createGain();
      soundGain.gain.value = 2 * volumeSlider.valueAsNumber / 100;
      soundGain.connect(dieAudio.destination);
    }
    if (dieAudio.state !== 'running') return dieAudio.resume().catch(() => {});
  } catch { /* Sound is optional. */ }
}
for (const type of ['pointerup', 'keydown', 'click']) {
  document.addEventListener(type, unlockDieAudio, { capture: true, passive: true });
}
// Tail length, in seconds, and waveform of one impact (p = 2πt).
const dieTones = {
  hard: { tail: .05, sample(t, p, grain) {
    const body = .42*Math.sin(1040*p) * Math.exp(-145*t);
    const edge = (.36*Math.sin(2280*p) + .16*Math.sin(3180*p) + .25*grain) * Math.exp(-360*t);
    return Math.min(1,t/.0006)*(body + edge);
  } },
  wood: { tail: .10, sample: (t,p,g) => Math.min(1,t/.001)*(
    .68*Math.sin(430*p)*Math.exp(-60*t) + (.35*Math.sin(890*p) + .24*g)*Math.exp(-125*t)) },
  metal: { tail: .34, sample: (t,p) => Math.min(1,t/.0008)*(
    .38*Math.sin(1680*p)*Math.exp(-19*t) + .30*Math.sin(2760*p)*Math.exp(-26*t) + .23*Math.sin(4130*p)*Math.exp(-39*t)) },
  pad: { tail: .13, sample: (t,p,g) => Math.min(1,t/.006)*(
    .76*Math.sin(155*p + 1.8*(1-Math.exp(-70*t)))*Math.exp(-47*t) + .10*g*Math.exp(-90*t)) }
};
function soundDie(duration) {
  if (muted || dieAudio?.state !== 'running') return;
  try {
    // Start at first contact; subsequent taps share the animation's 60-tick clock.
    const tick = duration / 60000, rate = dieAudio.sampleRate;
    const tone = dieTones[dieTone.value] || dieTones.hard;
    const buffer = dieAudio.createBuffer(1, Math.ceil((26*tick + tone.tail)*rate), rate);
    const samples = buffer.getChannelData(0);
    for (const [offset, level] of [[0,.15], [13,.085], [18,.055], [21,.032], [24,.02], [26,.012]]) {
      if (!duration && offset) break; // Without motion, use one immediate tap.
      const start = Math.floor(offset*tick*rate);
      let grain = 0;
      for (let i = 0; i < Math.floor(tone.tail*rate); i++) {
        const t = i/rate;
        grain = .68*grain + .32*(2*Math.random()-1);
        const phase = 2*Math.PI*t;
        samples[start+i] += level*tone.sample(t, phase, grain);
      }
    }
    dieSound = playSound(buffer, dieAudio.currentTime + 32*tick);
  } catch { /* Never block a roll on audio availability. */ }
}
function stopDie() {
  if (dieSound) { dieSound.stop(); dieSound = null; }
  for (const a of dieAnimations) a.cancel();
  dieAnimations = [];
}
motion.addEventListener('change', () => { if (motion.matches) stopDie(); });
function makeDie() {
  die = node('span', null, 'board-die'); die.setAttribute('role', 'img');
  cube = node('span', null, 'die-cube');
  for (let i = 0; i < 6; i++) cube.append(node('span', null, 'die-side'));
  cube.setAttribute('aria-hidden', 'true'); die.append(cube);
}
function showFace(value) {
  if (cube.dataset.value === String(value)) return;
  cube.dataset.value = value;
  const front = value || 1, sides = [1,2,3,4,5,6].filter(v => v !== front && v !== 7-front);
  [value, sides[0], sides[1], 7-front, sides[3], sides[2]].forEach((v,i) => {
    cube.children[i].replaceChildren(...Array.from(pipSlots[v], slot => {
      const pip = node('i'); pip.style.gridArea = `${Math.ceil(slot/3)} / ${(slot-1)%3+1}`; return pip;
    }));
  });
}
function tossDie(revision) {
  stopDie();
  // Both peers know the pre-roll revision, even before the result arrives.
  let seed = 2166136261;
  for (const ch of `${boardRoom}:${revision}`) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619);
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const angle = random()*2*Math.PI, dx = Math.cos(angle), dy = Math.sin(angle);
  const start = 80 + random()*44, end = 72 + random()*56;
  const cx = 474 + (random()-.5)*28, cy = 488 + (random()-.5)*18;
  const positionAt = (r, lift) => ({left:`${100*(cx+r*dx)/955}%`, top:`${100*(cy+.85*r*dy-lift)/953}%`});
  Object.assign(die.style, positionAt(end, 0));
  if (motion.matches || !die.animate) { soundDie(0); return; }

  const height = 36 + random()*12, duration = 880 + random()*120;
  const turns = () => (random()<.5 ? -1 : 1)*(260+random()*230);
  const pitch = turns(), yaw = turns(), lean = dx*26;
  const path = [], spin = [];
  // Contact at ticks 32, 45 and 50: rebound height scales with flight time squared.
  for (let i = 0; i <= 60; i++) {
    const t = i/60, air = Math.max(0, 1-i/32), settle = Math.max(0, (i-32)/28);
    const [from, span] = i <= 32 ? [0,32] : i <= 45 ? [32,13] : [45,5];
    const u = Math.min(1,(i-from)/span), lift = 4*height*(span/32)**2*u*(1-u);
    const remaining = (1-t)**2;
    path.push(positionAt(end-(start+end)*remaining, lift));
    const rock = (1-settle)**2*Math.cos(3*Math.PI*settle);
    spin.push({transform:`rotateZ(${lean*rock}deg) rotateX(${pitch*air+14*rock}deg) rotateY(${yaw*air-10*rock}deg)`});
  }
  dieAnimations = [die.animate(path,duration), cube.animate(spin,duration)];
  soundDie(duration);
}
function position(cell, index, count) {
  const [x, y] = LudoBoard.cellCoordinate(cell), cols = Math.ceil(Math.sqrt(count));
  const size = 4.65 / cols;
  return { left: `${100*x/955 + (index % cols - (cols-1)/2)*size}%`,
    top: `${100*y/953 + (Math.floor(index/cols) - (Math.ceil(count/cols)-1)/2)*size}%`, width: `${size}%` };
}
const pieceKey = m => `${m.color}:${m.planeId}`;
let stepBuffer, captureBuffer;
function soundSteps(count, timing) {
  if (!count || muted || dieAudio?.state !== 'running') return;
  try {
    if (!stepBuffer) {
      const rate = dieAudio.sampleRate;
      stepBuffer = dieAudio.createBuffer(1, Math.ceil(.055*rate), rate);
      const samples = stepBuffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) {
        const t = i/rate, phase = 2*Math.PI*t;
        samples[i] = .052*Math.min(1,t/.002)*Math.exp(-100*t)*
          (.72*Math.sin(395*phase) + .28*Math.sin(820*phase)*Math.exp(-85*t));
      }
    }
    const start = dieAudio.currentTime;
    for (let i = 1; i <= count; i++) {
      let time = i/count;
      if (timing.easing === 'ease-in-out' && i < count) {
        // CSS cubic-bezier(.42,0,.58,1): invert progress (y), then read time (x).
        let lo = 0, hi = 1;
        for (let n = 0; n < 16; n++) {
          const u = (lo+hi)/2;
          if (u*u*(3-2*u) < time) lo = u; else hi = u;
        }
        const u = (lo+hi)/2, v = 1-u;
        time = 3*v*u*(.42*v + .58*u) + u*u*u;
      }
      playSound(stepBuffer, start + time*timing.duration/1000);
    }
  } catch { /* Movement does not depend on audio. */ }
}
function soundCapture(delay) {
  if (muted || dieAudio?.state !== 'running') return;
  try {
    if (!captureBuffer) {
      const rate = dieAudio.sampleRate;
      const duration = .34;
      const buffer = dieAudio.createBuffer(1, Math.ceil(duration * rate), rate);
      const samples = buffer.getChannelData(0);
      let rumble = 0;
      for (let i = 0; i < samples.length; i++) {
        const t = i / rate, noise = 2 * Math.random() - 1;
        rumble += .14 * (noise - rumble);
        const crack = noise * Math.exp(-65 * t);
        const boom = Math.sin(2 * Math.PI * (150 * t - 145 * t * t));
        samples[i] = Math.min(1, t / .002) * (1 - t / duration) *
          (.065 * crack + (.095 * boom + .14 * rumble) * Math.exp(-8 * t));
      }
      captureBuffer = buffer;
    }
    return playSound(captureBuffer, dieAudio.currentTime + delay / 1000);
  } catch { /* Captures still animate without audio. */ }
}
function captureSpark(cell, delay) {
  const spark = node('span', null, 'capture-spark');
  spark.setAttribute('aria-hidden', 'true');
  Object.assign(spark.style, position(cell, 0, 1));
  $('board').append(spark);
  const sound = spark.animate && !motion.matches ? soundCapture(delay) : null;
  animate(spark, [{ opacity: 1, scale: '.45' }, { opacity: .85, scale: '5', offset: .65 }, { opacity: 0, scale: '5.2' }],
    { delay, duration: 360, easing: 'ease-out' }, () => { spark.remove(); sound?.stop(); });
}
// Resting wings group by physical cell and owner; moving wings group by the actual action.
const restingWings = new Map(), traveling = new Map();
function wingCenter(positions) {
  const center = axis => `${positions.reduce((sum, p) => sum + parseFloat(p[axis]), 0) / positions.length}%`;
  return {left:center('left'), top:center('top')};
}
function newWings() {
  const el = node('span', null, 'jump-wings');
  el.setAttribute('aria-hidden', 'true'); $('board').append(el);
  return el;
}
function renderWings() {
  const groups = new Map();
  for (const item of pieces.values()) {
    if (traveling.has(item)) continue;
    const key = `${item.owner}/${item.cell}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const [key, el] of restingWings) if (!groups.get(key)?.some(item => item.eligible) || !el.isConnected) {
    el.remove(); restingWings.delete(key);
  }
  for (const [key, group] of groups) if (group.some(item => item.eligible)) {
    if (!restingWings.has(key)) restingWings.set(key, newWings());
    const el = restingWings.get(key);
    el.classList.toggle('shared', group.length > 1);
    Object.assign(el.style, wingCenter(group.map(item => item.pos)));
  }
}
function travelWings(group, tracks, timing, reveal = 0) {
  // Exclude even unqualified movers from the center of the stationary group.
  group.forEach(item => traveling.set(item, group));
  const el = group.some(item => item.eligible) ? newWings() : null;
  el?.classList.toggle('shared', group.length > 1);
  const frames = tracks[0].map((_, i) => ({...wingCenter(tracks.map(track => track[i])), opacity:i < reveal ? 0 : 1}));
  group.forEach((item, i) => animate(item.wrap, tracks[i], timing, !el && i === 0 ? settle : undefined));
  if (el) animate(el, frames, timing, settle);
  function settle() {
    for (const item of group) if (traveling.get(item) === group) traveling.delete(item);
    el?.remove(); renderWings();
  }
}
function playMove(event, before) {
  const duration = 120 * Math.max(...event.movers.map(m => m.path.length - 1));
  const group = [], tracks = [];
  const timing = { duration, easing: event.captured.length ? 'linear' : 'ease-in-out' };
  event.movers.forEach((m, i) => {
    const id = pieceKey(m), piece = pieces.get(id);
    if (!piece || !before.has(id)) return;
    const frames = m.path.map(p => position(LudoBoard.progressCell(m.color, p, m.planeId), i, event.movers.length));
    frames[0] = before.get(id).pos; frames[frames.length-1] = piece.pos;
    group.push(piece); tracks.push(frames);
  });
  if (group.length) {
    const path = event.movers[0].path, jump = rules.jumpStep(path);
    const reveal = event.movers.some(m => before.get(pieceKey(m))?.permanent) ? 0 :
      jump > 0 ? jump : group.some(item => item.permanent) ? path.length - 1 : 0;
    travelWings(group, tracks, timing, reveal);
    if (group[0].wrap.animate) soundSteps(tracks[0].length - 1, timing);
  }
  if (!event.captured.length) return;
  const mover = event.movers[0], path = mover.path, last = path.length - 1;
  const landing = LudoBoard.progressCell(mover.color, path[last]);
  const flight = path[last - 1] === 18 && path[last] === 30;
  const flightStart = flight && LudoBoard.progressCell(mover.color, 18);
  const jump = rules.jumpStep(path);
  const jumpStart = jump > 0 && LudoBoard.progressCell(mover.color, path[jump - 1]);
  const shown = new Set();
  for (const m of event.captured) {
    const id = pieceKey(m), piece = pieces.get(id), old = before.get(id);
    if (!piece || !old) continue;
    // The dashed flight is one keyframe interval; the opposing lane crosses halfway.
    const step = old.cell === landing ? last : old.cell === flightStart ? last - 1 :
      old.cell === jumpStart ? jump - 1 : flight && old.cell.startsWith('lane:') ? last - .5 : null;
    if (step === null) continue;
    const delay = duration * step / last;
    if (!shown.has(old.cell)) { captureSpark(old.cell, delay); shown.add(old.cell); }
    const timing = { delay, duration: 320, fill: 'backwards', easing: 'ease-out' };
    travelWings([piece], [[old.pos, piece.pos]], timing);
  }
}
async function submitBoard(type, revision, members = []) {
  if (busy || pendingAction || !connected || document.hidden || paused(game) || game.status !== 'playing' || revision !== game.revision) return;
  const action = { type, revision, roomId: game.roomId, color: game.turn, selected: new Set(members.map(pieceKey)) };
  pendingAction = action;
  renderGame(true);
  try {
    if (type === 'roll') await room.rollDice(revision);
    else await room.movePlane(actionFor(members), revision);
  } catch (error) {
    if (pendingAction === action) toast(error.message);
  } finally {
    // A snapshot or disconnect may already have retired this request.
    if (pendingAction === action) { pendingAction = null; renderGame(true); }
  }
}
// 同格同色的编号不影响裁定。每种颜色数量组合只验一个代表，按固定顺序保留并列解。
function largestTeams(own) {
  const best = new Map();
  const buckets = rules.COLORS.map(color => own.filter(m => m.color === color)).filter(group => group.length);
  function visit(i, team) {
    if (i === buckets.length) {
      if (team.length < 2 || !team.some(m => m.color === game.turn) ||
          !team.some(m => (best.get(m.color)?.length ?? 0) < team.length) ||
          !rules.canMoveAction(game, playerId, actionFor(team))) return;
      for (const m of team) if ((best.get(m.color)?.length ?? 0) < team.length) best.set(m.color, team);
      return;
    }
    const group = buckets[i];
    for (let n = Math.min(group.length, 8 - team.length); n >= (group[0].color === game.turn ? 1 : 0); n--) {
      visit(i + 1, team.concat(group.slice(0, n)));
    }
  }
  visit(0, []);
  return best;
}
function renderResult(board, liveFinish) {
  let layer = board.querySelector('.board-result');
  if (game.status !== 'finished' || !playerId) { layer?.remove(); return; }
  const won = Array.isArray(game.winners) ? game.winners.includes(playerId) : game.winner === playerId;
  const label = won ? 'VICTORY' : 'DEFEAT';
  if (layer?.textContent === label) return;
  layer?.remove();
  layer = node('div', label, `board-result ${won ? 'victory' : 'defeat'}`);
  layer.setAttribute('role', 'status');
  layer.lang = 'en';
  board.append(layer);
  if (!liveFinish || motion.matches) return;

  // Wait for the actual move, capture effects and any automatic die toss.
  layer.hidden = true;
  Promise.allSettled([...animations, ...dieAnimations].map(a => a.finished)).then(() => {
    if (!layer.isConnected) return;
    layer.hidden = false;
    animate(layer, [{ transform: 'scale(.06)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }],
      { duration: 1500, easing: 'cubic-bezier(.22,.61,.36,1)' });
  });
}
function renderGame(force = false) {
  const reset = $('resetAllButton');
  reset.hidden = playerId !== 'player1' || !['playing','finished'].includes(game.status);
  reset.disabled = reset.hidden || !connected || game.reconnecting || !!game.missing?.length || busy || !!pendingAction;
  if (!force && renderedGame === game && renderedPlayer === playerId) return;
  const resuming = paused(renderedGame);
  const nextRevision = game.revision === renderedGame?.revision + 1;
  if (game.roomId !== renderedGame?.roomId || playerId !== renderedPlayer) selectedFormation.clear();
  const liveFinish = renderedGame?.status === 'playing' && renderedPlayer === playerId &&
    (nextRevision || game.status === 'finished');
  renderedGame = game; renderedPlayer = playerId;
  const board = $('board'), event = game.boardEvent;
  const sameRoom = boardRoom === game.roomId;
  if (!sameRoom) {
    stopMotion(); pieces.clear(); eventId = 0; boardRoom = game.roomId;
    stopDie(); localToss = null; makeDie(); board.replaceChildren(die);
  }
  const play = sameRoom && connected && !paused(game) && !resuming && event && nextRevision &&
    (!eventId || event.id === eventId + 1) && game.status !== 'aborted';
  if (!connected || paused(game) || event?.id !== eventId || game.status === 'aborted') stopMotion();
  eventId = event?.id ?? 0;
  const before = new Map(Array.from(pieces, ([id, item]) => [id, { pos: item.pos, cell: item.cell, permanent: item.permanent }]));
  const rolling = pendingAction?.type === 'roll';
  die.hidden = !event && !rolling;
  const confirmedRoll = play && (event.type === 'roll' || event.auto);
  if (rolling && pendingAction !== localToss) {
    localToss = pendingAction; tossDie(localToss.revision);
  } else if (confirmedRoll && !(localToss?.revision === game.revision - 1 && localToss.color === event.color)) {
    tossDie(game.revision - 1);
  } else if (!connected || paused(game) || game.status === 'aborted' || (!rolling && localToss && !confirmedRoll)) {
    stopDie();
  }
  if (!rolling) localToss = null;
  if (!die.hidden) {
    showFace(rolling ? 0 : event.dice);
    die.setAttribute('aria-label', rolling ? '掷骰中，等待确认' : `${names[event.color]}色掷出 ${event.dice} 点`);
  }
  const owner = game.turn && rules.ownerOf(game, game.turn), turn = connected && !pendingAction && !paused(game) && game.status === 'playing' && playerId && owner === playerId;
  const moving = turn && game.phase === 'awaitMove', revision = game.revision;
  $('turnBadge').textContent = game.status === 'finished' ? '对局结束' : game.status === 'aborted' ? '对局中断' : `轮到${names[game.turn]}色 · ${game.players?.[owner]?.name ?? ''}`;
  $('turnBadge').className = `turn-badge ${game.turn ?? 'finished'}`;
  $('rollButton').disabled = !turn || game.phase !== 'awaitRoll';
  $('surrenderButton').disabled = !connected || paused(game) || busy || Boolean(pendingAction) || game.status !== 'playing' || !game.players?.[playerId];
  $('diceResult').textContent = rolling ? '掷骰中，等待确认' : pendingAction ? `等待确认移动 ${pendingAction.selected.size} 架飞机` : game.pendingDie ? `掷出 ${game.pendingDie} 点，等待移动` : game.lastAction || '等待掷骰子';
  $('gameMessage').textContent = paused(game) ? pauseMessage() : game.status === 'finished'
    ? (Array.isArray(game.winners)
      ? `${game.players?.[game.loser]?.name ?? '玩家'} 投降，其他玩家获胜！`
      : `${game.players?.[game.winner]?.name ?? '玩家'} 获胜！`)
    : game.status === 'aborted'
      ? `对局已中断：${game.lastAction || '房主已断开连接'}`
      : `你控制：${colorsOf(game.players?.[playerId]).map(c => names[c]).join('、') || '—'}`;
  const cells = new Map(), visible = new Set(), choices = [];
  for (const color of rules.COLORS) {
    if (!rules.ownerOf(game, color)) continue;
    (game.planes?.[color] ?? []).forEach((progress, planeId) => {
      const key = LudoBoard.progressCell(color, progress, planeId);
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push({ color, planeId });
    });
  }
  const submit = members => submitBoard('move', revision, members);
  for (const [key, members] of cells) {
    const own = members.filter(m => rules.ownerOf(game, m.color) === playerId);
    const canForm = moving && key.startsWith('ring:') && own.length >= 2 && own.some(m => m.color === game.turn);
    const teams = canForm ? largestTeams(own) : null;
    for (const [i, m] of members.entries()) {
      const id = pieceKey(m), label = `${names[m.color]}色 ${m.planeId + 1} 号`;
      visible.add(id);
      if (!pieces.has(id)) {
        const wrap = node('div', null, 'aircraft-stack');
        const piece = node('button', `✈${m.planeId + 1}`, `aircraft ${m.color}-piece`);
        wrap.append(piece); board.append(wrap); pieces.set(id, { wrap, piece });
      }
      const item = pieces.get(id), { piece, wrap } = item;
      item.owner = rules.ownerOf(game, m.color);
      item.permanent = Boolean(game.flightWings?.[id]);
      item.eligible = item.permanent || Boolean(game.jumpWings?.[id]);
      item.cell = key;
      item.pos = position(key, i, members.length); Object.assign(wrap.style, item.pos);
      wrap.style.setProperty('--columns', Math.ceil(Math.sqrt(members.length)));
      piece.classList.toggle('move-pending', pendingAction?.selected.has(id) === true);
      const single = moving && m.color === game.turn && rules.canMoveAction(game, playerId, actionFor([m]));
      const team = teams?.get(m.color);
      piece.disabled = !team && !single;
      piece.title = team ? `${label}：优先移动勾选的合法编队，否则移动含本机的最大合法编队` : single ? `单走：${label}` : label;
      piece.setAttribute('aria-label', piece.title);
      piece.onclick = piece.disabled ? null : () => {
        if (!team) return submit([m]);
        const picked = own.filter(member => selectedFormation.has(pieceKey(member)));
        if (picked.length >= 2 && picked.length === selectedFormation.size && picked.includes(m) &&
            rules.canMoveAction(game, playerId, actionFor(picked))) return submit(picked);
        // If the representative omits this number, exchange one same-color member for it.
        const replace = !team.includes(m) && team.find(member => member.color === m.color);
        return submit(replace ? team.map(member => member === replace ? m : member) : team);
      };
      if (single) {
        const button = node('button', `单走：${label}`, 'plane-choice');
        button.onclick = () => submit([m]); choices.push(button);
      }
    }
    if (canForm) choices.push(formation(own, submit));
  }
  for (const [id, item] of pieces) if (!visible.has(id)) { item.wrap.remove(); pieces.delete(id); }
  if (play && event.type === 'move' && !motion.matches) playMove(event, before);
  renderWings();
  renderResult(board, liveFinish && play);
  $('planeChoices').replaceChildren(...choices);
}
function formation(members, submit) {
  const box = node('fieldset', null, 'formation'); box.append(node('legend', '同格编队 · 勾选 2–8 架'));
  // A split formation is not a request to move a smaller subset.
  const together = [...selectedFormation].every(id => members.some(m => pieceKey(m) === id));
  const checks = members.map(m => {
    const input = node('input'); input.type = 'checkbox'; const label = node('label', null, 'choice-label');
    input.checked = together && selectedFormation.has(pieceKey(m));
    label.append(input, `${names[m.color]}${m.planeId + 1}号`); box.append(label); return input;
  });
  const move = node('button', '移动编队', 'plane-choice formation-choice');
  const selected = () => members.filter((_,i) => checks[i].checked);
  function update() {
    const picked = selected();
    checks.forEach(input => { input.disabled = !input.checked && picked.length >= 8; });
    move.disabled = picked.length < 2 || !picked.some(m => m.color === game.turn) || !rules.canMoveAction(game, playerId, actionFor(picked));
  }
  box.onchange = () => {
    const switchedGroup = [...selectedFormation].some(id => !members.some(m => pieceKey(m) === id));
    selectedFormation.clear();
    selected().forEach(m => selectedFormation.add(pieceKey(m)));
    if (switchedGroup) renderGame(true); else update();
  };
  update(); move.onclick = () => submit(selected()); box.append(move); return box;
}
async function enter(request) {
  if (typeof rules.ownerOf !== 'function' || typeof rules.canMoveAction !== 'function') throw new Error('当前规则模块不支持多人选色，请更新多人房间与规则模块。');
  const result = await request();
  if (result != null) playerId = result.playerId ?? result;
}
$('cancelApproval').onclick = () => room.cancelApproval();
$('createForm').onsubmit = event => { event.preventDefault(); send(() => enter(() => room.createRoom($('createName').value.trim(), Number($('capacity').value)))); };
$('joinForm').onsubmit = event => { event.preventDefault(); send(() => enter(() => room.joinRoom($('roomId').value.trim(), $('joinName').value.trim()))); };
$('readyButton').onclick = () => send(() => room.setReady(!game.players[playerId].ready, game.revision));
$('diceResult').setAttribute('role', 'status');
$('rollButton').onclick = () => submitBoard('roll', game.revision);
$('board').addEventListener('click', event => {
  const roll = $('rollButton');
  if (roll.disabled || !event.detail) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const x = (event.clientX - rect.left) * 955 / rect.width;
  const y = (event.clientY - rect.top) * 953 / rect.height;
  // 棋盘底图中央的四条彩色虚线。
  if (x >= 278 && x <= 670 && y >= 277 && y <= 670) roll.click();
}, true);
$('resetAllButton').onclick = () => {
  if (playerId !== 'player1' || $('resetAllButton').disabled || busy) return;
  const revision = game.revision;
  if (window.confirm('确定重置所有？本局进度、选色和准备状态将清空，所有玩家留在原房间并返回等待大厅。此操作不可撤销。')) {
    send(() => room.resetAll(revision));
  }
};
$('surrenderButton').onclick = () => {
  if ($('surrenderButton').disabled || !game || game.status !== 'playing') return;
  const confirmed = window.confirm('结束本局，你将失败，其他玩家均获胜');
  if (confirmed) send(() => room.surrender(game.revision));
};
$('copyRoomButton').onclick = async () => {
  const link = inviteUrl(game.roomId);
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
    await navigator.clipboard.writeText(link);
    toast('邀请链接已复制');
  } catch {
    toast(`请手动复制邀请链接：${link}`);
  }
};

const inviteRoomId = new URLSearchParams(window.location.search).get('room');
if (inviteRoomId) {
  const normalizedRoomId = inviteRoomId.trim().toUpperCase();
  if (/^[A-Z0-9]{6}$/.test(normalizedRoomId)) {
    $('roomId').value = normalizedRoomId;
    $('roomId').readOnly = true;
  } else {
    toast('邀请链接中的房间号无效');
  }
}
// 先完成唯一一次恢复，再允许手工入房，避免两个请求交错提交状态。
const entryButtons = document.querySelectorAll('#homeView button[type="submit"]');
entryButtons.forEach(button => { button.disabled = true; });
send(() => enter(() => room.restore(inviteRoomId?.trim().toUpperCase()))).finally(() => {
  entryButtons.forEach(button => { button.disabled = false; });
});

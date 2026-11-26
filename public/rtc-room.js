import { COLORS, newColorPlanes, ownerOf, roll, applyMove } from './game-rules.js';

const HOST = 'player1';
const player = (uid, name) => ({ uid, name: String(name || '').trim() || '玩家', colors: [], ready: false });
function lobby(roomId, capacity, players, revision) {
  return { roomId, capacity, players, revision, status:'waiting', planes:newColorPlanes() };
}
function owners(s) {
  s.colorOwners = Object.fromEntries(Object.entries(s.players).flatMap(([id,p]) => p.colors.map(c => [c,id])));
}
function adjudicate(s, id, { op, value, revision }) {
  if (revision !== s.revision) throw new Error('状态已变化，请重试');
  const me = s.players[id];
  switch (op) {
    case 'colors': {
      if (s.status !== 'waiting' || me.ready) throw new Error('当前不能更改颜色');
      if (!Array.isArray(value) || new Set(value).size !== value.length || value.some(c => !COLORS.includes(c))) throw new Error('颜色无效');
      const others = Object.values(s.players).filter(p => p !== me);
      const used = others.flatMap(p => p.colors);
      if (value.some(c => used.includes(c))) throw new Error('颜色已被占用');
      const reserved = s.capacity - 1 - others.filter(p => p.colors.length).length;
      if (COLORS.length - used.length - value.length < reserved) throw new Error('需为其他席位保留颜色');
      me.colors = COLORS.filter(c => value.includes(c)); owners(s); break;
    }
    case 'ready':
      if (s.status !== 'waiting' || typeof value !== 'boolean' || (value && !me.colors.length)) throw new Error('请先选择颜色，开局后不能更改准备状态');
      me.ready = value;
      if (Object.keys(s.players).length === s.capacity && Object.values(s.players).every(p => p.ready)) {
        s.status = 'playing'; s.phase = 'awaitRoll'; s.turn = COLORS.find(c => ownerOf(s,c)); s.lastAction = '全员已准备，游戏开始';
      }
      break;
    case 'roll': roll(s, id, 1 + Math.floor(crypto.getRandomValues(new Uint32Array(1))[0] / 2**32 * 6)); break;
    case 'move': applyMove(s, id, value); break;
    case 'reset': {
      if (id !== HOST) throw new Error('只有房主可以重置所有');
      if (!['playing','finished'].includes(s.status)) throw new Error('当前没有可重置的对局');
      for (const p of Object.values(s.players)) { p.colors = []; p.ready = false; }
      return lobby(s.roomId, s.capacity, s.players, s.revision + 1);
    }
    case 'surrender': {
      if (s.status !== 'playing' || !s.players[id]) throw new Error('当前不能投降');
      const winners = Object.keys(s.players).filter(playerId => playerId !== id);
      if (!winners.length) throw new Error('没有可判定的其他玩家');
      s.status = 'finished'; s.phase = null; s.turn = null;
      s.winner = null; s.winners = winners; s.loser = id;
      s.lastAction = `${s.players[id].name || id} 投降，其他玩家获胜`;
      break;
    }
    default: throw new Error('未知操作');
  }
  s.revision++;
  return s;
}

export function createRtcRoom({ onState = () => {}, onConnection = () => {}, onError = () => {}, onResumeRequest = () => {} } = {}) {
  const key = 'rtc-room.seat.v1';
  let session;
  const guestKey = roomId => `${key}.guest.${roomId}`;
  function stored(area, k, value) {
    try {
      const storage = globalThis[area];
      if (value === null) storage.removeItem(k);
      else if (value) storage.setItem(k, JSON.stringify(value));
      else {
        const raw = storage.getItem(k);
        try { return JSON.parse(raw ?? 'null'); } catch { storage.removeItem(k); }
      }
    } catch { /* Storage may be disabled. */ }
  }
  function validSeat(a) {
    return typeof a?.token === 'string' && !!a.token && /^[A-Z0-9]{6}$/.test(a.roomId) && /^player[1-4]$/.test(a.playerId);
  }
  function candidate(roomId) {
    const tab = stored('sessionStorage',key);
    if (validSeat(tab) && (roomId == null || (tab.roomId === roomId && tab.playerId !== HOST))) return tab;
    if (!/^[A-Z0-9]{6}$/.test(roomId)) return null;
    const guest = stored('localStorage',guestKey(roomId));
    if (validSeat(guest) && guest.roomId === roomId && guest.playerId !== HOST) return guest;
    if (guest != null) stored('localStorage',guestKey(roomId),null);
    return null;
  }
  function remember(auth,name) {
    const value = {...auth,name};
    stored('sessionStorage',key,value);
    if (auth.playerId !== HOST) stored('localStorage',guestKey(auth.roomId),value);
  }
  function forget(area,k,auth) {
    const a = stored(area,k);
    if (a && a.roomId === auth.roomId && a.playerId === auth.playerId && a.token === auth.token) stored(area,k,null);
  }
  function enter(claim) {
    session?.close('已切换房间');
    const url = new URL('/signal', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws, auth = claim.type === 'resume' ? {type:'resume',roomId:claim.roomId,playerId:claim.playerId,token:claim.token} : null;
    let retryTimer, expiryTimer, handshake, attempts = 0, hidden = !!globalThis.document?.hidden;
    let recovering = !!auth, awaitingPresence = false, missing = [], deadline = null, suppressedEvent;
    let generation = 0, queue = Promise.resolve(), saving;
    const cleanup = [];
    function listen(target, name, fn) {
      target?.addEventListener(name, fn);
      cleanup.push(() => target?.removeEventListener(name, fn));
    }
    const peers = new Map(), pending = new Map();
    let state, seat, roomId, seq = 0, dead = false, entering = true, timer;
    let resolveEntry, rejectEntry;
    const entry = new Promise((resolve,reject) => { resolveEntry = resolve; rejectEntry = reject; });
    const wire = msg => ws.send(JSON.stringify(msg));
    const paused = () => dead || hidden || recovering || awaitingPresence || missing.length || globalThis.document?.hidden;
    function display(terminal) {
      if (!state) return;
      const view = Object.assign(structuredClone(state), { reconnecting: recovering || awaitingPresence, missing: [...missing], deadline });
      if (paused() || view.boardEvent?.id === suppressedEvent) delete view.boardEvent;
      if (terminal) Object.assign(view, { status:'aborted', lastAction:terminal, reconnecting:false });
      onState(view);
    }
    function detach(error) {
      generation++;
      clearTimeout(handshake); clearTimeout(retryTimer); retryTimer = undefined;
      const socket = ws; ws = null;
      const old = [...peers.values()]; peers.clear();
      for (const p of old) p.pc?.close();
      saving?.reject(error);
      for (const req of pending.values()) req.finish(error);
      socket?.close();
    }
    function close(message, notify = false, forgetGuest = false) {
      if (dead) return;
      dead = true; session = undefined; clearTimeout(timer);
      const error = new Error(message);
      if (auth) {
        forget('sessionStorage',key,auth);
        if (auth.playerId !== HOST && forgetGuest) forget('localStorage',guestKey(auth.roomId),auth);
      }
      clearTimeout(expiryTimer); cleanup.forEach(fn => fn()); detach(error);
      onConnection('offline');
      if (entering && claim.type === 'resume') resolveEntry(null);
      else if (entering) rejectEntry(error);
      else {
        display(message);
        if (notify) onError(error);
      }
    }
    function valid(next) {
      return next?.roomId === roomId && Array.isArray(next.players?.[seat]?.colors) && Number.isSafeInteger(next.revision);
    }
    function snapshot(next, authoritative = false) {
      if (!valid(next) || (!authoritative && state && next.revision <= state.revision)) return;
      state = next;
      if (paused() || authoritative || next.status === 'waiting') suppressedEvent = state.boardEvent?.id;
      if (entering) {
        entering = false; clearTimeout(timer); timer = undefined; onConnection('online');
        resolveEntry({ roomId, playerId: seat, colors: [...state.players[seat].colors] });
      }
      display();
    }
    function send(p, payload, relay = false) {
      if (!relay && p.dc?.readyState === 'open') {
        try { p.dc.send(JSON.stringify(payload)); return; } catch { /* transport changed */ }
      }
      wire({ type: 'relay', to: p.id, payload });
    }
    function publish() {
      for (const p of peers.values()) send(p, { type: 'state', state });
    }
    function enqueue(work) {
      const gen = generation;
      const job = queue.then(() => {
        if (dead || gen !== generation) throw new Error('连接已变化');
        return work();
      });
      queue = job.catch(() => {});
      return job;
    }
    function checkpoint(next) {
      return new Promise((resolve,reject) => {
        const timeout = setTimeout(() => lost(), 5000);
        function done(fn, value) { clearTimeout(timeout); saving = null; fn(value); }
        saving = { revision:next.revision, reject:e => done(reject,e), saved() {
          const lock = state?.status === 'waiting' && next.status === 'playing';
          snapshot(next);
          if (lock) wire({type:'lock'});
          publish(); done(resolve);
        } };
        try { wire({type:'checkpoint', state:next}); } catch { lost(); }
      });
    }
    function commit(id, request) {
      return enqueue(() => {
        if (paused()) throw new Error('房间已暂停');
        const next = structuredClone(state);
        return checkpoint(adjudicate(next, id, request));
      });
    }
    function receive(p, msg, relay) {
      if (dead || peers.get(p.id) !== p || !msg) return;
      if (seat !== HOST) {
        if (msg.type === 'state') snapshot(msg.state);
        if (msg.type === 'result') {
          snapshot(msg.state);
          pending.get(msg.id)?.finish(msg.error && new Error(msg.error));
        }
        return;
      }
      if (msg.type !== 'request' || !Number.isSafeInteger(msg.id) || msg.id < 1) return;
      // Cache outcomes per connection, including failures. Expired IDs never execute again.
      let result = p.results.get(msg.id);
      if (!result) {
        result = msg.id <= p.high - 128 ? Promise.resolve('请求已过期') :
          paused() ? Promise.resolve('房间已暂停') : commit(p.id,msg).then(() => undefined,e => e.message);
        p.high = Math.max(p.high,msg.id); p.results.set(msg.id,result);
        for (const id of p.results.keys()) if (id <= p.high - 128) p.results.delete(id);
      }
      result.then(error => {
        if (peers.get(p.id) === p) send(p, {type:'result', id:msg.id, error, state}, relay);
      });
    }
    function fallback(p) {
      if (dead || peers.get(p.id) !== p) return;
      p.dc = null;
      if (seat === HOST) send(p, { type: 'state', state }, true);
      else for (const req of pending.values()) req.retry();
    }
    function channel(p, dc) {
      p.dc = dc;
      dc.onmessage = ({data}) => {
        if (p.dc !== dc) return;
        let msg; try { msg = JSON.parse(data); } catch { return; }
        receive(p, msg, false);
      };
      dc.onclose = dc.onerror = () => { if (p.dc === dc) fallback(p); };
    }
    function addPeer(id) {
      const p = { id, results: new Map(), high: 0, signals: Promise.resolve(), ice: [] };
      peers.set(id,p);
      try {
        const pc = p.pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
        const signal = payload => { if (!dead && peers.get(id) === p) wire({ type: 'signal', to: id, payload }); };
        pc.onicecandidate = ({candidate}) => { if (candidate) signal({candidate}); };
        pc.onconnectionstatechange = () => {
          if (['disconnected','failed'].includes(pc.connectionState)) fallback(p);
        };
        if (seat === HOST) {
          channel(p,pc.createDataChannel('room'));
          (async () => { await pc.setLocalDescription(await pc.createOffer()); signal({description: pc.localDescription}); })().catch(() => fallback(p));
        } else pc.ondatachannel = ({channel: dc}) => channel(p,dc);
        p.signal = async ({description,candidate}) => {
          if (description?.type === (seat === HOST ? 'answer' : 'offer')) {
            await pc.setRemoteDescription(description);
            for (const c of p.ice.splice(0)) await pc.addIceCandidate(c);
            if (seat !== HOST) { await pc.setLocalDescription(await pc.createAnswer()); signal({description:pc.localDescription}); }
          } else if (candidate) {
            if (pc.remoteDescription) await pc.addIceCandidate(candidate); else if (p.ice.length < 128) p.ice.push(candidate);
          }
        };
      } catch { /* No WebRTC support: relay already works. */ }
    }
    async function request(op, value, revision) {
      if (!state) throw new Error('请先加入房间');
      if (paused()) throw new Error('房间已暂停');
      const msg = { type:'request', id:++seq, op, value, revision };
      if (seat === HOST) return commit(seat,msg);
      const host = peers.get(HOST);
      return new Promise((resolve,reject) => {
        let timeout, retried = false;
        const finish = error => { clearTimeout(timeout); pending.delete(msg.id); if (error) reject(error); else resolve(); };
        const retry = () => {
          if (retried) return;
          retried = true; clearTimeout(timeout);
          timeout = setTimeout(() => finish(new Error('房主响应超时')),5000);
          try { send(host,msg,true); } catch (e) { finish(e); }
        };
        pending.set(msg.id,{finish,retry}); timeout = setTimeout(retry,1200);
        try { send(host,msg); } catch (e) { finish(e); }
      });
    }
    session = { close, request, cancelApproval() { if (approvalSeat && !auth) close('已取消恢复请求'); }, get seat() { return seat; }, get uid() { return state?.players[seat]?.uid; } };
    function schedule() {
      if (dead || hidden || ws || retryTimer) return;
      retryTimer = setTimeout(() => { retryTimer = undefined; connect(); }, Math.min(250 * 2 ** attempts++, 4000));
    }
    function lost() {
      if (!auth) return close('房间连接已断开',true);
      recovering = true; suppressedEvent = state?.boardEvent?.id;
      detach(new Error('连接中断，操作结果以恢复后的状态为准'));
      onConnection('connecting'); display();
      if (!hidden && !timer) timer = setTimeout(() => close('房间恢复超时',true),300000);
      schedule();
    }
    function suspend() {
      if (dead || hidden) return;
      hidden = true;
      try { if (ws && auth) wire({type:'suspend'}); } catch { /* Already disconnected. */ }
      lost();
    }
    function wake() {
      if (globalThis.document?.hidden) return;
      hidden = false;
      if (!ws && !dead) {
        if (!timer) timer = setTimeout(() => close('房间恢复超时',true),300000);
        schedule();
      }
    }
    function connect() {
      if (dead || hidden || ws) return;
      let socket;
      try { ws = socket = new WebSocket(url); } catch { lost(); return; }
      handshake = setTimeout(lost,10000);
      socket.onopen = () => { if (ws === socket) wire(auth || claim); };
      socket.onclose = socket.onerror = () => { if (ws === socket) lost(); };
      socket.onmessage = ({data}) => { if (ws === socket) message(JSON.parse(data)); };
    }
    function dropPeer(id) {
      const old = peers.get(id); peers.delete(id); old?.pc?.close();
    }
    let approvalSeat, capacity, roster = new Map(), rebuild = false;
    function reconcile() {
      if (seat !== HOST || paused()) return;
      enqueue(() => {
        if (paused()) return;
        const next = state ? structuredClone(state) : lobby(roomId, capacity, {[HOST]:player(HOST,claim.name)}, 0);
        let changed = !state;
        for (const [id,name] of roster) {
          if (next.status === 'waiting' && !next.players[id] && /^player[2-4]$/.test(id) && Number(id.slice(-1)) <= capacity) {
            next.players[id] = player(id,name); changed = true;
          }
        }
        if (!changed) return;
        if (state) next.revision++;
        return checkpoint(next);
      }).catch(e => { if (!dead && !recovering && !paused()) onError(e); });
    }
    function message(m) {
      if (m.type === 'closed') return close(m.message || '房主已断开',true,true);
      if (m.type === 'resumePending' && claim.type === 'join' && !auth && /^player[2-4]$/.test(m.playerId)) {
        approvalSeat = m.playerId;
        clearTimeout(handshake); clearTimeout(timer);
        timer = setTimeout(() => close('恢复请求已过期'), Math.max(0,m.deadline-Date.now()));
        onConnection('waitingApproval'); return;
      }
      if (seat === HOST && m.type === 'resumeRequestEnded') return onResumeRequest(m.requestId, null);
      if (seat === HOST && m.type === 'resumeRequest') return onResumeRequest(m.requestId, m, approved => {
        if (!dead && ws?.readyState === 1) wire({type:'resumeDecision',requestId:m.requestId,playerId:m.playerId,approved});
      });
      if (m.type === 'resumed' && approvalSeat && !auth) {
        if (m.playerId !== approvalSeat || m.roomId !== claim.roomId || !validSeat(m)) return close('席位已失效');
        auth = {type:'resume',roomId:m.roomId,playerId:m.playerId,token:m.token};
        recovering = true; approvalSeat = null;
      }
      if (m.type === 'error') return entering || recovering ? close(m.message,true,m.code !== 'seat-online') : onError(new Error(m.message));
      if (m.type === 'presence') {
        clearTimeout(expiryTimer); awaitingPresence = false;
        missing = [...new Set(m.missing)]; deadline = m.deadline ?? null;
        if (missing.length) {
          generation++;
          suppressedEvent = state?.boardEvent?.id;
          for (const id of missing) dropPeer(id);
          for (const req of pending.values()) req.finish(new Error('房间已暂停'));
          if (Number.isFinite(deadline)) expiryTimer = setTimeout(() => close('席位恢复超时',true), Math.max(0,deadline-Date.now()));
        }
        if (rebuild) {
          rebuild = false;
          for (const id of roster.keys()) if (!missing.includes(id) && (seat === HOST || id === HOST)) addPeer(id);
          if (seat === HOST && state?.status === 'playing') wire({type:'lock'});
        }
        reconcile(); display(); return;
      }
      if (m.type === 'resumed' && recovering && auth) {
        seat = auth.playerId; roomId = auth.roomId;
        if (seat !== m.playerId || roomId !== m.roomId || !Array.isArray(m.peers) || (seat === HOST && m.state != null && !valid(m.state))) return close('席位已失效',true,true);
        remember(auth,claim.name);
        clearTimeout(handshake); clearTimeout(timer); timer = undefined; attempts = 0;
        recovering = false; awaitingPresence = true;
        capacity = m.capacity; rebuild = true;
        roster = new Map(m.peers.map(p => [p.playerId,p.name]));
        snapshot(m.state,true);
        if (!entering) onConnection('online');
        else timer = setTimeout(() => close('席位恢复超时',true),10000);
        return;
      }
      if (m.type === 'saved' && saving?.revision === m.revision && saving) return saving.saved();
      if (m.type === 'saveRejected' && saving && saving.revision === m.revision) {
        saving.reject(new Error(m.message || '状态保存失败'));
        if (valid(m.state)) { snapshot(m.state,true); publish(); }
        else lost();
        return;
      }
      if (!auth && m.type === 'joined') {
        if (!m.token || ![2,3,4].includes(m.capacity) || !Array.from({length:m.capacity},(_,i)=>`player${i+1}`).includes(m.playerId) ||
            (claim.type === 'create' ? m.playerId !== HOST : m.playerId === HOST || m.roomId !== claim.roomId)) return close('信令协议不匹配');
        seat = m.playerId; roomId = m.roomId;
        auth = {type:'resume',roomId,playerId:seat,token:m.token}; remember(auth,claim.name); clearTimeout(handshake);
        capacity = m.capacity;
        if (seat === HOST) reconcile();
        else addPeer(HOST);
        return;
      }
      if ((m.type === 'peerJoined' || m.type === 'peerBack') && m.playerId !== seat && (seat === HOST || m.playerId === HOST)) {
        roster.set(m.playerId,m.name); dropPeer(m.playerId); addPeer(m.playerId); reconcile();
        if (seat === HOST && state?.players[m.playerId]) send(peers.get(m.playerId),{type:'state',state},true);
      } else if (m.type === 'peerLeft') {
        roster.delete(m.playerId); dropPeer(m.playerId);
        if (seat === HOST) enqueue(() => {
          if (!state.players[m.playerId]) return;
          if (state.status !== 'waiting') return close('玩家已离开',true);
          const next = structuredClone(state); delete next.players[m.playerId]; owners(next); next.revision++;
          return checkpoint(next);
        }).catch(e => { if (!dead && !recovering) onError(e); });
      } else {
        // Only trust server-stamped `from` or the peer captured by channel().
        const p = peers.get(m.from);
        if (p && m.type === 'relay') receive(p,m.payload,true);
        if (p?.signal && m.type === 'signal') p.signals = p.signals.then(() => p.signal(m.payload)).catch(() => fallback(p));
      }
    }
    listen(globalThis.document,'visibilitychange',() => globalThis.document.hidden ? suspend() : wake());
    const win = globalThis.window;
    listen(win,'pagehide',suspend); listen(win,'pageshow',wake); listen(win,'online',wake);
    timer = setTimeout(() => close('加入房间超时'),10000);
    onConnection('connecting'); connect();
    return entry;
  }
  const mutate = (op,value,revision) => session ? session.request(op,value,revision) : Promise.reject(new Error('请先加入房间'));
  return {
    cancelApproval() { session?.cancelApproval(); },
    restore(roomId) {
      const a = candidate(roomId);
      if (!a) return Promise.resolve(null);
      return enter({type:'resume',roomId:a.roomId,playerId:a.playerId,token:a.token,name:a.name});
    },
    createRoom(name,capacity = 2) {
      if (![2,3,4].includes(capacity)) throw new Error('房间人数必须为 2–4');
      return enter({type:'create',capacity,name});
    },
    joinRoom(id,name) {
      const roomId = String(id).trim().toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(roomId)) throw new Error('房间号无效');
      const join = () => enter({type:'join',roomId,name});
      const a = candidate(roomId);
      return a ? enter({...a,type:'resume'}).then(result => result ?? join()) : join();
    },
    setColors: (colors,rev) => mutate('colors',colors,rev), setReady: (ready,rev) => mutate('ready',ready,rev),
    rollDice: rev => mutate('roll',undefined,rev), movePlane: (action,rev) => mutate('move',action,rev),
    resetAll: rev => mutate('reset',undefined,rev),
    surrender: rev => mutate('surrender',undefined,rev),
    get playerId() { return session?.seat; }, get currentUserId() { return session?.uid; }
  };
}

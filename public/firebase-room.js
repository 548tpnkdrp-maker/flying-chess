import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import { getDatabase, ref, set, onValue, runTransaction, onDisconnect, serverTimestamp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js';
import { CONFIGURED, firebaseConfig } from './firebase-config.js';
import { COLORS, newColorPlanes, roll, applyMove, ownerOf } from './game-rules.js';

export function createFirebaseRoom({ onState = () => {}, onConnection = () => {}, onError = () => {} } = {}) {
  if (!CONFIGURED) {
    onConnection('offline');
    const unavailable = async () => { throw new Error('Firebase 尚未配置'); };
    return { createRoom: unavailable, joinRoom: unavailable };
  }
  const app = initializeApp(firebaseConfig);
  const auth = getAuth(app), db = getDatabase(app);
  let uid, playerId, gameRef, stopState, stopPresence;

  async function claim(roomId, name, capacity) {
    await auth.authStateReady();
    uid = (auth.currentUser || (await signInAnonymously(auth)).user).uid;
    const target = ref(db, `games/${roomId}`);
    const newPlayer = { uid, name: String(name || '').trim() || '玩家', colors: [], ready: false };
    // get() alone does not pin RTDB's transaction cache. Keep a listener alive
    // from the initial snapshot until the transaction has finished retrying.
    let unpin;
    try {
      await new Promise((resolve, reject) => { unpin = onValue(target, resolve, reject); });
      const result = await runTransaction(target, (state) => {
        if (capacity !== undefined) {
          if (state) return;
          return { roomId, capacity, status: 'waiting', revision: 0, players: { player1: newPlayer }, planes: newColorPlanes() };
        }
        if (!state) return;
        if (Object.values(state.players).some((p) => p.uid === uid)) return; // Reconnect without rewriting the seat.
        if (state.status !== 'waiting') return;
        for (let i = 1; i <= state.capacity; i++) {
          const seat = `player${i}`;
          if (!state.players[seat]) { state.players[seat] = newPlayer; state.revision++; return state; }
        }
      }, { applyLocally: false });
      const state = result.snapshot.val();
      const seat = Object.keys(state?.players || {}).find((id) => state.players[id].uid === uid);
      if (!seat || (capacity !== undefined && !result.committed)) throw new Error('房间不存在、已满、已开局或房间号冲突');
      const presence = ref(db, `games/${roomId}/presence/${uid}`);
      const info = { playerId: seat, lastSeen: serverTimestamp() };
      await onDisconnect(presence).set({ ...info, connected: false });
      await set(presence, { ...info, connected: true });
      stopState?.(); stopPresence?.();
      playerId = seat; gameRef = target;
      stopState = onValue(target, (snapshot) => { if (snapshot.exists()) onState({ ...snapshot.val(), roomId }); }, onError);
      stopPresence = onValue(presence, (snapshot) => onConnection(snapshot.val()?.connected ? 'online' : 'offline'), onError);
      return { roomId, playerId, colors: state.players[seat].colors || [] };
    } finally { unpin?.(); }
  }
  function createRoom(name, capacity = 2) {
    if (![2, 3, 4].includes(capacity)) throw new Error('房间人数必须为 2–4');
    const id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => (n % 36).toString(36)).join('').toUpperCase();
    return claim(id, name, capacity);
  }
  function joinRoom(id, name) {
    const key = String(id).trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(key)) throw new Error('房间号无效');
    return claim(key, name);
  }
  async function mutate(revision, change) {
    if (!gameRef) throw new Error('请先加入房间');
    const result = await runTransaction(gameRef, (state) => {
      if (!state || state.revision !== revision || state.players?.[playerId]?.uid !== uid) return;
      change(state, state.players[playerId]); state.revision++; return state;
    }, { applyLocally: false });
    if (!result.committed) throw new Error('状态已变化，请重试');
  }
  function setColors(colors, revision) {
    return mutate(revision, (state, me) => {
      if (state.status !== 'waiting' || me.ready) throw new Error('当前不能更改颜色');
      if (!Array.isArray(colors) || new Set(colors).size !== colors.length || colors.some((c) => !COLORS.includes(c))) throw new Error('颜色无效');
      const others = Object.entries(state.players).filter(([id]) => id !== playerId).map(([, p]) => p.colors || []);
      const used = others.flat();
      if (colors.some((c) => used.includes(c))) throw new Error('颜色已被占用');
      const reserved = state.capacity - Object.keys(state.players).length + others.filter((c) => !c.length).length;
      if (COLORS.length - used.length - colors.length < reserved) throw new Error('需为其他席位保留颜色');
      me.colors = COLORS.filter((c) => colors.includes(c));
      state.colorOwners = Object.fromEntries(Object.entries(state.players).flatMap(([id, p]) => (p.colors || []).map((c) => [c, id])));
    });
  }
  function setReady(ready, revision) {
    return mutate(revision, (state, me) => {
      if (state.status !== 'waiting' || typeof ready !== 'boolean' || (ready && !me.colors?.length)) throw new Error('请先选择颜色，开局后不能更改准备状态');
      me.ready = ready;
      const players = Object.values(state.players);
      if (players.length === state.capacity && players.every((p) => p.ready && p.colors?.length)) {
        state.status = 'playing'; state.phase = 'awaitRoll'; state.turn = COLORS.find((c) => ownerOf(state, c));
        state.lastAction = '全员已准备，游戏开始';
      }
    });
  }
  function rollDice(revision) {
    const dice = 1 + Math.floor(crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296 * 6);
    return mutate(revision, (state) => roll(state, playerId, dice));
  }
  function movePlane(action, revision) { return mutate(revision, (state) => applyMove(state, playerId, action)); }
  return { createRoom, joinRoom, setColors, setReady, rollDice, movePlane, get currentUserId() { return uid; }, get playerId() { return playerId; } };
}

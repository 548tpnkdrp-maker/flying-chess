import './board.js';

const { colors, progressCell, moveResult } = globalThis.LudoBoard;
export const COLORS = colors;
// Defaults used by the existing room creator, not by the rules engine.
export const TEAMS = { player1: ['red', 'blue'], player2: ['yellow', 'green'] };
export const COLOR_OWNER = { red: 'player1', blue: 'player1', yellow: 'player2', green: 'player2' };
export const { FINISH } = globalThis.LudoBoard;
const { RING_END } = globalThis.LudoBoard;
export function newColorPlanes() { return Object.fromEntries(COLORS.map(c => [c, [-1, -1, -1, -1]])); }
export function ownerOf(state, color) {
  if (!COLORS.includes(color)) return null;
  const owners = Object.entries(state.players || {}).filter(([, p]) => Array.isArray(p?.colors) && p.colors.includes(color));
  return owners.length === 1 ? owners[0][0] : null;
}
function nextColor(state) {
  const selected = COLORS.filter(c => ownerOf(state, c) !== null);
  return selected[(selected.indexOf(state.turn) + 1) % selected.length];
}
function onRing(p) { return p >= 1 && p <= RING_END; }
function enemyCells(state, playerId) {
  const cells = new Map();
  for (const color of COLORS) {
    const owner = ownerOf(state, color);
    if (owner === null || owner === playerId) continue;
    state.planes[color].forEach((p, planeId) => {
      if (!onRing(p) && p !== RING_END + 3) return;
      const key = progressCell(color, p);
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push({ color, planeId });
    });
  }
  return cells;
}
function validDie(d) { return Number.isInteger(d) && d >= 1 && d <= 6; }
function plan(state, playerId, action) {
  const dice = state.pendingDie;
  if (!playerId || state.status !== 'playing' || state.phase !== 'awaitMove' || ownerOf(state, state.turn) !== playerId || !validDie(dice)) return null;
  const members = action?.members;
  if (!Array.isArray(members)) return null;
  const count = members.length;
  if (action.type === 'single' ? count !== 1 : action.type !== 'formation' || count < 2 || count > 8) return null;
  const seen = new Set();
  let start;
  for (const member of members) {
    if (!member) return null;
    const { color, planeId } = member;
    const key = `${color}:${planeId}`;
    if (ownerOf(state, color) !== playerId || !Number.isInteger(planeId) || planeId < 0 || planeId >= state.planes[color].length || seen.has(key)) return null;
    seen.add(key);
    const p = state.planes[color][planeId];
    if (p === FINISH) return null;
    if (count > 1) {
      const cell = progressCell(color, p);
      if (!onRing(p) || (start && cell !== start)) return null;
      start = cell;
    }
  }
  if (!members.some(m => m.color === state.turn)) return null;
  const enemies = enemyCells(state, playerId);
  const blocked = [...enemies].filter(([,group]) => group.length > count).map(([cell]) => cell);
  const allowJump = members.every(m => m.color === state.turn);
  const paths = members.map(() => []);
  const moves = members.map(({ color, planeId }, i) => moveResult(state.planes[color][planeId], dice, color, blocked, allowJump, paths[i]));
  const target = progressCell(members[0].color, moves[0].progress);
  if (count > 1 && moves.some((r,i) => !onRing(r.progress) || progressCell(members[i].color, r.progress) !== target)) return null;
  if (!allowJump && moves.every(m => !m.bounced) && ownerOf(state, globalThis.LudoBoard.ringColor(target)) === playerId) {
    if (moves.some(m => m.progress + 4 > RING_END)) return null;
    const jumpTarget = progressCell(members[0].color, moves[0].progress + 4);
    if (blocked.includes(jumpTarget)) {
      moves.forEach(m => { m.bounced = true; });
    } else {
      moves.forEach((m, i) => { m.progress += 4; paths[i].push(m.progress); });
    }
  }
  if (paths.every(path => path.length === 1)) return null;
  const { progress, flightStart, crossing } = moves[0];
  const cellAt = p => progressCell(members[0].color, p);
  const captureCells = new Set();
  const jump = jumpStep(paths[0]);
  if (jump > 0) {
    captureCells.add(cellAt(paths[0][jump - 1]));
    captureCells.add(cellAt(paths[0][jump]));
  }
  if (flightStart) { captureCells.add(flightStart); captureCells.add(crossing); }
  captureCells.add(cellAt(progress));
  const captured = [...captureCells].flatMap(cell => {
    const group = enemies.get(cell) || [];
    return group.length <= count ? group : [];
  });
  return { moves, paths, captured };
}
export function canMoveAction(state, playerId, action) { return plan(state, playerId, action) !== null; }

// Keep singles and at most one formation witness. Other selections are validated on demand.
function available(state, playerId) {
  const actions = [], groups = new Map();
  for (const color of COLORS.filter(c => ownerOf(state, c) === playerId)) {
    state.planes[color].forEach((p, planeId) => {
      const m = { color, planeId };
      if (color === state.turn) {
        const action = { type: 'single', members: [m] };
        if (canMoveAction(state, playerId, action)) actions.push(action);
      }
      if (onRing(p)) {
        const key = progressCell(color, p);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(m);
      }
    });
  }
  let count = Math.min(2, actions.length), witness;
  // Test each color-count pattern once. A partial bucket represents multiple numbered subsets.
  for (const group of groups.values()) {
    const buckets = [state.turn, ...COLORS.filter(c => c !== state.turn)].map(c => group.filter(m => m.color === c));
    function search(i, members, multiple) {
      if (i === buckets.length) {
        const action = { type: 'formation', members };
        if (canMoveAction(state, playerId, action)) {
          witness ??= action;
          count = multiple ? 2 : Math.min(2, count + 1);
        }
        return;
      }
      const bucket = buckets[i];
      for (let n = i === 0 ? 1 : 0; n <= Math.min(8 - members.length, bucket.length); n++) {
        search(i + 1, members.concat(bucket.slice(0,n)), multiple || (n > 0 && n < bucket.length));
        if (witness && count === 2) return;
      }
    }
    search(0, [], false);
    if (witness && count === 2) break;
  }
  if (witness) actions.push(witness);
  return { actions, unique: count === 1 };
}
export function roll(state, playerId, dice = Math.floor(Math.random() * 6) + 1) {
  if (!playerId || state.status !== 'playing' || state.phase !== 'awaitRoll' || ownerOf(state, state.turn) !== playerId || !validDie(dice)) throw new Error('当前不能掷骰子');
  state.pendingDie = dice; state.phase = 'awaitMove';
  const { actions, unique } = available(state, playerId);
  state.legalActions = actions;
  if (unique) {
    applyMove(state, playerId, actions[0]);
    state.boardEvent.auto = true;
    state.lastAction = `掷出 ${dice} 点，自动走棋：${state.lastAction}`;
    return state;
  }
  state.boardEvent = { id: (state.boardEvent?.id ?? 0) + 1, type: 'roll', dice, color: state.turn };
  const name = state.players[playerId].name || playerId;
  if (!state.legalActions.length) {
    state.lastAction = `${name} 掷出 ${dice} 点，无棋可走`; state.pendingDie = null; state.phase = 'awaitRoll';
    if (dice !== 6) state.turn = nextColor(state);
  } else state.lastAction = `${name} 掷出 ${dice} 点，请选择可走的飞机`;
  return state;
}
export function jumpStep(path) { return path.findIndex((p, i) => i > 0 && p - path[i - 1] === 4); }
export function applyMove(state, playerId, action) {
  const result = plan(state, playerId, action);
  if (!result) throw new Error('当前不能执行这个动作');
  const dice = state.pendingDie;
  state.boardEvent = { id: (state.boardEvent?.id ?? 0) + 1, type: 'move', dice, color: state.turn,
    movers: action.members.map(({color, planeId}, i) => ({ color, planeId, path: result.paths[i] })), captured: result.captured };
  action.members.forEach(({color, planeId}, i) => {
    state.planes[color][planeId] = result.moves[i].progress;
    const key = `${color}:${planeId}`;
    if (result.moves[i].flightStart) (state.flightWings ??= {})[key] = true;
    if (jumpStep(result.paths[i]) > 0) (state.jumpWings ??= {})[key] = true;
    else if (result.paths[i].length > 1) delete state.jumpWings?.[key];
  });
  for (const {color, planeId} of result.captured) {
    state.planes[color][planeId] = -1;
    delete state.jumpWings?.[`${color}:${planeId}`];
  }
  state.pendingDie = null; state.legalActions = [];
  const name = state.players[playerId].name || playerId;
  const owned = COLORS.filter(c => ownerOf(state,c) === playerId);
  if (owned.every(c => state.planes[c].every(p => p === FINISH))) {
    state.status = 'finished'; state.phase = null; state.winner = playerId; state.turn = null;
    state.lastAction = `${name} 控制的飞机全部到达终点，获得胜利`;
  } else {
    state.phase = 'awaitRoll';
    state.lastAction = `${name} 的${state.turn}色飞机移动${result.moves.some(r => r.bounced) ? '，遇到敌机后反弹' : ''}`;
    if (result.captured.length) state.lastAction += '，撞飞敌机，本色再掷一次';
    else if (dice !== 6) state.turn = nextColor(state);
  }
  return state;
}

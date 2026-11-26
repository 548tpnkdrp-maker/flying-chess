import { ownerOf, canMoveAction, newColorPlanes, roll, applyMove } from './game-rules.js';

const fresh = () => ({ status: 'playing', phase: 'awaitRoll', turn: 'red', planes: newColorPlanes(), players: { player1: {colors:['red','blue']}, player2: {colors:['yellow','green']} } });
function check(value, message) { if (!value) throw new Error(message); }
function rejects(fn, message) { try { fn(); } catch { return; } throw new Error(message); }
function single(color) { return { type: 'single', members: [{ color, planeId: 0 }] }; }

const game = fresh();
for (const color of ['red', 'yellow', 'blue', 'green']) {
  const player = ownerOf(game, color);
  check(game.turn === color, '四色顺序错误');
  rejects(() => roll(game, player === 'player1' ? 'player2' : 'player1', 6), '对手不能掷骰');
  roll(game, player, 6);
  check(game.legalActions.length === 4 && game.legalActions.every(a => a.members[0].color === color), '只能选择当前颜色');
  rejects(() => roll(game, player, 6), '未走棋不能再掷');
  const wrong = single(color === 'red' ? 'blue' : 'red');
  game.legalActions = [wrong];
  rejects(() => applyMove(game, player, wrong), '不能信任缓存的异色动作');
  applyMove(game, player, single(color));
  check(game.turn === color && game.phase === 'awaitRoll', '6 点必须本色再掷');
  const previousId = game.boardEvent.id;
  roll(game, player, 1);
  check(game.boardEvent.auto && game.boardEvent.dice === 1 && game.boardEvent.id === previousId + 1 && game.boardEvent.movers[0].path.length > 1, '唯一单机自动走并保留连续事件、骰值和轨迹');
  rejects(() => applyMove(game, player, single(color)), '自动走后不能重复移动');
}
check(game.turn === 'red', '绿色后回到红色');
const selected = fresh();
selected.players = { alice: {colors:['green']}, bob: {colors:['red']} };
check(ownerOf(selected,'red') === 'bob' && ownerOf(selected,'blue') === null, '按实际选择独占颜色');
roll(selected,'bob',1);
check(selected.turn === 'green', '轮换跳过未选颜色');
selected.planes.green = [55,56,56,56];
roll(selected,'alice',1);
check(selected.winner === 'alice', '仅需完成自己拥有的颜色');

const five = fresh();
five.planes.red = [8,-1,56,56];
roll(five,'player1',5);
check(five.phase === 'awaitMove' && five.legalActions.length === 2, '5 点可选择外机或机库飞机');
for (const action of five.legalActions) {
  const choice = structuredClone(five);
  applyMove(choice,'player1',action);
  const id = action.members[0].planeId;
  check(choice.planes.red[id] === (id === 0 ? 13 : 0) && choice.turn === 'yellow', '5 点无论走外机还是起飞都换色');
}
const win = fresh();
win.planes.blue.fill(56);
win.planes.red = [50,56,56,56];
roll(win,'player1',6);
check(win.winner === 'player1' && win.status === 'finished' && win.turn === null, '6 点获胜立即结束');
rejects(() => roll(win,'player1',6), '获胜不能连掷');
const six = fresh();
six.planes.red = [56,56,-1,56];
roll(six,'player1',6);
check(six.planes.red[2] === 0 && six.turn === 'red' && six.phase === 'awaitRoll', '唯一可起飞飞机自动走，本色再掷');
for (let i = 0; i < 4; i++) {
  roll(six,'player1',6);
  check(six.boardEvent.auto && six.boardEvent.movers[0].path.length > 1 && six.turn === 'red' && six.phase === 'awaitRoll', '连续 6 点自动移动外机后仍由本色再掷');
}
const idle = fresh();
idle.planes.red.fill(56);
roll(idle, 'player1', 6);
check(idle.turn === 'red' && idle.phase === 'awaitRoll', '无棋可走的 6 点仍归本色');
roll(idle, 'player1', 5);
check(idle.turn === 'yellow' && idle.phase === 'awaitRoll', '无棋可走的非 6 点换色');

function enemyProgress(color, redProgress) {
  const cell = LudoBoard.progressCell('red', redProgress);
  for (let p = 1; p <= LudoBoard.RING_END; p++) if (LudoBoard.progressCell(color, p) === cell) return p;
  throw new Error('无对应公共格');
}
const formation = members => ({type:'formation', members});
for (const [start, enemies, farBlocked, path, hits] of [
  [13, 1, false, [13,14,18,30], 1],
  [13, 2, false, [13,14,18,30], 2],
  [13, 3, false, [13,14,18], 0],
  [13, 1, true, [13,14,18], 0],
  [18, 1, false, [18,19], 0],
  [9, 1, false, [9,10,14], 0],
]) {
  const g = fresh();
  g.players = {a:{colors:['red']}, b:{colors:['yellow','blue']}};
  g.planes.red.fill(start,0,2);
  g.planes.blue.fill(53,0,enemies);
  if (farBlocked) g.planes.yellow.fill(enemyProgress('yellow',30),0,3);
  roll(g,'a',1);
  applyMove(g,'a',formation([0,1].map(planeId => ({color:'red', planeId}))));
  check(g.boardEvent.movers.every(m => String(m.path) === String(path)), '编队轨迹只含实际飞行段');
  check(g.planes.red.slice(0,2).every(p => p === path.at(-1)), '轨迹与落点一致');
  check(g.boardEvent.captured.length === hits && g.planes.blue.filter(p => p === 53).length === enemies - hits, '只在真正飞过时按编队数量撞回交点敌机');
}
const allies = fresh();
allies.planes.red[0] = 17;
allies.planes.blue.fill(53);
roll(allies,'player1',1);
check(allies.planes.red[0] === 30 && allies.planes.blue.every(p => p === 53), '己方交点飞机不阻挡也不返航');
const mixed = fresh();
mixed.planes.red.fill(8);
mixed.planes.blue.fill(enemyProgress('blue',8));
roll(mixed,'player1',2);
const eight = ['blue','red'].flatMap(color => [0,1,2,3].map(planeId => ({color,planeId})));
for (let n=2;n<=8;n++) check(canMoveAction(mixed,'player1',formation(eight.slice(-n))), '支持任意 2–8 架同格己方飞机');
for (const invalid of [eight.slice(0,4), [...eight,eight[0]], [eight[7],eight[7]], [eight[7],{color:'yellow',planeId:0}]]) {
  check(!canMoveAction(mixed,'player1',formation(invalid)), '拒绝无当前色、超员、重复或敌方成员');
}
check(mixed.legalActions.length <= 5, '不缓存全部组合');
applyMove(mixed,'player1',formation(eight));
check(mixed.planes.red.every(p=>p===14) && mixed.planes.blue.every(p=>p===enemyProgress('blue',14)), '八机混编落红格一起短跳，各色进度对应同一目标');
const lane = fresh();
lane.planes.red[0] = 24; lane.planes.blue[0] = enemyProgress('blue',24);
lane.planes.red[1] = 3; // 保留第二个单走选择，在 awaitMove 下验证编队限制。
roll(lane,'player1',1);
check(!canMoveAction(lane,'player1',formation([eight[0],eight[4]])), '非当前色进入航道也必须拒绝');
const only = fresh();
only.planes.red[0] = only.planes.red[1] = 8;
only.planes.green[0] = only.planes.green[1] = enemyProgress('green',9);
const subsets = structuredClone(only), cells = structuredClone(only);
subsets.planes.red[2] = 8;
roll(subsets,'player1',1);
check(subsets.phase === 'awaitMove' && subsets.legalActions.length === 1, '同色不同编号的子集不能按一个缓存编队自动走');
applyMove(subsets,'player1',formation(eight.slice(5,7)));
cells.planes.red[2] = cells.planes.red[3] = 14;
cells.planes.green[2] = cells.planes.green[3] = enemyProgress('green',15);
roll(cells,'player1',1);
check(cells.phase === 'awaitMove' && cells.legalActions.length === 1, '不同格各有一个合法编队时仍要手选');
applyMove(cells,'player1',formation(eight.slice(6)));
roll(only,'player1',1);
check(only.phase === 'awaitRoll' && only.boardEvent.auto && only.boardEvent.movers.length === 2 && only.boardEvent.captured.length === 2, '唯一合法编队自动移动并记录踩飞轨迹');
check(only.planes.green.every(p=>p===-1), '编队可踩飞等量敌机');
// 从 8 走到非跳格 11，分别检查经过格和落点。
for (const [type, enemies, cell, end, capture] of [
  ['single', ['yellow'], 10, 11, false],
  ['single', ['yellow'], 11, 11, true],
  ['single', ['yellow', 'green'], 11, 10, false],
  ['formation', ['yellow', 'green'], 10, 11, false],
  ['formation', ['yellow', 'green'], 11, 11, true],
  ['formation', ['yellow', 'yellow', 'green'], 11, 10, false],
]) {
  const g = fresh();
  g.planes.red[0] = g.planes.red[1] = 8;
  const occupants = enemies.map(color => {
    const id = g.planes[color].indexOf(-1), p = enemyProgress(color, cell);
    g.planes[color][id] = p;
    return { color, id, p };
  });
  roll(g, 'player1', 3);
  applyMove(g, 'player1', g.legalActions.find(a => a.type === type));
  check(g.planes.red[0] === end && g.planes.red[1] === (type === 'formation' ? end : 8), `${type} 对 ${enemies} 落点错误`);
  for (const { color, id, p } of occupants) check(g.planes[color][id] === (capture ? -1 : p), '只按最终停格和该格敌机总数踩飞');
}

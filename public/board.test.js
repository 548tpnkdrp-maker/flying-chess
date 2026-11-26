import assert from 'node:assert/strict';
import {test} from 'node:test';
import {newColorPlanes, roll, canMoveAction, applyMove} from './game-rules.js';
const board = globalThis.LudoBoard;
const point = (c,p) => board.cellCoordinate(board.progressCell(c,p));
// Pad, first two ring cells, flight endpoints, lane mouth, first lane cell, finish.
const examples = {
  red: [[275,869],[323,825],[299,774],[318,278],[630,278],[474,863],[474,769],[474,521]],
  yellow: [[79,275],[123,323],[174,299],[670,318],[670,630],[85,474],[179,474],[427,474]],
  blue: [[673,79],[625,123],[649,174],[630,670],[318,670],[474,85],[474,179],[474,427]],
  green: [[869,673],[825,625],[774,649],[278,630],[278,318],[863,474],[769,474],[521,474]],
};
for (const [color,coords] of Object.entries(examples)) test(`${color}: 起飞、飞线方向、终点入口及折返`, () => {
  [0,1,2,18,30,50,51,56].forEach((p,i) => assert.deepEqual(point(color,p),coords[i]));
  const go = (p,d) => board.move(p,d,color);
  for (const d of [1,2,3,4]) assert.equal(go(-1,d),-1);
  for (const d of [5,6]) assert.equal(go(-1,d),0);
  assert.equal(go(0,1),1); assert.equal(go(0,2),6); assert.equal(go(0,3),3);
  assert.equal(go(13,1),30); assert.equal(go(17,1),30);
  assert.equal(go(45,1),50); assert.equal(go(50,1),51);
  assert.equal(go(52,3),55); assert.equal(go(55,1),56);
  assert.equal(go(55,4),53); assert.equal(go(56,6),56);
});
for (const [color, opposite] of Object.entries({red:'blue', yellow:'green', blue:'red', green:'yellow'})) {
  test(`${color} 虚线中点与 ${opposite} 航道第 3 格重合，自动飞行仅撞该格敌机`, () => {
    const end = point(color,30);
    assert.deepEqual(point(opposite,53),point(color,18).map((v,i) => (v + end[i]) / 2));
    const planes = newColorPlanes();
    planes[color][0] = 17;
    planes[opposite] = [52,53,54,56];
    const room = {planes, turn:color, phase:'awaitRoll', status:'playing', players:{a:{colors:[color]},b:{colors:[opposite]}}};
    roll(room,'a',1);
    assert.equal(room.boardEvent.auto,true);
    assert.deepEqual(room.boardEvent.movers[0].path,[17,18,30]);
    assert.deepEqual(room.boardEvent.captured,[{color:opposite,planeId:1}]);
    assert.deepEqual(planes[opposite],[52,-1,54,56]);
  });
}
test('无棋可走保留原回合骰值，相同点数有独立事件', () => {
  const room = setup({}, 2);
  assert.equal(room.pendingDie, null);
  assert.deepEqual(room.boardEvent, { id:1, type:'roll', dice:2, color:'red' });
  roll(room, 'player2', 2);
  assert.deepEqual(room.boardEvent, { id:2, type:'roll', dice:2, color:'yellow' });
});
test('展示轨迹取自裁定：起飞、逐格、跳飞、终点折返', () => {
  for (const [p,d,path] of [[-1,5,[-1,0]], [-1,6,[-1,0]], [8,3,[8,9,10,11]], [13,1,[13,14,18,30]], [55,3,[55,56,55,54]]]) {
    const room = setup({red:[p,56,56,56]},d);
    assert.equal(room.boardEvent.auto,true);
    assert.deepEqual(room.boardEvent.movers,[{...red(0),path}]);
    assert.equal(room.boardEvent.id,1);
    assert.equal(path.at(-1),room.planes.red[0]);
  }
});
test('展示事件列出编队全部成员及实际返航的敌机', () => {
  const room = setup({red:[8,8],yellow:[at('yellow',11)]},3);
  applyMove(room,'player1',formation(red(0), red(1)));
  assert.deepEqual(room.boardEvent.movers,[0,1].map(id=>({...red(id),path:[8,9,10,11]})));
  assert.deepEqual(room.boardEvent.captured,[{color:'yellow',planeId:0}]);
});
test('黄2跳到飞线起点撞回红4，再飞至终点；不起算原地或空中格', () => {
  const planes = newColorPlanes();
  planes.yellow[1] = 13;
  // Yellow progress 13, 16, 21, 18 corresponds to red 26, 29, 34, 31.
  planes.red = [26,29,34,31];
  const room = {planes, turn:'yellow', phase:'awaitRoll', status:'playing', players:{a:{colors:['yellow']},b:{colors:['red']}}};
  roll(room,'a',1);
  assert.equal(room.boardEvent.auto,true);
  assert.equal(room.boardEvent.movers[0].planeId,1);
  assert.deepEqual(room.boardEvent.movers[0].path,[13,14,18,30]);
  assert.equal(planes.yellow[1],30);
  assert.deepEqual(planes.red,[26,29,34,-1]);
  assert.deepEqual(room.boardEvent.captured,[{color:'red',planeId:3}]);
});
for (const blocker of ['无', '交点', '终点']) test(`虚线三处同时有敌机，阻挡：${blocker}`, () => {
  const planes = newColorPlanes();
  planes.red[0] = 13;
  const jump = at('yellow',14), start = at('yellow',18), end = at('yellow',30);
  planes.yellow = [jump,start,end,blocker === '终点' ? end : -1];
  planes.blue.fill(53,0,blocker === '交点' ? 2 : 1);
  const room = {planes, turn:'red', phase:'awaitRoll', status:'playing', players:{a:{colors:['red']},b:{colors:['yellow','blue']}}};
  roll(room,'a',1);
  const flew = blocker === '无';
  assert.equal(Boolean(room.flightWings?.['red:0']),flew);
  assert.equal(room.jumpWings['red:0'],true); // +4 did complete, even when flight did not.
  assert.equal(planes.red[0],flew ? 30 : 18);
  assert.deepEqual(planes.yellow,[-1,-1,flew ? -1 : end,blocker === '终点' ? end : -1]);
  assert.deepEqual(planes.blue,[flew ? -1 : 53,blocker === '交点' ? 53 : -1,-1,-1]);
  assert.equal(room.boardEvent.captured.length,flew ? 4 : 2);
  assert.equal(room.turn,'red');
  assert.equal(room.phase,'awaitRoll');
  roll(room,'a',1);
  assert.equal(room.turn,'yellow');
});
for (const mode of ['单机','同色编队','混色编队']) test(`${mode}短跳分别撞起跳格和落点，不撞经过格`, () => {
  const count = mode === '单机' ? 1 : 2;
  const yellow = [10,14,9,11].map(p => at('yellow',p));
  const room = setup({red:mode === '同色编队' ? [8,8] : [8], yellow,
    green:count === 2 ? [at('green',10),at('green',14)] : [],
    blue:mode === '混色编队' ? [at('blue',8)] : []},2);
  if (count === 2) applyMove(room,'player1',mode === '混色编队' ? redBlue : formation(red(0),red(1)));
  assert.equal(room.planes.red[0],14);
  assert.deepEqual(room.planes.yellow,[-1,-1,yellow[2],yellow[3]]);
  assert.deepEqual(room.planes.green,[-1,-1,-1,-1]);
  assert.equal(room.boardEvent.captured.length,2 * count);
});
test('跳格或飞线落点敌多，停在该段起跳格，不踩障碍或中间格', () => {
  for (const [blocked,path] of [[18,[13,14]],[30,[13,14,18]]]) {
    const y = at('yellow',blocked), crossed = at('green',blocked-1);
    const room = setup({red:[13],yellow:[y,y],green:[crossed]},1);
    assert.equal(room.boardEvent.auto,true);
    assert.deepEqual(room.boardEvent.movers[0].path,path);
    assert.equal(room.planes.red[0],path.at(-1));
    assert.deepEqual(room.boardEvent.captured,[]);
  }
});
test('前后都有强阻挡：回弹重访不踩飞，不能越过后方阻挡', () => {
  const y = p => at('yellow',p), g = p => at('green',p);
  const room = setup({red:[8],yellow:[y(11),y(11),y(7),y(7)],green:[g(9)]},6);
  const action = {type:'single',members:[red(0)]};
  assert.ok(canMoveAction(room,'player1',action));
  applyMove(room,'player1',action);
  assert.equal(room.planes.red[0],8);
  assert.deepEqual(room.boardEvent.movers[0].path,[8,9,10,9,8]);
  assert.deepEqual(room.boardEvent.captured,[]);
  assert.equal(room.planes.green[0],g(9));
  assert.deepEqual(room.planes.yellow,[y(11),y(11),y(7),y(7)]);
});
test('公共格共用唯一 ring ID 和坐标', () => {
  const ids = new Set();
  for (const c of board.colors) for (let p=1;p<=50;p++) {
    const id = board.progressCell(c,p); assert.match(id,/^ring:\d+$/); ids.add(id);
  }
  assert.equal(ids.size,52);
  assert.equal(new Set([...ids].map(id=>board.cellCoordinate(id).join(','))).size,52);
});
function setup(overrides, dice) {
  const planes = newColorPlanes();
  for (const [c,ps] of Object.entries(overrides)) Object.assign(planes[c],ps);
  const room = {planes, turn:'red', phase:'awaitRoll', status:'playing', players:{player1:{colors:['red','blue']},player2:{colors:['yellow','green']}}};
  return roll(room,'player1',dice);
}
function at(color, redProgress) {
  const key = board.progressCell('red',redProgress);
  for (let p=1;p<=board.RING_END;p++) if (board.progressCell(color,p) === key) return p;
  throw Error('测试格不在该颜色的公共路线');
}
const red = planeId => ({color:'red',planeId});
const formation = (...members) => ({type:'formation',members});
test('同格各组合按需验证；允许己方混编，拒绝重复或不同格成员', () => {
  const room = setup({red:[8,8,8], blue:[at('blue',8),at('blue',9)]},1);
  assert.equal(room.legalActions.filter(a=>a.type==='single').length,3);
  assert.equal(room.legalActions.filter(a=>a.type==='formation').length,1);
  for (const ids of [[0,1],[0,2],[1,2],[0,1,2]]) assert.ok(canMoveAction(room,'player1',formation(...ids.map(red))));
  assert.ok(canMoveAction(room,'player1',formation(red(0),{color:'blue',planeId:0})));
  const before = structuredClone(room);
  for (const action of [formation(red(0),red(0)), formation(red(0),{color:'blue',planeId:1})]) {
    assert.throws(()=>applyMove(room,'player1',action)); assert.deepEqual(room,before);
  }
});
const redBlue = formation({color:'blue',planeId:0}, red(0));
for (const [label,start,dice,path,ownYellow] of [
  ['落红格，跳到虚线起点即停',13,1,[13,14,18]],
  ['落红色虚线起点也只短跳',17,1,[17,18,22]],
  ['红回合落蓝格',11,1,[11,12,16]],
  ['经过红蓝格，落敌方绿格不跳',9,4,[9,10,11,12,13]],
  ['落己方未参编的黄格',14,1,[14,15,19],true],
]) test(`红蓝混编：${label}`, () => {
  const room = setup({red:[start],blue:[at('blue',start)]},dice);
  if (ownYellow) { room.players.player1.colors.push('yellow'); room.players.player2.colors = ['green']; }
  applyMove(room,'player1',redBlue);
  for (const {color,path:actual} of room.boardEvent.movers) {
    assert.deepEqual(actual,path.map(p=>at(color,p)));
    assert.equal(room.planes[color][0],actual.at(-1));
  }
});
test('虚线编队逐机永久授翼，拆队、短跳、被踩和再起飞均保留', () => {
  let room = setup({red:[17,17,17]},1);
  applyMove(room,'player1',formation(red(0),red(1)));
  room = JSON.parse(JSON.stringify(room));
  const earned = {'red:0':true,'red:1':true};
  assert.deepEqual(room.flightWings,earned);
  function move(color, dice) {
    room.turn = color;
    const player = color === 'red' ? 'player1' : 'player2';
    roll(room,player,dice);
    if (room.phase === 'awaitMove') applyMove(room,player,{type:'single',members:[{color,planeId:0}]});
    assert.deepEqual(room.flightWings,earned);
  }
  move('red',4); assert.equal(room.jumpWings['red:0'],true);
  move('red',2); assert.equal(room.jumpWings['red:0'],undefined);
  room.planes.yellow[0] = at('yellow',room.planes.red[0])-1;
  move('yellow',1); assert.equal(room.planes.red[0],-1);
  move('red',5); assert.equal(room.planes.red[0],0);
});
test('编队短跳标记随局面恢复；只更新实际移动或被踩的飞机', () => {
  let room = setup({red:[5,5],yellow:[at('yellow',10)]},1);
  room.jumpWings = {'yellow:0':true};
  applyMove(room,'player1',formation(red(0),red(1)));
  room = JSON.parse(JSON.stringify(room));
  assert.deepEqual(room.jumpWings,{'red:0':true,'red:1':true});
  const moveFirst = dice => {
    room.turn = 'red';
    roll(room,'player1',dice);
    assert.deepEqual(room.jumpWings,{'red:0':true,'red:1':true});
    applyMove(room,'player1',{type:'single',members:[red(0)]});
  };
  moveFirst(4); // 再次短跳
  moveFirst(1); // 普通移动，只有本机收翅
  assert.deepEqual(room.jumpWings,{'red:1':true});
});
test('混编按整队数量处理跳点敌机，不撞空中跨过的格', () => {
  for (const count of [2,3]) {
    const target = at('yellow',16), skipped = at('green',14);
    const room = setup({red:[11],blue:[at('blue',11)],yellow:Array(count).fill(target),green:[skipped,at('green',12)]},1);
    applyMove(room,'player1',redBlue);
    for (const {color,path} of room.boardEvent.movers) assert.deepEqual(path,(count===2?[11,12,16]:[11,12]).map(p=>at(color,p)));
    assert.deepEqual(room.planes.yellow.slice(0,count),Array(count).fill(count===2?-1:target));
    assert.deepEqual(room.planes.green.slice(0,2),[skipped,-1]);
  }
});
test('混编步行遇阻停在己方格不补跳；短跳将进蓝航道须拆队', () => {
  const blocked = setup({red:[9],blue:[at('blue',9)],yellow:Array(3).fill(at('yellow',11))},2);
  applyMove(blocked,'player1',redBlue);
  assert.equal(blocked.planes.red[0],10);
  const lane = setup({red:[21,3],blue:[at('blue',21)]},1);
  assert.equal(canMoveAction(lane,'player1',redBlue),false);
});
test('机库、起飞坪、私道、终点以及即将进入私道均不能编队', () => {
  for (const p of [-1,0,50,51,56]) assert.ok(!setup({red:[p,p]},6).legalActions.some(a=>a.type==='formation'));
});
for (const type of ['single','formation']) {
  const action = type==='single' ? {type,members:[red(0)]} : formation(red(0),red(1));
  test(`${type}: 只撞回落点敌机，不误伤己方异色`, () => {
    const passed = at('yellow',10), ally = at('blue',10);
    const room = setup({red:[8,8], yellow:[passed,at('yellow',11)], blue:[ally,ally]},3);
    applyMove(room,'player1',action);
    assert.deepEqual(room.planes.red.slice(0,2),[11,type==='single'?8:11]);
    assert.deepEqual(room.planes.yellow.slice(0,2),[passed,-1]);
    assert.deepEqual(room.planes.blue.slice(0,2),[ally,ally]);
    assert.deepEqual(room.legalActions,[]);
  });
  test(`${type}: 敌机按实际数量合计，数量更多才阻挡反弹`, () => {
    for (const count of [2,3]) {
      const y = at('yellow',11), g = at('green',11);
      const room = setup({red:[8,8],yellow:Array(count-1).fill(y),green:[g]},3);
      applyMove(room,'player1',action);
      const blocked = count > action.members.length, end = blocked ? 10 : 11;
      assert.deepEqual(room.planes.red.slice(0,2),[end,type==='single'?8:end]);
      assert.equal(room.planes.green[0],blocked?g:-1);
      assert.deepEqual(room.planes.yellow.slice(0,count-1),Array(count-1).fill(blocked?y:-1));
    }
  });
}
test('无关阻挡不改变行进路线，经过同色格不提前跳跃', () => {
  for (let p=0;p<=50;p++) for (let d=1;d<=6;d++) {
    const offRoute = board.progressCell('red',p || 50);
    assert.equal(board.move(p,d,'red',[offRoute]),board.move(p,d,'red'));
  }
  assert.equal(board.move(1,2,'red'),3);
});

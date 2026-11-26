import test from 'node:test';
import assert from 'node:assert/strict';
import { createRtcRoom } from '../public/rtc-room.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
test('按 /signal 协议入座；跨通道重试只提交一次，掉线清房', async t => {
  const sockets = [], log = [], pcs = [], channels = [];
  const post = (ws,msg) => queueMicrotask(() => ws.onmessage({data:JSON.stringify(msg)}));
  class Socket {
    constructor(url) { assert.equal(String(url),'wss://example.test/signal'); sockets.push(this); queueMicrotask(() => this.onopen()); }
    send(raw) {
      const m = JSON.parse(raw); log.push(m);
      if (m.type === 'create' || m.type === 'join') {
        this.id = `player${sockets.indexOf(this)+1}`;
        post(this,{type:'joined',roomId:'ABC123',playerId:this.id,capacity:2,token:'seat-'+this.id});
        if (m.type === 'join') post(sockets[0],{type:'peerJoined',playerId:this.id,name:m.name});
      } else if (m.type === 'checkpoint') {
        post(this,{type:'saved',revision:m.state.revision});
      } else if (m.type === 'relay' || m.type === 'signal') {
        post(sockets.find(s => s.id === m.to),{type:m.type,from:this.id,payload:m.payload});
      }
    }
    close() {}
  }
  class Peer {
    constructor(config) { assert.match(config.iceServers[0].urls,/^stun:/); pcs.push(this); }
    createDataChannel() {
      for (let i=0;i<2;i++) channels.push({readyState:'connecting', send(raw) {
        if (i===0 && JSON.parse(raw).type==='result') return; // Drop the ACK, not the mutation.
        queueMicrotask(() => channels[1-i].onmessage({data:raw}));
      }});
      return channels[0];
    }
    async createOffer() { return {type:'offer'}; }
    async createAnswer() { return {type:'answer'}; }
    async setLocalDescription(d) { this.localDescription=d; }
    async setRemoteDescription(d) { this.remoteDescription=d; if(d.type==='offer') this.ondatachannel({channel:channels[1]}); }
    close() {}
  }
  let random = 0xffffffff;
  t.mock.method(crypto,'getRandomValues',a => a.fill(random));
  for (const [key,value] of Object.entries({location:{href:'https://example.test/'},WebSocket:Socket,RTCPeerConnection:Peer})) {
    const original=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key]);
  }
  let hostState, guestState, offline;
  const host=createRtcRoom({onState:s=>{hostState=s;}}), guest=createRtcRoom({onState:s=>{guestState=s;},onConnection:s=>{offline=s;}});
  assert.throws(()=>host.createRoom('a',5)); assert.throws(()=>guest.joinRoom('x','b'));
  assert.deepEqual(await host.createRoom('房主'),{roomId:'ABC123',playerId:'player1',colors:[]});
  await guest.joinRoom(' abc123 ','访客'); await tick();
  assert.equal(guestState.players.player2.uid,guest.currentUserId); assert.equal(guestState.players.player2.name,'访客');
  assert.equal(pcs.length,2); assert.equal(log.filter(m=>m.type==='signal').length,2);
  await assert.rejects(host.setColors(['red','yellow','green','blue'],1),/保留/);
  await assert.rejects(guest.setReady(true,1),/选择颜色/);
  await host.setColors(['red'],1);
  // A relay cannot choose a different actor by putting a seat in its payload.
  post(sockets[0],{type:'relay',from:'player2',payload:{type:'request',id:90,playerId:'player1',op:'colors',value:['red'],revision:2}});
  await tick(); assert.equal(hostState.revision,2);
  await assert.rejects(guest.setColors(['blue'],1),/状态已变化/);
  channels.forEach(dc=>{dc.readyState='open';});
  const before=log.length;
  const change=guest.setColors(['blue'],2); await tick();
  assert.equal(hostState.revision,3); assert.deepEqual(log.slice(before).map(m=>m.type),['checkpoint'],'直连时仅发送检查点');
  await change; assert.equal(hostState.revision,3); assert.equal(guestState.revision,3);
  assert.equal(log.slice(before).filter(m=>m.type==='relay' && m.payload.type==='request').length,1);
  channels.forEach(dc=>{dc.readyState='closed'; dc.onclose();});
  await host.setReady(true,3); await guest.setReady(true,4);
  assert.equal(hostState.status,'playing'); assert.equal(log.filter(m=>m.type==='lock').length,1);
  await assert.rejects(guest.rollDice(5)); await host.rollDice(5);
  await assert.rejects(host.movePlane({type:'single',members:[]},6));
  await host.movePlane(hostState.legalActions[0],6); await tick(); assert.deepEqual(guestState,hostState);
  random = 0;
  const start = log.length;
  await host.rollDice(7); await tick();
  assert.equal(log.slice(start).filter(m=>m.type==='checkpoint').length,1);
  assert.equal(hostState.revision,8); assert.equal(hostState.boardEvent.auto,true);
  assert.equal(hostState.phase,'awaitRoll'); assert.deepEqual(guestState,hostState);
  await assert.rejects(guest.resetAll(8),/只有房主/);
  await assert.rejects(host.resetAll(7),/状态已变化/);
  await host.resetAll(8); await tick();
  assert.deepEqual(guestState,hostState); assert.equal(hostState.revision,9);
  assert.deepEqual(hostState.players,{
    player1:{uid:'player1',name:'房主',colors:[],ready:false},player2:{uid:'player2',name:'访客',colors:[],ready:false}
  });
  assert.equal(hostState.roomId,'ABC123'); assert.equal(hostState.capacity,2); assert.equal(hostState.status,'waiting');
  for (const planes of Object.values(hostState.planes)) assert.deepEqual(planes,[-1,-1,-1,-1]);
  for (const key of ['boardEvent','lastAction','pendingDie','turn','phase','legalActions']) assert.ok(!(key in hostState));
  await host.setColors(['green'],9); await guest.setColors(['yellow'],10);
  await host.setReady(true,11); await guest.setReady(true,12); await guest.surrender(13);
  await host.resetAll(14); await tick(); assert.deepEqual(guestState,hostState);
  for (const key of ['winner','winners','loser']) assert.ok(!(key in hostState));
  post(sockets[1],{type:'closed',message:'房主已离开'}); await tick();
  assert.equal(offline,'offline'); assert.equal(guest.playerId,undefined); assert.equal(guestState.status,'aborted');
  await assert.rejects(guest.rollDice(7),/先加入/);
});

// Drive the server acknowledgements explicitly: a sent checkpoint is not yet a committed turn.
function harness(t) {
  const sockets = [], log = [], states = [], storage = new Map(), shared = new Map();
  const area = map => ({getItem:k=>map.get(k), setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)});
  const doc = new EventTarget(), win = new EventTarget();
  class Socket {
    constructor() { sockets.push(this); queueMicrotask(() => this.onopen()); }
    send(raw) { log.push(JSON.parse(raw)); }
    close() { this.closed = true; }
    post(msg) { this.onmessage({data:JSON.stringify(msg)}); }
  }
  for (const [key,value] of Object.entries({location:{href:'https://test.invalid'},WebSocket:Socket,window:win,document:doc,
    sessionStorage:area(storage),localStorage:area(shared)})) {
    const original = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key]);
  }
  const room = createRtcRoom({onState:s=>states.push(s)});
  const joined = {type:'joined',playerId:'player1',roomId:'ABC123',capacity:2,token:'private'};
  return {room,sockets,log,states,joined,doc,win,storage,shared};
}

test('检查点确认前不可见；提交串行，拒绝时采用权威版本',async t => {
  const {room,sockets,log,states,joined} = harness(t);
  const entry = room.createRoom('房主'); await tick(); const [ws] = sockets;
  ws.post(joined); await tick(); assert.equal(log.at(-1).state.revision,0); assert.equal(states.length,0);
  ws.post({type:'saved',revision:0}); await entry;
  const first = room.setColors(['red'],0), stale = room.setColors(['blue'],0);
  const rejected = assert.rejects(stale,/状态已变化/); await tick();
  assert.equal(states.at(-1).revision,0); assert.equal(log.filter(m=>m.type==='checkpoint').length,2);
  ws.post({type:'saved',revision:42}); assert.equal(states.at(-1).revision,0);
  ws.post({type:'saved',revision:1}); await first; await rejected;
  const action = room.setReady(true,1); await tick(); const state = {...log.at(-1).state,revision:4};
  ws.post({type:'saveRejected',revision:2,message:'版本冲突',state});
  await assert.rejects(action,/版本冲突/); assert.equal(states.at(-1).revision,4);
});

test('切屏、断网、刷新按席位恢复；不重发未确认操作，不重放棋盘事件', async t => {
  const {room,sockets,log,states,joined,win,doc,storage} = harness(t);
  t.mock.timers.enable({apis:['setTimeout']});
  assert.equal(await room.restore(),null);
  const entry = room.createRoom('房主'); await tick(); const [old] = sockets; old.post(joined); await tick();
  old.post({type:'saved',revision:0}); const result = await entry;
  const action = room.setColors(['red'],0); await tick(); const confirmed = log.at(-1).state;
  doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange')); win.dispatchEvent(new Event('pagehide'));
  await assert.rejects(action,/连接中断/); assert.equal(log.at(-1).type,'suspend'); assert.ok(old.closed);
  assert.equal(states.at(-1).reconnecting,true); await assert.rejects(room.rollDice(0),/暂停/);
  old.post({type:'saved',revision:1}); assert.equal(states.at(-1).revision,0);
  doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')); win.dispatchEvent(new Event('online'));
  t.mock.timers.tick(250); await tick(); assert.equal(sockets.length,2);
  const auth = {type:'resume',playerId:'player1',roomId:'ABC123',token:'private'}; assert.deepEqual(log.at(-1),auth);
  const resumed = {...joined,type:'resumed',peers:[{playerId:'player2',name:'访客'}],state:{...confirmed,status:'playing',phase:'awaitRoll',boardEvent:{id:1}}};
  const back = sockets[1]; back.post(resumed);
  const deadline = Date.now()+50000; back.post({type:'presence',missing:['player2'],deadline});
  assert.deepEqual(states.at(-1).missing,['player2']); assert.equal(states.at(-1).deadline,deadline);
  assert.equal(states.at(-1).status,'playing'); assert.equal(states.at(-1).phase,'awaitRoll');
  await assert.rejects(room.rollDice(1),/暂停/);
  back.post({type:'presence',missing:[],deadline:null}); assert.equal(states.at(-1).boardEvent,undefined);
  back.onerror(); back.onclose(); t.mock.timers.tick(250); await tick(); assert.equal(sockets.length,3);
  assert.deepEqual(log.at(-1),auth); assert.equal(log.filter(m=>m.type==='checkpoint').length,2);
  const fresh = createRtcRoom({onState:s=>states.push(s)}); const restoring = fresh.restore(); await tick();
  assert.deepEqual(log.at(-1),auth); const current = sockets.at(-1); current.post(resumed); current.post({type:'presence',missing:[],deadline:null});
  assert.deepEqual(await restoring,{...result,colors:['red']}); assert.equal(states.at(-1).reconnecting,false);
  current.post({type:'presence',missing:['player2'],deadline:Date.now()}); t.mock.timers.tick(1);
  assert.equal(states.at(-1).status,'aborted'); assert.equal(storage.size,0);
});

test('初始化未保存时用恢复名单补建席位；凭证失效返回 null',async t => {
  const {room,sockets,log,states,joined,storage} = harness(t);
  const pending = room.createRoom('原房主'); await tick(); sockets[0].post(joined); await tick();
  const fresh = createRtcRoom({onState:s=>states.push(s)}); const result = fresh.restore(); await tick();
  const ws = sockets[1]; ws.post({...joined,type:'resumed',state:null,peers:[{playerId:'player2',name:'访客'}]});
  ws.post({type:'presence',missing:['player2'],deadline:null}); await tick();
  assert.equal(log.filter(m=>m.type==='checkpoint').length,1);
  ws.post({type:'presence',missing:[],deadline:null}); ws.post({type:'peerBack',playerId:'player2',name:'访客'}); await tick();
  const initial = log.at(-1).state; assert.equal(initial.revision,0); assert.equal(initial.players.player1.name,'原房主');
  assert.equal(initial.players.player2.name,'访客'); ws.post({type:'saved',revision:0}); await result;
  const invalid = createRtcRoom().restore(); await tick(); sockets[2].post({type:'error',message:'不能恢复此席位'});
  assert.equal(await invalid,null); assert.equal(storage.size,0);
  sockets[0].post({type:'saved',revision:0}); await pending;
});

test('客人关闭标签：新标签按邀请或手工房号恢复，失效才回退普通 join', async t => {
  const {room,sockets,log,joined,storage,shared} = harness(t);
  const roomId = joined.roomId, playerId = 'player2';
  const state = {roomId,revision:1,players:{player2:{colors:['blue']}}};
  const auth = {type:'resume',roomId,playerId,token:joined.token};
  const entry = room.joinRoom(roomId,'B'); await tick();
  sockets[0].post({...joined,playerId});
  sockets[0].post({type:'relay',from:'player1',payload:{type:'state',state}}); await entry;
  assert.equal(shared.size,1);
  for (const manual of [false,true]) {
    storage.clear(); // New tab: no prior tab session; same origin storage.
    const tab = createRtcRoom();
    assert.equal(await tab.restore(),null);
    assert.equal(await tab.restore('DEF456'),null);
    const back = manual ? tab.joinRoom(' abc123 ','不同昵称') : tab.restore(roomId);
    await tick(); assert.deepEqual(log.at(-1),auth);
    sockets.at(-1).post({type:'resumed',roomId,playerId,peers:[],capacity:2,state});
    assert.deepEqual(await back,{roomId,playerId,colors:['blue']}); assert.equal(storage.size,1);
  }
  storage.clear();
  const busy = createRtcRoom().restore(roomId); await tick();
  sockets.at(-1).post({type:'error',code:'seat-online',message:'不能恢复此席位'});
  assert.equal(await busy,null); assert.equal(shared.size,1);
  const retry = createRtcRoom().joinRoom(roomId,'B'); await tick(); assert.deepEqual(log.at(-1),auth);
  sockets.at(-1).post({type:'error',message:'不能恢复此席位'}); await tick();
  assert.equal(shared.size,0); assert.deepEqual(log.at(-1),{type:'join',roomId,name:'B'});
  sockets.at(-1).post({...joined,playerId,token:'replacement'});
  sockets.at(-1).post({type:'relay',from:'player1',payload:{type:'state',state}}); await retry;
});

test('无凭证审批等待超过普通握手时间，通过后保存新凭证', async t => {
  const {room,sockets,storage,shared} = harness(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const roomId = 'ABC123', playerId = 'player2';
  const entry = room.joinRoom(roomId,'访客'); await tick();
  const [ws] = sockets;
  ws.post({type:'resumePending',playerId,deadline:301000});
  t.mock.timers.tick(12000); assert.ok(!ws.closed); assert.equal(storage.size,0);
  ws.post({type:'resumed',roomId,playerId,capacity:2,token:'replacement',peers:[],
    state:{roomId,revision:7,status:'playing',players:{player2:{colors:['blue']}}}});
  ws.post({type:'presence',missing:[],deadline:null});
  assert.deepEqual(await entry,{roomId,playerId,colors:['blue']});
  for (const area of [storage,shared]) assert.equal(JSON.parse([...area.values()][0]).token,'replacement');
});

test('邀请不使用房主或其他房间的标签凭证；旧客人会话恢复后迁移', async t => {
  const {room,joined,storage,shared,log,sockets} = harness(t);
  const key = 'rtc-room.seat.v1', {roomId} = joined;
  storage.set(key,JSON.stringify(joined));
  assert.equal(await room.restore(roomId),null); assert.equal(shared.size,0);
  storage.set(key,JSON.stringify({...joined,playerId:'player3'}));
  assert.equal(await room.restore('DEF456'),null); assert.equal(sockets.length,0);
  const refresh = room.restore(); await tick(); assert.equal(log.at(-1).playerId,'player3');
  sockets[0].post({...joined,type:'resumed',playerId:'player3',peers:[],state:{roomId,revision:1,players:{player3:{colors:[]}}}});
  await refresh; assert.equal(shared.size,1);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once, on } = require('node:events');
const WebSocket = require('ws');
const { server, rooms } = require('../server');

async function fixture(t) {
  const clients = [];
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const closing = clients.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => {
      const closed = once(ws, 'close'); ws.terminate(); return closed;
    });
    await Promise.all(closing);
    await new Promise(resolve => server.close(resolve));
    for (const room of rooms.values()) for (const seat of Object.values(room.players)) clearTimeout(seat.timer);
    rooms.clear();
  });
  return async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/signal`);
    clients.push(ws);
    const inbox = on(ws, 'message');
    await once(ws, 'open');
    return { ws, send: msg => ws.send(JSON.stringify(msg)), async next(type) {
      const msg = JSON.parse((await inbox.next()).value[0]); assert.equal(msg.type, type); return msg;
    } };
  };
}

test('四人房间：凭证隔离、未保存时恢复全席位、旧连接失效和检查点', { timeout: 5000 }, async t => {
  const connect = await fixture(t);
  const [h,b,c,d,x] = await Promise.all(Array.from({length:5}, connect));
  h.send({type:'create',name:'A',capacity:4});
  const host = await h.next('joined'), { roomId } = host;
  const seats = [host];
  for (const [peer,name] of [[b,'B'],[c,'C'],[d,'D']]) {
    peer.send({type:'join',roomId,name});
    const joined = await peer.next('joined'); seats.push(joined);
    assert.deepEqual(await h.next('peerJoined'), {type:'peerJoined',playerId:joined.playerId,name});
  }
  assert.equal(new Set(seats.map(s => s.token)).size, 4);
  const resume = { ...host, type:'resume' };
  x.send(resume); assert.equal((await x.next('error')).code,'seat-online');
  const stale = rooms.get(roomId).players.player1.socket;
  h.send({type:'suspend'});
  assert.deepEqual((await b.next('presence')).missing,['player1']);
  x.send({...resume,token:seats[1].token}); await x.next('error');
  x.send(resume);
  assert.deepEqual(await x.next('resumed'), {type:'resumed', roomId, playerId:'player1', capacity:4, state:null,
    peers:['B','C','D'].map((name,i)=>({playerId:`player${i+2}`,name}))});
  assert.deepEqual(await x.next('presence'), {type:'presence',missing:[],deadline:null});
  await b.next('presence'); assert.deepEqual(await b.next('peerBack'),{type:'peerBack',playerId:'player1',name:'A'});
  stale.emit('close'); stale.emit('message',Buffer.from('{"type":"checkpoint","state":{"revision":10}}'));
  const state = { revision:0, value:'initial' };
  x.send({type:'checkpoint',state}); assert.deepEqual(await x.next('saved'),{type:'saved',revision:0});
  for (const [peer, revision] of [[b,1],[x,0],[x,-1]]) {
    peer.send({type:'checkpoint',state:{revision}});
    const rejection = await peer.next('saveRejected'); assert.equal(rejection.revision,revision); assert.deepEqual(rejection.state,state);
  }
  d.ws.close(); assert.deepEqual((await x.next('presence')).missing,['player4']);
  x.send({type:'checkpoint',state:{revision:1}}); assert.deepEqual((await x.next('saveRejected')).state,state);
  const back = await connect(); back.send({...seats[3],type:'resume'});
  assert.deepEqual((await back.next('resumed')).state,state); await back.next('presence');
  await x.next('presence'); await x.next('peerBack');
  x.send({type:'checkpoint',state:{revision:2}}); assert.equal((await x.next('saved')).revision,2);
  for (const type of ['signal','relay']) {
    x.send({type,to:'player4',payload:{sdp:'example'}});
    assert.deepEqual(await back.next(type),{type,from:'player1',payload:{sdp:'example'}});
  }
});

test('双人房间：等待房主时不分配新席位，恢复后仍可正常加入', { timeout: 5000 }, async t => {
  const connect = await fixture(t);
  const [h,b,x] = await Promise.all(Array.from({length:3},connect));
  h.send({type:'create',capacity:2,name:'A'}); const seat = await h.next('joined');
  h.send({type:'suspend'}); await once(h.ws,'close');
  const join = {type:'join',roomId:seat.roomId,name:'B'};
  b.send(join); await b.next('error');
  x.send({...seat,type:'resume'}); assert.deepEqual((await x.next('resumed')).peers,[]); await x.next('presence');
  b.send(join); assert.equal((await b.next('joined')).playerId,'player2'); await x.next('peerJoined');
  const extra = await connect(); extra.send(join); await extra.next('error');
});

test('锁房客席：取消、拒绝后可再申请；房主批准恢复原棋局并换证', {timeout:5000}, async t => {
  const connect = await fixture(t), h = await connect(), b = await connect();
  h.send({type:'create',capacity:2,name:'房主'}); const {roomId} = await h.next('joined');
  const join = {type:'join',roomId,name:'客人'};
  b.send(join); const original = await b.next('joined'); await h.next('peerJoined');
  const state = {roomId,status:'playing',revision:12,turn:'red',pendingDie:4};
  h.send({type:'checkpoint',state}); await h.next('saved');
  const first = await connect(); first.send(join); await first.next('error');
  b.send({type:'suspend'}); await h.next('presence');
  first.send(join); await first.next('resumePending'); await h.next('resumeRequest');
  first.ws.close(); await h.next('resumeRequestEnded');
  const replacement = await connect();
  for (const approved of [false,true]) {
    replacement.send(join); await replacement.next('resumePending');
    const request = await h.next('resumeRequest'); assert.equal(request.playerId,original.playerId);
    h.send({...request,type:'resumeDecision',approved}); await h.next('resumeRequestEnded');
    if (!approved) await replacement.next('error');
  }
  const restored = await replacement.next('resumed');
  assert.equal(restored.playerId,original.playerId); assert.deepEqual(restored.state,state);
  assert.ok(restored.token); assert.notEqual(restored.token,original.token);
  await replacement.next('presence'); await h.next('presence'); await h.next('peerBack');
  replacement.send({type:'suspend'}); await h.next('presence');
  const back = await connect(); back.send({...original,type:'resume'}); await back.next('error');
  back.send({...restored,type:'resume'}); assert.deepEqual((await back.next('resumed')).state,state);
});

test('大厅检查点原子解锁，原席位凭证恢复到重置后的版本', {timeout:5000}, async t => {
  const connect = await fixture(t), h = await connect(), b = await connect();
  h.send({type:'create',capacity:2,name:'A'}); const host = await h.next('joined');
  b.send({type:'join',roomId:host.roomId,name:'B'}); const guest = await b.next('joined'); await h.next('peerJoined');
  const room = rooms.get(host.roomId), waiting = {roomId:host.roomId,status:'waiting',revision:2};
  h.send({type:'checkpoint',state:{status:'playing',revision:1}}); await h.next('saved'); assert.equal(room.locked,true);
  b.send({type:'checkpoint',state:waiting}); await b.next('saveRejected'); assert.equal(room.locked,true);
  h.send({type:'checkpoint',state:waiting}); await h.next('saved'); assert.equal(room.locked,false);
  b.send({type:'suspend'}); await h.next('presence');
  const back = await connect(); back.send({...guest,type:'resume'}); assert.deepEqual((await back.next('resumed')).state,waiting);
});

test('三人房间：按最早期限倒计时，恢复取消旧期限，到期关闭房间', { timeout: 5000 }, async t => {
  const connect = await fixture(t);
  const [h,b,c,x] = await Promise.all(Array.from({length:4},connect));
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  h.send({type:'create',capacity:3,name:'A'}); const {roomId} = await h.next('joined');
  b.send({type:'join',roomId,name:'B'}); const seat = await b.next('joined'); await h.next('peerJoined');
  c.send({type:'join',roomId,name:'C'}); await c.next('joined'); await h.next('peerJoined');
  b.ws.close(); assert.equal((await h.next('presence')).deadline,301000);
  t.mock.timers.tick(500); c.send({type:'suspend'});
  assert.deepEqual(await h.next('presence'),{type:'presence',missing:['player2','player3'],deadline:301000});
  x.send({...seat,type:'resume'}); await x.next('resumed'); await x.next('presence');
  assert.deepEqual(await h.next('presence'),{type:'presence',missing:['player3'],deadline:301500}); await h.next('peerBack');
  t.mock.timers.tick(299999); assert.ok(rooms.has(roomId));
  t.mock.timers.tick(1); await h.next('closed'); await x.next('closed'); assert.ok(!rooms.has(roomId));
  x.send({...seat,type:'resume'}); await x.next('error');
  t.mock.timers.reset();
});

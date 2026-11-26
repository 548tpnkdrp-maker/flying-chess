// Start an isolated RTDB emulator, then set FIREBASE_DATABASE_EMULATOR_HOST.
// Uses firebase@11.0.2 (install outside the repo and set FIREBASE_SDK_ROOT if needed).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const require = createRequire(process.env.FIREBASE_SDK_ROOT ? `${process.env.FIREBASE_SDK_ROOT}/package.json` : import.meta.url);
const appSdk = require('firebase/app'), sdk = require('firebase/database');
const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
assert.match(host || '', /^(localhost|127\.0\.0\.1):\d+$/, '仅使用本机模拟器');
const ns = `demo-room-${randomUUID().slice(0, 8)}`;
const appRoot = new URL('../public/', import.meta.url);
const source = await readFile(new URL('firebase-room.js', appRoot), 'utf8');
const rules = await readFile(new URL('../database.rules.json', appRoot), 'utf8');
const response = await fetch(`http://${host}/.settings/rules.json?ns=${ns}`, {method:'PUT', headers:{Authorization:'Bearer owner'}, body:rules});
assert.equal(response.status, 200, await response.text());
const apps = [], clients = new Map();
globalThis.roomTestClients = clients;
async function client(uid = randomUUID()) {
  const key = randomUUID(), app = appSdk.initializeApp({projectId:ns, databaseURL:`https://${ns}.firebaseio.com`}, key);
  apps.push(app);
  const db = sdk.getDatabase(app);
  sdk.connectDatabaseEmulator(db, host.split(':')[0], Number(host.split(':')[1]), {mockUserToken:{sub:uid}});
  clients.set(key, {initializeApp:()=>app, getAuth:()=>({authStateReady:async()=>{},currentUser:{uid}}), ...sdk});
  // Bind only the CDN/config imports; all transactions and listeners use the real SDK.
  const text = source.replace(/^import \{ (.+?) \} from 'https:.*';$/gm, `const { $1 } = globalThis.roomTestClients.get('${key}');`)
    .replace(/^import .* from '.\/firebase-config.js';$/m, 'const CONFIGURED=true, firebaseConfig={};')
    .replace("'./game-rules.js'", JSON.stringify(new URL('game-rules.js',appRoot).href));
  const {createFirebaseRoom} = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
  const c = {uid,db}; c.room = createFirebaseRoom({onState:s=>{c.state=s;}}); return c;
}
async function wait(c, rev) {
  for(let i=0;i<300;i++){if(c.state?.revision===rev)return c.state; await new Promise(r=>setTimeout(r,10));}
  assert.fail(`未收到版本 ${rev}，最新 ${c.state?.revision}`);
}
try {
  for(const capacity of [2,3,4]) {
    const a = await client(); const {roomId,playerId} = await a.room.createRoom('房主',capacity);
    assert.equal(playerId,'player1'); let rev=0;
    const all=['yellow','blue','green','red'];
    await assert.rejects(a.room.setColors(all,rev));
    await assert.rejects(a.room.setReady(true,rev));
    const rivals=await Promise.all(Array.from({length:capacity},()=>client()));
    const joins=await Promise.allSettled(rivals.map(c=>c.room.joinRoom(roomId,'访客')));
    const players=[a,...rivals.filter((_,i)=>joins[i].status==='fulfilled')];
    assert.equal(players.length,capacity); assert.equal(new Set(players.map(c=>c.room.playerId)).size,capacity);
    rev+=capacity-1; await Promise.all(players.map(c=>wait(c,rev)));
    await assert.rejects(a.room.setColors(all,rev)); // Occupied seats without a selection also need colors.
    const race=await Promise.allSettled(players.slice(0,2).map(c=>c.room.setColors([all[0]],rev)));
    assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
    const ordered = [...players]; if(race[1].status==='fulfilled') [ordered[0],ordered[1]]=[ordered[1],ordered[0]];
    await wait(ordered[1],++rev); await assert.rejects(ordered[1].room.setColors([all[0]],rev));
    for(let i=1;i<capacity;i++){ await wait(ordered[i],rev); await ordered[i].room.setColors([all[i]],rev++); }
    if(capacity===2){await wait(ordered[0],rev);await ordered[0].room.setColors([all[0],all[2]],rev++);}
    const other=players[1].room.playerId, root=sdk.ref(a.db,`games/${roomId}`);
    await assert.rejects(sdk.update(root,{revision:rev+1,[`players/${other}`]:null}),/permission/i);
    await assert.rejects(sdk.update(root,{revision:rev+1,[`players/${other}/uid`]:a.uid}),/permission/i);
    for(const c of ordered){assert.equal((await wait(c,rev)).status,'waiting');await c.room.setReady(true,rev++);await wait(c,rev);await assert.rejects(c.room.setColors([],rev));}
    const state=await wait(a,rev);assert.equal(state.status,'playing');assert.equal(state.phase,'awaitRoll');assert.equal(state.turn,capacity===4?'red':'yellow');
    const returning=await client(a.uid);assert.equal((await returning.room.joinRoom(roomId,'不同名')).playerId,'player1');
    assert.equal((await wait(returning,rev)).players.player1.name,'房主');
    const active = ordered.find(c=>state.players[c.room.playerId].colors.includes(state.turn));
    await assert.rejects(ordered.find(c=>c!==active).room.rollDice(rev));
    await active.room.rollDice(rev++);
    const rolled=await wait(active,rev);
    if(rolled.phase==='awaitMove') await active.room.movePlane(rolled.legalActions[0],rev);
    console.log(`${capacity} 人：并发席位和选色、席位保护、准备锁定、开局及冷缓存重连通过`);
  }
} finally { await Promise.all(apps.map(app=>appSdk.deleteApp(app))); delete globalThis.roomTestClients; }

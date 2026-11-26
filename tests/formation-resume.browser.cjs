// Run with playwright-core on NODE_PATH and CHROME_BIN pointing to Chromium.
const test = require('node:test');
const assert = require('node:assert/strict');
const { once, on } = require('node:events');
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { server, rooms } = require('../server');

test('客人关闭标签后恢复，同版本 presence 不吞掉合法混编选择，房主确认移动', async t => {
  const rules = await import('../public/game-rules.js');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    const host = await browser.newContext(), guest = await browser.newContext();
    // Exercise the real signaling relay, without external ICE servers.
    for (const ctx of [host,guest]) await ctx.addInitScript(() => { window.RTCPeerConnection = undefined; });
    await guest.addInitScript(() => {
      window.presences = 0;
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          queueMicrotask(() => this.addEventListener('message', e => {
            if (JSON.parse(e.data).type === 'presence') window.presences++;
          }));
        }
      };
    });
    // Bootstrap an isolated checkpoint; from restore onward the host is the real app.
    const seed = new WebSocket(url.replace('http:', 'ws:') + '/signal');
    try {
      const inbox = on(seed,'message');
      const next = async type => { const msg = JSON.parse((await inbox.next()).value[0]); assert.equal(msg.type,type); return msg; };
      const send = msg => seed.send(JSON.stringify(msg));
      await once(seed,'open'); send({type:'create',capacity:2,name:'房主'});
      const seat = await next('joined'), room = rooms.get(seat.roomId);
      const invite = `${url}/?room=${seat.roomId}`;
      const first = await guest.newPage(); await first.goto(invite);
      await first.locator('#joinName').fill('加入者'); await first.locator('#joinForm button').click();
      await next('peerJoined');
      const state = {roomId:seat.roomId, capacity:2, revision:12, status:'playing',phase:'awaitRoll',turn:'yellow',
        players:{player1:{name:'房主',colors:['red']},player2:{name:'加入者',colors:['yellow','blue']}},planes:rules.newColorPlanes()};
      state.planes.yellow[0] = state.planes.yellow[1] = 14; state.planes.blue[0] = 1;
      state.planes.blue[1] = 6; // Joins the selected pair at its landing cell, not at its origin.
      state.flightWings = {'yellow:0':true,'blue:1':true};
      rules.roll(state,'player2',1);
      const action = {type:'formation',members:[{color:'yellow',planeId:0},{color:'blue',planeId:0}]};
      assert.ok(rules.canMoveAction(state,'player2',action));
      send({type:'checkpoint',state}); await next('saved'); send({type:'lock'});
      send({type:'relay',to:'player2',payload:{type:'state',state}});
      await first.locator('.formation').waitFor(); await first.close();
      assert.deepEqual((await next('presence')).missing,['player2']);
      const disconnected = once(seed,'close'); send({type:'suspend'}); await disconnected;
      await host.addInitScript(s => sessionStorage.setItem('rtc-room.seat.v1',JSON.stringify(s)),seat);
      const hp = await host.newPage(); await hp.goto(url);
      await hp.getByText(/已暂停，等待加入者/).waitFor();
      const page = await guest.newPage(); await page.goto(invite);
      const checks = page.locator('.formation input'), move = page.getByRole('button',{name:'移动编队'});
      await page.getByLabel('黄1号',{exact:true}).check(); await page.getByLabel('蓝1号',{exact:true}).check(); assert.ok(await move.isEnabled());
      assert.equal(room.state.revision,12); assert.ok(room.players.player2.socket);
      const n = await page.evaluate(() => window.presences);
      room.players.player2.socket.send(JSON.stringify({type:'presence',missing:[],deadline:null}));
      await page.waitForFunction(n => window.presences > n,n);
      assert.equal(await checks.evaluateAll(xs => xs.filter(x => x.checked).length),2,'同版本重同步后的勾选数');
      assert.ok(await move.isEnabled());
      assert.equal(await page.locator('#planeChoices').getByText('单走：蓝色 1 号').count(),0);
      for (const client of [hp,page]) assert.equal(await client.locator('.jump-wings').count(),2);
      // Click the off-turn member: the checked pair wins over the available triple.
      await page.locator('#board').getByRole('button',{name:/^蓝色 1 号/}).click();
      await hp.locator('#diceResult').getByText(/移动/).waitFor();
      assert.equal(room.state.revision,13); assert.equal(room.state.phase,'awaitRoll');
      assert.deepEqual(room.state.boardEvent.movers.map(({color,planeId}) => ({color,planeId})),action.members);
      await page.getByText(room.state.lastAction,{exact:true}).waitFor();
      for (const client of [hp,page]) {
        await client.waitForFunction(() => document.querySelectorAll('.jump-wings').length === 1);
        const centered = await client.locator('.jump-wings').evaluate(el => {
          const centers = sel => [...document.querySelectorAll(sel)].map(n => {
            const b = n.getBoundingClientRect(); return [b.x+b.width/2,b.y+b.height/2];
          });
          const planes = centers('.aircraft:is([aria-label^="黄色 1 号"],[aria-label^="蓝色 1 号"],[aria-label^="蓝色 2 号"])');
          const [wing] = centers('.jump-wings');
          return planes.length === 3 && wing.every((v,i) => Math.abs(v-planes.reduce((sum,p)=>sum+p[i],0)/3)<1) && getComputedStyle(el).pointerEvents === 'none';
        });
        assert.ok(centered);
      }

      // Roll through the real UI; sample all six projected faces on both clients.
      await page.setViewportSize({width:320,height:568});
      const clients = [hp,page];
      for (const client of clients) await client.evaluate(() => {
        const die = document.querySelector('.board-die'), board = document.querySelector('#board');
        const starts = new Set(), centers = [], bounds = [Infinity,Infinity,-Infinity,-Infinity];
        let misses = 0;
        window.sampleToss = new Promise(resolve => {
          function sample() {
            const a = die.getAnimations()[0];
            if (a) {
              starts.add(a);
              const b = board.getBoundingClientRect(), d = die.getBoundingClientRect();
              const x = v => (v-b.left)*955/b.width, y = v => (v-b.top)*953/b.height;
              centers.push([x(d.x+d.width/2),y(d.y+d.height/2)]);
              if (document.elementFromPoint(d.x+d.width/2,d.y+d.height/2)?.closest('.board-die')) misses++;
              for (const face of die.querySelectorAll('.die-side')) {
                const f = face.getBoundingClientRect();
                bounds[0]=Math.min(bounds[0],x(f.left)); bounds[1]=Math.min(bounds[1],y(f.top));
                bounds[2]=Math.max(bounds[2],x(f.right)); bounds[3]=Math.max(bounds[3],y(f.bottom));
              }
            } else if (centers.length) {
              resolve({starts:starts.size,bounds,misses,frames:centers.length,
                travel:Math.hypot(...centers[0].map((v,i)=>v-centers.at(-1)[i])),value:+die.firstChild.dataset.value}); return;
            }
            requestAnimationFrame(sample);
          }
          requestAnimationFrame(sample);
        });
      });
      const roller = await hp.locator('#rollButton').isEnabled() ? hp : page;
      // Force a six on the authoritative host so blue gets another turn after splitting.
      await hp.evaluate(() => {
        const original = crypto.getRandomValues.bind(crypto);
        crypto.getRandomValues = xs => {
          if (!(xs instanceof Uint32Array) || xs.length !== 1) return original(xs);
          delete crypto.getRandomValues;
          return xs.fill(0xffffffff);
        };
      });
      await roller.locator('#rollButton').click();
      for (const client of clients) {
        await client.waitForFunction(() => window.sampleToss.then(() => true),null,{timeout:5000});
        const s = await client.evaluate(() => window.sampleToss);
        t.diagnostic(JSON.stringify(s));
        assert.equal(s.starts,1); assert.equal(s.misses,0); assert.equal(s.value,room.state.boardEvent.dice);
        const rest = await client.locator('.die-cube').evaluate(cube => ({
          flat: new DOMMatrix(getComputedStyle(cube).transform === 'none' ? undefined : getComputedStyle(cube).transform).isIdentity,
          pips: cube.firstElementChild.childElementCount,
          visibleFaces: [...cube.children].filter(face => new DOMMatrix(getComputedStyle(face).transform).m33 > 1e-6).length
        }));
        assert.deepEqual(rest,{flat:true,pips:s.value,visibleFaces:1});
        assert.ok(s.frames >= 5 && s.travel > 75);
        assert.ok(s.bounds.slice(0,2).every(n=>n>=278) && s.bounds.slice(2).every(n=>n<=670));
      }
      assert.equal(room.state.phase,'awaitMove');
      assert.equal(room.state.revision,14,'默认勾选不提交移动');
      const yellow = page.getByLabel('黄1号',{exact:true}), blue = page.getByLabel('蓝1号',{exact:true});
      const newcomer = page.getByLabel('蓝2号',{exact:true});
      assert.ok(await yellow.isChecked() && await blue.isChecked() && await move.isEnabled());
      assert.equal(await newcomer.isChecked(),false);
      await blue.uncheck(); assert.ok(await move.isDisabled());
      await newcomer.check(); assert.ok(await move.isEnabled());
      await blue.check();
      for (const client of clients) await client.emulateMedia({reducedMotion:'reduce'});
      // A single move splits the remembered triple; the remaining pair must not become active.
      await page.locator('#planeChoices').getByRole('button',{name:'单走：蓝色 2 号'}).click();
      await hp.locator('#diceResult').getByText(/移动/).waitFor();
      assert.deepEqual(room.state.boardEvent.movers.map(({color,planeId}) => ({color,planeId})),[{color:'blue',planeId:1}]);
      for (const client of clients) {
        await client.waitForFunction(() => document.querySelectorAll('.jump-wings').length === 2,null,{timeout:3000});
        assert.equal(await client.locator('.jump-wings').evaluateAll(xs=>xs.flatMap(x=>x.getAnimations()).length),0);
      }
      const previous = room.state.revision;
      await page.locator('#rollButton').click();
      await move.waitFor();
      assert.equal(room.state.revision,previous+1);
      assert.equal(await page.locator('.board-die').evaluate(el=>el.getAnimations({subtree:true}).length),0);
      assert.ok(await move.isDisabled());
      assert.equal(await checks.evaluateAll(xs => xs.filter(x => x.checked).length),0);
      // No intact selection: clicking yellow on blue's turn chooses the largest legal team.
      await page.locator('#board').getByRole('button',{name:/^黄色 1 号/}).click();
      await hp.locator('#diceResult').getByText(/移动/).waitFor();
      assert.deepEqual(room.state.boardEvent.movers.map(({color,planeId}) => ({color,planeId})),action.members);
    } finally { seed.terminate(); }
  } finally { await browser.close(); }
});

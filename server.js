const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const rooms = new Map();

function send(socket, message) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function protocolError(socket, message) {
  send(socket, { type: 'error', message });
}

function makeRoomId() {
  let roomId;
  do roomId = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
  while (rooms.has(roomId));
  return roomId;
}

function validName(name) {
  return typeof name === 'string' && name.trim().length > 0;
}

const GRACE_MS = 5 * 60 * 1000;

function broadcast(room, message, except) {
  for (const { socket } of Object.values(room.players)) {
    if (socket !== except) send(socket, message);
  }
}

function presence(room) {
  const missing = Object.keys(room.players).filter(id => !room.players[id].socket);
  return { type: 'presence', missing, deadline: missing.length ? Math.min(...missing.map(id => room.players[id].deadline)) : null };
}

function expireIfDue(room) {
  const { deadline } = presence(room);
  if (deadline === null || Date.now() < deadline) return false;
  broadcast(room, { type: 'closed', message: '重连超时，房间已关闭' });
  for (const seat of Object.values(room.players)) {
    clearTimeout(seat.timer);
    finishRequest(seat.pending, '恢复请求已过期');
    if (seat.socket) seat.socket.room = null;
  }
  rooms.delete(room.roomId);
  return true;
}

function admit(socket, room, playerId, name) {
  const token = crypto.randomBytes(32).toString('hex');
  room.players[playerId] = { name: name.trim(), token, socket, deadline: null, timer: null };
  socket.room = room;
  socket.playerId = playerId;
  send(socket, { type: 'joined', roomId: room.roomId, playerId, capacity: room.capacity, token });
}

function createRoom(socket, message) {
  if (socket.room) return protocolError(socket, '已经加入房间');
  if (!validName(message.name)) return protocolError(socket, 'name不能为空');
  const capacity = Number(message.capacity);
  if (!Number.isInteger(capacity) || capacity < 2 || capacity > 4) return protocolError(socket, 'capacity必须为2至4');
  const room = { roomId: makeRoomId(), capacity, locked: false, players: Object.create(null), state: null };
  rooms.set(room.roomId, room);
  admit(socket, room, 'player1', message.name);
}

function joinRoom(socket, message) {
  if (socket.room) return protocolError(socket, '已经加入房间');
  if (!validName(message.name)) return protocolError(socket, 'name不能为空');
  const roomId = typeof message.roomId === 'string' ? message.roomId.trim().toUpperCase() : '';
  const room = rooms.get(roomId);
  if (!room || expireIfDue(room)) return protocolError(socket, '房间不存在');
  if (room.locked) {
    const host = room.players.player1.socket;
    const matches = Object.entries(room.players).filter(([id, seat]) => id !== 'player1' && !seat.socket && seat.name === message.name.trim());
    if (host?.readyState !== WebSocket.OPEN || matches.length !== 1) return protocolError(socket, '房间已锁定，无法按昵称恢复');
    const [playerId, seat] = matches[0];
    if (seat.pending) return protocolError(socket, '已有恢复请求等待确认');
    const requestId = crypto.randomUUID(), deadline = seat.deadline;
    socket.pending = seat.pending = { host, seat, socket, playerId, requestId };
    send(host, { type: 'resumeRequest', requestId, playerId, name: seat.name });
    return send(socket, { type: 'resumePending', playerId, deadline });
  }
  const count = Object.keys(room.players).length;
  if (count >= room.capacity) return protocolError(socket, '房间已满');
  if (presence(room).missing.length) return protocolError(socket, '等待玩家重连');
  const playerId = `player${count + 1}`;
  admit(socket, room, playerId, message.name);
  send(room.players.player1.socket, { type: 'peerJoined', playerId, name: room.players[playerId].name });
}

function finishRequest(pending, message) {
  if (!pending) return;
  const { seat, socket, host, requestId } = pending;
  seat.pending = socket.pending = null;
  send(host, { type:'resumeRequestEnded', requestId });
  if (message) protocolError(socket, message);
}

function approveResume(socket, {playerId, requestId, approved}) {
  const room = socket.room;
  if (!room || socket.playerId !== 'player1') return protocolError(socket, '只有房主可以确认恢复');
  const seat = room.players[playerId], pending = seat?.pending;
  if (!pending || pending.requestId !== requestId || pending.host !== socket) return;
  if (approved !== true || seat.socket || pending.socket.readyState !== WebSocket.OPEN) {
    return finishRequest(pending, '恢复请求未获通过');
  }
  finishRequest(pending);
  seat.token = crypto.randomBytes(32).toString('hex');
  restoreSeat(pending.socket, room, playerId, {token:seat.token});
}

function resume(socket, { roomId, playerId, token }) {
  if (socket.room) return protocolError(socket, '已经加入房间');
  const room = rooms.get(roomId);
  const seat = typeof playerId === 'string' && room?.players[playerId];
  if (!seat || expireIfDue(room) || seat.token !== token) return protocolError(socket, '不能恢复此席位');
  if (seat.socket) return send(socket, { type:'error', code:'seat-online', message:'不能恢复此席位' });
  finishRequest(seat.pending, '原玩家已凭证重连');
  restoreSeat(socket, room, playerId);
}

function restoreSeat(socket, room, playerId, credentials = {}) {
  const seat = room.players[playerId];
  clearTimeout(seat.timer);
  seat.timer = seat.deadline = null;
  seat.socket = socket;
  socket.room = room;
  socket.playerId = playerId;
  const peers = Object.entries(room.players).filter(([id]) => id !== playerId)
    .map(([playerId, { name }]) => ({ playerId, name }));
  send(socket, { type: 'resumed', roomId:room.roomId, playerId, capacity: room.capacity, state: room.state, peers, ...credentials });
  broadcast(room, presence(room));
  broadcast(room, { type: 'peerBack', playerId, name: seat.name }, socket);
}

function checkpoint(socket, state) {
  const room = socket.room;
  const revision = state?.revision ?? null;
  const reject = message => send(socket, { type: 'saveRejected', revision, message, state: room?.state ?? null });
  if (!room || socket.playerId !== 'player1') return reject('只有房主可以保存');
  if (presence(room).missing.length) return reject('等待玩家重连');
  if (!Number.isSafeInteger(revision) || revision < 0 || revision <= (room.state?.revision ?? -1)) return reject('revision必须严格递增');
  if (['waiting','playing','finished'].includes(state.status)) room.locked = state.status !== 'waiting';
  room.state = state;
  send(socket, { type: 'saved', revision });
}

function lockRoom(socket) {
  const room = socket.room;
  if (!room) return protocolError(socket, '还没有加入房间');
  if (socket.playerId !== 'player1') return protocolError(socket, '只有房主可以锁定房间');
  room.locked = true;
}

function relay(socket, message) {
  const room = socket.room;
  if (!room || (message.type !== 'signal' && message.type !== 'relay')) return protocolError(socket, '还没有加入房间');
  const target = room.players[message.to];
  if (!target || !target.socket) return protocolError(socket, '目标玩家不在房间');
  send(target.socket, { type: message.type, from: socket.playerId, payload: message.payload });
}

function handleMessage(socket, raw) {
  if (socket.room && (socket.room.players[socket.playerId]?.socket !== socket || expireIfDue(socket.room))) return;
  let message;
  try { message = JSON.parse(raw.toString()); } catch { return protocolError(socket, '消息格式无效'); }
  if (!message || typeof message.type !== 'string') return protocolError(socket, '消息格式无效');
  if (socket.pending) return protocolError(socket, '等待房主确认');
  if (message.type === 'create') return createRoom(socket, message);
  if (message.type === 'join') return joinRoom(socket, message);
  if (message.type === 'resume') return resume(socket, message);
  if (message.type === 'resumeDecision') return approveResume(socket, message);
  if (message.type === 'checkpoint') return checkpoint(socket, message.state);
  if (message.type === 'suspend') {
    handleDisconnect(socket);
    return socket.close();
  }
  if (message.type === 'lock') return lockRoom(socket);
  if (message.type === 'signal' || message.type === 'relay') return relay(socket, message);
  protocolError(socket, '不支持的消息类型');
}

function handleDisconnect(socket) {
  const room = socket.room;
  if (!room || room.players[socket.playerId]?.socket !== socket) return;
  const seat = room.players[socket.playerId];
  if (socket.playerId === 'player1') {
    for (const guest of Object.values(room.players)) finishRequest(guest.pending, '房主已断开，请稍后重试');
  }
  seat.socket = null;
  seat.deadline = Date.now() + GRACE_MS;
  seat.timer = setTimeout(() => expireIfDue(room), GRACE_MS).unref();
  broadcast(room, presence(room));
}

function serveStatic(request, response) {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    response.writeHead(403); return response.end('Forbidden');
  }
  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) { response.writeHead(404); return response.end('Not found'); }
    fs.readFile(filePath, (readError, content) => {
      if (readError) { response.writeHead(404); return response.end('Not found'); }
      const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }[path.extname(filePath)] || 'application/octet-stream';
      response.writeHead(200, { 'Content-Type': type });
      response.end(content);
    });
  });
}

const server = http.createServer(serveStatic);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
server.on('upgrade', (request, socket, head) => {
  if (new URL(request.url, 'http://localhost').pathname !== '/signal') return socket.destroy();
  wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request));
});
wss.on('connection', socket => {
  socket.on('message', message => handleMessage(socket, message));
  socket.on('close', () => {
    finishRequest(socket.pending);
    handleDisconnect(socket);
  });
});

module.exports = { server, rooms };
if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log(`服务已启动：http://127.0.0.1:${PORT}`));

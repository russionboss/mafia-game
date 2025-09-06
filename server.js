// server.js
// Node.js + ws server for the Mafia project: rooms, signaling, iceServers (STUN/TURN via env)
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { nanoid } = require('nanoid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

// durations (ms) — измените по вкусу
const NIGHT_DURATION_MS = 30 * 1000;
const DAY_DURATION_MS = 60 * 1000;

// ICE servers (STUN + optional TURN from env)
function getIceServers() {
  const ice = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  const turnUrl = process.env.TURN_URL;
  const turnUser = process.env.TURN_USER;
  const turnPass = process.env.TURN_PASS;
  if (turnUrl && turnUser && turnPass) {
    ice.push({ urls: turnUrl, username: turnUser, credential: turnPass });
    console.log('Using TURN from env.');
  } else {
    console.log('No TURN configured — using STUN only. P2P may fail across strict NATs.');
  }
  return ice;
}

/* --- Простая модель комнат --- */
const rooms = {}; // id -> { id, name, password, adult, players: [{id, name, ws, ...}], state, ... }

function send(ws, type, payload = {}) {
  try { ws.send(JSON.stringify({ type, payload })); } catch (e) { /* ignore send errors */ }
}

function broadcastRoomsList() {
  const list = Object.values(rooms).map(r => ({
    id: r.id,
    name: r.name,
    players: r.players.length,
    state: r.state || 'waiting',
    private: !!r.password,
    adult: !!r.adult
  }));
  wss.clients.forEach(c => {
    if (c.readyState === WebSocket.OPEN) send(c, 'roomsList', { rooms: list });
  });
}

function createRoom(name, password, adult = false) {
  const id = nanoid(6);
  const room = {
    id,
    name: name || `Комната ${id}`,
    password: password || null,
    adult: !!adult,
    players: [],
    hostWsId: null,
    state: 'waiting',
    phaseTimer: null,
    phaseEnd: null,
    dayCount: 0,
    votes: {},
    nightActions: { mafiaVotes: {}, commissarChecks: {}, doctorProtect: {} },
    log: []
  };
  rooms[id] = room;
  return room;
}

function getPlayersPublic(room, forPlayerId = null) {
  return room.players.map(p => ({
    id: p.id,
    name: p.name,
    avatar: p.avatar,
    alive: p.alive,
    role: p.id === forPlayerId ? p.role : null
  }));
}

/* --- Simple game logic --- */
function assignRoles(room) {
  const count = room.players.length;
  let mafiaCount = Math.max(1, Math.floor(count / 4));
  if (count <= 5) mafiaCount = 1;
  const rolePool = [];
  for (let i = 0; i < mafiaCount; i++) rolePool.push('mafia');
  rolePool.push('commissar');
  rolePool.push('doctor');
  if (count >= 6) rolePool.push('jester');
  while (rolePool.length < count) rolePool.push('villager');

  // shuffle
  for (let i = rolePool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rolePool[i], rolePool[j]] = [rolePool[j], rolePool[i]];
  }
  room.players.forEach((p, idx) => {
    p.role = rolePool[idx] || 'villager';
    p.alive = true;
    p.nightTarget = null;
  });
}

function broadcastToRoom(room, type, payload) {
  if (!room) return;
  room.players.forEach(p => { if (p.ws && p.ws.readyState === WebSocket.OPEN) send(p.ws, type, payload); });
}

/* --- helpers --- */
function countAliveByRole(room, role) {
  return room.players.filter(p => p.alive && p.role === role).length;
}
function countAlivePlayers(room) {
  return room.players.filter(p => p.alive).length;
}
function getPlayerById(room, id) {
  return room.players.find(p => p.id === id);
}
function sendRoomState(ws, room, forPlayerId = null) {
  send(ws, 'roomState', {
    room: { id: room.id, name: room.name, state: room.state, adult: room.adult, phaseEnd: room.phaseEnd },
    players: getPlayersPublic(room, forPlayerId)
  });
}

/* --- Phase management --- */
function startPhase(room, phase, durationMs) {
  if (!room) return;
  room.state = phase;
  room.phaseEnd = Date.now() + durationMs;
  if (phase === 'night') {
    room.nightActions = { mafiaVotes: {}, commissarChecks: {}, doctorProtect: {} };
  } else if (phase === 'day') {
    room.votes = {};
  }
  broadcastToRoom(room, 'phaseStarted', { phase, endsAt: room.phaseEnd });
  if (room.phaseTimer) clearTimeout(room.phaseTimer);
  room.phaseTimer = setTimeout(() => {
    if (phase === 'night') endNight(room);
    else if (phase === 'day') endDay(room);
  }, durationMs);
}

function endNight(room) {
  if (!room) return;
  const votes = Object.values(room.nightActions.mafiaVotes || {});
  const tally = {};
  votes.forEach(t => { if (!t) return; tally[t] = (tally[t] || 0) + 1; });
  let victimId = null;
  let maxV = 0;
  Object.keys(tally).forEach(k => { if (tally[k] > maxV) { maxV = tally[k]; victimId = k; } });

  const protects = Object.values(room.nightActions.doctorProtect || {});
  const protectTally = {};
  protects.forEach(t => { if (!t) return; protectTally[t] = (protectTally[t] || 0) + 1; });
  let protectedId = null;
  let maxP = 0;
  Object.keys(protectTally).forEach(k => { if (protectTally[k] > maxP) { maxP = protectTally[k]; protectedId = k; } });

  let killed = null;
  if (victimId && victimId !== protectedId) {
    const target = getPlayerById(room, victimId);
    if (target) {
      target.alive = false;
      killed = victimId;
      room.log.push({ type: 'system', text: `Ночью был убит ${target.name}`, ts: Date.now() });
    }
  } else if (victimId && victimId === protectedId) {
    room.log.push({ type: 'system', text: `Доктор защитил ${getPlayerById(room, protectedId)?.name || protectedId}`, ts: Date.now() });
  } else {
    room.log.push({ type: 'system', text: `Ночь прошла без жертв`, ts: Date.now() });
  }

  for (const commId of Object.keys(room.nightActions.commissarChecks || {})) {
    const checked = room.nightActions.commissarChecks[commId];
    const commPlayer = room.players.find(p => p.id === commId);
    if (commPlayer && commPlayer.ws && commPlayer.ws.readyState === WebSocket.OPEN) {
      const role = getPlayerById(room, checked)?.role || 'unknown';
      send(commPlayer.ws, 'commCheckResult', { checkedId: checked, role });
    }
  }

  broadcastToRoom(room, 'nightResult', { victimId: killed || null, protectedId: protectedId || null });
  startPhase(room, 'day', DAY_DURATION_MS);
  setTimeout(() => checkVictory(room), 50);
}

function endDay(room) {
  if (!room) return;
  const votes = Object.values(room.votes || {});
  const tally = {};
  votes.forEach(t => { if (!t) return; tally[t] = (tally[t] || 0) + 1; });
  let executedId = null;
  let maxV = 0;
  Object.keys(tally).forEach(k => {
    const ply = getPlayerById(room, k);
    if (!ply || !ply.alive) return;
    if (tally[k] > maxV) { maxV = tally[k]; executedId = k; }
    else if (tally[k] === maxV) { executedId = null; }
  });

  if (executedId) {
    const target = getPlayerById(room, executedId);
    if (target) {
      target.alive = false;
      room.log.push({ type: 'system', text: `Днём был повешен ${target.name}`, ts: Date.now() });
    }
  } else {
    room.log.push({ type: 'system', text: `Днём никто не был повешен`, ts: Date.now() });
  }

  broadcastToRoom(room, 'dayResult', { executedId: executedId || null });
  startPhase(room, 'night', NIGHT_DURATION_MS);
  setTimeout(() => checkVictory(room), 50);
}

function checkVictory(room) {
  if (!room) return false;
  const mafiaAlive = countAliveByRole(room, 'mafia');
  const villagersAlive = countAlivePlayers(room) - mafiaAlive;
  if (mafiaAlive <= 0) {
    broadcastToRoom(room, 'gameEnded', { winner: 'villagers' });
    cleanupRoomAfterGame(room);
    return true;
  }
  if (mafiaAlive >= villagersAlive) {
    broadcastToRoom(room, 'gameEnded', { winner: 'mafia' });
    cleanupRoomAfterGame(room);
    return true;
  }
  return false;
}

function cleanupRoomAfterGame(room) {
  if (!room) return;
  room.state = 'ended';
  if (room.phaseTimer) { clearTimeout(room.phaseTimer); room.phaseTimer = null; }
  room.phaseEnd = null;
  setTimeout(() => {
    room.state = 'waiting';
    room.phaseEnd = null;
    room.players.forEach(p => { p.role = null; p.alive = true; });
    broadcastToRoom(room, 'playerList', { players: getPlayersPublic(room) });
    broadcastRoomsList();
  }, 5000);
}

/* --- WebSocket server --- */
wss.on('connection', (ws) => {
  ws._internalId = nanoid(8);
  ws.roomId = null;
  ws.playerId = null;
  ws.isAlive = true;

  ws.on('pong', () => { ws.isAlive = true; });

  send(ws, 'iceServers', { iceServers: getIceServers() });
  send(ws, 'connected', { wsId: ws._internalId });
  send(ws, 'roomsList', { rooms: Object.values(rooms).map(r => ({ id: r.id, name: r.name, players: r.players.length, state: r.state, private: !!r.password, adult: !!r.adult })) });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    const { type, payload } = msg;

    if (type === 'createRoom') {
      const name = payload && payload.name;
      const password = payload && payload.password;
      const adult = !!(payload && payload.adult);
      const room = createRoom(name, password, adult);
      room.hostWsId = ws._internalId;
      send(ws, 'roomCreated', { roomId: room.id, roomName: room.name, adult: room.adult });
      broadcastRoomsList();
      return;
    }

    if (type === 'listRooms') {
      send(ws, 'roomsList', { rooms: Object.values(rooms).map(r => ({ id: r.id, name: r.name, players: r.players.length, state: r.state, private: !!r.password, adult: !!r.adult })) });
      return;
    }

    if (type === 'joinRoom') {
      const { roomId, name, avatar, password } = payload || {};
      if (ws.roomId) {
        send(ws, 'error', { message: 'Сначала выйдите из текущей комнаты', code: 'already_in_room' });
        return;
      }
      const room = rooms[roomId];
      if (!room) { send(ws, 'error', { message: 'Комната не найдена' }); return; }
      if (room.password) {
        if (!password || String(password) !== String(room.password)) {
          send(ws, 'error', { message: 'Неверный пароль комнаты', code: 'bad_password' });
          return;
        }
      }
      const playerId = nanoid(8);
      const player = { id: playerId, ws, name: name || 'Игрок', avatar: avatar || '', role: null, alive: true };
      room.players.push(player);
      ws.roomId = roomId;
      ws.playerId = playerId;
      send(ws, 'joined', { playerId, roomId, roomName: room.name, adult: room.adult });
      broadcastToRoom(room, 'playerList', { players: getPlayersPublic(room) });
      broadcastRoomsList();
      return;
    }

    if (type === 'leaveRoom') {
      const room = rooms[ws.roomId];
      if (room) {
        room.players = room.players.filter(p => p.id !== ws.playerId);
        broadcastToRoom(room, 'playerList', { players: getPlayersPublic(room) });
        if (room.players.length === 0) {
          if (room.phaseTimer) clearTimeout(room.phaseTimer);
          delete rooms[room.id];
          broadcastRoomsList();
        }
      }
      ws.roomId = null; ws.playerId = null;
      send(ws, 'left', {});
      broadcastRoomsList();
      return;
    }

    if (type === 'changeName') {
      const newName = payload && payload.name && String(payload.name).trim();
      if (!newName) { send(ws, 'error', { message: 'Пустое имя' }); return; }
      const room = rooms[ws.roomId];
      if (room) {
        const pl = room.players.find(p => p.id === ws.playerId);
        if (pl) {
          const old = pl.name;
          pl.name = newName;
          broadcastToRoom(room, 'playerList', { players: getPlayersPublic(room) });
          const sys = { from: null, name: 'Система', text: `${old} сменил ник на ${newName}`, ts: Date.now() };
          room.log.push({ type: 'chat', ...sys });
          broadcastToRoom(room, 'chatMessage', sys);
        }
      }
      send(ws, 'nameChanged', { name: newName });
      return;
    }

    // updateProfile: change name/avatar while in room
    if (type === 'updateProfile') {
      const room = rooms[ws.roomId];
      if (!room) return;
      const pl = room.players.find(p => p.id === ws.playerId);
      if (!pl) return;
      const newName = payload && payload.name;
      const newAvatar = payload && payload.avatar;
      if (newName) pl.name = String(newName).trim();
      if (typeof newAvatar === 'string') pl.avatar = newAvatar;
      broadcastToRoom(room, 'playerList', { players: getPlayersPublic(room) });
      const sys = { from: null, name: 'Система', text: `${pl.name} обновил(а) профиль`, ts: Date.now() };
      room.log.push({ type: 'chat', ...sys });
      broadcastToRoom(room, 'chatMessage', sys);
      return;
    }

    if (type === 'sendChat') {
      const room = rooms[ws.roomId];
      if (!room) return;
      const player = room.players.find(p => p.id === ws.playerId);
      const text = payload && payload.text;
      const entry = { from: player ? player.id : null, name: player ? player.name : '??', text, ts: Date.now() };
      room.log.push({ type: 'chat', ...entry });
      broadcastToRoom(room, 'chatMessage', entry);
      return;
    }

    if (type === 'requestRoomState') {
      const room = rooms[ws.roomId];
      if (!room) { send(ws, 'error', { message: 'Не в комнате' }); return; }
      sendRoomState(ws, room, ws.playerId);
      return;
    }

    if (type === 'startGame') {
      const room = rooms[ws.roomId];
      if (!room) return;
      if (room.state === 'playing') { send(ws, 'error', { message: 'Игра уже идёт' }); return; }
      if (room.players.length < 3) { send(ws, 'error', { message: 'Недостаточно игроков (минимум 3)' }); return; }
      assignRoles(room);
      room.state = 'playing';
      room.dayCount = 0;
      room.players.forEach(p => {
        if (p.ws && p.ws.readyState === WebSocket.OPEN) {
          send(p.ws, 'roleAssigned', { role: p.role, players: getPlayersPublic(room, p.id) });
        }
      });
      broadcastToRoom(room, 'playerList', { players: getPlayersPublic(room) });
      broadcastRoomsList();
      startPhase(room, 'night', NIGHT_DURATION_MS);
      return;
    }

    // vote (day)
    if (type === 'vote') {
      const room = rooms[ws.roomId];
      if (!room) return;
      if (room.state !== 'day') { send(ws, 'error', { message: 'Голосовать можно только днём' }); return; }
      const voter = ws.playerId;
      const targetId = payload && payload.targetId;
      room.votes[voter] = targetId || null;
      const votesCount = Object.keys(room.votes || {}).length;
      const totalAlive = countAlivePlayers(room);
      broadcastToRoom(room, 'voteUpdate', { votesCount, totalAlive });
      return;
    }

    // night actions
    if (type === 'nightAction') {
      const room = rooms[ws.roomId];
      if (!room) return;
      if (room.state !== 'night') { send(ws, 'error', { message: 'Ночные действия только в фазе night' }); return; }
      const player = room.players.find(p => p.id === ws.playerId);
      if (!player || !player.alive) return;
      const { action, targetId } = payload || {};
      if (action === 'mafiaVote' && player.role === 'mafia') {
        room.nightActions.mafiaVotes[player.id] = targetId || null;
      } else if (action === 'doctorProtect' && player.role === 'doctor') {
        room.nightActions.doctorProtect[player.id] = targetId || null;
        send(ws, 'doctorProtectQueued', { targetId });
      } else if (action === 'commCheck' && player.role === 'commissar') {
        room.nightActions.commissarChecks[player.id] = targetId || null;
      }
      return;
    }

    // signaling forwarding
    if (type === 'signal') {
      const room = rooms[ws.roomId];
      if (!room) return;
      const toId = payload && payload.to;
      if (!toId) return;
      const target = room.players.find(p => p.id === toId);
      if (target && target.ws && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify({ type: 'signal', payload: { from: ws.playerId, offer: payload.offer, answer: payload.answer, candidate: payload.candidate } }));
      }
      return;
    }
  });

  ws.on('close', () => {
    const room = rooms[ws.roomId];
    if (room) {
      room.players = room.players.filter(p => p.id !== ws.playerId);
      broadcastToRoom(room, 'playerList', { players: getPlayersPublic(room) });
      if (room.players.length === 0) {
        if (room.phaseTimer) clearTimeout(room.phaseTimer);
        delete rooms[room.id];
        broadcastRoomsList();
      }
    }
  });
});

// heartbeat
const interval = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping(() => {});
  });
}, 30000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server listening on 0.0.0.0:${PORT}`);
});

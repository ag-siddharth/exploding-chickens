'use strict';

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Room, NOPE_TIMES } = require('./src/room');
const { GameError } = require('./src/engine');
const { CARD_INFO, MODES, CHICKENS, SINGLE_ACTIONS, boxCounts } = require('./src/cards');

const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O
const ROOM_IDLE_MS = 30 * 60 * 1000; // delete rooms nobody has been connected to for 30 minutes

function makeCode(rooms) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('Could not make a room code');
}

function clientConfigScript() {
  const data = {
    cards: CARD_INFO,
    chickens: CHICKENS,
    singleActions: [...SINGLE_ACTIONS],
    nopeTimes: NOPE_TIMES,
    modes: Object.fromEntries(Object.values(MODES).map((m) => [m.id, { ...m, box: boxCounts(m.id) }])),
  };
  return `window.EC = ${JSON.stringify(data)};\n`;
}

function createServer({ roomConfig = {}, rng } = {}) {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, {
    maxHttpBufferSize: 1e5,
    pingInterval: 20000,
    pingTimeout: 20000,
  });
  const rooms = new Map();

  const configScript = clientConfigScript();
  app.get('/config.js', (req, res) => {
    res.type('application/javascript').set('Cache-Control', 'no-cache').send(configScript);
  });
  app.get('/health', (req, res) => res.type('text').send('ok'));
  app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders(res, filePath) {
      if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
      else res.setHeader('Cache-Control', 'public, max-age=604800');
    },
  }));

  const send = (socketId, event, payload) => io.to(socketId).emit(event, payload);

  function newRoom() {
    const code = makeCode(rooms);
    const room = new Room(code, { send, config: roomConfig, rng });
    rooms.set(code, room);
    return room;
  }

  function deleteRoom(room) {
    room.close();
    rooms.delete(room.code);
  }

  // Leave whatever room this socket was in before joining another.
  function detach(socket) {
    const { roomCode, playerId } = socket.data;
    socket.data.roomCode = null;
    socket.data.playerId = null;
    const room = roomCode && rooms.get(roomCode);
    if (!room) return;
    const p = room.getPlayer(playerId);
    if (p && p.socketId === socket.id) {
      room.leave(playerId);
      // Nobody left who could ever come back: close the room.
      if (!room.players.some((x) => !x.isBot && x.token)) {
        deleteRoom(room);
        return;
      }
      room.afterChange();
    }
  }

  function bind(socket, room, player) {
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
  }

  // Wraps a socket event handler: checks the caller is seated in a room,
  // runs the handler, and always answers through the acknowledgement callback.
  function wrap(socket, fn, { needsRoom = true } = {}) {
    return (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        let room = null;
        let player = null;
        if (needsRoom) {
          room = rooms.get(socket.data.roomCode);
          if (!room) throw new GameError('This game no longer exists. Start a new one.');
          player = room.getPlayer(socket.data.playerId);
          if (!player) throw new GameError("You're not in this game anymore.");
          if (player.socketId !== socket.id) throw new GameError('This game is open in another tab.');
        }
        const data = payload && typeof payload === 'object' ? payload : {};
        const result = fn(data, room, player);
        reply({ ok: true, ...(result || {}) });
      } catch (err) {
        if (err && err.userFacing) {
          reply({ ok: false, error: err.message });
        } else {
          console.error(err);
          reply({ ok: false, error: 'Something went wrong on the server. Try again.' });
        }
      }
    };
  }

  io.on('connection', (socket) => {
    socket.data.roomCode = null;
    socket.data.playerId = null;

    const on = (event, fn, opts) => socket.on(event, wrap(socket, fn, opts));

    on('create_room', (data) => {
      detach(socket);
      const room = newRoom();
      if (data.mode && MODES[data.mode]) room.mode = data.mode;
      let player;
      try {
        player = room.addHuman(data.name, socket.id);
      } catch (err) {
        deleteRoom(room);
        throw err;
      }
      bind(socket, room, player);
      room.afterChange();
      return { code: room.code, playerId: player.id, token: player.token };
    }, { needsRoom: false });

    on('join_room', (data) => {
      const code = String(data.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) throw new GameError('No game with that code. Check the code and try again.');
      // Rejoining with a saved seat?
      if (data.token) {
        const existing = room.players.find((p) => !p.isBot && p.token === data.token);
        if (existing) {
          if (socket.data.roomCode !== code || socket.data.playerId !== existing.id) detach(socket);
          // Kick the old tab, if any.
          if (existing.socketId && existing.socketId !== socket.id) {
            send(existing.socketId, 'replaced', {});
          }
          room.reconnect(data.token, socket.id);
          bind(socket, room, existing);
          room.afterChange();
          return { code, playerId: existing.id, token: existing.token, rejoined: true };
        }
      }
      detach(socket);
      const player = room.addHuman(data.name, socket.id);
      bind(socket, room, player);
      room.afterChange();
      return { code, playerId: player.id, token: player.token };
    }, { needsRoom: false });

    on('leave', () => {
      detach(socket);
    }, { needsRoom: false });

    on('add_bot', (data, room, player) => {
      room.addBot(player.id);
      room.afterChange();
    });

    on('remove_player', (data, room, player) => {
      room.removePlayer(player.id, data.playerId);
      room.afterChange();
    });

    on('set_mode', (data, room, player) => {
      room.setMode(player.id, data.mode);
      room.afterChange();
    });

    on('set_nope_time', (data, room, player) => {
      room.setNopeTime(player.id, data.seconds);
      room.afterChange();
    });

    // "Let it happen" during a Nope window. Only changes anything once everyone has passed.
    on('nope_pass', (data, room, player) => {
      room.passNope(player.id, typeof data.key === 'string' ? data.key : null);
    });

    on('start', (data, room, player) => {
      room.start(player.id);
      room.afterChange();
    });

    on('back_to_lobby', (data, room, player) => {
      room.backToLobby(player.id);
      room.afterChange();
    });

    on('im_back', (data, room, player) => {
      if (room.setBack(player.id)) room.afterChange();
    });

    on('action', (data, room, player) => {
      room.act(player.id, data);
      room.afterChange();
    });

    socket.on('disconnect', () => {
      const room = rooms.get(socket.data.roomCode);
      if (!room) return;
      const p = room.getPlayer(socket.data.playerId);
      if (!p || p.socketId !== socket.id) return;
      room.onDisconnect(p.id);
      room.afterChange();
    });
  });

  // Housekeeping: drop rooms nobody is connected to.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      if (room.hasConnectedHumans()) room.lastHumanSeenAt = now;
      else if (now - room.lastHumanSeenAt > ROOM_IDLE_MS) deleteRoom(room);
    }
  }, 60 * 1000);
  sweep.unref();

  function close() {
    clearInterval(sweep);
    for (const room of rooms.values()) room.close();
    rooms.clear();
    io.close();
    server.close();
  }

  return { app, server, io, rooms, close };
}

if (require.main === module) {
  const { server } = createServer();
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, '0.0.0.0', () => {
    console.log(`Exploding Chickens is running on http://localhost:${port}`);
  });
}

module.exports = { createServer };

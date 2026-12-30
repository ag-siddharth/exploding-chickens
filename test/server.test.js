'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connectClient } = require('socket.io-client');
const { createServer } = require('../server');
const { seededRng } = require('../src/rng');

const FAST = {
  nopeWindowMs: 120,
  nopeWindowBotsMs: 50,
  turnTimeoutMs: 500,
  promptTimeoutMs: 400,
  botDelayMinMs: 5,
  botDelayMaxMs: 15,
  botNopeMinMs: 5,
  lobbyGraceMs: 200,
  reconnectGraceMs: 200,
};

// Fail the test if the server ever logs an unexpected error.
const serverErrors = [];
const realError = console.error;
console.error = (...args) => {
  serverErrors.push(args.map(String).join(' '));
  realError(...args);
};

async function startServer(config = {}) {
  const srv = createServer({ roomConfig: { ...FAST, ...config }, rng: seededRng(42) });
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${srv.server.address().port}`;
  return { srv, url };
}

function connect(url) {
  const s = connectClient(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  s.last = null;
  s.on('state', (v) => {
    s.last = v;
    checkPrivacy(v);
  });
  return new Promise((resolve, reject) => {
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

function call(s, event, data) {
  return new Promise((resolve) => s.emit(event, data || {}, resolve));
}

function waitFor(s, pred, ms = 8000, label = 'state') {
  return new Promise((resolve, reject) => {
    if (s.last && pred(s.last)) {
      resolve(s.last);
      return;
    }
    const onState = (v) => {
      if (pred(v)) {
        clearTimeout(timer);
        s.off('state', onState);
        resolve(v);
      }
    };
    const timer = setTimeout(() => {
      s.off('state', onState);
      reject(new Error(`timed out waiting for ${label}`));
    }, ms);
    s.on('state', onState);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every state a client receives must hide other players' cards.
function checkPrivacy(v) {
  if (!v.game) return;
  for (const p of v.game.players) {
    assert.deepEqual(Object.keys(p).sort(), ['alive', 'handCount', 'id', 'name']);
  }
  assert.equal(v.game.me.id, v.you);
  const json = JSON.stringify(v);
  assert.ok(!json.includes('drawPile'));
  assert.ok(!json.includes('"token"'), 'tokens are never broadcast');
  if (v.game.prompt && v.game.prompt.cards) assert.equal(v.game.prompt.playerId, v.you);
}

// A simple human-like player driven by the states it receives.
function autoPlay(s, rng) {
  let busy = false;
  const tick = async () => {
    const v = s.last;
    if (busy || !v || !v.game || v.status !== 'playing') return;
    const g = v.game;
    const me = g.me;
    busy = true;
    try {
      if (g.phase === 'nope' && me.canNope && rng() < 0.4) {
        await call(s, 'action', { type: 'nope' });
      } else if (g.prompt && g.prompt.playerId === v.you) {
        if (g.prompt.type === 'favor') await call(s, 'action', { type: 'favor', cardId: me.hand[0].id });
        if (g.prompt.type === 'defuse') await call(s, 'action', { type: 'defuse', position: Math.floor(rng() * (g.prompt.deckCount + 1)) });
        if (g.prompt.type === 'alter') await call(s, 'action', { type: 'alter', order: g.prompt.cards.map((c) => c.id).reverse() });
      } else if (g.phase === 'turn' && g.currentId === v.you) {
        const single = me.hand.find((c) => ['skip', 'attack', 'shuffle', 'see_future', 'draw_bottom'].includes(c.type));
        if (single && rng() < 0.5) {
          const res = await call(s, 'action', { type: 'play', cardIds: [single.id] });
          assert.ok(res.ok, res.error);
        } else {
          const res = await call(s, 'action', { type: 'draw' });
          assert.ok(res.ok, res.error);
        }
      }
    } finally {
      busy = false;
    }
  };
  s.on('state', () => { setTimeout(tick, 5); });
  const interval = setInterval(tick, 40);
  return () => clearInterval(interval);
}

test('lobby: hosting, bots, modes, limits and errors', async (t) => {
  const { srv, url } = await startServer();
  t.after(() => srv.close());
  const a = await connect(url);
  const b = await connect(url);
  t.after(() => { a.close(); b.close(); });

  assert.equal((await call(a, 'create_room', { name: '   ' })).ok, false, 'blank names are rejected');
  const created = await call(a, 'create_room', { name: 'Ana <script>' });
  assert.ok(created.ok);
  assert.match(created.code, /^[A-Z]{4}$/);
  const lobby = await waitFor(a, (v) => v.code === created.code);
  assert.equal(lobby.players[0].name, 'Ana script', 'angle brackets are stripped from names');

  const bad = await call(b, 'join_room', { code: 'ZZZZ', name: 'Ben' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /No game/);

  const joined = await call(b, 'join_room', { code: created.code.toLowerCase(), name: 'Ana script' });
  assert.ok(joined.ok, joined.error);
  const bv = await waitFor(b, (v) => v.players.length === 2);
  assert.equal(bv.players[1].name, 'Ana script 2', 'duplicate names get a number');

  assert.match((await call(b, 'start')).error, /host/);
  assert.match((await call(b, 'add_bot')).error, /host/);

  for (let i = 0; i < 3; i++) assert.ok((await call(a, 'add_bot')).ok);
  assert.match((await call(a, 'add_bot')).error, /fits up to 5/, 'Classic caps at 5');
  assert.ok((await call(a, 'set_mode', { mode: 'party' })).ok);
  for (let i = 0; i < 5; i++) assert.ok((await call(a, 'add_bot')).ok);
  const full = await waitFor(a, (v) => v.players.length === 10);
  assert.equal(full.mode, 'party');
  assert.match((await call(a, 'add_bot')).error, /fits up to 10/);
  assert.match((await call(a, 'set_mode', { mode: 'classic' })).error, /fits up to 5/);

  const c = await connect(url);
  t.after(() => c.close());
  assert.match((await call(c, 'join_room', { code: created.code, name: 'Cal' })).error, /full/);

  const botIds = full.players.filter((p) => p.isBot).map((p) => p.id);
  for (const id of botIds.slice(0, 6)) assert.ok((await call(a, 'remove_player', { playerId: id })).ok);
  assert.match((await call(a, 'remove_player', { playerId: joined.playerId })).error, /bots|offline/, "can't kick a connected friend");
  assert.ok((await call(a, 'set_mode', { mode: 'classic' })).ok);
  assert.ok((await call(a, 'start')).ok);
  const playing = await waitFor(b, (v) => v.status === 'playing');
  assert.equal(playing.game.players.length, 4);
  assert.equal(playing.game.me.hand.length, 8);
  assert.match((await call(a, 'add_bot')).error, /before the game/);
  assert.match((await call(c, 'join_room', { code: created.code, name: 'Cal' })).error, /already started/);
  assert.match((await call(a, 'action', { type: 'teleport' })).error, /Unknown move/);
  assert.match((await call(c, 'action', { type: 'draw' })).error, /no longer exists|not in this game/);
});

test('full games over sockets: two people and bots play to the end, every mode', async (t) => {
  const { srv, url } = await startServer();
  t.after(() => srv.close());
  for (const mode of ['classic', 'party']) {
    for (let round = 0; round < 3; round++) {
      const a = await connect(url);
      const b = await connect(url);
      const created = await call(a, 'create_room', { name: 'Ana', mode });
      assert.ok((await call(b, 'join_room', { code: created.code, name: 'Ben' })).ok);
      const bots = mode === 'party' ? 5 : 2;
      for (let i = 0; i < bots; i++) assert.ok((await call(a, 'add_bot')).ok);
      assert.ok((await call(a, 'start')).ok);
      const stopA = autoPlay(a, seededRng(round * 10 + 1));
      const stopB = autoPlay(b, seededRng(round * 10 + 2));
      const endA = await waitFor(a, (v) => v.status === 'over', 60000, `${mode} game over`);
      const endB = await waitFor(b, (v) => v.status === 'over', 5000, 'over for Ben');
      stopA();
      stopB();
      assert.equal(endA.game.winnerId, endB.game.winnerId);
      assert.equal(endA.game.players.filter((p) => p.alive).length, 1);
      // Host can start another round from the lobby.
      assert.match((await call(b, 'back_to_lobby')).error, /host/);
      assert.ok((await call(a, 'back_to_lobby')).ok);
      const back = await waitFor(b, (v) => v.status === 'lobby');
      assert.equal(back.players.length, 2 + bots);
      assert.ok((await call(a, 'start')).ok);
      await waitFor(b, (v) => v.status === 'playing' && v.gameNumber === 2);
      a.close();
      b.close();
    }
  }
});

test('reconnecting: seat is kept, and a solo game pauses while you are away', async (t) => {
  const { srv, url } = await startServer({ turnTimeoutMs: 60000 });
  t.after(() => srv.close());
  const a = await connect(url);
  const created = await call(a, 'create_room', { name: 'Ana' });
  assert.ok((await call(a, 'add_bot')).ok);
  assert.ok((await call(a, 'start')).ok);
  await waitFor(a, (v) => v.status === 'playing');
  a.close();
  await sleep(150);
  const room = srv.rooms.get(created.code);
  const logLen = room.game.log.length;
  await sleep(500);
  assert.equal(room.game.log.length, logLen, 'nothing happens while nobody is connected');

  const a2 = await connect(url);
  t.after(() => a2.close());
  const re = await call(a2, 'join_room', { code: created.code, token: created.token });
  assert.ok(re.ok);
  assert.equal(re.rejoined, true);
  assert.equal(re.playerId, created.playerId);
  const v = await waitFor(a2, (x) => x.status === 'playing');
  assert.equal(v.you, created.playerId);
  assert.equal(v.game.me.hand.length > 0 || !v.game.me.alive, true);

  // A wrong token does not steal the seat.
  const evil = await connect(url);
  t.after(() => evil.close());
  const steal = await call(evil, 'join_room', { code: created.code, token: 'nope', name: 'Eve' });
  assert.equal(steal.ok, false);
});

test('a second tab replaces the first one', async (t) => {
  const { srv, url } = await startServer();
  t.after(() => srv.close());
  const a = await connect(url);
  const created = await call(a, 'create_room', { name: 'Ana' });
  const replaced = new Promise((resolve) => a.on('replaced', resolve));
  const a2 = await connect(url);
  t.after(() => { a.close(); a2.close(); });
  assert.ok((await call(a2, 'join_room', { code: created.code, token: created.token })).ok);
  await replaced;
  assert.match((await call(a, 'add_bot')).error, /another tab/);
  assert.ok((await call(a2, 'add_bot')).ok);
});

test('lobby: a player who drops is removed after a short wait; host passes on', async (t) => {
  const { srv, url } = await startServer();
  t.after(() => srv.close());
  const a = await connect(url);
  const b = await connect(url);
  t.after(() => b.close());
  const created = await call(a, 'create_room', { name: 'Ana' });
  assert.ok((await call(b, 'join_room', { code: created.code, name: 'Ben' })).ok);
  await waitFor(b, (v) => v.players.length === 2);
  a.close();
  const v = await waitFor(b, (x) => x.players.length === 1, 3000, 'Ana removed');
  assert.equal(v.hostId, v.you, 'Ben is host now');
});

test('mid-game: autopilot covers a dropped player and an idle player', async (t) => {
  const { srv, url } = await startServer();
  t.after(() => srv.close());
  const a = await connect(url);
  const b = await connect(url);
  t.after(() => a.close());
  const created = await call(a, 'create_room', { name: 'Ana' });
  assert.ok((await call(b, 'join_room', { code: created.code, name: 'Ben' })).ok);
  assert.ok((await call(a, 'add_bot')).ok);
  assert.ok((await call(a, 'start')).ok);
  await waitFor(a, (v) => v.status === 'playing');
  b.close(); // Ben drops and never comes back
  // Ana never acts either: her turns time out and autopilot takes over.
  const sawAfk = waitFor(a, (v) => v.youAfk === true || v.status === 'over', 20000, 'afk');
  const end = await waitFor(a, (v) => v.status === 'over', 60000, 'game over with autopilot');
  assert.equal(end.game.players.filter((p) => p.alive).length, 1);
  await sawAfk;
});

test('I’m back clears autopilot', async (t) => {
  const { srv, url } = await startServer({ turnTimeoutMs: 150, botDelayMinMs: 400, botDelayMaxMs: 500 });
  t.after(() => srv.close());
  const a = await connect(url);
  t.after(() => a.close());
  const created = await call(a, 'create_room', { name: 'Ana' });
  assert.ok(created.ok);
  assert.ok((await call(a, 'add_bot')).ok);
  assert.ok((await call(a, 'start')).ok);
  await waitFor(a, (v) => v.youAfk === true, 10000, 'afk on');
  assert.ok((await call(a, 'im_back')).ok);
  await waitFor(a, (v) => v.youAfk === false || v.status === 'over', 3000, 'afk off');
});

test('leaving mid-game hands the seat to autopilot and the seat cannot be reclaimed', async (t) => {
  const { srv, url } = await startServer();
  t.after(() => srv.close());
  const a = await connect(url);
  const b = await connect(url);
  t.after(() => { a.close(); b.close(); });
  const created = await call(a, 'create_room', { name: 'Ana' });
  const joined = await call(b, 'join_room', { code: created.code, name: 'Ben' });
  assert.ok((await call(a, 'start')).ok);
  await waitFor(b, (v) => v.status === 'playing');
  assert.ok((await call(b, 'leave')).ok);
  const b2 = await connect(url);
  t.after(() => b2.close());
  const re = await call(b2, 'join_room', { code: created.code, token: joined.token, name: 'Ben' });
  assert.equal(re.ok, false);
  const end = await waitFor(a, (v) => v.status === 'over' || (v.game && v.game.currentId === v.you), 10000);
  assert.ok(end.game);
});

test('the server never logged an unexpected error', () => {
  assert.deepEqual(serverErrors, []);
});

test('static files and health check are served', async (t) => {
  const { srv, url } = await startServer();
  t.after(() => srv.close());
  const health = await fetch(`${url}/health`);
  assert.equal(await health.text(), 'ok');
  const page = await fetch(`${url}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Exploding Chickens/);
  const cfg = await (await fetch(`${url}/config.js`)).text();
  assert.match(cfg, /window\.EC = /);
  const client = await fetch(`${url}/socket.io/socket.io.js`);
  assert.equal(client.status, 200);
  for (const f of ['/app.js', '/style.css', '/fonts/rubik-latin-400-normal.woff2']) {
    assert.equal((await fetch(`${url}${f}`)).status, 200, f);
  }
});

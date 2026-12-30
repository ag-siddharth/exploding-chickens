'use strict';

// Room-level timing rules: the host's Nope time, "Let it happen", and bots.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Room, DEFAULT_CONFIG, NOPE_TIMES } = require('../src/room');
const bot = require('../src/bot');
const { seededRng } = require('../src/rng');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rig(game, { hands, deck, current = 0 }) {
  let id = 7000;
  const mk = (type) => ({ id: ++id, type });
  game.players.forEach((p, i) => { p.hand = hands[i].map(mk); p.known = []; p.alive = true; });
  game.drawPile = deck.map(mk);
  game.discard = [];
  game.removed = [];
  game.current = current;
  game.turnsLeft = 1;
  game.isVictim = false;
  game.phase = 'turn';
  game.pending = null;
  game.prompt = null;
  game.totalCards = id - 7000;
}

function newRoom(config) {
  return new Room('TEST', { config: { botDelayMinMs: 20, botDelayMaxMs: 30, ...config }, rng: seededRng(5) });
}

test('default Nope time is 8 seconds and the host can pick 5, 8 or 12', () => {
  assert.equal(DEFAULT_CONFIG.nopeWindowMs, null);
  assert.deepEqual(NOPE_TIMES, [5, 8, 12]);
  const room = newRoom({});
  const ana = room.addHuman('Ana', 's1');
  const ben = room.addHuman('Ben', 's2');
  assert.equal(room.nopeWindowMs(), 8000);
  room.setNopeTime(ana.id, 12);
  assert.equal(room.nopeWindowMs(), 12000);
  assert.throws(() => room.setNopeTime(ben.id, 5), /host/);
  assert.throws(() => room.setNopeTime(ana.id, 7), /Pick/);
  assert.throws(() => room.setNopeTime(ana.id, '12; drop'), /Pick/);
  room.start(ana.id);
  assert.throws(() => room.setNopeTime(ana.id, 5), /lobby/);
  assert.equal(room.viewFor(ben.id).nopeSeconds, 12);
  room.close();
});

test('a real Nope window lasts the chosen time when nobody taps anything', async () => {
  const room = newRoom({ nopeWindowMs: 600 });
  const ana = room.addHuman('Ana', 's1');
  const ben = room.addHuman('Ben', 's2');
  room.start(ana.id);
  rig(room.game, { hands: [['skip'], ['defuse']], deck: ['favor', 'exploding'] });
  room.afterChange();
  room.act(ana.id, { type: 'play', cardIds: [room.game.players[0].hand[0].id] });
  room.afterChange();
  await sleep(400);
  assert.equal(room.game.phase, 'nope', 'still open before the time is up');
  await sleep(350);
  assert.equal(room.game.phase, 'turn', 'closed once the time ran out');
  assert.equal(room.game.currentPlayer().id, ben.id);
  room.close();
});

test('Let it happen: closes early only after everyone who could answer has passed', async () => {
  const room = newRoom({ nopeWindowMs: 5000 });
  const ana = room.addHuman('Ana', 's1');
  const ben = room.addHuman('Ben', 's2');
  const cal = room.addHuman('Cal', 's3');
  room.start(ana.id);
  rig(room.game, { hands: [['skip', 'skip'], ['defuse'], ['defuse']], deck: ['favor', 'favor', 'exploding', 'exploding'] });
  room.afterChange();
  room.act(ana.id, { type: 'play', cardIds: [room.game.players[0].hand[0].id] });
  room.afterChange();
  const key = room.roundKey(room.game);
  assert.equal(room.passNope(ben.id, key), false, 'Cal has not decided yet');
  assert.equal(room.passNope(cal.id, 'stale:0'), false, 'a tap meant for an older card is ignored');
  assert.equal(room.passNope(ana.id, key), false, 'the player who played it is not asked');
  await sleep(150);
  assert.equal(room.game.phase, 'nope');
  assert.equal(room.viewFor(ben.id).youPassed, true);
  assert.equal(room.viewFor(cal.id).youPassed, false);
  const t0 = Date.now();
  assert.equal(room.passNope(cal.id, key), true);
  await sleep(150);
  assert.equal(room.game.phase, 'turn', 'everyone passed, so it went ahead right away');
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(room.game.currentPlayer().id, ben.id, 'the Skip took effect');
  assert.equal(room.passNope(ben.id, key), false, 'passing outside a Nope window does nothing');
  room.close();
});

test('a Nope starts a fresh round: earlier passes no longer count', async () => {
  const room = newRoom({ nopeWindowMs: 5000 });
  const ana = room.addHuman('Ana', 's1');
  const ben = room.addHuman('Ben', 's2');
  const cal = room.addHuman('Cal', 's3');
  room.start(ana.id);
  rig(room.game, { hands: [['attack'], ['nope', 'defuse'], ['defuse']], deck: ['favor', 'favor', 'exploding', 'exploding'] });
  room.afterChange();
  room.act(ana.id, { type: 'play', cardIds: [room.game.players[0].hand[0].id] });
  room.afterChange();
  room.passNope(cal.id, room.roundKey(room.game));
  room.act(ben.id, { type: 'nope' });
  room.afterChange();
  const key2 = room.roundKey(room.game);
  assert.equal(room.viewFor(cal.id).youPassed, false, 'Cal has to decide again after the Nope');
  assert.equal(room.passNope(cal.id, key2), false, 'Ana can still answer the Nope');
  assert.equal(room.passNope(ana.id, key2), true);
  await sleep(150);
  assert.equal(room.game.phase, 'turn');
  assert.equal(room.game.currentPlayer().id, ana.id, 'the Attack stayed cancelled');
  room.close();
});

test('closing early still gives a bot that decided to Nope its chance', async () => {
  const original = bot.wantsToNope;
  bot.wantsToNope = (g, id) => g.canNope(id); // this bot always Nopes when it can
  try {
    const room = newRoom({ nopeWindowMs: 5000, botNopeMinMs: 400, botNopeMaxMs: 400 });
    const ana = room.addHuman('Ana', 's1');
    const ben = room.addHuman('Ben', 's2');
    const b = room.addBot(ana.id);
    room.start(ana.id);
    rig(room.game, { hands: [['skip'], ['defuse'], ['nope']], deck: ['favor', 'favor', 'exploding', 'exploding'] });
    room.afterChange();
    room.act(ana.id, { type: 'play', cardIds: [room.game.players[0].hand[0].id] });
    room.afterChange();
    assert.equal(room.passNope(ben.id, room.roundKey(room.game)), true);
    await sleep(700);
    assert.equal(room.game.phase, 'nope', 'the bot Noped before the early close');
    assert.equal(room.game.pending.nopes, 1);
    assert.equal(room.game.pending.lastNoperId, b.id);
    room.close();
  } finally {
    bot.wantsToNope = original;
  }
});

test('people who drop out or are on autopilot do not hold up the window', async () => {
  const room = newRoom({ nopeWindowMs: 5000 });
  const ana = room.addHuman('Ana', 's1');
  const ben = room.addHuman('Ben', 's2');
  const cal = room.addHuman('Cal', 's3');
  room.start(ana.id);
  rig(room.game, { hands: [['skip'], ['defuse'], ['defuse']], deck: ['favor', 'favor', 'exploding', 'exploding'] });
  room.afterChange();
  room.act(ana.id, { type: 'play', cardIds: [room.game.players[0].hand[0].id] });
  room.afterChange();
  room.passNope(ben.id, room.roundKey(room.game));
  room.onDisconnect(cal.id);
  room.afterChange();
  await sleep(150);
  assert.equal(room.game.phase, 'turn', 'Cal dropped, so Ben passing was enough');
  room.close();
});

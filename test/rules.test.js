'use strict';

// One test per statement on the official rule sheets (Original Edition 2023
// printing and Party Pack 2023 printing), so a rules check is repeatable.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, GameError } = require('../src/engine');
const { CLASSIC, PARTY_PAW, PARTY_NO_PAW, PARTY_BOMBS, CHICKENS } = require('../src/cards');
const { seededRng } = require('../src/rng');

const NAMES = ['Ana', 'Ben', 'Cal', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo'];

function makeGame(mode, n, seed = 1) {
  const players = NAMES.slice(0, n).map((name, i) => ({ id: `p${i}`, name }));
  return new Game({ mode, players, rng: seededRng(seed), firstIndex: 0 });
}

function rig(game, { hands, deck, current = 0 }) {
  let id = 5000;
  const mk = (type) => ({ id: ++id, type });
  game.players.forEach((p, i) => {
    p.hand = (hands[i] || []).map(mk);
    p.known = [];
    p.alive = true;
    p.peek = null;
  });
  game.drawPile = deck.map(mk);
  game.discard = [];
  game.removed = [];
  game.current = current;
  game.turnsLeft = 1;
  game.isVictim = false;
  game.phase = 'turn';
  game.pending = null;
  game.prompt = null;
  game.totalCards = id - 5000;
  return game;
}

const idsOf = (p, type) => p.hand.filter((c) => c.type === type).map((c) => c.id);
const countByType = (cards) => cards.reduce((m, c) => ({ ...m, [c.type]: (m[c.type] || 0) + 1 }), {});
const inPlay = (g) => countByType([...g.drawPile, ...g.players.flatMap((p) => p.hand)]);

// ---------- card lists, straight from the field guides ----------

test('Original Edition field guide: exact card counts', () => {
  const official = {
    exploding: 4, defuse: 6, nope: 5, attack: 4, skip: 4, favor: 4, shuffle: 4, see_future: 5,
  };
  for (const [t, n] of Object.entries(official)) assert.equal(CLASSIC[t], n, t);
  assert.equal(CHICKENS.length, 5, 'five kinds of cat card');
  for (const c of CHICKENS) assert.equal(CLASSIC[c], 4, `${c}: 4 of each`);
  for (const t of ['targeted_attack', 'alter_future', 'draw_bottom', 'feral']) assert.equal(CLASSIC[t], undefined);
});

test('Party Pack field guide: exact counts with and without paw prints', () => {
  const official = {
    // type: [with paw, without paw]
    defuse: [3, 7], attack: [2, 3], targeted_attack: [2, 3], skip: [4, 6], see_future: [3, 3],
    alter_future: [2, 4], shuffle: [2, 4], draw_bottom: [3, 4], favor: [2, 4], nope: [4, 5], feral: [2, 4],
  };
  for (const [t, [paw, noPaw]] of Object.entries(official)) {
    assert.equal(PARTY_PAW[t], paw, `${t} with paw`);
    assert.equal(PARTY_NO_PAW[t], noPaw, `${t} without paw`);
  }
  for (const c of CHICKENS) {
    assert.equal(PARTY_PAW[c], 3, `${c}: 3 of each with paw`);
    assert.equal(PARTY_NO_PAW[c], 4, `${c}: 4 of each without paw`);
  }
  assert.equal(PARTY_BOMBS, 9);
});

test('Classic setup: 1 Defuse each, 2 spare Defuses back (1 with 5 players), one fewer bomb than players', () => {
  for (let n = 2; n <= 5; n++) {
    const g = makeGame('classic', n, 11 * n);
    const got = inPlay(g);
    const expected = { ...CLASSIC, exploding: n - 1, defuse: n + Math.min(2, 6 - n) };
    assert.deepEqual(got, expected, `${n} players`);
  }
});

test('Party Pack setup: paw cards for 2-3, no-paw cards for 4-7, everything for 8-10, all spare Defuses back', () => {
  for (let n = 2; n <= 10; n++) {
    const g = makeGame('party', n, 13 * n);
    const expected = {};
    const sets = n <= 3 ? [PARTY_PAW] : n <= 7 ? [PARTY_NO_PAW] : [PARTY_PAW, PARTY_NO_PAW];
    for (const set of sets) for (const [t, k] of Object.entries(set)) expected[t] = (expected[t] || 0) + k;
    expected.exploding = n - 1;
    assert.deepEqual(inPlay(g), expected, `${n} players`);
  }
});

test('everyone starts with 7 cards plus 1 Defuse, and nobody starts with a bomb', () => {
  for (const [mode, max] of [['classic', 5], ['party', 10]]) {
    for (let n = 2; n <= max; n++) {
      const g = makeGame(mode, n, n);
      for (const p of g.players) {
        assert.equal(p.hand.length, 8);
        assert.ok(p.hand.some((c) => c.type === 'defuse'));
        assert.ok(!p.hand.some((c) => c.type === 'exploding'));
      }
    }
  }
});

// ---------- turns ----------

test('play as many cards as you like, then draw; there is no hand limit', () => {
  const g = rig(makeGame('classic', 2), {
    hands: [['favor', 'favor', 'favor', 'see_future', 'shuffle'], ['skip', 'nope', 'attack', 'defuse', 'favor', 'shuffle']],
    deck: ['skip', 'exploding', 'favor'],
  });
  for (let i = 0; i < 3; i++) {
    g.play('p0', [idsOf(g.players[0], 'favor')[0]], { targetId: 'p1' });
    g.resolvePending();
    g.giveFavor('p1', g.players[1].hand[0].id);
  }
  g.play('p0', idsOf(g.players[0], 'see_future'));
  g.resolvePending();
  assert.equal(g.currentPlayer().id, 'p0', 'still my turn after 4 cards');
  g.draw('p0');
  assert.equal(g.players[0].hand.length, 5, '5 cards - 4 played + 3 received + 1 drawn');
  assert.equal(g.currentPlayer().id, 'p1');
});

test('Exploding Chickens and Defuses cannot be Noped: no Nope window opens for them', () => {
  const g = rig(makeGame('classic', 3), { hands: [['defuse'], ['nope'], ['nope']], deck: ['exploding', 'skip', 'exploding'] });
  g.draw('p0');
  assert.equal(g.phase, 'defuse', 'straight to hiding the bomb, no Nope window');
  assert.throws(() => g.nope('p1'), GameError);
});

// ---------- Nope ----------

test('Nope stops a Favor before any card is given', () => {
  const g = rig(makeGame('classic', 3), { hands: [['favor'], ['nope', 'defuse'], []], deck: ['skip', 'exploding', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'favor'), { targetId: 'p1' });
  g.nope('p1');
  g.resolvePending();
  assert.equal(g.phase, 'turn');
  assert.deepEqual(g.players[1].hand.map((c) => c.type), ['defuse']);
  assert.equal(g.players[0].hand.length, 0);
});

test('Nope stops See the Future: nothing is revealed', () => {
  const g = rig(makeGame('classic', 3), { hands: [['see_future'], ['nope'], []], deck: ['exploding', 'skip', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'see_future'));
  g.nope('p1');
  g.resolvePending();
  assert.equal(g.players[0].peek, null);
  assert.deepEqual(g.players[0].known, []);
});

test('Nope stops Alter the Future: no rearranging', () => {
  const g = rig(makeGame('party', 3), { hands: [['alter_future'], ['nope'], []], deck: ['exploding', 'skip', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'alter_future'));
  g.nope('p1');
  g.resolvePending();
  assert.equal(g.phase, 'turn');
  assert.equal(g.prompt, null);
});

test('Nope stops a Targeted Attack and a Skip', () => {
  const g = rig(makeGame('party', 3), { hands: [['targeted_attack', 'skip'], ['nope', 'nope'], []], deck: ['skip', 'skip', 'exploding', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'targeted_attack'), { targetId: 'p2' });
  g.nope('p1');
  g.resolvePending();
  assert.equal(g.currentPlayer().id, 'p0');
  assert.equal(g.turnsLeft, 1);
  g.play('p0', idsOf(g.players[0], 'skip'));
  g.nope('p1');
  g.resolvePending();
  assert.equal(g.currentPlayer().id, 'p0', 'a Noped Skip means you still have to draw');
  assert.throws(() => g.nope('p1'), GameError);
});

test('Noped cards are lost in the discard pile', () => {
  const g = rig(makeGame('classic', 2), { hands: [['shuffle'], ['nope']], deck: ['skip', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'shuffle'));
  g.nope('p1');
  g.resolvePending();
  assert.deepEqual(g.discard.map((c) => c.type), ['shuffle', 'nope']);
  assert.deepEqual(g.drawPile.map((c) => c.type), ['skip', 'exploding'], 'the shuffle never happened');
});

// ---------- special combos ----------

test('Two of a Kind works with any matching titles and ignores what the cards say', () => {
  const g = rig(makeGame('classic', 2), { hands: [['shuffle', 'shuffle'], ['defuse']], deck: ['skip', 'nope', 'favor', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'shuffle'), { targetId: 'p1' });
  g.resolvePending();
  assert.deepEqual(g.players[0].hand.map((c) => c.type), ['defuse'], 'stole the only card');
  assert.deepEqual(g.drawPile.map((c) => c.type), ['skip', 'nope', 'favor', 'exploding'], 'deck was not shuffled');
});

test('Three of a Kind ignores what the cards say (three Attacks do not attack)', () => {
  const g = rig(makeGame('classic', 2), { hands: [['attack', 'attack', 'attack'], ['skip', 'defuse']], deck: ['skip', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'attack'), { targetId: 'p1', namedType: 'defuse' });
  g.resolvePending();
  assert.equal(g.currentPlayer().id, 'p0', 'no attack happened');
  assert.equal(g.turnsLeft, 1);
  assert.deepEqual(g.players[0].hand.map((c) => c.type), ['defuse']);
});

test('cat cards cannot be played alone, and different cats do not pair', () => {
  const g = rig(makeGame('classic', 2), { hands: [['c_rubber', 'c_nugget'], ['skip']], deck: ['skip', 'exploding'] });
  assert.throws(() => g.play('p0', [idsOf(g.players[0], 'c_rubber')[0]]), GameError);
  assert.throws(() => g.play('p0', g.players[0].hand.map((c) => c.id), { targetId: 'p1' }), GameError);
});

// ---------- attacks ----------

test('rulebook example: Attack on an Attack means 4 turns; Attack on the second turn means 3', () => {
  const g = rig(makeGame('classic', 3), { hands: [['attack'], ['attack'], []], deck: ['skip', 'skip', 'skip', 'exploding', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'attack'));
  g.resolvePending();
  g.play('p1', idsOf(g.players[1], 'attack'));
  g.resolvePending();
  assert.deepEqual([g.currentPlayer().id, g.turnsLeft], ['p2', 4]);

  const h = rig(makeGame('classic', 3), { hands: [['attack'], ['attack'], []], deck: ['skip', 'skip', 'skip', 'exploding', 'exploding'] });
  h.play('p0', idsOf(h.players[0], 'attack'));
  h.resolvePending();
  h.draw('p1');
  h.play('p1', idsOf(h.players[1], 'attack'));
  h.resolvePending();
  assert.deepEqual([h.currentPlayer().id, h.turnsLeft], ['p2', 3]);
});

test('rulebook: a Skip against an Attack ends only 1 of the 2 turns; 2 Skips end both', () => {
  const g = rig(makeGame('classic', 3), { hands: [['attack'], ['skip', 'skip'], []], deck: ['skip', 'exploding', 'exploding'] });
  g.play('p0', idsOf(g.players[0], 'attack'));
  g.resolvePending();
  g.play('p1', [idsOf(g.players[1], 'skip')[0]]);
  g.resolvePending();
  assert.deepEqual([g.currentPlayer().id, g.turnsLeft], ['p1', 1]);
  g.play('p1', idsOf(g.players[1], 'skip'));
  g.resolvePending();
  assert.deepEqual([g.currentPlayer().id, g.turnsLeft], ['p2', 1]);
});

test('Draw from the Bottom while attacked uses up one of the turns', () => {
  const g = rig(makeGame('party', 3), { hands: [['attack'], ['draw_bottom'], []], deck: ['skip', 'exploding', 'exploding', 'favor'] });
  g.play('p0', idsOf(g.players[0], 'attack'));
  g.resolvePending();
  g.play('p1', idsOf(g.players[1], 'draw_bottom'));
  g.resolvePending();
  assert.deepEqual(g.players[1].hand.map((c) => c.type), ['favor']);
  assert.deepEqual([g.currentPlayer().id, g.turnsLeft], ['p1', 1]);
});

// ---------- explosions ----------

test('Defuse: you pick the exact spot, without seeing the other cards, and your turn ends', () => {
  const g = rig(makeGame('classic', 3), { hands: [['defuse'], [], []], deck: ['exploding', 'skip', 'favor', 'shuffle', 'exploding'] });
  g.draw('p0');
  const view = g.viewFor('p0');
  assert.equal(view.prompt.deckCount, 4, 'you are told how many cards there are');
  assert.equal(view.prompt.cards, undefined, 'but you do not see them');
  g.placeDefused('p0', 2);
  assert.equal(g.drawPile[2].type, 'exploding');
  assert.equal(g.currentPlayer().id, 'p1');
});

test('exploding: your cards leave the game and the bomb stays out', () => {
  const g = rig(makeGame('classic', 3), { hands: [['skip', 'favor'], [], []], deck: ['exploding', 'skip', 'exploding'] });
  g.draw('p0');
  assert.equal(g.players[0].alive, false);
  assert.equal(g.drawPile.filter((c) => c.type === 'exploding').length, 1);
  assert.ok(g.removed.some((c) => c.type === 'skip') && g.removed.some((c) => c.type === 'favor'));
});

// ---------- input safety ----------

test('malformed inputs are rejected instead of guessed', () => {
  const g = rig(makeGame('classic', 3), { hands: [['defuse', 'skip'], ['nope'], []], deck: ['exploding', 'skip', 'exploding'] });
  const skipId = idsOf(g.players[0], 'skip')[0];
  assert.throws(() => g.play('p0', [true]), GameError);
  assert.throws(() => g.play('p0', [skipId + 0.5]), GameError);
  assert.throws(() => g.play('p0', [null]), GameError);
  assert.throws(() => g.play('p0', [{}]), GameError);
  g.draw('p0');
  for (const bad of [null, '', true, [], 1.5, -1, '1e1', ' 2', 'top', undefined]) {
    assert.throws(() => g.placeDefused('p0', bad), GameError, `position ${JSON.stringify(bad)}`);
  }
  assert.equal(g.phase, 'defuse', 'still waiting for a real position');
  g.placeDefused('p0', '1');
  assert.equal(g.drawPile[1].type, 'exploding', 'digit strings still work');
});

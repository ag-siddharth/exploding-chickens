'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, GameError, comboTypeOf } = require('../src/engine');
const { buildSetup, CLASSIC, PARTY_PAW, PARTY_NO_PAW } = require('../src/cards');
const { seededRng } = require('../src/rng');

const NAMES = ['Ana', 'Ben', 'Cal', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo'];

function makeGame(mode = 'classic', n = 3, seed = 1) {
  const players = NAMES.slice(0, n).map((name, i) => ({ id: `p${i}`, name }));
  return new Game({ mode, players, rng: seededRng(seed), firstIndex: 0 });
}

// Replace the whole table with a known position. deck[0] is the top card.
function rig(game, { hands, deck, current = 0, turnsLeft = 1, isVictim = false }) {
  let id = 1000;
  const mk = (type) => ({ id: ++id, type });
  game.players.forEach((p, i) => {
    p.hand = (hands[i] || []).map(mk);
    p.known = [];
    p.alive = true;
    p.notices = [];
    p.peek = null;
  });
  game.drawPile = deck.map(mk);
  game.discard = [];
  game.removed = [];
  game.current = current;
  game.turnsLeft = turnsLeft;
  game.isVictim = isVictim;
  game.phase = 'turn';
  game.pending = null;
  game.prompt = null;
  game.winnerId = null;
  game.totalCards = id - 1000;
  return game;
}

const ids = (p, type) => p.hand.filter((c) => c.type === type).map((c) => c.id);
const handTypes = (p) => p.hand.map((c) => c.type).sort();

function playAndResolve(g, pid, cardIds, opts) {
  g.play(pid, cardIds, opts);
  return g.resolvePending();
}

// ---------- setup ----------

test('classic setup matches the rulebook for 2-5 players', () => {
  const total = Object.values(CLASSIC).reduce((a, b) => a + b, 0);
  assert.equal(total, 56);
  for (let n = 2; n <= 5; n++) {
    for (let seed = 1; seed <= 20; seed++) {
      const g = makeGame('classic', n, seed);
      for (const p of g.players) {
        assert.equal(p.hand.length, 8, 'everyone starts with 7 cards + 1 Defuse');
        assert.ok(p.hand.some((c) => c.type === 'defuse'));
        assert.ok(!p.hand.some((c) => c.type === 'exploding'));
      }
      const bombs = g.drawPile.filter((c) => c.type === 'exploding').length;
      assert.equal(bombs, n - 1, 'one fewer bomb than players');
      const extraBack = Math.min(2, 6 - n);
      const defusesInPlay = g.drawPile.filter((c) => c.type === 'defuse').length
        + g.players.reduce((a, p) => a + p.hand.filter((c) => c.type === 'defuse').length, 0);
      assert.equal(defusesInPlay, n + extraBack, 'only 2 spare Defuses go back (1 with 5 players)');
      assert.equal(g.drawPile.length, 56 - 4 - 6 + extraBack - 7 * n + (n - 1));
      assert.equal(g.totalCards, 56);
      g.checkInvariants();
    }
  }
});

test('party pack uses paw-print cards by player count', () => {
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  assert.equal(sum(PARTY_PAW), 44);
  assert.equal(sum(PARTY_NO_PAW), 67);
  assert.equal(sum(PARTY_PAW) + sum(PARTY_NO_PAW) + 9, 120, '120 cards in the box');
  for (let n = 2; n <= 10; n++) {
    const set = n <= 3 ? sum(PARTY_PAW) : n <= 7 ? sum(PARTY_NO_PAW) : sum(PARTY_PAW) + sum(PARTY_NO_PAW);
    const setDefuses = n <= 3 ? 3 : n <= 7 ? 7 : 10;
    for (let seed = 1; seed <= 10; seed++) {
      const g = makeGame('party', n, seed);
      for (const p of g.players) {
        assert.equal(p.hand.length, 8);
        assert.ok(p.hand.some((c) => c.type === 'defuse'));
      }
      assert.equal(g.drawPile.filter((c) => c.type === 'exploding').length, n - 1);
      const defusesInPlay = g.drawPile.filter((c) => c.type === 'defuse').length
        + g.players.reduce((a, p) => a + p.hand.filter((c) => c.type === 'defuse').length, 0);
      assert.equal(defusesInPlay, setDefuses, 'all spare Defuses go back in the Party Pack');
      assert.equal(g.drawPile.length, set - n - 7 * n + (n - 1));
      assert.equal(g.totalCards, 120);
      g.checkInvariants();
    }
  }
});

test('mode player limits are enforced', () => {
  assert.throws(() => buildSetup('classic', 6, seededRng(1)));
  assert.throws(() => buildSetup('classic', 1, seededRng(1)));
  assert.throws(() => buildSetup('party', 11, seededRng(1)));
  assert.doesNotThrow(() => buildSetup('party', 10, seededRng(1)));
});

test('classic deck has no Party Pack cards', () => {
  const g = makeGame('classic', 4, 3);
  const all = [...g.drawPile, ...g.players.flatMap((p) => p.hand)];
  for (const t of ['targeted_attack', 'alter_future', 'draw_bottom', 'feral']) {
    assert.ok(!all.some((c) => c.type === t), `${t} should not be in Classic`);
  }
  assert.ok(!g.nameableTypes().includes('feral'));
  assert.ok(makeGame('party', 4, 3).nameableTypes().includes('feral'));
});

// ---------- basic turns ----------

test('drawing a safe card ends the turn', () => {
  const g = rig(makeGame(), { hands: [['skip'], ['nope'], []], deck: ['favor', 'exploding', 'shuffle', 'exploding'] });
  g.draw('p0');
  assert.deepEqual(handTypes(g.players[0]), ['favor', 'skip']);
  assert.equal(g.currentPlayer().id, 'p1');
  assert.equal(g.turnsLeft, 1);
  g.checkInvariants();
});

test('only the current player can act, and not during a Nope window', () => {
  const g = rig(makeGame(), { hands: [['skip', 'attack'], ['skip'], []], deck: ['favor', 'exploding', 'exploding'] });
  assert.throws(() => g.draw('p1'), GameError);
  assert.throws(() => g.play('p1', ids(g.players[1], 'skip')), GameError);
  g.play('p0', ids(g.players[0], 'skip'));
  assert.throws(() => g.draw('p0'), /Nope/);
  assert.throws(() => g.play('p0', ids(g.players[0], 'attack')), GameError);
});

test('cards that cannot be played on their own are rejected', () => {
  const g = rig(makeGame(), {
    hands: [['nope', 'defuse', 'c_rubber', 'c_disco', 'skip'], ['skip'], []],
    deck: ['favor', 'exploding', 'exploding'],
  });
  const p = g.players[0];
  assert.throws(() => g.play('p0', ids(p, 'nope')), /Nope/);
  assert.throws(() => g.play('p0', ids(p, 'defuse')), /Defuse/);
  assert.throws(() => g.play('p0', ids(p, 'c_rubber')), /pair/);
  assert.throws(() => g.play('p0', [...ids(p, 'c_rubber'), ...ids(p, 'c_disco')], { targetId: 'p1' }), /match/);
  assert.throws(() => g.play('p0', [9999]), /hand/);
  assert.throws(() => g.play('p0', [ids(p, 'skip')[0], ids(p, 'skip')[0]]), /once/);
  assert.throws(() => g.play('p0', []), GameError);
  assert.throws(() => g.play('p0', 'nonsense'), GameError);
  assert.equal(g.phase, 'turn', 'nothing was played');
  assert.equal(p.hand.length, 5);
});

// ---------- attacks ----------

test('Attack gives the next player 2 turns', () => {
  const g = rig(makeGame(), { hands: [['attack'], [], []], deck: ['skip', 'skip', 'skip', 'exploding', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'attack'));
  assert.equal(g.currentPlayer().id, 'p1');
  assert.equal(g.turnsLeft, 2);
  assert.equal(g.isVictim, true);
  g.draw('p1');
  assert.equal(g.currentPlayer().id, 'p1', 'still Ben after the first of two turns');
  assert.equal(g.turnsLeft, 1);
  g.draw('p1');
  assert.equal(g.currentPlayer().id, 'p2');
  assert.equal(g.turnsLeft, 1);
  assert.equal(g.isVictim, false);
});

test('attacks stack: attacking back immediately gives the next player 4 turns', () => {
  const g = rig(makeGame(), { hands: [['attack'], ['attack'], []], deck: ['skip', 'skip', 'exploding', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'attack'));
  playAndResolve(g, 'p1', ids(g.players[1], 'attack'));
  assert.equal(g.currentPlayer().id, 'p2');
  assert.equal(g.turnsLeft, 4);
});

test('attacks stack: attacking back on the second turn gives 3 turns', () => {
  const g = rig(makeGame(), { hands: [['attack'], ['attack'], []], deck: ['skip', 'skip', 'exploding', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'attack'));
  g.draw('p1');
  assert.equal(g.turnsLeft, 1);
  playAndResolve(g, 'p1', ids(g.players[1], 'attack'));
  assert.equal(g.currentPlayer().id, 'p2');
  assert.equal(g.turnsLeft, 3);
});

test('a Skip only clears one attacked turn', () => {
  const g = rig(makeGame(), { hands: [['attack'], ['skip', 'skip'], []], deck: ['shuffle', 'exploding', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'attack'));
  playAndResolve(g, 'p1', [ids(g.players[1], 'skip')[0]]);
  assert.equal(g.currentPlayer().id, 'p1');
  assert.equal(g.turnsLeft, 1);
  playAndResolve(g, 'p1', ids(g.players[1], 'skip'));
  assert.equal(g.currentPlayer().id, 'p2');
  assert.equal(g.turnsLeft, 1);
});

test('Targeted Attack picks any player, and play continues from them', () => {
  const g = rig(makeGame('party', 4), {
    hands: [['targeted_attack'], [], [], []],
    deck: ['skip', 'skip', 'skip', 'exploding', 'exploding', 'exploding'],
  });
  playAndResolve(g, 'p0', ids(g.players[0], 'targeted_attack'), { targetId: 'p2' });
  assert.equal(g.currentPlayer().id, 'p2');
  assert.equal(g.turnsLeft, 2);
  g.draw('p2');
  g.draw('p2');
  assert.equal(g.currentPlayer().id, 'p3', 'next player after the target');
});

test('Targeted Attack can target yourself and stacks like an Attack', () => {
  const g = rig(makeGame('party', 3), {
    hands: [['targeted_attack'], ['attack'], ['targeted_attack']],
    deck: ['skip', 'skip', 'exploding', 'exploding'],
  });
  playAndResolve(g, 'p0', ids(g.players[0], 'targeted_attack'), { targetId: 'p0' });
  assert.equal(g.currentPlayer().id, 'p0');
  assert.equal(g.turnsLeft, 2);
  // A victim attacking with a Targeted Attack stacks too
  const g2 = rig(makeGame('party', 3), {
    hands: [['attack'], ['targeted_attack'], []],
    deck: ['skip', 'skip', 'exploding', 'exploding'],
  });
  playAndResolve(g2, 'p0', ids(g2.players[0], 'attack'));
  playAndResolve(g2, 'p1', ids(g2.players[1], 'targeted_attack'), { targetId: 'p0' });
  assert.equal(g2.currentPlayer().id, 'p0');
  assert.equal(g2.turnsLeft, 4);
});

// ---------- Nope ----------

test('Nope cancels a card, and a second Nope brings it back', () => {
  const g = rig(makeGame(), { hands: [['attack', 'nope'], ['nope'], ['nope']], deck: ['skip', 'exploding', 'exploding'] });
  g.play('p0', ids(g.players[0], 'attack'));
  assert.equal(g.canNope('p0'), false, "can't Nope your own card while it's going ahead");
  assert.equal(g.canNope('p1'), true);
  g.nope('p1');
  assert.equal(g.canNope('p1'), false, "can't Nope your own Nope");
  assert.throws(() => g.nope('p1'), GameError);
  assert.equal(g.canNope('p0'), true, 'the attacker can Nope the Nope');
  const r = g.resolvePending();
  assert.equal(r.noped, true);
  assert.equal(g.currentPlayer().id, 'p0', 'still my turn after my Attack was Noped');
  assert.equal(g.turnsLeft, 1);
  assert.ok(g.discard.some((c) => c.type === 'attack'), 'Noped cards stay in the discard pile');

  const g2 = rig(makeGame(), { hands: [['attack', 'nope'], ['nope'], ['nope']], deck: ['skip', 'exploding', 'exploding'] });
  g2.play('p0', ids(g2.players[0], 'attack'));
  g2.nope('p1');
  g2.nope('p0');
  assert.equal(g2.pending.nopes, 2);
  g2.nope('p2');
  assert.equal(g2.pending.nopes, 3);
  assert.throws(() => g2.nope('p1'), /don't have/, 'Ben used his only Nope');
  assert.equal(g2.resolvePending().noped, true);
});

test('Yup chain resolves by parity', () => {
  const g = rig(makeGame(), { hands: [['attack', 'nope'], ['nope', 'nope'], ['nope']], deck: ['skip', 'exploding', 'exploding'] });
  g.play('p0', ids(g.players[0], 'attack'));
  g.nope('p1'); // off
  g.nope('p0'); // on
  g.nope('p2'); // off
  g.nope('p1'); // on
  assert.equal(g.pending.nopes, 4);
  const r = g.resolvePending();
  assert.equal(r.noped, false);
  assert.equal(g.currentPlayer().id, 'p1');
  assert.equal(g.turnsLeft, 2);
  assert.throws(() => g.nope('p2'), GameError, 'no Nope outside a Nope window');
});

test('Nope can stop a pair', () => {
  const g = rig(makeGame(), { hands: [['c_egg', 'c_egg'], ['nope', 'defuse'], []], deck: ['skip', 'exploding', 'exploding'] });
  g.play('p0', ids(g.players[0], 'c_egg'), { targetId: 'p1' });
  g.nope('p1');
  g.resolvePending();
  assert.deepEqual(handTypes(g.players[1]), ['defuse']);
  assert.equal(g.players[0].hand.length, 0);
});

// ---------- Favor and combos ----------

test('Favor: the target chooses which card to give', () => {
  const g = rig(makeGame(), { hands: [['favor'], ['defuse', 'c_nugget'], []], deck: ['skip', 'exploding', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'favor'), { targetId: 'p1' });
  assert.equal(g.phase, 'favor');
  assert.equal(g.prompt.playerId, 'p1');
  assert.throws(() => g.giveFavor('p0', 1), GameError, 'only the target answers');
  assert.throws(() => g.giveFavor('p1', 99999), GameError);
  g.giveFavor('p1', ids(g.players[1], 'c_nugget')[0]);
  assert.deepEqual(handTypes(g.players[0]), ['c_nugget']);
  assert.deepEqual(handTypes(g.players[1]), ['defuse']);
  assert.equal(g.phase, 'turn');
  assert.equal(g.currentPlayer().id, 'p0', 'Favor does not end the turn');
});

test('targets must be valid', () => {
  const g = rig(makeGame(), { hands: [['favor', 'c_egg', 'c_egg'], [], ['skip']], deck: ['skip', 'exploding', 'exploding'] });
  assert.throws(() => g.play('p0', ids(g.players[0], 'favor'), { targetId: 'p1' }), /no cards/);
  assert.throws(() => g.play('p0', ids(g.players[0], 'favor'), { targetId: 'p0' }), /another/);
  assert.throws(() => g.play('p0', ids(g.players[0], 'favor'), { targetId: 'zzz' }), /Pick a player/);
  assert.throws(() => g.play('p0', ids(g.players[0], 'favor'), {}), /Pick a player/);
  g.players[2].alive = false;
  g.players[2].hand = [];
  assert.throws(() => g.play('p0', ids(g.players[0], 'c_egg'), { targetId: 'p2' }), /out/);
});

test('a pair steals a random card', () => {
  const g = rig(makeGame(), { hands: [['c_rubber', 'c_rubber'], ['defuse'], []], deck: ['skip', 'exploding', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'c_rubber'), { targetId: 'p1' });
  assert.deepEqual(handTypes(g.players[0]), ['defuse']);
  assert.equal(g.players[1].hand.length, 0);
});

test('combo matching rules, including Wild Chickens', () => {
  assert.equal(comboTypeOf(['c_rubber', 'feral']), 'c_rubber');
  assert.equal(comboTypeOf(['feral', 'feral']), 'feral');
  assert.equal(comboTypeOf(['feral', 'c_egg', 'feral']), 'c_egg');
  assert.equal(comboTypeOf(['c_egg', 'c_egg', 'feral']), 'c_egg');
  assert.equal(comboTypeOf(['skip', 'skip']), 'skip', 'any two cards with the same title');
  assert.equal(comboTypeOf(['skip', 'skip', 'skip']), 'skip');
  assert.equal(comboTypeOf(['c_rubber', 'c_disco']), null);
  assert.equal(comboTypeOf(['c_rubber', 'c_disco', 'feral']), null);
  assert.equal(comboTypeOf(['skip', 'feral']), null, 'Wild Chicken never stands in for an action card');
  assert.equal(comboTypeOf(['skip']), null);
});

test('three of a kind: named card is handed over if they have it', () => {
  const g = rig(makeGame(), { hands: [['c_egg', 'c_egg', 'feral'], ['defuse', 'skip'], []], deck: ['skip', 'exploding', 'exploding'] });
  assert.throws(() => g.play('p0', g.players[0].hand.map((c) => c.id), { targetId: 'p1' }), /Name/);
  assert.throws(() => g.play('p0', g.players[0].hand.map((c) => c.id), { targetId: 'p1', namedType: 'exploding' }), /Name/);
  playAndResolve(g, 'p0', g.players[0].hand.map((c) => c.id), { targetId: 'p1', namedType: 'defuse' });
  assert.deepEqual(handTypes(g.players[0]), ['defuse']);
  assert.deepEqual(handTypes(g.players[1]), ['skip']);

  const g2 = rig(makeGame(), { hands: [['skip', 'skip', 'skip'], ['nope'], []], deck: ['skip', 'exploding', 'exploding'] });
  playAndResolve(g2, 'p0', g2.players[0].hand.map((c) => c.id), { targetId: 'p1', namedType: 'defuse' });
  assert.equal(g2.players[0].hand.length, 0, 'nothing taken when they do not have it');
  assert.deepEqual(handTypes(g2.players[1]), ['nope']);
});

// ---------- explosions ----------

test('Defuse saves you and you choose where the bomb goes', () => {
  const g = rig(makeGame(), { hands: [['defuse', 'skip'], [], []], deck: ['exploding', 'shuffle', 'favor', 'exploding'] });
  g.draw('p0');
  assert.equal(g.phase, 'defuse');
  assert.equal(g.prompt.playerId, 'p0');
  assert.ok(g.discard.some((c) => c.type === 'defuse'), 'Defuse is used up');
  assert.equal(g.bombsInPlay(), 2);
  g.checkInvariants();
  assert.throws(() => g.placeDefused('p1', 0), GameError);
  assert.throws(() => g.placeDefused('p0', 99), GameError);
  assert.throws(() => g.placeDefused('p0', -1), GameError);
  g.placeDefused('p0', 0);
  assert.equal(g.drawPile[0].type, 'exploding');
  assert.equal(g.currentPlayer().id, 'p1', 'turn is over after defusing');
  assert.equal(g.players[0].known[0], 'exploding', 'I know where I hid it');
  assert.equal(g.players[1].known.length, 0, 'nobody else does');
  g.checkInvariants();
});

test('no Defuse: you explode, your cards leave the game, and the turn moves on', () => {
  const g = rig(makeGame(), { hands: [['skip', 'nope'], ['skip'], ['shuffle']], deck: ['exploding', 'favor', 'skip', 'exploding'] });
  g.draw('p0');
  assert.equal(g.players[0].alive, false);
  assert.equal(g.players[0].hand.length, 0);
  assert.equal(g.currentPlayer().id, 'p1');
  assert.equal(g.phase, 'turn');
  g.checkInvariants();
  // play skips the dead player
  g.draw('p1');
  assert.equal(g.currentPlayer().id, 'p2');
  g.draw('p2');
  assert.equal(g.currentPlayer().id, 'p1', 'Ana is skipped');
});

test('last player standing wins', () => {
  const g = rig(makeGame('classic', 2), { hands: [['skip'], ['nope']], deck: ['exploding', 'favor'] });
  g.draw('p0');
  assert.equal(g.phase, 'over');
  assert.equal(g.winnerId, 'p1');
  g.checkInvariants();
  assert.throws(() => g.draw('p1'), /over/);
});

test('exploding while attacked loses the remaining turns', () => {
  const g = rig(makeGame(), { hands: [['attack'], [], []], deck: ['exploding', 'skip', 'skip', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'attack'));
  assert.equal(g.turnsLeft, 2);
  g.draw('p1');
  assert.equal(g.players[1].alive, false);
  assert.equal(g.currentPlayer().id, 'p2');
  assert.equal(g.turnsLeft, 1);
  assert.equal(g.isVictim, false);
});

test('defusing while attacked: you still owe the other turn', () => {
  const g = rig(makeGame(), { hands: [['attack'], ['defuse'], []], deck: ['exploding', 'skip', 'skip', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'attack'));
  g.draw('p1');
  g.placeDefused('p1', 3);
  assert.equal(g.currentPlayer().id, 'p1');
  assert.equal(g.turnsLeft, 1);
});

// ---------- deck cards ----------

test('Draw from the Bottom takes the bottom card and ends the turn', () => {
  const g = rig(makeGame('party', 3), { hands: [['draw_bottom'], [], []], deck: ['exploding', 'exploding', 'favor'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'draw_bottom'));
  assert.deepEqual(handTypes(g.players[0]), ['favor']);
  assert.equal(g.drawPile.length, 2);
  assert.equal(g.currentPlayer().id, 'p1');
});

test('Draw from the Bottom can blow you up too', () => {
  const g = rig(makeGame('party', 3), { hands: [['draw_bottom', 'defuse'], [], []], deck: ['skip', 'exploding', 'exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'draw_bottom'));
  assert.equal(g.phase, 'defuse');
  g.placeDefused('p0', 'random');
  assert.equal(g.drawPile.filter((c) => c.type === 'exploding').length, 2);
  assert.equal(g.currentPlayer().id, 'p1');
  g.checkInvariants();
});

test('See the Future shows only you the top 3 cards', () => {
  const g = rig(makeGame(), { hands: [['see_future'], [], []], deck: ['skip', 'exploding', 'favor', 'exploding', 'nope'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'see_future'));
  assert.deepEqual(g.players[0].peek.types, ['skip', 'exploding', 'favor']);
  assert.deepEqual(g.players[0].known, ['skip', 'exploding', 'favor']);
  assert.equal(g.players[1].peek, null);
  assert.equal(g.viewFor('p1').me.peek, null);
  assert.equal(g.currentPlayer().id, 'p0', 'does not end the turn');
  g.draw('p0');
  assert.deepEqual(g.players[0].known, ['exploding', 'favor'], 'knowledge shifts as cards are drawn');
});

test('See the Future with fewer than 3 cards left', () => {
  const g = rig(makeGame('classic', 2), { hands: [['see_future'], []], deck: ['exploding'] });
  playAndResolve(g, 'p0', ids(g.players[0], 'see_future'));
  assert.deepEqual(g.players[0].peek.types, ['exploding']);
});

test('Alter the Future reorders the top 3 cards', () => {
  const g = rig(makeGame('party', 3), { hands: [['alter_future'], [], []], deck: ['exploding', 'skip', 'favor', 'exploding', 'nope'] });
  g.players[1].known = ['exploding', 'skip', 'favor', 'exploding'];
  playAndResolve(g, 'p0', ids(g.players[0], 'alter_future'));
  assert.equal(g.phase, 'alter');
  const top = g.prompt.cardIds.slice();
  assert.equal(top.length, 3);
  assert.throws(() => g.alterFuture('p0', top.slice(0, 2)), GameError);
  assert.throws(() => g.alterFuture('p0', [top[0], top[0], top[1]]), GameError);
  assert.throws(() => g.alterFuture('p0', [top[0], top[1], 424242]), GameError);
  assert.throws(() => g.alterFuture('p1', top), GameError);
  g.alterFuture('p0', [top[2], top[1], top[0]]);
  assert.deepEqual(g.drawPile.slice(0, 3).map((c) => c.type), ['favor', 'skip', 'exploding']);
  assert.deepEqual(g.players[0].known.slice(0, 3), ['favor', 'skip', 'exploding']);
  assert.deepEqual(g.players[1].known, [null, null, null, 'exploding'], 'others lose track of the top 3 only');
  assert.equal(g.phase, 'turn');
  assert.equal(g.currentPlayer().id, 'p0');
});

test('Shuffle shuffles and wipes everyone’s knowledge of the deck', () => {
  const g = rig(makeGame(), { hands: [['shuffle'], [], []], deck: ['exploding', 'skip', 'favor', 'exploding', 'nope', 'attack'] });
  g.players[0].known = ['exploding'];
  g.players[1].known = ['exploding', 'skip'];
  playAndResolve(g, 'p0', ids(g.players[0], 'shuffle'));
  assert.equal(g.players[0].known.length, 0);
  assert.equal(g.players[1].known.length, 0);
  assert.equal(g.drawPile.length, 6);
});

// ---------- privacy ----------

test('views never reveal other hands or the deck order', () => {
  const g = rig(makeGame('party', 3), {
    hands: [['alter_future', 'defuse'], ['skip', 'nope'], ['favor']],
    deck: ['exploding', 'skip', 'favor', 'exploding'],
  });
  playAndResolve(g, 'p0', ids(g.players[0], 'alter_future'));
  const v0 = g.viewFor('p0');
  const v1 = g.viewFor('p1');
  assert.equal(v0.prompt.cards.length, 3, 'the rearranging player sees the cards');
  assert.equal(v1.prompt.cards, undefined, 'others do not');
  assert.deepEqual(v1.me.hand.map((c) => c.type).sort(), ['nope', 'skip']);
  const json = JSON.stringify(v1);
  assert.ok(!json.includes('drawPile'));
  assert.ok(!json.includes('"known"'));
  for (const p of v1.players) assert.deepEqual(Object.keys(p).sort(), ['alive', 'handCount', 'id', 'name']);
  const otherIds = [...g.players[0].hand, ...g.players[2].hand, ...g.drawPile].map((c) => c.id);
  for (const id of otherIds) assert.ok(!json.includes(`"id":${id},"type"`), `card ${id} leaked`);
});

test('the full engine survives a seeded game with every move checked', () => {
  const g = makeGame('party', 4, 7);
  let steps = 0;
  while (g.phase !== 'over' && steps < 3000) {
    if (g.phase === 'nope') g.resolvePending();
    else if (g.phase === 'favor') g.giveFavor(g.prompt.playerId, g.getPlayer(g.prompt.playerId).hand[0].id);
    else if (g.phase === 'defuse') g.placeDefused(g.prompt.playerId, 'random');
    else if (g.phase === 'alter') g.alterFuture(g.prompt.playerId, g.prompt.cardIds.slice().reverse());
    else g.draw(g.currentPlayer().id);
    g.checkInvariants();
    steps += 1;
  }
  assert.equal(g.phase, 'over');
});

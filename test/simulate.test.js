'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, GameError } = require('../src/engine');
const bot = require('../src/bot');
const { CARD_INFO } = require('../src/cards');
const { seededRng, shuffleInPlace, randInt } = require('../src/rng');

function players(n) {
  return Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` }));
}

// Plays a whole game with bot logic only, checking every invariant after every step.
function playBotGame(mode, n, seed, stats) {
  const rng = seededRng(seed);
  const g = new Game({ mode, players: players(n), rng });
  g.checkInvariants();
  let steps = 0;
  while (g.phase !== 'over') {
    steps += 1;
    if (steps > 20000) throw new Error(`${mode}/${n}/${seed}: game did not finish`);
    const act = g.whoMustAct();
    switch (act.kind) {
      case 'nope': {
        const order = shuffleInPlace(g.players.map((p) => p.id), rng);
        const noper = order.find((id) => bot.wantsToNope(g, id, rng));
        if (noper) {
          g.nope(noper);
          if (stats) stats.nopes += 1;
        } else {
          const r = g.resolvePending();
          if (stats && r.noped) stats.cancelled += 1;
        }
        break;
      }
      case 'turn': {
        const move = bot.chooseTurn(g, act.playerId, rng);
        if (move.type === 'play') {
          g.play(act.playerId, move.cardIds, { targetId: move.targetId, namedType: move.namedType });
          if (stats) {
            const key = g.pending.action;
            stats.plays[key] = (stats.plays[key] || 0) + 1;
          }
        } else {
          g.draw(act.playerId);
          if (stats) stats.draws += 1;
        }
        break;
      }
      case 'favor':
        g.giveFavor(act.playerId, bot.chooseFavorCard(g, act.playerId, rng));
        break;
      case 'defuse':
        g.placeDefused(act.playerId, bot.chooseDefusePosition(g, act.playerId, rng));
        if (stats) stats.defuses += 1;
        break;
      case 'alter':
        g.alterFuture(act.playerId, bot.chooseAlterOrder(g, act.playerId));
        break;
      default:
        throw new Error(`unexpected ${act.kind}`);
    }
    g.checkInvariants();
  }
  return { g, steps };
}

test('bots finish thousands of Classic games without breaking any rule', () => {
  const stats = { plays: {}, draws: 0, nopes: 0, cancelled: 0, defuses: 0 };
  const wins = {};
  let games = 0;
  let totalSteps = 0;
  for (let n = 2; n <= 5; n++) {
    for (let seed = 1; seed <= 250; seed++) {
      const { g, steps } = playBotGame('classic', n, seed * 7919 + n, stats);
      assert.equal(g.aliveCount(), 1);
      wins[`${n}:${g.winnerId}`] = (wins[`${n}:${g.winnerId}`] || 0) + 1;
      games += 1;
      totalSteps += steps;
    }
  }
  assert.equal(games, 1000);
  // Bots should actually use their cards, not just draw.
  for (const t of ['attack', 'skip', 'favor', 'shuffle', 'see_future', 'pair']) {
    assert.ok((stats.plays[t] || 0) > 50, `bots rarely play ${t}: ${stats.plays[t]}`);
  }
  assert.ok(stats.nopes > 100, 'bots use Nope');
  assert.ok(stats.defuses > 500, 'bots defuse');
  // No seat should win wildly more than its fair share in 4-player games (250 games each).
  for (let i = 0; i < 4; i++) {
    const w = wins[`4:p${i}`] || 0;
    assert.ok(w > 25 && w < 110, `seat ${i} won ${w}/250 four-player games`);
  }
  console.log(`classic: ${games} games, avg ${Math.round(totalSteps / games)} steps`, JSON.stringify(stats));
});

test('bots finish thousands of Party Pack games for every player count', () => {
  const stats = { plays: {}, draws: 0, nopes: 0, cancelled: 0, defuses: 0 };
  let games = 0;
  for (let n = 2; n <= 10; n++) {
    for (let seed = 1; seed <= 120; seed++) {
      const { g } = playBotGame('party', n, seed * 104729 + n, stats);
      assert.equal(g.aliveCount(), 1);
      games += 1;
    }
  }
  assert.equal(games, 1080);
  for (const t of ['targeted_attack', 'alter_future', 'draw_bottom', 'triple']) {
    assert.ok((stats.plays[t] || 0) > 30, `bots rarely play ${t}: ${stats.plays[t]}`);
  }
  console.log(`party: ${games} games`, JSON.stringify(stats));
});

// Random, mostly illegal moves from random players. The engine must reject
// bad moves with a GameError and never end up in a broken state.
function fuzzGame(mode, n, seed) {
  const rng = seededRng(seed);
  const g = new Game({ mode, players: players(n), rng });
  const types = Object.keys(CARD_INFO).concat(['junk', undefined]);
  const pidPool = g.players.map((p) => p.id).concat(['nobody', undefined]);
  const pick = (arr) => arr[randInt(rng, arr.length)];
  const anyCardId = () => {
    const all = [...g.drawPile, ...g.discard, ...g.removed, ...g.players.flatMap((p) => p.hand)];
    return rng() < 0.85 && all.length ? pick(all).id : pick([0, -1, 99999, 'x', null, 1.5]);
  };
  let accepted = 0;
  for (let i = 0; i < 3000 && g.phase !== 'over'; i++) {
    const pid = rng() < 0.6 && g.phase === 'turn' ? g.currentPlayer().id : pick(pidPool);
    const me = g.getPlayer(pid);
    const kind = pick(['play', 'play', 'play', 'draw', 'nope', 'nope', 'favor', 'defuse', 'alter', 'resolve', 'resolve']);
    try {
      switch (kind) {
        case 'play': {
          const count = 1 + randInt(rng, 3);
          const cardIds = [];
          for (let k = 0; k < count; k++) {
            cardIds.push(me && me.hand.length && rng() < 0.9 ? pick(me.hand).id : anyCardId());
          }
          g.play(pid, rng() < 0.05 ? 'garbage' : cardIds, { targetId: pick(pidPool), namedType: pick(types) });
          break;
        }
        case 'draw':
          g.draw(pid);
          break;
        case 'nope':
          g.nope(pid);
          break;
        case 'favor':
          g.giveFavor(g.prompt && rng() < 0.7 ? g.prompt.playerId : pid, me && me.hand.length && rng() < 0.7 ? pick(me.hand).id : anyCardId());
          break;
        case 'defuse': {
          const who = g.prompt && rng() < 0.7 ? g.prompt.playerId : pid;
          const pos = pick([randInt(rng, g.drawPile.length + 3) - 1, 'random', 'x', 2.5, null]);
          g.placeDefused(who, pos);
          break;
        }
        case 'alter': {
          const who = g.prompt && rng() < 0.7 ? g.prompt.playerId : pid;
          const order = g.prompt && g.prompt.cardIds && rng() < 0.6
            ? shuffleInPlace(g.prompt.cardIds.slice(), rng)
            : [anyCardId(), anyCardId(), anyCardId()];
          g.alterFuture(who, order);
          break;
        }
        case 'resolve':
          g.resolvePending();
          break;
        default:
          break;
      }
      accepted += 1;
    } catch (err) {
      if (!(err instanceof GameError)) {
        throw new Error(`${mode}/${n}/${seed} step ${i} ${kind}: non-game error: ${err.stack}`);
      }
    }
    g.checkInvariants();
  }
  // Finish the game with simple legal moves.
  let guard = 0;
  while (g.phase !== 'over') {
    if (++guard > 5000) throw new Error('fuzz finish did not end');
    if (g.phase === 'nope') g.resolvePending();
    else if (g.phase === 'favor') g.giveFavor(g.prompt.playerId, g.getPlayer(g.prompt.playerId).hand[0].id);
    else if (g.phase === 'defuse') g.placeDefused(g.prompt.playerId, 'random');
    else if (g.phase === 'alter') g.alterFuture(g.prompt.playerId, g.prompt.cardIds.slice());
    else g.draw(g.currentPlayer().id);
    g.checkInvariants();
  }
  return accepted;
}

test('fuzz: random illegal moves never corrupt the game', () => {
  let accepted = 0;
  for (let seed = 1; seed <= 150; seed++) {
    accepted += fuzzGame('classic', 2 + (seed % 4), seed);
    accepted += fuzzGame('party', 2 + (seed % 9), seed + 5000);
  }
  assert.ok(accepted > 1000, `fuzzer should get plenty of legal moves through (${accepted})`);
});

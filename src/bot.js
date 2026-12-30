'use strict';

// Bot brains. Bots only use information a real player in their seat would
// have: their own hand, public counts, and what they've personally seen of
// the deck (game.getPlayer(id).known).

const { isChicken } = require('./cards');
const { randInt } = require('./rng');

const BOT_NAMES = [
  'Clucky', 'Henrietta', 'Drumstick', 'Pecky', 'Yolko', 'Scramble',
  'Featherbottom', 'Omelette', 'Sir Cluck', 'Nugget Jr.', 'Poppy Seed', 'Cockadoodle',
];

const VALUE = {
  defuse: 100, nope: 60, attack: 55, targeted_attack: 55, skip: 50, alter_future: 45,
  see_future: 40, draw_bottom: 35, shuffle: 30, favor: 28, feral: 22,
};
const valueOf = (type) => (VALUE[type] !== undefined ? VALUE[type] : 10);

function pick(rng, arr) {
  return arr[randInt(rng, arr.length)];
}

function groupByType(cards) {
  const m = new Map();
  for (const c of cards) {
    if (!m.has(c.type)) m.set(c.type, []);
    m.get(c.type).push(c);
  }
  return m;
}

function opponents(game, me, needCards) {
  return game.players.filter((p) => p.alive && p.id !== me.id && (!needCards || p.hand.length > 0));
}

function richest(rng, list) {
  const max = Math.max(...list.map((p) => p.hand.length));
  return pick(rng, list.filter((p) => p.hand.length === max));
}

// A matching set of chicken cards (Wild Chickens fill gaps), or null.
function findChickenCombo(hand, size) {
  const wild = hand.filter((c) => c.type === 'feral');
  const groups = groupByType(hand.filter((c) => isChicken(c.type) && c.type !== 'feral'));
  let best = null;
  for (const cards of groups.values()) {
    if (cards.length >= size) return cards.slice(0, size);
    if (cards.length + wild.length >= size && (!best || cards.length > best.length)) best = cards;
  }
  if (best) return best.concat(wild.slice(0, size - best.length));
  if (wild.length >= size) return wild.slice(0, size);
  return null;
}

function stealMove(game, me, rng, wantDefuse) {
  const targets = opponents(game, me, true);
  if (!targets.length) return null;
  const target = richest(rng, targets);
  if (wantDefuse) {
    const triple = findChickenCombo(me.hand, 3);
    if (triple) {
      return { type: 'play', cardIds: triple.map((c) => c.id), targetId: target.id, namedType: 'defuse' };
    }
  }
  const pair = findChickenCombo(me.hand, 2);
  if (pair) return { type: 'play', cardIds: pair.map((c) => c.id), targetId: target.id };
  const favor = me.hand.find((c) => c.type === 'favor');
  if (favor) return { type: 'play', cardIds: [favor.id], targetId: target.id };
  return null;
}

// A card that gets this player out of drawing the next card.
function avoidMove(game, me, rng, topIsBomb) {
  const find = (t) => me.hand.find((c) => c.type === t);
  const opps = opponents(game, me, false);
  const attackMove = () => {
    const attack = find('attack');
    if (attack) return { type: 'play', cardIds: [attack.id] };
    const targeted = find('targeted_attack');
    if (targeted && opps.length) return { type: 'play', cardIds: [targeted.id], targetId: pick(rng, opps).id };
    return null;
  };
  // Holding a stack of attacked turns: pass the whole stack on if possible.
  if (game.isVictim && game.turnsLeft > 1) {
    const m = attackMove();
    if (m) return m;
  }
  const skip = find('skip');
  if (skip) return { type: 'play', cardIds: [skip.id] };
  const m = attackMove();
  if (m) return m;
  if (topIsBomb) {
    for (const t of ['alter_future', 'draw_bottom', 'shuffle']) {
      const c = find(t);
      if (c) return { type: 'play', cardIds: [c.id] };
    }
  }
  return null;
}

/** What to do on this player's turn: { type: 'draw' } or { type: 'play', cardIds, targetId?, namedType? } */
function chooseTurn(game, playerId, rng) {
  const me = game.getPlayer(playerId);
  const deck = game.drawPile.length;
  const risk = deck > 0 ? game.bombsInPlay() / deck : 1;
  const top = me.known.length ? me.known[0] : null;
  const hasDefuse = me.hand.some((c) => c.type === 'defuse');
  const card = (t) => me.hand.find((c) => c.type === t);

  if (top === 'exploding') {
    const av = avoidMove(game, me, rng, true);
    if (av) return av;
    if (!hasDefuse) {
      const st = stealMove(game, me, rng, true);
      if (st) return st;
    }
    return { type: 'draw' };
  }
  if (top) {
    if (!hasDefuse && rng() < 0.7) {
      const st = stealMove(game, me, rng, true);
      if (st) return st;
    }
    return { type: 'draw' };
  }
  if (!hasDefuse) {
    if (risk >= 0.12 && card('see_future')) return { type: 'play', cardIds: [card('see_future').id] };
    if (risk >= 0.12 && card('alter_future')) return { type: 'play', cardIds: [card('alter_future').id] };
    const st = stealMove(game, me, rng, true);
    if (st) return st;
    if (risk >= 0.2) {
      const av = avoidMove(game, me, rng, false);
      if (av) return av;
    }
  } else {
    if (risk >= 0.3 && card('see_future') && rng() < 0.6) return { type: 'play', cardIds: [card('see_future').id] };
    if (risk >= 0.45 && rng() < 0.6) {
      const av = avoidMove(game, me, rng, false);
      if (av) return av;
    }
    if (rng() < 0.3) {
      const st = stealMove(game, me, rng, false);
      if (st) return st;
    }
  }
  return { type: 'draw' };
}

function harmsPlayer(game, pend, playerId) {
  switch (pend.action) {
    case 'favor':
    case 'pair':
    case 'triple':
    case 'targeted_attack':
      return pend.targetId === playerId;
    case 'attack':
      return game.nextAliveId(pend.actorId) === playerId;
    default:
      return false;
  }
}

/** Whether this player wants to play a Nope right now. */
function wantsToNope(game, playerId, rng) {
  if (!game.canNope(playerId)) return false;
  const pend = game.pending;
  const goingAhead = pend.nopes % 2 === 0;
  if (pend.actorId === playerId) return !goingAhead && rng() < 0.8; // rescue my own card
  if (goingAhead) {
    if (harmsPlayer(game, pend, playerId)) return rng() < 0.75;
    return rng() < 0.03;
  }
  return false;
}

/** Card to hand over when asked for a Favor: the least useful one. */
function chooseFavorCard(game, playerId, rng) {
  const me = game.getPlayer(playerId);
  const groups = groupByType(me.hand);
  let best = null;
  let bestScore = Infinity;
  for (const c of me.hand) {
    let score = valueOf(c.type);
    if (isChicken(c.type) && c.type !== 'feral' && groups.get(c.type).length >= 2) score += 8;
    score += rng() * 2;
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best.id;
}

/** Where to hide the Exploding Chicken after a Defuse (0 = top). */
function chooseDefusePosition(game, playerId, rng) {
  const len = game.drawPile.length;
  if (len === 0) return 0;
  // Still owe more turns this round: keep it away from the top.
  if (game.turnsLeft > 1) return len - randInt(rng, Math.max(1, Math.ceil(len / 3)));
  const r = rng();
  if (r < 0.45) return 0;
  if (r < 0.6) return Math.min(1, len);
  return randInt(rng, len + 1);
}

/** New order (card ids, top first) for Alter the Future. */
function chooseAlterOrder(game, playerId) {
  const me = game.getPlayer(playerId);
  const ids = game.prompt.cardIds;
  const cards = ids.map((id) => game.drawPile.find((c) => c.id === id));
  const bombs = cards.filter((c) => c.type === 'exploding');
  if (!bombs.length) return ids.slice();
  const safe = cards.filter((c) => c.type !== 'exploding');
  const canDodge = me.hand.some((c) => c.type === 'attack' || c.type === 'targeted_attack')
    || (game.turnsLeft === 1 && me.hand.some((c) => c.type === 'skip'));
  const ordered = canDodge ? bombs.concat(safe) : safe.concat(bombs);
  return ordered.map((c) => c.id);
}

module.exports = {
  BOT_NAMES, chooseTurn, wantsToNope, chooseFavorCard, chooseDefusePosition, chooseAlterOrder,
  findChickenCombo, harmsPlayer,
};

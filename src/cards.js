'use strict';

const { shuffleInPlace } = require('./rng');

// Every card type in the game. `group` drives colour on the client and
// tells the rules engine what a card can do.
const CARD_INFO = {
  exploding: { name: 'Exploding Chicken', icon: '💣', group: 'bomb',
    text: 'If you draw this, you explode and you’re out, unless you have a Defuse.',
    how: 'You never keep this card. It only shows up when you draw it.' },
  defuse: { name: 'Defuse', icon: '🌽', group: 'defuse',
    text: 'Saves you from an Exploding Chicken. You then hide the chicken back in the deck, anywhere you like.',
    how: 'Keep it. It’s used for you the moment you draw an Exploding Chicken.' },
  nope: { name: 'Nope', icon: '✋', group: 'nope',
    text: 'Cancels the card someone just played. Works on another Nope too. It can’t stop an Exploding Chicken or a Defuse.',
    how: 'Use it in the few seconds after anyone plays a card, even on someone else’s turn.' },
  attack: { name: 'Attack', icon: '🥊', group: 'attack', badge: '2x',
    text: 'End your turn without drawing. The next player takes 2 turns. If you were attacked, your leftover turns pass on too.',
    how: 'Play it on your turn when you don’t want to draw.' },
  targeted_attack: { name: 'Targeted Attack', icon: '🎯', group: 'attack', badge: '2x',
    text: 'End your turn without drawing. The player you pick takes 2 turns. If you were attacked, your leftover turns pass on too.',
    how: 'Play it on your turn, then pick who takes the turns.' },
  skip: { name: 'Skip', icon: '⏭️', group: 'end',
    text: 'End one turn without drawing.',
    how: 'Play it on your turn when you don’t want to draw.' },
  draw_bottom: { name: 'Draw from the Bottom', icon: '⤵️', group: 'end',
    text: 'End your turn by drawing the bottom card of the deck instead of the top.',
    how: 'Play it on your turn when you think the top card is a bomb.' },
  favor: { name: 'Favor', icon: '🙏', group: 'favor',
    text: 'Pick a player. They choose a card from their hand to give you.',
    how: 'Play it on your turn, then pick a player.' },
  shuffle: { name: 'Shuffle', icon: '🔀', group: 'shuffle',
    text: 'Shuffle the draw pile.',
    how: 'Play it on your turn, before you draw. Handy if you know a bomb is on top.' },
  see_future: { name: 'See the Future', icon: '🔮', group: 'future', badge: '3x',
    text: 'Secretly look at the top 3 cards of the deck.',
    how: 'Play it on your turn, before you draw.' },
  alter_future: { name: 'Alter the Future', icon: '🪄', group: 'future', badge: '3x',
    text: 'Secretly look at the top 3 cards and put them back in any order.',
    how: 'Play it on your turn to bury a bomb, or to leave one on top for the next player.' },
  feral: { name: 'Wild Chicken', icon: '🃏', group: 'chicken', wild: true,
    text: 'Counts as any chicken card when you make a pair or a set of 3.',
    how: 'Play it on your turn together with any chicken card.' },
  c_rubber: { name: 'Rubber Chicken', icon: '🐔', group: 'chicken',
    text: 'Does nothing alone. Play 2 matching chicken cards to steal a random card from a player.',
    how: 'Play 2 of these together (or 1 with a Wild Chicken) on your turn.' },
  c_disco: { name: 'Disco Chick', icon: '🐥', group: 'chicken',
    text: 'Does nothing alone. Play 2 matching chicken cards to steal a random card from a player.',
    how: 'Play 2 of these together (or 1 with a Wild Chicken) on your turn.' },
  c_nugget: { name: 'Nugget', icon: '🍗', group: 'chicken',
    text: 'Does nothing alone. Play 2 matching chicken cards to steal a random card from a player.',
    how: 'Play 2 of these together (or 1 with a Wild Chicken) on your turn.' },
  c_egg: { name: 'Egghead', icon: '🥚', group: 'chicken',
    text: 'Does nothing alone. Play 2 matching chicken cards to steal a random card from a player.',
    how: 'Play 2 of these together (or 1 with a Wild Chicken) on your turn.' },
  c_rooster: { name: 'Sunrise Rooster', icon: '🐓', group: 'chicken',
    text: 'Does nothing alone. Play 2 matching chicken cards to steal a random card from a player.',
    how: 'Play 2 of these together (or 1 with a Wild Chicken) on your turn.' },
};

const CHICKENS = ['c_rubber', 'c_disco', 'c_nugget', 'c_egg', 'c_rooster'];

function isChicken(type) {
  return type === 'feral' || CHICKENS.includes(type);
}

// Cards a player can play on their own turn as a single card.
const SINGLE_ACTIONS = new Set([
  'attack', 'targeted_attack', 'skip', 'draw_bottom', 'favor', 'shuffle', 'see_future', 'alter_future',
]);

function withChickens(counts, perChicken) {
  const out = { ...counts };
  for (const c of CHICKENS) out[c] = perChicken;
  return out;
}

// Original Edition (current printing): 56 cards, 2-5 players.
const CLASSIC = withChickens({
  exploding: 4, defuse: 6, nope: 5, attack: 4, skip: 4, favor: 4, shuffle: 4, see_future: 5,
}, 4);

// Party Pack (2023 printing): 120 cards, 2-10 players. Some cards carry a
// paw print. 2-3 players use only paw-print cards, 4-7 players use only the
// cards without one, and 8-10 players use everything. 9 Exploding Chickens.
const PARTY_PAW = withChickens({
  defuse: 3, attack: 2, targeted_attack: 2, skip: 4, see_future: 3, alter_future: 2,
  shuffle: 2, draw_bottom: 3, favor: 2, nope: 4, feral: 2,
}, 3);
const PARTY_NO_PAW = withChickens({
  defuse: 7, attack: 3, targeted_attack: 3, skip: 6, see_future: 3, alter_future: 4,
  shuffle: 4, draw_bottom: 4, favor: 4, nope: 5, feral: 4,
}, 4);
const PARTY_BOMBS = 9;

const MODES = {
  classic: {
    id: 'classic', name: 'Classic', minPlayers: 2, maxPlayers: 5,
    blurb: 'The original 56-card game.',
  },
  party: {
    id: 'party', name: 'Party Pack', minPlayers: 2, maxPlayers: 10,
    blurb: 'A bigger deck that grows with your group. Adds Targeted Attack, Alter the Future, Draw from the Bottom and Wild Chickens.',
  },
};

// Card types that exist in a mode (for "name a card" choices and the rules sheet).
function typesInMode(modeId) {
  const src = modeId === 'party' ? { ...PARTY_NO_PAW, exploding: PARTY_BOMBS } : CLASSIC;
  return Object.keys(CARD_INFO).filter((t) => src[t] > 0);
}

// Full box contents per mode, for the rules sheet.
function boxCounts(modeId) {
  if (modeId === 'party') {
    const out = { exploding: PARTY_BOMBS };
    for (const [t, n] of Object.entries(PARTY_PAW)) out[t] = (out[t] || 0) + n;
    for (const [t, n] of Object.entries(PARTY_NO_PAW)) out[t] = (out[t] || 0) + n;
    return out;
  }
  return { ...CLASSIC };
}

function makeCards(counts, nextId) {
  const cards = [];
  for (const [type, n] of Object.entries(counts)) {
    for (let i = 0; i < n; i++) cards.push({ id: nextId(), type });
  }
  return cards;
}

/**
 * Builds the starting position for a game.
 * Returns { hands: Card[][], drawPile: Card[], removed: Card[], total }.
 * drawPile[0] is the top of the deck.
 */
function buildSetup(modeId, numPlayers, rng) {
  const mode = MODES[modeId];
  if (!mode) throw new Error(`Unknown mode: ${modeId}`);
  if (numPlayers < mode.minPlayers || numPlayers > mode.maxPlayers) {
    throw new Error(`${mode.name} needs ${mode.minPlayers}-${mode.maxPlayers} players.`);
  }
  let id = 0;
  const nextId = () => ++id;
  const removed = [];
  let selected;
  let bombs;

  if (modeId === 'classic') {
    const all = makeCards(CLASSIC, nextId);
    bombs = all.filter((c) => c.type === 'exploding');
    selected = all.filter((c) => c.type !== 'exploding');
  } else {
    const paw = makeCards(PARTY_PAW, nextId);
    const noPaw = makeCards(PARTY_NO_PAW, nextId);
    bombs = makeCards({ exploding: PARTY_BOMBS }, nextId);
    if (numPlayers <= 3) {
      selected = paw;
      removed.push(...noPaw);
    } else if (numPlayers <= 7) {
      selected = noPaw;
      removed.push(...paw);
    } else {
      selected = paw.concat(noPaw);
    }
  }

  const defuses = selected.filter((c) => c.type === 'defuse');
  const rest = selected.filter((c) => c.type !== 'defuse');
  const hands = [];
  for (let i = 0; i < numPlayers; i++) hands.push([defuses[i]]);
  const extraDefuses = defuses.slice(numPlayers);
  // Classic puts back only 2 spare Defuses; Party Pack puts back all of them.
  const putBack = modeId === 'classic' ? extraDefuses.slice(0, 2) : extraDefuses;
  removed.push(...extraDefuses.slice(putBack.length));
  rest.push(...putBack);

  shuffleInPlace(rest, rng);
  for (let i = 0; i < numPlayers; i++) hands[i].push(...rest.splice(0, 7));

  const bombsUsed = bombs.slice(0, numPlayers - 1);
  removed.push(...bombs.slice(numPlayers - 1));
  rest.push(...bombsUsed);
  shuffleInPlace(rest, rng);

  return { hands, drawPile: rest, removed, total: id };
}

module.exports = {
  CARD_INFO, CHICKENS, SINGLE_ACTIONS, MODES, CLASSIC, PARTY_PAW, PARTY_NO_PAW, PARTY_BOMBS,
  isChicken, typesInMode, boxCounts, buildSetup,
};

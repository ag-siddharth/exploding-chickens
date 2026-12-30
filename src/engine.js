'use strict';

const { CARD_INFO, SINGLE_ACTIONS, MODES, isChicken, typesInMode, buildSetup } = require('./cards');
const { shuffleInPlace, randInt } = require('./rng');

// Errors a player caused (bad move). Safe to show to the player.
class GameError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GameError';
    this.userFacing = true;
  }
}

const MAX_LOG = 60;
const MAX_NOTICES = 12;

function cardName(type) {
  return CARD_INFO[type] ? CARD_INFO[type].name : type;
}

// Accepts a whole number, or a string of digits. Anything else becomes NaN.
function toInt(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : NaN;
  if (typeof value === 'string' && /^\d{1,9}$/.test(value)) return Number(value);
  return NaN;
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// Which card a set of 2-3 cards counts as, or null if they don't match.
// Any cards with the same title match. Wild Chickens stand in for any
// chicken card, but never for an action card.
function comboTypeOf(types) {
  if (!Array.isArray(types) || types.length < 2) return null;
  if (types.every((t) => t === types[0])) return types[0];
  if (!types.every(isChicken)) return null;
  const natural = types.filter((t) => t !== 'feral');
  if (natural.every((t) => t === natural[0])) return natural[0];
  return null;
}

class Game {
  /**
   * @param {object} o
   * @param {'classic'|'party'} o.mode
   * @param {{id:string,name:string}[]} o.players  seating order
   * @param {() => number} o.rng
   * @param {number} [o.firstIndex]  who starts (random if omitted)
   */
  constructor({ mode, players, rng, firstIndex }) {
    if (!MODES[mode]) throw new Error(`Unknown mode: ${mode}`);
    this.mode = mode;
    this.rng = rng;
    const setup = buildSetup(mode, players.length, rng);
    this.totalCards = setup.total;
    this.players = players.map((p, i) => ({
      id: p.id,
      name: p.name,
      hand: setup.hands[i],
      alive: true,
      known: [], // what this player knows about the deck: known[i] = card type at position i from the top, or null
      peek: null,
      notices: [],
      lastDrawnId: null,
    }));
    this.drawPile = setup.drawPile; // index 0 is the top
    this.discard = []; // last element is the top
    this.removed = setup.removed; // out of the game (unused cards, eliminated players' cards)
    this.current = Number.isInteger(firstIndex) ? firstIndex : randInt(rng, players.length);
    this.turnsLeft = 1;
    this.isVictim = false; // true while the current player is taking turns forced by an attack
    this.phase = 'turn'; // turn | nope | favor | defuse | alter | over
    this.pending = null;
    this.prompt = null;
    this.winnerId = null;
    this.log = [];
    this.seq = 0;
    this.turnSeq = 1;
    this._log(`${this.currentPlayer().name} goes first.`, 'turn');
  }

  // ---------- lookups ----------

  getPlayer(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  currentPlayer() {
    return this.players[this.current];
  }

  aliveCount() {
    return this.players.filter((p) => p.alive).length;
  }

  // Bombs still to be drawn: in the pile, plus one being hidden after a Defuse.
  bombsInPlay() {
    const inPile = this.drawPile.filter((c) => c.type === 'exploding').length;
    return inPile + (this.prompt && this.prompt.type === 'defuse' ? 1 : 0);
  }

  nextAliveId(fromId) {
    return this.players[this._nextAliveIndex(this._index(fromId))].id;
  }

  nameableTypes() {
    return typesInMode(this.mode).filter((t) => t !== 'exploding');
  }

  whoMustAct() {
    switch (this.phase) {
      case 'turn':
        return { kind: 'turn', playerId: this.currentPlayer().id };
      case 'favor':
      case 'defuse':
      case 'alter':
        return { kind: this.phase, playerId: this.prompt.playerId };
      case 'nope':
        return { kind: 'nope', playerId: null };
      default:
        return { kind: 'over', playerId: null };
    }
  }

  canNope(playerId) {
    if (this.phase !== 'nope' || !this.pending) return false;
    const p = this.getPlayer(playerId);
    if (!p || !p.alive) return false;
    if (!p.hand.some((c) => c.type === 'nope')) return false;
    const pend = this.pending;
    if (pend.lastNoperId === playerId) return false;
    if (pend.actorId === playerId && pend.nopes % 2 === 0) return false;
    return true;
  }

  // ---------- player actions ----------

  play(playerId, cardIds, opts = {}) {
    this._expectPhase('turn');
    const p = this._requirePlayer(playerId);
    if (!p.alive) throw new GameError('You are out of this game.');
    if (this.currentPlayer().id !== playerId) throw new GameError("It's not your turn.");
    if (!Array.isArray(cardIds) || cardIds.length < 1 || cardIds.length > 3) {
      throw new GameError('Pick 1, 2 or 3 cards to play.');
    }
    const ids = cardIds.map(toInt);
    if (ids.some((n) => !Number.isInteger(n))) throw new GameError("That card isn't in your hand.");
    if (new Set(ids).size !== ids.length) throw new GameError('Each card can only be played once.');
    const cards = ids.map((cid) => p.hand.find((c) => c.id === cid));
    if (cards.some((c) => !c)) throw new GameError("That card isn't in your hand.");
    const types = cards.map((c) => c.type);

    let action;
    let comboType = null;
    if (cards.length === 1) {
      const t = types[0];
      if (!SINGLE_ACTIONS.has(t)) {
        if (t === 'nope') throw new GameError("Nope is for cancelling a card someone just played.");
        if (t === 'defuse') throw new GameError('Defuse is used for you when you draw an Exploding Chicken.');
        if (isChicken(t)) throw new GameError('Chicken cards only work as a matching pair or set of 3.');
        throw new GameError("That card can't be played right now.");
      }
      action = t;
    } else {
      comboType = comboTypeOf(types);
      if (!comboType) throw new GameError("Those cards don't match.");
      action = cards.length === 2 ? 'pair' : 'triple';
    }

    let targetId = null;
    let namedType = null;
    if (action === 'favor' || action === 'pair' || action === 'triple') {
      targetId = this._validTarget(opts.targetId, { allowSelf: false, needCards: true }).id;
    } else if (action === 'targeted_attack') {
      targetId = this._validTarget(opts.targetId, { allowSelf: true, needCards: false }).id;
    }
    if (action === 'triple') {
      namedType = opts.namedType;
      if (!this.nameableTypes().includes(namedType)) throw new GameError('Name the card you want.');
    }

    p.hand = p.hand.filter((c) => !ids.includes(c.id));
    this.discard.push(...cards);
    this.pending = {
      id: this._id(),
      actorId: p.id,
      action,
      cards: types,
      comboType,
      targetId,
      namedType,
      nopes: 0,
      lastNoperId: null,
    };
    this.phase = 'nope';
    this._log(this._describePlay(this.pending), 'play');
    return this.pending;
  }

  nope(playerId) {
    this._expectPhase('nope');
    const p = this._requirePlayer(playerId);
    if (!p.alive) throw new GameError('You are out of this game.');
    const idx = p.hand.findIndex((c) => c.type === 'nope');
    if (idx < 0) throw new GameError("You don't have a Nope.");
    const pend = this.pending;
    if (pend.lastNoperId === playerId) throw new GameError("You can't Nope your own Nope.");
    if (pend.actorId === playerId && pend.nopes % 2 === 0) {
      throw new GameError('Your card is still going ahead, so there is nothing to Nope.');
    }
    const [card] = p.hand.splice(idx, 1);
    this.discard.push(card);
    pend.nopes += 1;
    pend.lastNoperId = playerId;
    if (pend.nopes % 2 === 1) this._log(`${p.name} played Nope.`, 'nope');
    else this._log(`${p.name} Noped the Nope. It's back on.`, 'nope');
    return pend;
  }

  // Called when the Nope window closes.
  resolvePending() {
    this._expectPhase('nope');
    const pend = this.pending;
    this.pending = null;
    this.phase = 'turn';
    const actor = this.getPlayer(pend.actorId);
    if (pend.nopes % 2 === 1) {
      this._log(`${actor.name}'s ${this._actionLabel(pend)} was Noped.`, 'nope');
      return { noped: true };
    }
    switch (pend.action) {
      case 'attack':
        this._transferTurns(this._nextAliveIndex(this.current));
        break;
      case 'targeted_attack':
        this._transferTurns(this._index(pend.targetId));
        break;
      case 'skip':
        this._endOneTurn();
        break;
      case 'draw_bottom':
        this._drawCard(actor, 'bottom');
        break;
      case 'shuffle':
        shuffleInPlace(this.drawPile, this.rng);
        for (const pl of this.players) pl.known = [];
        this._log('The deck was shuffled.', 'info');
        break;
      case 'see_future': {
        const top = this.drawPile.slice(0, 3).map((c) => c.type);
        actor.peek = { id: this._id(), types: top };
        this._learn(actor, 0, top);
        this._log(`${actor.name} looked at the top ${top.length === 1 ? 'card' : `${top.length} cards`}.`, 'info');
        break;
      }
      case 'alter_future': {
        const top = this.drawPile.slice(0, 3);
        if (top.length === 0) break;
        this._learn(actor, 0, top.map((c) => c.type));
        this.phase = 'alter';
        this.prompt = { type: 'alter', playerId: actor.id, cardIds: top.map((c) => c.id) };
        break;
      }
      case 'favor': {
        const t = this.getPlayer(pend.targetId);
        if (!t.alive || t.hand.length === 0) {
          this._log(`${t.name} had no cards to give.`, 'info');
          break;
        }
        this.phase = 'favor';
        this.prompt = { type: 'favor', playerId: t.id, toId: actor.id };
        break;
      }
      case 'pair': {
        const t = this.getPlayer(pend.targetId);
        if (!t.alive || t.hand.length === 0) {
          this._log(`${t.name} had no cards to steal.`, 'info');
          break;
        }
        const [card] = t.hand.splice(randInt(this.rng, t.hand.length), 1);
        actor.hand.push(card);
        this._notify(actor, `You stole ${cardName(card.type)} from ${t.name}.`);
        this._notify(t, `${actor.name} stole your ${cardName(card.type)}.`);
        this._log(`${actor.name} stole a random card from ${t.name}.`, 'steal');
        break;
      }
      case 'triple': {
        const t = this.getPlayer(pend.targetId);
        const idx = t.alive ? t.hand.findIndex((c) => c.type === pend.namedType) : -1;
        if (idx < 0) {
          this._log(`${t.name} didn't have a ${cardName(pend.namedType)}.`, 'info');
          break;
        }
        const [card] = t.hand.splice(idx, 1);
        actor.hand.push(card);
        this._notify(actor, `You took ${cardName(card.type)} from ${t.name}.`);
        this._notify(t, `${actor.name} took your ${cardName(card.type)}.`);
        this._log(`${t.name} handed over a ${cardName(card.type)}.`, 'steal');
        break;
      }
      default:
        throw new Error(`Unhandled action ${pend.action}`);
    }
    return { noped: false };
  }

  draw(playerId) {
    this._expectPhase('turn');
    const p = this._requirePlayer(playerId);
    if (!p.alive) throw new GameError('You are out of this game.');
    if (this.currentPlayer().id !== playerId) throw new GameError("It's not your turn.");
    return this._drawCard(p, 'top');
  }

  // After a Defuse: put the bomb back. position 0 = top, deck length = bottom.
  placeDefused(playerId, position) {
    this._expectPhase('defuse');
    if (this.prompt.playerId !== playerId) throw new GameError("It's not your chicken to hide.");
    const len = this.drawPile.length;
    const pos = position === 'random' ? randInt(this.rng, len + 1) : toInt(position);
    if (!Number.isInteger(pos) || pos < 0 || pos > len) throw new GameError('Pick a spot in the deck.');
    const bomb = this.prompt.bomb;
    this.drawPile.splice(pos, 0, bomb);
    for (const pl of this.players) {
      if (pl.id === playerId) {
        while (pl.known.length < pos) pl.known.push(null);
        pl.known.splice(pos, 0, 'exploding');
      } else {
        pl.known = []; // they don't know where it went
      }
    }
    const p = this.getPlayer(playerId);
    this.prompt = null;
    this.phase = 'turn';
    let where;
    if (pos === 0) where = 'on top of the deck';
    else if (pos === len) where = 'at the bottom of the deck';
    else where = `${ordinal(pos + 1)} from the top`;
    this._notify(p, `You hid the Exploding Chicken ${where}.`);
    this._log(`${p.name} hid the Exploding Chicken back in the deck.`, 'hide', p.id);
    this._endOneTurn();
  }

  giveFavor(playerId, cardId) {
    this._expectPhase('favor');
    if (this.prompt.playerId !== playerId) throw new GameError('Nobody asked you for a card.');
    const giver = this.getPlayer(playerId);
    const to = this.getPlayer(this.prompt.toId);
    const wanted = toInt(cardId);
    const idx = giver.hand.findIndex((c) => c.id === wanted);
    if (idx < 0) throw new GameError("That card isn't in your hand.");
    const [card] = giver.hand.splice(idx, 1);
    to.hand.push(card);
    this._notify(to, `${giver.name} gave you ${cardName(card.type)}.`);
    this._notify(giver, `You gave ${cardName(card.type)} to ${to.name}.`);
    this._log(`${giver.name} gave ${to.name} a card.`, 'steal');
    this.prompt = null;
    this.phase = 'turn';
  }

  alterFuture(playerId, orderIds) {
    this._expectPhase('alter');
    if (this.prompt.playerId !== playerId) throw new GameError("You're not the one rearranging.");
    const expected = this.prompt.cardIds;
    if (!Array.isArray(orderIds) || orderIds.length !== expected.length) {
      throw new GameError('Put all of the cards back.');
    }
    const ids = orderIds.map(toInt);
    const set = new Set(ids);
    if (set.size !== ids.length || !expected.every((id) => set.has(id))) {
      throw new GameError('Put the same cards back.');
    }
    const k = expected.length;
    const byId = new Map(this.drawPile.slice(0, k).map((c) => [c.id, c]));
    if (!expected.every((id) => byId.has(id))) throw new Error('Deck changed during Alter the Future');
    const newTop = ids.map((id) => byId.get(id));
    this.drawPile.splice(0, k, ...newTop);
    for (const pl of this.players) {
      if (pl.id === playerId) this._learn(pl, 0, newTop.map((c) => c.type));
      else for (let i = 0; i < k && i < pl.known.length; i++) pl.known[i] = null;
    }
    const p = this.getPlayer(playerId);
    this.prompt = null;
    this.phase = 'turn';
    this._log(`${p.name} put the top ${k === 1 ? 'card' : `${k} cards`} back in a new order.`, 'info');
  }

  // ---------- views ----------

  // Everything one player is allowed to see. Never includes other hands or the deck order.
  viewFor(playerId) {
    const me = this.getPlayer(playerId);
    const pend = this.pending;
    let prompt = null;
    if (this.prompt) {
      prompt = { type: this.prompt.type, playerId: this.prompt.playerId };
      if (this.prompt.type === 'favor') prompt.toId = this.prompt.toId;
      if (me && this.prompt.playerId === me.id) {
        if (this.prompt.type === 'defuse') prompt.deckCount = this.drawPile.length;
        if (this.prompt.type === 'alter') {
          prompt.cards = this.prompt.cardIds.map((id) => {
            const c = this.drawPile.find((x) => x.id === id);
            return { id: c.id, type: c.type };
          });
        }
      }
    }
    return {
      mode: this.mode,
      phase: this.phase,
      currentId: this.phase === 'over' ? null : this.currentPlayer().id,
      turnsLeft: this.turnsLeft,
      isVictim: this.isVictim,
      turnSeq: this.turnSeq,
      deckCount: this.drawPile.length,
      bombsLeft: this.bombsInPlay(),
      discardCount: this.discard.length,
      discardTop: this.discard.length ? this.discard[this.discard.length - 1].type : null,
      players: this.players.map((p) => ({
        id: p.id, name: p.name, alive: p.alive, handCount: p.hand.length,
      })),
      pending: pend ? {
        id: pend.id,
        actorId: pend.actorId,
        action: pend.action,
        cards: pend.cards.slice(),
        comboType: pend.comboType,
        targetId: pend.targetId,
        namedType: pend.namedType,
        nopes: pend.nopes,
        lastNoperId: pend.lastNoperId,
      } : null,
      prompt,
      winnerId: this.winnerId,
      log: this.log.slice(-30),
      nameable: this.nameableTypes(),
      me: me ? {
        id: me.id,
        alive: me.alive,
        hand: me.hand.map((c) => ({ id: c.id, type: c.type })),
        canNope: this.canNope(me.id),
        peek: me.peek,
        notices: me.notices.slice(),
        lastDrawnId: me.lastDrawnId,
      } : null,
    };
  }

  // Used by tests and the simulator. Throws if the game state is inconsistent.
  checkInvariants() {
    const all = [...this.drawPile, ...this.discard, ...this.removed];
    for (const p of this.players) all.push(...p.hand);
    if (this.prompt && this.prompt.type === 'defuse') all.push(this.prompt.bomb);
    if (all.length !== this.totalCards) throw new Error(`Card count ${all.length} != ${this.totalCards}`);
    const ids = new Set(all.map((c) => c.id));
    if (ids.size !== all.length) throw new Error('Duplicate card ids');
    for (const p of this.players) {
      if (p.hand.some((c) => c.type === 'exploding')) throw new Error(`${p.name} holds a bomb`);
      if (!p.alive && p.hand.length) throw new Error(`${p.name} is out but has cards`);
    }
    if (this.discard.some((c) => c.type === 'exploding')) throw new Error('Bomb in discard');
    const alive = this.aliveCount();
    if (this.phase === 'over') {
      if (alive !== 1) throw new Error('Game over without exactly one survivor');
      if (!this.winnerId || !this.getPlayer(this.winnerId).alive) throw new Error('Bad winner');
      return true;
    }
    if (alive < 2) throw new Error('Game should be over');
    if (this.bombsInPlay() !== alive - 1) throw new Error(`Bombs ${this.bombsInPlay()} != alive-1 ${alive - 1}`);
    if (!this.currentPlayer().alive) throw new Error('Current player is out');
    if (!(this.turnsLeft >= 1)) throw new Error('turnsLeft < 1');
    if (this.phase === 'turn' && this.drawPile.length === 0) throw new Error('Empty deck on a turn');
    if (this.phase === 'nope' && !this.pending) throw new Error('nope phase without pending');
    if (['favor', 'defuse', 'alter'].includes(this.phase) && (!this.prompt || this.prompt.type !== this.phase)) {
      throw new Error('prompt mismatch');
    }
    if (this.phase === 'turn' && (this.pending || this.prompt)) throw new Error('stale pending/prompt');
    return true;
  }

  // ---------- internals ----------

  _id() {
    this.seq += 1;
    return this.seq;
  }

  _log(text, kind = 'info', who = null) {
    this.log.push({ id: this._id(), text, kind, who });
    if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
  }

  _notify(player, text, kind = 'info') {
    player.notices.push({ id: this._id(), text, kind });
    if (player.notices.length > MAX_NOTICES) player.notices.splice(0, player.notices.length - MAX_NOTICES);
  }

  _expectPhase(phase) {
    if (this.phase === phase) return;
    const msg = {
      over: 'The game is over.',
      nope: 'Wait a moment. Players can still Nope the last card.',
      favor: 'Waiting for someone to pick a card to give.',
      defuse: 'Waiting for the Exploding Chicken to be hidden.',
      alter: 'Waiting for the top cards to be put back.',
      turn: "That can't be done right now.",
    }[this.phase];
    throw new GameError(msg || "That can't be done right now.");
  }

  _requirePlayer(id) {
    const p = this.getPlayer(id);
    if (!p) throw new GameError("You're not in this game.");
    return p;
  }

  _validTarget(targetId, { allowSelf, needCards }) {
    const t = this.getPlayer(targetId);
    if (!t) throw new GameError('Pick a player.');
    if (!t.alive) throw new GameError(`${t.name} is already out.`);
    if (!allowSelf && t.id === this.currentPlayer().id) throw new GameError('Pick another player.');
    if (needCards && t.hand.length === 0) throw new GameError(`${t.name} has no cards.`);
    return t;
  }

  _index(id) {
    return this.players.findIndex((p) => p.id === id);
  }

  _nextAliveIndex(from) {
    const n = this.players.length;
    for (let k = 1; k <= n; k++) {
      const i = (from + k) % n;
      if (this.players[i].alive) return i;
    }
    return from;
  }

  _learn(player, start, types) {
    while (player.known.length < start) player.known.push(null);
    for (let i = 0; i < types.length; i++) player.known[start + i] = types[i];
  }

  _actionLabel(pend) {
    if (pend.action === 'pair') return 'pair';
    if (pend.action === 'triple') return 'set of 3';
    return cardName(pend.action);
  }

  _describePlay(pend) {
    const actor = this.getPlayer(pend.actorId).name;
    const target = pend.targetId ? this.getPlayer(pend.targetId) : null;
    switch (pend.action) {
      case 'favor':
        return `${actor} asked ${target.name} for a Favor.`;
      case 'targeted_attack':
        return target.id === pend.actorId
          ? `${actor} played Targeted Attack on themself.`
          : `${actor} played Targeted Attack on ${target.name}.`;
      case 'pair':
        return `${actor} played a pair of ${cardName(pend.comboType)} to steal from ${target.name}.`;
      case 'triple':
        return `${actor} played 3 ${cardName(pend.comboType)} and asked ${target.name} for a ${cardName(pend.namedType)}.`;
      default:
        return `${actor} played ${cardName(pend.action)}.`;
    }
  }

  _drawCard(p, from) {
    if (this.drawPile.length === 0) throw new Error('Draw pile is empty');
    const card = from === 'bottom' ? this.drawPile.pop() : this.drawPile.shift();
    if (from === 'bottom') {
      const len = this.drawPile.length;
      for (const pl of this.players) if (pl.known.length > len) pl.known.length = len;
    } else {
      for (const pl of this.players) pl.known.shift();
    }
    if (card.type === 'exploding') {
      this._exploded(p, card);
      return { exploded: true };
    }
    p.hand.push(card);
    p.lastDrawnId = card.id;
    this._notify(p, `You drew ${cardName(card.type)}.`, 'draw');
    this._log(from === 'bottom' ? `${p.name} drew from the bottom.` : `${p.name} drew a card.`, 'draw');
    this._endOneTurn();
    return { card };
  }

  _exploded(p, bomb) {
    this._log(`${p.name} drew an Exploding Chicken!`, 'boom', p.id);
    const di = p.hand.findIndex((c) => c.type === 'defuse');
    if (di >= 0) {
      const [def] = p.hand.splice(di, 1);
      this.discard.push(def);
      this.phase = 'defuse';
      this.prompt = { type: 'defuse', playerId: p.id, bomb };
      this._log(`${p.name} used a Defuse.`, 'save', p.id);
      return;
    }
    p.alive = false;
    p.killedBy = bomb;
    this.removed.push(bomb, ...p.hand);
    p.hand = [];
    p.known = [];
    this._log(`${p.name} exploded!`, 'dead', p.id);
    if (this.aliveCount() <= 1) {
      this._finish();
      return;
    }
    this._advance();
  }

  _endOneTurn() {
    this.turnsLeft -= 1;
    if (this.turnsLeft > 0) {
      this.phase = 'turn';
      this.turnSeq += 1;
      return;
    }
    this._advance();
  }

  _advance() {
    this.current = this._nextAliveIndex(this.current);
    this.turnsLeft = 1;
    this.isVictim = false;
    this.phase = 'turn';
    this.turnSeq += 1;
  }

  // Attack rules: a fresh attack gives 2 turns. If the attacker was itself
  // attacked, its current and remaining turns pass on as well (+2).
  _transferTurns(targetIndex) {
    const n = this.isVictim ? this.turnsLeft + 2 : 2;
    this.current = targetIndex;
    this.turnsLeft = n;
    this.isVictim = true;
    this.phase = 'turn';
    this.turnSeq += 1;
    this._log(`${this.currentPlayer().name} has to take ${n} turns.`, 'turn');
  }

  _finish() {
    this.phase = 'over';
    this.pending = null;
    this.prompt = null;
    const w = this.players.find((p) => p.alive);
    this.winnerId = w ? w.id : null;
    if (w) this._log(`${w.name} wins!`, 'win');
  }
}

module.exports = { Game, GameError, comboTypeOf, cardName };

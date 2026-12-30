'use strict';

const crypto = require('crypto');
const { Game, GameError } = require('./engine');
const { MODES } = require('./cards');
const bot = require('./bot');
const { secureRng } = require('./rng');

// Seconds everyone gets to Nope a card. The host picks one in the lobby.
const NOPE_TIMES = [5, 8, 12];
const DEFAULT_NOPE_SECONDS = 8;

const DEFAULT_CONFIG = {
  nopeWindowMs: null, // null = use the room's "Time to Nope" setting
  nopeWindowBotsMs: 1100, // when only bots could respond
  turnTimeoutMs: 90000, // idle human: autopilot takes over
  promptTimeoutMs: 30000,
  botDelayMinMs: 700,
  botDelayMaxMs: 1500,
  botNopeMinMs: 250,
  botNopeMaxMs: 2500, // bots decide within this long, however long the window is
  lobbyGraceMs: 20000, // keep a disconnected player's lobby seat this long
  reconnectGraceMs: 20000, // mid-game: wait this long for a dropped player before autopilot plays for them
};

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function cleanName(raw) {
  const name = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
  return name;
}

class Room {
  constructor(code, { send, config = {}, rng } = {}) {
    this.code = code;
    this.send = send || (() => {});
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.rng = rng || secureRng();
    this.players = []; // { id, name, token, isBot, connected, socketId, afk }
    this.hostId = null;
    this.mode = 'classic';
    this.status = 'lobby'; // lobby | playing | over
    this.game = null;
    this.version = 0;
    this.timers = new Set();
    this.deadline = null;
    this.gameNumber = 0;
    this.lastHumanSeenAt = Date.now();
    this.closed = false;
    this.nopeSeconds = DEFAULT_NOPE_SECONDS;
    this.nopeRound = null; // which Nope decision round the passes belong to
    this.nopePasses = new Set(); // people who tapped "Let it happen" this round
    this.botNopeDueAt = 0;
  }

  // ---------- players ----------

  getPlayer(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  humans() {
    return this.players.filter((p) => !p.isBot);
  }

  maxPlayers() {
    return MODES[this.mode].maxPlayers;
  }

  uniqueName(base) {
    const taken = new Set(this.players.map((p) => p.name.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = `${base.slice(0, 13)} ${i}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return base;
  }

  addHuman(rawName, socketId) {
    if (this.status !== 'lobby') {
      throw new GameError('This game has already started. You can join when the host goes back to the lobby.');
    }
    if (this.players.length >= this.maxPlayers()) throw new GameError('This game is full.');
    const name = cleanName(rawName);
    if (!name) throw new GameError('Enter a name first.');
    const p = {
      id: newId('p'),
      token: crypto.randomBytes(16).toString('hex'),
      name: this.uniqueName(name),
      isBot: false,
      connected: true,
      socketId,
      afk: false,
      removeTimer: null,
    };
    this.players.push(p);
    if (!this.hostId || !this.getPlayer(this.hostId)) this.hostId = p.id;
    this.lastHumanSeenAt = Date.now();
    return p;
  }

  reconnect(token, socketId) {
    const p = this.players.find((x) => !x.isBot && x.token === token);
    if (!p) return null;
    p.socketId = socketId;
    p.connected = true;
    if (p.removeTimer) {
      clearTimeout(p.removeTimer);
      p.removeTimer = null;
    }
    this.lastHumanSeenAt = Date.now();
    this.ensureHost();
    return p;
  }

  addBot(byId) {
    this.requireHost(byId);
    if (this.status !== 'lobby') throw new GameError('Add bots before the game starts.');
    if (this.players.length >= this.maxPlayers()) {
      throw new GameError(`${MODES[this.mode].name} fits up to ${this.maxPlayers()} players.`);
    }
    const used = new Set(this.players.map((p) => p.name));
    const names = bot.BOT_NAMES.filter((n) => !used.has(n));
    const name = names.length ? names[Math.floor(this.rng() * names.length)] : this.uniqueName('Bot');
    const p = { id: newId('b'), token: null, name, isBot: true, connected: true, socketId: null, afk: false };
    this.players.push(p);
    return p;
  }

  removePlayer(byId, targetId) {
    this.requireHost(byId);
    if (this.status !== 'lobby') throw new GameError('Players can only be removed in the lobby.');
    const t = this.getPlayer(targetId);
    if (!t) throw new GameError('That player already left.');
    if (t.id === byId) throw new GameError('Use Leave to leave the game.');
    if (!t.isBot && t.connected) throw new GameError("You can only remove bots and players who've gone offline.");
    this._drop(t);
  }

  leave(playerId) {
    const p = this.getPlayer(playerId);
    if (!p) return;
    if (this.status === 'lobby') {
      this._drop(p);
    } else {
      // Mid-game: keep the seat so the game can finish. Autopilot plays it.
      p.connected = false;
      p.socketId = null;
      p.disconnectedAt = 0; // left on purpose: autopilot right away
      p.token = null; // can't be reclaimed after leaving on purpose
    }
    this.ensureHost();
  }

  onDisconnect(playerId) {
    const p = this.getPlayer(playerId);
    if (!p || p.isBot) return;
    p.connected = false;
    p.socketId = null;
    p.disconnectedAt = Date.now();
    if (this.status === 'lobby') {
      if (p.removeTimer) clearTimeout(p.removeTimer);
      p.removeTimer = setTimeout(() => {
        p.removeTimer = null;
        if (!p.connected && this.status === 'lobby' && this.getPlayer(p.id)) {
          this._drop(p);
          this.ensureHost();
          this.afterChange();
        }
      }, this.config.lobbyGraceMs);
    }
    this.ensureHost();
  }

  _drop(p) {
    if (p.removeTimer) clearTimeout(p.removeTimer);
    this.players = this.players.filter((x) => x.id !== p.id);
    if (this.hostId === p.id) this.hostId = null;
    this.ensureHost();
  }

  ensureHost() {
    const host = this.getPlayer(this.hostId);
    if (host && !host.isBot && host.connected) return;
    const next = this.players.find((p) => !p.isBot && p.connected);
    if (next) this.hostId = next.id;
    else if (!host) this.hostId = null;
  }

  requireHost(byId) {
    if (byId !== this.hostId) throw new GameError('Only the host can do that.');
  }

  hasConnectedHumans() {
    return this.players.some((p) => !p.isBot && p.connected);
  }

  // ---------- lobby ----------

  setMode(byId, mode) {
    this.requireHost(byId);
    if (this.status !== 'lobby') throw new GameError('Change the mode in the lobby.');
    if (!MODES[mode]) throw new GameError('Pick Classic or Party Pack.');
    if (this.players.length > MODES[mode].maxPlayers) {
      throw new GameError(`${MODES[mode].name} fits up to ${MODES[mode].maxPlayers} players. Remove someone first.`);
    }
    this.mode = mode;
  }

  setNopeTime(byId, seconds) {
    this.requireHost(byId);
    if (this.status !== 'lobby') throw new GameError('Change the Nope time in the lobby.');
    const n = Number(seconds);
    if (!NOPE_TIMES.includes(n)) throw new GameError(`Pick ${NOPE_TIMES.join(', ')} seconds.`);
    this.nopeSeconds = n;
  }

  nopeWindowMs() {
    return this.config.nopeWindowMs || this.nopeSeconds * 1000;
  }

  // ---------- Nope window ----------

  roundKey(g) {
    return g && g.pending ? `${g.pending.id}:${g.pending.nopes}` : null;
  }

  // Every new card, and every Nope, starts a fresh round of decisions.
  syncNopeRound(g) {
    const key = this.roundKey(g);
    if (key !== this.nopeRound) {
      this.nopeRound = key;
      this.nopePasses = new Set();
    }
  }

  // People who could still answer the card on the table (bots decide on their own).
  nopeResponders(g) {
    const pend = g.pending;
    const lastId = pend.lastNoperId || pend.actorId;
    return this.players
      .filter((p) => !p.isBot && p.connected && !p.afk && p.id !== lastId && (g.getPlayer(p.id) || {}).alive)
      .map((p) => p.id);
  }

  // "Let it happen": once everyone who could answer has passed, move on early.
  passNope(playerId, key) {
    const g = this.game;
    if (this.status !== 'playing' || !g || g.phase !== 'nope') return false;
    this.syncNopeRound(g);
    if (key && key !== this.nopeRound) return false; // a tap meant for an earlier card
    this.nopePasses.add(playerId);
    return this.closeNopeEarlyIfReady();
  }

  closeNopeEarlyIfReady() {
    const g = this.game;
    if (!g || g.phase !== 'nope') return false;
    const responders = this.nopeResponders(g);
    if (!responders.length || !responders.every((id) => this.nopePasses.has(id))) return false;
    // Give any bot that already decided to Nope its chance first.
    const wait = Math.max(0, this.botNopeDueAt - Date.now()) + 60;
    this.later(wait, () => {
      if (g.phase !== 'nope') return false;
      g.resolvePending();
      return true;
    });
    return true;
  }

  start(byId) {
    this.requireHost(byId);
    if (this.status !== 'lobby') throw new GameError('The game has already started.');
    const m = MODES[this.mode];
    if (this.players.length < m.minPlayers) throw new GameError('You need at least 2 players. Add a bot or invite a friend.');
    if (this.players.length > m.maxPlayers) throw new GameError(`${m.name} fits up to ${m.maxPlayers} players.`);
    for (const p of this.players) p.afk = false;
    this.game = new Game({
      mode: this.mode,
      players: this.players.map((p) => ({ id: p.id, name: p.name })),
      rng: this.rng,
    });
    this.status = 'playing';
    this.gameNumber += 1;
  }

  backToLobby(byId) {
    this.requireHost(byId);
    if (this.status !== 'over') throw new GameError('Finish this game first.');
    this.clearTimers();
    this.game = null;
    this.status = 'lobby';
    this.deadline = null;
    // Players who left during the game don't come back to the lobby.
    for (const p of [...this.players]) {
      if (!p.isBot && !p.connected) this._drop(p);
    }
    this.ensureHost();
  }

  // Returns true only if autopilot was actually on, so repeated taps change nothing.
  setBack(playerId) {
    const p = this.getPlayer(playerId);
    if (!p || !p.afk) return false;
    p.afk = false;
    return true;
  }

  // ---------- game actions from people ----------

  act(playerId, action) {
    if (this.status !== 'playing' || !this.game) throw new GameError('There is no game running.');
    const p = this.getPlayer(playerId);
    if (!p) throw new GameError("You're not in this game.");
    const a = action && typeof action === 'object' ? action : {};
    const g = this.game;
    switch (a.type) {
      case 'play':
        g.play(playerId, a.cardIds, { targetId: a.targetId, namedType: a.namedType });
        break;
      case 'draw':
        g.draw(playerId);
        break;
      case 'nope':
        g.nope(playerId);
        break;
      case 'favor':
        g.giveFavor(playerId, a.cardId);
        break;
      case 'defuse':
        g.placeDefused(playerId, a.position);
        break;
      case 'alter':
        g.alterFuture(playerId, a.order);
        break;
      default:
        throw new GameError('Unknown move.');
    }
    p.afk = false;
  }

  // ---------- automation ----------

  // Bots, idle players, and players who dropped out more than a few seconds ago.
  isAutomated(p) {
    if (p.isBot || p.afk) return true;
    if (p.connected) return false;
    return Date.now() - (p.disconnectedAt || 0) >= this.config.reconnectGraceMs;
  }

  // A person who just dropped (e.g. switched apps on a phone): give them a moment.
  reconnectWaitMs(p) {
    if (p.isBot || p.connected || p.afk) return 0;
    return Math.max(0, this.config.reconnectGraceMs - (Date.now() - (p.disconnectedAt || 0)));
  }

  // Bot or autopilot move for whoever has to act. Returns true if state changed.
  autoAct(act) {
    const g = this.game;
    const rng = this.rng;
    try {
      switch (act.kind) {
        case 'turn': {
          const move = bot.chooseTurn(g, act.playerId, rng);
          if (move.type === 'play') {
            try {
              g.play(act.playerId, move.cardIds, { targetId: move.targetId, namedType: move.namedType });
              return true;
            } catch (e) {
              if (!(e instanceof GameError)) throw e;
            }
          }
          g.draw(act.playerId);
          return true;
        }
        case 'favor':
          g.giveFavor(act.playerId, bot.chooseFavorCard(g, act.playerId, rng));
          return true;
        case 'defuse':
          g.placeDefused(act.playerId, bot.chooseDefusePosition(g, act.playerId, rng));
          return true;
        case 'alter':
          g.alterFuture(act.playerId, bot.chooseAlterOrder(g, act.playerId));
          return true;
        default:
          return false;
      }
    } catch (err) {
      console.error(`[room ${this.code}] autopilot error`, err);
      return this._fallback(act);
    }
  }

  // Simplest legal move, used only if the normal logic ever fails.
  _fallback(act) {
    const g = this.game;
    try {
      if (act.kind === 'turn') g.draw(act.playerId);
      else if (act.kind === 'favor') g.giveFavor(act.playerId, g.getPlayer(act.playerId).hand[0].id);
      else if (act.kind === 'defuse') g.placeDefused(act.playerId, 'random');
      else if (act.kind === 'alter') g.alterFuture(act.playerId, g.prompt.cardIds.slice());
      return true;
    } catch (err) {
      console.error(`[room ${this.code}] fallback failed`, err);
      return false;
    }
  }

  clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  // Run fn later, but only if nothing else has happened in the meantime.
  later(ms, fn) {
    const v = this.version;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (this.closed || this.version !== v || this.status !== 'playing') return;
      let changed = false;
      try {
        changed = fn();
      } catch (err) {
        console.error(`[room ${this.code}] timer error`, err);
      }
      if (changed) this.afterChange();
    }, Math.max(0, ms));
    this.timers.add(t);
  }

  schedule() {
    this.clearTimers();
    this.deadline = null;
    if (this.status !== 'playing' || !this.game) return;
    const g = this.game;
    const c = this.config;
    const act = g.whoMustAct();
    if (act.kind === 'over') return;
    // Nobody is connected (e.g. a solo player's phone went to sleep): pause until someone is back.
    if (!this.hasConnectedHumans()) return;

    if (act.kind === 'nope') {
      this.syncNopeRound(g);
      const windowMs = this.nopeResponders(g).length ? this.nopeWindowMs() : c.nopeWindowBotsMs;
      this.deadline = { kind: 'nope', playerId: null, at: Date.now() + windowMs, ms: windowMs };
      this.later(windowMs, () => {
        g.resolvePending();
        return true;
      });
      this.botNopeDueAt = 0;
      for (const p of this.players) {
        if (!this.isAutomated(p)) continue;
        if (!bot.wantsToNope(g, p.id, this.rng)) continue;
        const span = Math.max(1, Math.min(c.botNopeMaxMs, windowMs * 0.7) - c.botNopeMinMs);
        const delay = Math.max(0, Math.min(windowMs - 100, c.botNopeMinMs + this.rng() * span));
        this.botNopeDueAt = Math.max(this.botNopeDueAt, Date.now() + delay);
        this.later(delay, () => {
          if (!g.canNope(p.id)) return false;
          g.nope(p.id);
          return true;
        });
      }
      this.closeNopeEarlyIfReady(); // e.g. everyone had already passed before a reconnect
      return;
    }

    const actor = this.getPlayer(act.playerId);
    const wait = this.reconnectWaitMs(actor);
    if (wait > 0) {
      this.deadline = { kind: 'reconnect', playerId: actor.id, at: Date.now() + wait, ms: c.reconnectGraceMs };
      this.later(wait + 5, () => true); // re-plan once the grace period is over
      return;
    }
    if (this.isAutomated(actor)) {
      const delay = c.botDelayMinMs + this.rng() * (c.botDelayMaxMs - c.botDelayMinMs);
      this.later(delay, () => this.autoAct(act));
    } else {
      const ms = act.kind === 'turn' ? c.turnTimeoutMs : c.promptTimeoutMs;
      this.deadline = { kind: act.kind, playerId: actor.id, at: Date.now() + ms, ms };
      this.later(ms, () => {
        actor.afk = true;
        return this.autoAct(act);
      });
    }
  }

  afterChange() {
    if (this.closed) return;
    this.version += 1;
    if (this.status === 'playing' && this.game && this.game.phase === 'over') {
      this.status = 'over';
      for (const p of this.players) p.afk = false;
    }
    this.schedule();
    this.broadcast();
  }

  // ---------- output ----------

  viewFor(playerId) {
    const me = this.getPlayer(playerId);
    const now = Date.now();
    const view = {
      code: this.code,
      you: playerId,
      hostId: this.hostId,
      mode: this.mode,
      status: this.status,
      gameNumber: this.gameNumber,
      youAfk: !!(me && me.afk),
      players: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        connected: p.isBot ? true : p.connected,
        afk: !!p.afk,
        isHost: p.id === this.hostId,
      })),
      nopeSeconds: this.nopeSeconds,
      youPassed: !!(this.game && this.game.phase === 'nope'
        && this.nopeRound === this.roundKey(this.game) && this.nopePasses.has(playerId)),
      deadline: this.deadline ? {
        kind: this.deadline.kind,
        playerId: this.deadline.playerId,
        ms: this.deadline.ms,
        msLeft: Math.max(0, this.deadline.at - now),
      } : null,
      game: this.game ? this.game.viewFor(playerId) : null,
    };
    return view;
  }

  broadcast() {
    for (const p of this.players) {
      if (!p.isBot && p.connected && p.socketId) this.send(p.socketId, 'state', this.viewFor(p.id));
    }
  }

  close() {
    this.closed = true;
    this.clearTimers();
    for (const p of this.players) if (p.removeTimer) clearTimeout(p.removeTimer);
  }
}

module.exports = { Room, DEFAULT_CONFIG, NOPE_TIMES, cleanName };

/* Exploding Chickens client. Renders whatever the server says the state is;
   all rules are enforced on the server. */
(function () {
  'use strict';

  const EC = window.EC;
  const CARDS = EC.cards;
  const CHICKENS = new Set(EC.chickens);
  const SINGLE = new Set(EC.singleActions);
  const HAND_ORDER = ['defuse', 'nope', 'attack', 'targeted_attack', 'skip', 'draw_bottom', 'favor',
    'shuffle', 'see_future', 'alter_future', 'feral'].concat(EC.chickens);
  const AVATAR_COLORS = ['#ffbe2e', '#f06a1e', '#3e9e4f', '#4fa3e3', '#db4f95', '#1fb5b1', '#e8b84a', '#b58cff'];
  const REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const COARSE_POINTER = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;

  const isChicken = (t) => t === 'feral' || CHICKENS.has(t);

  function comboTypeOf(types) {
    if (types.length < 2) return null;
    if (types.every((t) => t === types[0])) return types[0];
    if (!types.every(isChicken)) return null;
    const natural = types.filter((t) => t !== 'feral');
    if (natural.every((t) => t === natural[0])) return natural[0];
    return null;
  }

  // ---------- storage ----------

  const store = {
    get(key) {
      try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ }
    },
    del(key) {
      try { localStorage.removeItem(key); } catch (e) { /* private mode */ }
    },
  };

  function codeFromUrl() {
    const raw = new URLSearchParams(location.search).get('room') || '';
    return raw.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  }

  // ---------- state ----------

  const S = {
    socket: null,
    connected: false,
    everConnected: false,
    view: null,
    receivedAt: 0,
    screen: 'home',
    joinCode: codeFromUrl(),
    codeInput: '',
    name: store.get('ec-name') || '',
    session: store.get('ec-session'), // { code, token }
    stopRejoin: false,
    error: '',
    selected: new Set(),
    sheet: null,
    seen: { ready: false, log: 0, notice: 0, peek: 0 },
    lastTurnSeq: 0,
    lastBuzz: null,
    alterOrder: [],
    defusePos: 0,
    favorPick: null,
    passedRound: null,
    busy: false,
    lastScreenKey: null,
    scrolledToDrawn: null,
  };

  function saveSession(code, token) {
    S.session = { code, token };
    store.set('ec-session', S.session);
  }

  function clearSession() {
    S.session = null;
    store.del('ec-session');
  }

  // ---------- tiny DOM helper ----------

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') el.setAttribute('style', v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  function cardEl(type, opts) {
    const o = opts || {};
    const info = CARDS[type];
    const cls = ['card', `g-${info.group}`];
    if (info.wild) cls.push('is-wild');
    if (o.small) cls.push('card-sm');
    if (o.selected) cls.push('is-selected');
    if (o.isNew) cls.push('is-new');
    const inner = [
      h('span', { class: 'card-band', 'aria-hidden': 'true' }),
      info.badge ? h('span', { class: 'card-badge', 'aria-hidden': 'true' }, info.badge) : null,
      o.isNew ? h('span', { class: 'card-new', 'aria-hidden': 'true' }, 'New') : null,
      h('span', { class: 'card-icon', 'aria-hidden': 'true' }, info.icon),
      h('span', { class: 'card-name' }, info.name),
    ];
    if (o.onClick) {
      return h('button', {
        type: 'button',
        class: cls.join(' '),
        'aria-pressed': o.pressable ? String(!!o.selected) : null,
        'aria-label': `${info.name}. ${info.text}`,
        disabled: o.disabled,
        onclick: o.onClick,
        dataset: o.key ? { key: o.key } : null,
      }, inner);
    }
    return h('div', { class: cls.join(' '), role: 'img', 'aria-label': info.name }, inner);
  }

  function avatarEl(player) {
    if (player.isBot) return h('span', { class: 'avatar avatar-bot', 'aria-hidden': 'true' }, '🤖');
    let hash = 0;
    for (const ch of player.name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const color = AVATAR_COLORS[hash % AVATAR_COLORS.length];
    const initial = (player.name.trim()[0] || '?').toUpperCase();
    return h('span', { class: 'avatar', style: `background:${color}`, 'aria-hidden': 'true' }, initial);
  }

  // ---------- toasts & flashes ----------

  function toast(text, isError) {
    const box = document.getElementById('toasts');
    const el = h('div', { class: `toast${isError ? ' is-error' : ''}`, role: isError ? 'alert' : 'status' }, text);
    box.append(el);
    while (box.children.length > 2) box.firstChild.remove();
    setTimeout(() => el.remove(), isError ? 4500 : 2800);
  }

  function flash(text, kind) {
    document.querySelectorAll('.flash').forEach((el) => el.remove());
    const el = h('div', { class: `flash${kind === 'save' ? ' is-save' : ''}`, role: 'status' }, text);
    document.body.append(el);
    setTimeout(() => el.remove(), 1900);
    if (!REDUCED_MOTION && kind === 'boom') {
      const table = document.querySelector('.table');
      if (table) {
        table.classList.remove('shake');
        void table.offsetWidth; // restart animation
        table.classList.add('shake');
        setTimeout(() => table.classList.remove('shake'), 500);
      }
    }
  }

  function buzz(ms) {
    if (navigator.vibrate) navigator.vibrate(ms);
  }

  // ---------- keep the phone awake during a game ----------

  let wakeLock = null;
  let wakeLockPending = false;
  function keepAwake(on) {
    if (!('wakeLock' in navigator)) return;
    if (on && !wakeLock && !wakeLockPending && document.visibilityState === 'visible') {
      wakeLockPending = true;
      navigator.wakeLock.request('screen').then((lock) => {
        wakeLock = lock;
        lock.addEventListener('release', () => { wakeLock = null; });
      }).catch(() => { /* not allowed right now */ }).finally(() => { wakeLockPending = false; });
    } else if (!on && wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  // ---------- networking ----------

  function emit(event, data, cb) {
    if (!S.socket) return;
    S.socket.timeout(10000).emit(event, data || {}, (err, res) => {
      if (err) {
        toast('The server didn’t answer. Check your connection and try again.', true);
        if (cb) cb({ ok: false, silent: true });
        return;
      }
      if (cb) cb(res || { ok: false, error: 'No answer from the server.' });
    });
  }

  function connect() {
    const socket = io({ reconnectionDelayMax: 4000 });
    S.socket = socket;
    socket.on('connect', () => {
      S.connected = true;
      S.everConnected = true;
      tryRejoin();
      render();
    });
    socket.on('disconnect', () => {
      S.connected = false;
      render();
    });
    socket.on('state', onState);
    socket.on('replaced', () => {
      S.stopRejoin = true;
      S.view = null;
      S.screen = 'home';
      S.error = 'This game is open in another tab or device now. Reload this page to play here instead.';
      render();
    });
  }

  // Phones pause pages in the background. Reconnect right away when you come back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (S.socket && !S.socket.connected && !S.stopRejoin) S.socket.connect();
    keepAwake(!!(S.view && S.view.status === 'playing'));
  });

  function tryRejoin() {
    const sess = S.session;
    if (S.stopRejoin || !sess || !sess.code || !sess.token) return;
    if (S.joinCode && S.joinCode !== sess.code) return;
    if (!S.joinCode && S.screen !== 'room') return;
    emit('join_room', { code: sess.code, token: sess.token, name: S.name }, (res) => {
      if (res.ok || res.silent) return;
      clearSession();
      S.view = null;
      S.screen = 'home';
      S.joinCode = '';
      history.replaceState(null, '', location.pathname);
      S.error = 'That game has ended. Start a new one or join with a code.';
      render();
    });
  }

  function onState(view) {
    const prev = S.view;
    const fresh = !prev || prev.code !== view.code || prev.gameNumber !== view.gameNumber;
    S.view = view;
    S.receivedAt = performance.now();
    S.screen = 'room';
    S.error = '';
    S.joinCode = view.code;
    if (codeFromUrl() !== view.code) history.replaceState(null, '', `${location.pathname}?room=${view.code}`);
    handleEvents(view, fresh);
    syncSheets(view);
    render();
  }

  function handleEvents(view, fresh) {
    const g = view.game;
    if (!g) {
      S.seen = { ready: false, log: 0, notice: 0, peek: 0 };
      return;
    }
    const me = g.me;
    const lastLog = g.log.length ? g.log[g.log.length - 1].id : 0;
    const lastNotice = me && me.notices.length ? me.notices[me.notices.length - 1].id : 0;
    const peekId = me && me.peek ? me.peek.id : 0;
    if (fresh || !S.seen.ready) {
      S.seen = { ready: true, log: lastLog, notice: lastNotice, peek: peekId };
      S.lastTurnSeq = g.turnSeq;
      return;
    }
    const fresher = g.log.filter((e) => e.id > S.seen.log);
    const boom = fresher.find((e) => e.kind === 'boom');
    if (boom) {
      const mine = boom.who === view.you;
      const who = mine ? 'You' : cap(nameOf(view, boom.who));
      const dead = fresher.find((e) => e.kind === 'dead' && e.who === boom.who);
      const saved = fresher.find((e) => e.kind === 'save' && e.who === boom.who);
      if (dead) flash(`💥 ${who} exploded!`, 'boom');
      else if (saved) flash(mine ? 'You drew an Exploding Chicken! Your Defuse saved you.' : `${who} drew an Exploding Chicken! Saved by a Defuse.`, 'save');
      else flash(`💥 ${who} drew an Exploding Chicken!`, 'boom');
    }
    S.seen.log = Math.max(S.seen.log, lastLog);
    if (me) {
      // Draws are shown in the hand itself, so they don't need a pop-up.
      for (const n of me.notices) if (n.id > S.seen.notice && n.kind !== 'draw') toast(n.text);
      S.seen.notice = Math.max(S.seen.notice, lastNotice);
      if (me.peek && me.peek.id > S.seen.peek) {
        S.seen.peek = me.peek.id;
        S.sheet = { type: 'peek', types: me.peek.types.slice() };
      }
    }
    if (g.phase === 'turn' && g.currentId === view.you && g.turnSeq !== S.lastTurnSeq) buzz(60);
    S.lastTurnSeq = g.turnSeq;
    // Buzz when a card is played against you, so you notice in time to Nope it.
    if (g.phase === 'nope' && g.pending && g.pending.id !== S.lastBuzz && g.pending.actorId !== view.you) {
      S.lastBuzz = g.pending.id;
      if (affectsMe(view, g, g.pending)) buzz([80, 60, 80]);
    }
  }

  function syncSheets(view) {
    const g = view.game;
    const me = g && g.me;
    const prompt = g && g.prompt;
    const mine = !!(prompt && prompt.playerId === view.you);
    const required = ['favor', 'defuse', 'alter'];
    if (mine && prompt.type === 'favor') {
      if (!S.sheet || S.sheet.type !== 'favor') {
        S.sheet = { type: 'favor' };
        S.favorPick = null;
      }
    } else if (mine && prompt.type === 'defuse') {
      if (!S.sheet || S.sheet.type !== 'defuse') {
        S.sheet = { type: 'defuse' };
        S.defusePos = 0;
      }
    } else if (mine && prompt.type === 'alter') {
      if (!S.sheet || S.sheet.type !== 'alter') {
        S.sheet = { type: 'alter' };
        S.alterOrder = prompt.cards.map((c) => c.id);
      }
    } else if (S.sheet && required.includes(S.sheet.type)) {
      S.sheet = null;
    }
    if (S.sheet && (S.sheet.type === 'target' || S.sheet.type === 'name')) {
      if (!g || g.phase !== 'turn' || g.currentId !== view.you) S.sheet = null;
    }
    if (view.status !== 'playing' && S.sheet && !['rules', 'cards', 'card', 'menu', 'leave'].includes(S.sheet.type)) S.sheet = null;
    if (me) {
      const ids = new Set(me.hand.map((c) => c.id));
      for (const id of [...S.selected]) if (!ids.has(id)) S.selected.delete(id);
    } else {
      S.selected.clear();
    }
  }

  // ---------- actions ----------

  function act(payload, after) {
    if (S.busy) return;
    S.busy = true;
    emit('action', payload, (res) => {
      S.busy = false;
      if (!res.ok && !res.silent) toast(res.error, true);
      if (after) after(res);
      render();
    });
  }

  function passNope() {
    const g = S.view && S.view.game;
    if (!g || !g.pending) return;
    const key = `${g.pending.id}:${g.pending.nopes}`;
    S.passedRound = key;
    render();
    emit('nope_pass', { key }, () => {});
  }

  function createGame() {
    const name = S.name.trim();
    if (!name) {
      S.error = 'Enter your name first.';
      render();
      return;
    }
    store.set('ec-name', name);
    S.error = '';
    emit('create_room', { name }, (res) => {
      if (res.ok) {
        S.stopRejoin = false;
        saveSession(res.code, res.token);
      } else if (!res.silent) {
        S.error = res.error;
        render();
      }
    });
  }

  function joinGame(rawCode) {
    const code = String(rawCode || '').toUpperCase().replace(/[^A-Z]/g, '');
    const name = S.name.trim();
    if (code.length !== 4) {
      S.error = 'Room codes are 4 letters.';
      render();
      return;
    }
    if (!name) {
      S.error = 'Enter your name first.';
      render();
      return;
    }
    store.set('ec-name', name);
    S.error = '';
    const token = S.session && S.session.code === code ? S.session.token : undefined;
    emit('join_room', { code, name, token }, (res) => {
      if (res.ok) {
        S.stopRejoin = false;
        saveSession(res.code, res.token);
      } else if (!res.silent) {
        S.error = res.error;
        render();
      }
    });
  }

  function leaveGame() {
    emit('leave', {}, () => {});
    clearSession();
    S.view = null;
    S.sheet = null;
    S.selected.clear();
    S.screen = 'home';
    S.joinCode = '';
    history.replaceState(null, '', location.pathname);
    keepAwake(false);
    render();
  }

  function inviteUrl() {
    return `${location.origin}${location.pathname}?room=${S.view.code}`;
  }

  function copyInvite() {
    const url = inviteUrl();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        () => toast('Invite link copied.'),
        () => toast('Copy the link above and send it to your friends.'),
      );
    } else {
      toast('Copy the link above and send it to your friends.');
    }
  }

  function shareInvite() {
    navigator.share({ title: 'Exploding Chickens', text: 'Join my Exploding Chickens game', url: inviteUrl() })
      .catch(() => { /* cancelled */ });
  }

  function lobbyCall(event, data) {
    emit(event, data || {}, (res) => {
      if (!res.ok && !res.silent) toast(res.error, true);
      render();
    });
  }

  function openSheet(sheet) {
    S.sheet = sheet;
    render();
  }

  function closeSheet() {
    S.sheet = null;
    render();
  }

  // ---------- derived info ----------

  function nameOf(view, id) {
    if (id === view.you) return 'you';
    const p = view.players.find((x) => x.id === id) || (view.game && view.game.players.find((x) => x.id === id));
    return p ? p.name : 'someone';
  }

  function cap(s) {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  // "Ben takes" / "You take"
  function does(view, id, verb) {
    return id === view.you ? `You ${verb}` : `${nameOf(view, id)} ${verb}s`;
  }

  function nextAliveId(g, fromId) {
    const n = g.players.length;
    const i = g.players.findIndex((p) => p.id === fromId);
    for (let k = 1; k <= n; k++) {
      const p = g.players[(i + k) % n];
      if (p.alive) return p.id;
    }
    return fromId;
  }

  function affectsMe(view, g, pend) {
    if (pend.targetId === view.you) return true;
    return pend.action === 'attack' && nextAliveId(g, pend.actorId) === view.you;
  }

  function describePlay(view, pend) {
    const actor = cap(nameOf(view, pend.actorId));
    const target = pend.targetId ? nameOf(view, pend.targetId) : '';
    switch (pend.action) {
      case 'favor':
        return `${actor} asked ${target} for a Favor`;
      case 'targeted_attack':
        if (pend.targetId === pend.actorId) return `${actor} played Targeted Attack on ${pend.actorId === view.you ? 'yourself' : 'themself'}`;
        return `${actor} played Targeted Attack on ${target}`;
      case 'pair':
        return `${actor} played a pair to steal from ${target}`;
      case 'triple':
        return `${actor} asked ${target} for a ${CARDS[pend.namedType].name}`;
      default:
        return `${actor} played ${CARDS[pend.action].name}`;
    }
  }

  // What happens if nobody Nopes the card on the table.
  function effectText(view, g, pend) {
    const extra = g.isVictim ? g.turnsLeft + 2 : 2;
    const target = pend.targetId;
    switch (pend.action) {
      case 'attack':
        return `${does(view, nextAliveId(g, pend.actorId), 'take')} ${extra} turns in a row.`;
      case 'targeted_attack':
        return `${does(view, target, 'take')} ${extra} turns in a row.`;
      case 'skip':
        return `${does(view, pend.actorId, 'end')} a turn without drawing.`;
      case 'draw_bottom':
        return `${does(view, pend.actorId, 'draw')} the bottom card instead of the top one.`;
      case 'favor':
        return `${does(view, target, 'pick')} a card to give ${nameOf(view, pend.actorId)}.`;
      case 'shuffle':
        return 'The deck gets shuffled.';
      case 'see_future':
        return `${does(view, pend.actorId, 'see')} the top 3 cards.`;
      case 'alter_future':
        return `${does(view, pend.actorId, 'rearrange')} the top 3 cards.`;
      case 'pair':
        return `${does(view, pend.actorId, 'steal')} a random card from ${nameOf(view, target)}.`;
      case 'triple':
        return `${does(view, pend.actorId, 'get')} a ${CARDS[pend.namedType].name} from ${nameOf(view, target)}, if ${target === view.you ? 'you have' : 'they have'} one.`;
      default:
        return '';
    }
  }

  // Explanation for whatever is selected in your hand.
  function selectionInfo(g) {
    const cards = g.me.hand.filter((c) => S.selected.has(c.id));
    const n = cards.length;
    if (!n) return null;
    if (n === 1) {
      const info = CARDS[cards[0].type];
      return { icon: info.icon, group: info.group, title: info.name, text: info.text, how: info.how };
    }
    if (n > 3) {
      return { icon: '✋', group: 'end', title: 'Too many cards', text: 'Play 1 card, a pair, or a set of 3 at a time.', how: '' };
    }
    const combo = comboTypeOf(cards.map((c) => c.type));
    if (!combo) {
      return {
        icon: '❔', group: 'bomb', title: 'These don’t match',
        text: 'A pair needs 2 cards with the same name. A Wild Chicken matches any chicken card.', how: '',
      };
    }
    const info = CARDS[combo];
    if (n === 2) {
      return { icon: info.icon, group: 'favor', title: `Pair: ${info.name}`, text: 'Steal a random card from a player you pick.', how: 'Their card text doesn’t matter when you play them as a pair.' };
    }
    return { icon: info.icon, group: 'favor', title: `Set of 3: ${info.name}`, text: 'Name any card. If the player you pick has one, they must hand it over.', how: 'If they don’t have it, you get nothing.' };
  }

  function analyzeSelection(g) {
    const cards = g.me.hand.filter((c) => S.selected.has(c.id));
    const ids = cards.map((c) => c.id);
    const n = cards.length;
    if (n === 1) {
      const t = cards[0].type;
      if (SINGLE.has(t)) {
        return { ok: true, cardIds: ids, action: t, label: `Play ${CARDS[t].name}`, needsTarget: t === 'favor' || t === 'targeted_attack' };
      }
      return { ok: false };
    }
    if (n < 2 || n > 3) return { ok: false };
    if (!comboTypeOf(cards.map((c) => c.type))) return { ok: false };
    if (n === 2) return { ok: true, cardIds: ids, action: 'pair', label: 'Play pair', needsTarget: true };
    return { ok: true, cardIds: ids, action: 'triple', label: 'Play all 3', needsTarget: true, needsName: true };
  }

  function validTargets(view, action) {
    return view.game.players.filter((p) => p.alive && p.id !== view.you
      && (action === 'targeted_attack' || p.handCount > 0));
  }

  function startPlay() {
    const view = S.view;
    const a = analyzeSelection(view.game);
    if (!a.ok) return;
    if (a.needsTarget) {
      if (!validTargets(view, a.action).length) {
        toast('Nobody has any cards to take.', true);
        return;
      }
      openSheet({ type: 'target', play: a });
      return;
    }
    sendPlay(a.cardIds, {});
  }

  function sendPlay(cardIds, extra) {
    act(Object.assign({ type: 'play', cardIds }, extra), (res) => {
      if (res.ok) S.selected.clear();
    });
  }

  // ---------- timers ----------

  function deadlineLeft() {
    const d = S.view && S.view.deadline;
    if (!d) return null;
    const left = Math.max(0, d.msLeft - (performance.now() - S.receivedAt));
    return { left, total: d.ms, kind: d.kind, playerId: d.playerId };
  }

  function updateTimers() {
    const dl = deadlineLeft();
    document.querySelectorAll('[data-timer]').forEach((el) => {
      const frac = dl && dl.total ? dl.left / dl.total : 0;
      el.style.width = `${(frac * 100).toFixed(1)}%`;
      el.classList.toggle('is-low', frac < 0.25);
    });
    document.querySelectorAll('[data-timer-sec]').forEach((el) => {
      el.textContent = dl ? `${Math.ceil(dl.left / 1000)}s` : '';
    });
    const mine = dl && S.view && dl.playerId === S.view.you && dl.kind !== 'nope' && dl.kind !== 'reconnect';
    document.querySelectorAll('[data-timer-text]').forEach((el) => {
      el.textContent = mine && dl.left < 20000 ? `Autopilot takes over in ${Math.ceil(dl.left / 1000)}s.` : '';
    });
  }
  setInterval(updateTimers, 150);

  function timerBar() {
    return h('div', { class: 'timer', 'aria-hidden': 'true' }, h('div', { class: 'timer-fill', dataset: { timer: '1' } }));
  }

  // ---------- screens ----------

  function renderHome() {
    const joining = !!S.joinCode;
    const nameInput = h('input', {
      id: 'name', class: 'text-input', maxlength: '16', autocomplete: 'nickname',
      placeholder: 'e.g. Sid', value: S.name, dataset: { key: 'name' },
      oninput: (e) => { S.name = e.target.value; },
      onkeydown: (e) => { if (e.key === 'Enter') (joining ? joinGame(S.joinCode) : createGame()); },
    });
    const actions = joining
      ? h('div', { class: 'home-actions' },
        h('button', { type: 'button', class: 'btn btn-primary btn-wide', dataset: { key: 'join-main' }, onclick: () => joinGame(S.joinCode) }, `Join game ${S.joinCode}`),
        h('button', {
          type: 'button', class: 'link', onclick: () => {
            S.joinCode = '';
            S.error = '';
            history.replaceState(null, '', location.pathname);
            render();
          },
        }, 'Start a new game instead'))
      : h('div', { class: 'home-actions' },
        h('button', { type: 'button', class: 'btn btn-primary btn-wide', dataset: { key: 'create' }, onclick: createGame }, 'Create a game'),
        h('p', { class: 'divider-text' }, 'Got a code from a friend?'),
        h('div', { class: 'join-row' },
          h('div', null,
            h('label', { class: 'visually-hidden', for: 'code' }, 'Room code'),
            h('input', {
              id: 'code', class: 'text-input code-input', maxlength: '4', placeholder: 'ABCD', autocomplete: 'off',
              autocapitalize: 'characters', spellcheck: 'false', value: S.codeInput, dataset: { key: 'code' },
              oninput: (e) => { S.codeInput = e.target.value.toUpperCase().replace(/[^A-Za-z]/g, ''); e.target.value = S.codeInput; },
              onkeydown: (e) => { if (e.key === 'Enter') joinGame(S.codeInput); },
            })),
          h('button', { type: 'button', class: 'btn btn-secondary', dataset: { key: 'join' }, onclick: () => joinGame(S.codeInput) }, 'Join')));

    return h('main', { class: 'home' },
      h('section', { class: 'hero' },
        h('div', { class: 'hero-fan', 'aria-hidden': 'true' }, cardEl('defuse'), cardEl('exploding'), cardEl('nope')),
        h('h1', { class: 'logo' }, 'Exploding Chickens'),
        h('p', { class: 'tagline' }, 'Draw cards, dodge the bombs, outlast your friends.')),
      h('section', { class: 'panel', 'aria-label': joining ? 'Join a game' : 'Start or join a game' },
        h('label', { class: 'field-label', for: 'name' }, 'Your name'),
        nameInput,
        actions,
        h('p', { class: 'error-text', role: 'alert' }, S.error || '')),
      h('p', { class: 'foot' }, 'Play with friends on any phone or laptop, or fill empty seats with bots.'),
      !S.connected && S.everConnected ? h('p', { class: 'banner' }, 'Connection lost. Reconnecting…') : null);
  }

  function topbar(view, title, inGame) {
    return h('header', { class: 'topbar' },
      h('p', { class: 'logo-small' }, 'Exploding Chickens'),
      h('span', { class: 'topbar-meta' }, title),
      h('div', { class: 'topbar-actions' },
        h('button', {
          type: 'button', class: 'btn btn-secondary btn-small', dataset: { key: 'cards' },
          onclick: () => openSheet({ type: 'cards' }),
        }, 'Cards'),
        inGame
          ? h('button', { type: 'button', class: 'btn btn-secondary btn-small', dataset: { key: 'menu' }, onclick: () => openSheet({ type: 'menu' }) }, 'Menu')
          : h('button', { type: 'button', class: 'btn btn-secondary btn-small', dataset: { key: 'rules' }, onclick: () => openSheet({ type: 'rules' }) }, 'Rules')));
  }

  function renderLobby(view) {
    const isHost = view.hostId === view.you;
    const mode = EC.modes[view.mode];
    const count = view.players.length;
    const host = view.players.find((p) => p.isHost);
    const canStart = count >= mode.minPlayers && count <= mode.maxPlayers;

    const modeOptions = Object.values(EC.modes).map((m) => {
      const checked = view.mode === m.id;
      const input = h('input', {
        type: 'radio', name: 'mode', value: m.id, checked, disabled: !isHost, dataset: { key: `mode-${m.id}` },
        onchange: () => lobbyCall('set_mode', { mode: m.id }),
      });
      input.checked = checked;
      return h('label', { class: `mode-option${checked ? ' is-checked' : ''}${isHost ? '' : ' is-locked'}` },
        input,
        h('span', { class: 'mode-title' }, `${m.name}, ${m.minPlayers} to ${m.maxPlayers} players`),
        h('span', { class: 'mode-blurb' }, m.blurb));
    });

    const nopeOptions = EC.nopeTimes.map((sec) => {
      const checked = view.nopeSeconds === sec;
      const input = h('input', {
        type: 'radio', name: 'nope-time', value: String(sec), checked, disabled: !isHost, dataset: { key: `nope-${sec}` },
        onchange: () => lobbyCall('set_nope_time', { seconds: sec }),
      });
      input.checked = checked;
      return h('label', { class: `seg${checked ? ' is-checked' : ''}${isHost ? '' : ' is-locked'}` }, input, h('span', null, `${sec} seconds`));
    });

    const rows = view.players.map((p) => {
      const tags = [];
      if (p.id === view.you) tags.push(h('span', { class: 'tag' }, 'You'));
      if (p.isHost) tags.push(h('span', { class: 'tag tag-host' }, 'Host'));
      if (p.isBot) tags.push(h('span', { class: 'tag' }, 'Bot'));
      if (!p.connected) tags.push(h('span', { class: 'tag tag-off' }, 'Offline'));
      const removable = isHost && p.id !== view.you && (p.isBot || !p.connected);
      return h('li', { class: 'player-row' },
        avatarEl(p),
        h('div', { class: 'grow' }, h('div', { class: 'player-name' }, p.name, tags)),
        removable ? h('button', {
          type: 'button', class: 'btn btn-secondary btn-small', dataset: { key: `remove-${p.id}` },
          'aria-label': `Remove ${p.name}`,
          onclick: () => lobbyCall('remove_player', { playerId: p.id }),
        }, 'Remove') : null);
    });

    let startHint = '';
    if (count < mode.minPlayers) startHint = 'Add a bot or invite a friend to start.';
    else if (count > mode.maxPlayers) startHint = `${mode.name} fits up to ${mode.maxPlayers} players.`;

    return h('div', { class: 'game' },
      topbar(view, `Lobby, game ${view.code}`, false),
      !S.connected ? h('p', { class: 'banner' }, 'Connection lost. Reconnecting…') : null,
      h('main', { class: 'lobby' },
        h('section', { class: 'panel', 'aria-labelledby': 'invite-h' },
          h('h2', { id: 'invite-h' }, 'Invite friends'),
          h('p', { class: 'muted small' }, 'Send this link. Anyone who opens it can join this game.'),
          h('span', { class: 'invite-link' }, inviteUrl()),
          h('div', { class: 'row' },
            h('button', { type: 'button', class: 'btn btn-primary', dataset: { key: 'copy' }, onclick: copyInvite }, 'Copy link'),
            navigator.share ? h('button', { type: 'button', class: 'btn btn-secondary', dataset: { key: 'share' }, onclick: shareInvite }, 'Share') : null,
            h('span', { class: 'muted small' }, 'Code'),
            h('span', { class: 'room-code' }, view.code))),
        h('section', { class: 'panel', 'aria-labelledby': 'mode-h' },
          h('h2', { id: 'mode-h' }, 'Mode'),
          h('div', { class: 'mode-options', role: 'radiogroup', 'aria-labelledby': 'mode-h' }, modeOptions),
          isHost ? null : h('p', { class: 'muted small', style: 'margin:10px 0 0' }, 'The host picks the mode.')),
        h('section', { class: 'panel', 'aria-labelledby': 'nope-h' },
          h('h2', { id: 'nope-h' }, 'Time to Nope'),
          h('p', { class: 'muted small', style: 'margin:0 0 10px' }, 'After each card, everyone gets this long to cancel it. Tapping “Let it happen” moves on sooner.'),
          h('div', { class: 'segmented', role: 'radiogroup', 'aria-labelledby': 'nope-h' }, nopeOptions)),
        h('section', { class: 'panel', 'aria-labelledby': 'players-h' },
          h('h2', { id: 'players-h' }, `Players, ${count} of ${mode.maxPlayers}`),
          h('ul', { class: 'player-list' }, rows),
          isHost ? h('button', {
            type: 'button', class: 'btn btn-secondary btn-wide', dataset: { key: 'add-bot' },
            disabled: count >= mode.maxPlayers, onclick: () => lobbyCall('add_bot'),
          }, 'Add a bot') : null),
        h('button', { type: 'button', class: 'link', dataset: { key: 'leave' }, onclick: leaveGame }, 'Leave game')),
      h('div', { class: 'lobby-bar' },
        isHost
          ? [h('button', {
            type: 'button', class: 'btn btn-primary btn-wide', dataset: { key: 'start' },
            disabled: !canStart, onclick: () => lobbyCall('start'),
          }, 'Start game'),
          startHint ? h('p', { class: 'muted small start-hint' }, startHint) : null]
          : h('p', { class: 'muted start-hint' }, `Waiting for ${host ? host.name : 'the host'} to start the game.`)));
  }

  function seatEl(view, gp, roomP) {
    const g = view.game;
    const isCurrent = g.currentId === gp.id && g.phase !== 'over';
    const meta = [];
    if (!gp.alive) meta.push('Exploded');
    else {
      meta.push(`${gp.handCount} ${gp.handCount === 1 ? 'card' : 'cards'}`);
      if (isCurrent && g.turnsLeft > 1) meta.push(`${g.turnsLeft} turns`);
    }
    if (roomP && !roomP.isBot && !roomP.connected && gp.alive) meta.push('offline');
    else if (roomP && roomP.afk && gp.alive) meta.push('autopilot');
    const label = gp.id === view.you ? `${gp.name} (you)` : gp.name;
    return h('li', {
      class: `seat${isCurrent ? ' is-current' : ''}${gp.alive ? '' : ' is-out'}`,
      'aria-current': isCurrent ? 'true' : null,
    },
    gp.alive ? avatarEl(roomP || { name: gp.name }) : h('span', { class: 'avatar avatar-bot', 'aria-hidden': 'true' }, '💥'),
    h('span', { class: 'seat-text' },
      h('span', { class: 'seat-name' }, label),
      h('span', { class: 'seat-meta' }, meta.join(', '))));
  }

  function statusEl(view) {
    const g = view.game;
    const you = view.you;
    const dl = deadlineLeft();
    let head = '';
    let sub = '';
    let cls = 'status';
    let showTimer = false;

    if (g.phase === 'nope') {
      const pend = g.pending;
      cls += ' is-nope';
      head = describePlay(view, pend);
      if (pend.nopes % 2 === 0) {
        sub = `${pend.nopes ? 'It’s back on after a Nope on the Nope. ' : ''}If nobody Nopes it: ${effectText(view, g, pend)}`;
      } else {
        sub = `${cap(nameOf(view, pend.lastNoperId))} played Nope. It’s cancelled unless someone Nopes the Nope.`;
      }
      showTimer = true;
    } else if (g.phase === 'favor') {
      const giver = g.prompt.playerId;
      head = giver === you ? `${cap(nameOf(view, g.prompt.toId))} asked you for a Favor` : `${cap(nameOf(view, giver))} is picking a card to give ${nameOf(view, g.prompt.toId)}`;
      sub = giver === you ? 'Pick the card you want to give.' : '';
      showTimer = !!dl;
    } else if (g.phase === 'defuse') {
      const who = g.prompt.playerId;
      head = who === you ? 'Hide the Exploding Chicken' : `${cap(nameOf(view, who))} is hiding the Exploding Chicken`;
      sub = who === you ? 'Pick where it goes back in the deck.' : 'Watch out. It could be anywhere.';
      showTimer = !!dl;
    } else if (g.phase === 'alter') {
      const who = g.prompt.playerId;
      head = who === you ? 'Rearrange the top cards' : `${cap(nameOf(view, who))} is rearranging the top of the deck`;
      showTimer = !!dl;
    } else if (g.phase === 'turn') {
      const cur = g.currentId;
      if (cur === you) {
        cls += ' is-mine';
        head = g.turnsLeft > 1 ? `Your turn, ${g.turnsLeft} turns to go` : 'Your turn';
        sub = g.turnsLeft > 1
          ? 'You were attacked. Each draw (or Skip) uses up one turn.'
          : 'Play cards if you want, then draw a card to end your turn.';
      } else {
        const p = view.players.find((x) => x.id === cur);
        head = `${cap(nameOf(view, cur))}’s turn`;
        if (g.turnsLeft > 1) sub = `${cap(nameOf(view, cur))} has ${g.turnsLeft} turns to take.`;
        else if (p && p.isBot) sub = 'The bot is thinking.';
      }
      showTimer = !!dl;
    } else if (g.phase === 'over') {
      head = g.winnerId === you ? 'You win!' : `${cap(nameOf(view, g.winnerId))} wins!`;
    }
    if (dl && dl.kind === 'reconnect') {
      sub = `Waiting for ${nameOf(view, dl.playerId)} to reconnect. A bot steps in soon.`;
    }
    const timerText = dl && dl.kind !== 'nope' && dl.kind !== 'reconnect' && dl.playerId === you
      ? h('p', { class: 'status-sub warn', dataset: { timerText: '1' } }) : null;

    return h('section', { class: cls, 'aria-live': 'polite' },
      h('h2', { class: 'status-head' }, head),
      sub ? h('p', { class: 'status-sub' }, sub) : null,
      timerText,
      showTimer ? timerBar() : null);
  }

  function tableEl(view) {
    const g = view.game;
    const myTurn = g.phase === 'turn' && g.currentId === view.you && g.me && g.me.alive;
    const canDraw = myTurn && !S.busy;
    const deckSize = g.deckCount + (g.phase === 'defuse' ? 1 : 0);
    const risk = deckSize > 0 ? g.bombsLeft / deckSize : 0;
    const pct = Math.round(risk * 100);
    const bombsWord = g.bombsLeft === 1 ? 'Exploding Chicken' : 'Exploding Chickens';
    const fillPct = Math.min(100, Math.max(3, pct));
    return h('section', { class: 'table', 'aria-label': 'Table' },
      h('button', {
        type: 'button', class: `deck${canDraw && S.selected.size === 0 ? ' is-ready' : ''}`,
        disabled: !canDraw, dataset: { key: 'deck' },
        'aria-label': canDraw ? `Draw a card. ${g.deckCount} cards left.` : `Draw pile, ${g.deckCount} cards`,
        onclick: () => act({ type: 'draw' }),
      },
      h('span', { class: 'deck-face' },
        h('span', { class: 'deck-count' }, String(g.deckCount)),
        h('span', { class: 'deck-label' }, canDraw ? (COARSE_POINTER ? 'Tap to draw' : 'Click to draw') : 'cards left'))),
      h('div', { class: 'fuse' },
        h('p', { class: 'fuse-line' }, `${g.bombsLeft} ${bombsWord} in the deck`),
        h('div', { class: 'fuse-track', role: 'img', 'aria-label': `${pct} percent chance the next card explodes` },
          h('div', { class: `fuse-fill${pct >= 25 ? ' is-hot' : ''}`, style: `width:${fillPct}%` }),
          h('span', { class: 'fuse-spark', style: `left:${fillPct}%` })),
        h('p', { class: 'fuse-odds' }, `${pct}% chance the next card explodes`)),
      h('div', { class: 'discard' },
        g.discardTop
          ? cardEl(g.discardTop, { small: true, key: 'discard', onClick: () => openSheet({ type: 'card', cardType: g.discardTop }) })
          : h('div', { class: 'discard-empty', 'aria-hidden': 'true' }),
        h('span', { class: 'discard-label' }, g.discardCount ? `Discard (${g.discardCount})` : 'Discard')));
  }

  // The top of your hand tray: what the selected card does, or a hint.
  function infoPanel(g) {
    const info = selectionInfo(g);
    if (!info) {
      return h('div', { class: 'tray-head' },
        h('span', { class: 'tray-title' }, `Your hand (${g.me.hand.length})`),
        h('span', { class: 'small muted' }, 'Tap a card to see what it does'));
    }
    return h('div', { class: `info-panel g-${info.group}`, 'aria-live': 'polite' },
      h('span', { class: 'info-icon', 'aria-hidden': 'true' }, info.icon),
      h('div', { class: 'info-body' },
        h('strong', { class: 'info-title' }, info.title),
        h('p', { class: 'info-text' }, info.text, info.how ? h('span', { class: 'info-how' }, ` ${info.how}`) : null)),
      h('button', {
        type: 'button', class: 'info-close', 'aria-label': 'Clear selection', dataset: { key: 'clear' },
        onclick: () => { S.selected.clear(); render(); },
      }, '✕'));
  }

  // During a Nope window: Nope it / Let it happen, with a countdown.
  function nopeControls(view, g) {
    const me = g.me;
    const pend = g.pending;
    const key = `${pend.id}:${pend.nopes}`;
    const lastActor = pend.lastNoperId || pend.actorId;
    const going = pend.nopes % 2 === 0;
    const passed = S.passedRound === key || view.youPassed;
    const secs = () => h('span', { class: 'secs', dataset: { timerSec: '1' } });
    if (view.you === lastActor) {
      return [h('div', { class: 'nope-wait' },
        going ? 'Waiting to see if anyone Nopes it ' : 'Waiting to see if anyone Nopes your Nope ', secs()), timerBar()];
    }
    const buttons = [];
    if (me.canNope) {
      buttons.push(h('button', {
        type: 'button', class: 'btn btn-nope', dataset: { key: 'nope' }, disabled: S.busy,
        onclick: () => act({ type: 'nope' }),
      }, going ? 'Nope it' : 'Nope the Nope', ' ', secs()));
    }
    if (!passed) {
      let passLabel = 'Let it happen';
      if (!going) passLabel = pend.actorId === view.you ? 'OK, it’s cancelled' : 'Keep it cancelled';
      buttons.push(h('button', {
        type: 'button', class: 'btn btn-secondary', dataset: { key: 'pass' }, onclick: passNope,
      }, passLabel, me.canNope ? null : [' ', secs()]));
    } else if (!me.canNope) {
      buttons.push(h('div', { class: 'nope-wait' }, 'Waiting for the others ', secs()));
    }
    let note = '';
    if (!me.canNope) note = me.hand.some((c) => c.type === 'nope') ? '' : 'You don’t have a Nope card.';
    else if (passed) note = 'You passed. You can still Nope until the time runs out.';
    return [
      h('div', { class: `nope-row${buttons.length === 1 ? ' is-single' : ''}` }, buttons),
      timerBar(),
      note ? h('p', { class: 'tray-note' }, note) : null,
    ];
  }

  function trayEl(view) {
    const g = view.game;
    const me = g.me;
    if (!me) return null;
    const myTurn = g.phase === 'turn' && g.currentId === view.you && me.alive;
    const children = [];
    if (view.youAfk && me.alive && g.phase !== 'over') {
      children.push(h('div', { class: 'afk-bar' },
        h('span', null, 'Autopilot is playing for you.'),
        h('button', { type: 'button', class: 'btn btn-primary btn-small', dataset: { key: 'back' }, onclick: () => lobbyCall('im_back') }, 'I’m back')));
    }
    if (!me.alive) {
      children.push(h('p', { class: 'hand-empty' }, 'You exploded. You can keep watching until the game ends.'));
      return h('section', { class: 'tray', 'aria-label': 'Your hand' }, children);
    }
    const sorted = me.hand.slice().sort((a, b) => (HAND_ORDER.indexOf(a.type) - HAND_ORDER.indexOf(b.type)) || (a.id - b.id));
    children.push(infoPanel(g));
    if (!sorted.length) children.push(h('p', { class: 'hand-empty' }, 'No cards. You’ll draw one at the end of your turn.'));
    else {
      children.push(h('div', { class: 'hand-wrap' }, h('div', { class: 'hand', role: 'group', 'aria-label': 'Cards in your hand' },
        sorted.map((c) => cardEl(c.type, {
          key: `card-${c.id}`,
          pressable: true,
          selected: S.selected.has(c.id),
          isNew: c.id === me.lastDrawnId,
          onClick: () => {
            if (S.selected.has(c.id)) S.selected.delete(c.id);
            else S.selected.add(c.id);
            render();
          },
        })))));
    }
    if (g.phase === 'nope') {
      children.push(...nopeControls(view, g).filter(Boolean));
      return h('section', { class: 'tray', 'aria-label': 'Your hand' }, children);
    }
    const analysis = analyzeSelection(g);
    children.push(h('div', { class: 'actions' },
      h('button', {
        type: 'button', class: 'btn btn-primary', dataset: { key: 'play' },
        disabled: !(myTurn && analysis.ok) || S.busy, onclick: startPlay,
      }, analysis.ok ? analysis.label : 'Play'),
      h('button', {
        type: 'button', class: `btn ${myTurn && !S.selected.size ? 'btn-primary' : 'btn-secondary'}`, dataset: { key: 'draw' },
        disabled: !myTurn || S.busy, onclick: () => act({ type: 'draw' }),
      }, 'Draw a card')));
    return h('section', { class: 'tray', 'aria-label': 'Your hand' }, children);
  }

  function renderGame(view) {
    const g = view.game;
    const mode = EC.modes[g.mode];
    const order = [];
    const meIndex = g.players.findIndex((p) => p.id === view.you);
    for (let i = 0; i < g.players.length; i++) {
      order.push(g.players[(Math.max(0, meIndex) + i) % g.players.length]);
    }
    const seats = order.map((gp) => seatEl(view, gp, view.players.find((p) => p.id === gp.id)));
    const log = g.log.slice(-5).reverse().map((e) => h('li', { class: `k-${e.kind}` }, e.text));
    return h('div', { class: 'game' },
      topbar(view, `${mode.name}, game ${view.code}`, true),
      !S.connected ? h('p', { class: 'banner' }, 'Connection lost. Reconnecting…') : null,
      h('ul', { class: 'rail', 'aria-label': 'Players' }, seats),
      tableEl(view),
      statusEl(view),
      h('ul', { class: 'log', 'aria-label': 'What just happened' }, log),
      h('div', { class: 'spacer' }),
      trayEl(view));
  }

  // ---------- sheets ----------

  function sheetWrap(content, { dismissable, label } = {}) {
    return h('div', {
      class: 'overlay',
      onclick: dismissable ? (e) => { if (e.target === e.currentTarget) closeSheet(); } : null,
    }, h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': label || 'Dialog' }, content));
  }

  function closeButton(label, key) {
    return h('div', { class: 'sheet-actions', style: 'margin-top:16px' },
      h('button', { type: 'button', class: 'btn btn-primary', dataset: { key: key || 'sheet-close' }, onclick: closeSheet }, label || 'Close'));
  }

  function handCounts(view) {
    const counts = {};
    const me = view.game && view.game.me;
    if (me) for (const c of me.hand) counts[c.type] = (counts[c.type] || 0) + 1;
    return counts;
  }

  function guideRow(type, have) {
    const info = CARDS[type];
    return h('div', { class: 'guide-row' },
      cardEl(type, { small: true }),
      h('div', { class: 'guide-text' },
        h('div', { class: 'guide-title' }, h('strong', null, info.name), have ? h('span', { class: 'tag tag-host' }, `You have ${have}`) : null),
        h('p', null, info.text),
        h('p', { class: 'muted small' }, info.how)));
  }

  function cardGuide(view) {
    const modeId = view.game ? view.game.mode : view.mode;
    const mode = EC.modes[modeId];
    const types = Object.keys(CARDS).filter((t) => mode.box[t] > 0);
    const have = handCounts(view);
    const mine = types.filter((t) => have[t]);
    const others = types.filter((t) => !have[t]);
    return h('div', { class: 'guide' },
      h('h2', null, 'Card guide'),
      h('p', { class: 'muted' }, `What every card in ${mode.name} does. Tap a card in your hand during the game to see this too.`),
      mine.length ? [h('h3', null, 'In your hand'), mine.map((t) => guideRow(t, have[t]))] : null,
      h('h3', null, mine.length ? 'Other cards' : 'All cards'),
      others.map((t) => guideRow(t, 0)),
      h('h3', null, 'Combos'),
      h('p', null, 'Any 2 cards with the same name: steal a random card from a player.'),
      h('p', null, 'Any 3 cards with the same name: name a card. If they have it, it’s yours.'),
      h('p', { class: 'muted small' }, 'A Wild Chicken matches any chicken card. A card’s own text doesn’t matter in a combo.'),
      closeButton('Got it', 'guide-close'));
  }

  function rulesContent(view) {
    const modeId = view.game ? view.game.mode : view.mode;
    const mode = EC.modes[modeId];
    return h('div', { class: 'rules' },
      h('h2', null, 'How to play'),
      h('p', { class: 'muted' }, `${mode.name}: ${mode.blurb}`),
      h('h3', null, 'The goal'),
      h('p', null, 'Don’t explode. The last player still in the game wins. There is always one fewer Exploding Chicken than players, so everyone explodes except one.'),
      h('h3', null, 'Your turn'),
      h('ul', null,
        h('li', null, 'Play as many cards as you like, or none.'),
        h('li', null, 'Then draw one card. That ends your turn.'),
        h('li', null, 'Draw an Exploding Chicken without a Defuse and you’re out. With a Defuse, it’s used for you and you hide the chicken back in the deck, anywhere you like.')),
      h('h3', null, 'Nope'),
      h('p', null, `After any card is played, everyone gets ${view.nopeSeconds || 8} seconds to Nope it, even on someone else’s turn. A Nope can be Noped too. Nope can’t stop an Exploding Chicken or a Defuse. Tap “Let it happen” to move on sooner.`),
      h('h3', null, 'Attacks stack'),
      h('p', null, 'An Attack ends your turn without drawing and gives the next player 2 turns. If you were attacked and you Attack back, your remaining turns pass on plus 2 more. A Skip only covers one turn.'),
      h('h3', null, 'Combos'),
      h('p', null, 'Any 2 matching cards steal a random card from a player. Any 3 matching cards let you name the card you want. Chicken cards only work in combos.'),
      modeId === 'party' ? h('p', { class: 'muted' }, 'Party Pack uses part of the deck for 2 to 7 players and all of it for 8 to 10.') : null,
      h('div', { class: 'sheet-actions', style: 'margin-top:16px' },
        h('button', { type: 'button', class: 'btn btn-secondary', dataset: { key: 'rules-cards' }, onclick: () => openSheet({ type: 'cards' }) }, 'See what each card does'),
        h('button', { type: 'button', class: 'btn btn-primary', dataset: { key: 'rules-close' }, onclick: closeSheet }, 'Close')));
  }

  function renderSheet(view) {
    const sh = S.sheet;
    if (!sh) return null;
    const g = view.game;
    const cancel = (key) => h('button', { type: 'button', class: 'btn btn-secondary', dataset: { key: key || 'cancel' }, onclick: closeSheet }, 'Cancel');

    if (sh.type === 'rules') return sheetWrap(rulesContent(view), { dismissable: true, label: 'How to play' });
    if (sh.type === 'cards') return sheetWrap(cardGuide(view), { dismissable: true, label: 'Card guide' });

    if (sh.type === 'card') {
      const info = CARDS[sh.cardType];
      return sheetWrap([
        h('div', { class: 'card-detail' }, cardEl(sh.cardType), h('div', null,
          h('h2', null, info.name),
          h('p', null, info.text),
          h('p', { class: 'muted' }, info.how))),
        closeButton('Got it', 'card-close'),
      ], { dismissable: true, label: info.name });
    }

    if (sh.type === 'menu') {
      return sheetWrap([
        h('h2', null, 'Menu'),
        h('div', { class: 'sheet-actions' },
          h('button', { type: 'button', class: 'btn btn-secondary', dataset: { key: 'menu-rules' }, onclick: () => openSheet({ type: 'rules' }) }, 'How to play'),
          h('button', { type: 'button', class: 'btn btn-secondary', dataset: { key: 'menu-cards' }, onclick: () => openSheet({ type: 'cards' }) }, 'Card guide'),
          h('button', {
            type: 'button', class: 'btn btn-secondary', dataset: { key: 'leave-game' },
            onclick: () => (view.status === 'playing' ? openSheet({ type: 'leave' }) : leaveGame()),
          }, 'Leave game'),
          h('button', { type: 'button', class: 'btn btn-primary', dataset: { key: 'menu-close' }, onclick: closeSheet }, 'Back to the game')),
      ], { dismissable: true, label: 'Menu' });
    }

    if (sh.type === 'leave') {
      return sheetWrap([
        h('h2', null, 'Leave this game?'),
        h('p', null, 'A bot will play your seat until the game ends. You can’t come back to this game.'),
        h('div', { class: 'sheet-actions' },
          h('button', { type: 'button', class: 'btn btn-primary', dataset: { key: 'confirm-leave' }, onclick: () => { S.sheet = null; leaveGame(); } }, 'Leave game'),
          cancel('cancel-leave')),
      ], { dismissable: true, label: 'Leave game' });
    }

    if (!g) return null;

    if (sh.type === 'target') {
      const a = sh.play;
      const verb = {
        favor: 'Who should give you a card?',
        targeted_attack: 'Who has to take the turns?',
        pair: 'Who do you want to steal from?',
        triple: 'Who do you want to ask?',
      }[a.action];
      const choices = validTargets(view, a.action).map((p) => {
        const roomP = view.players.find((x) => x.id === p.id) || { name: p.name };
        return h('button', {
          type: 'button', class: 'choice', dataset: { key: `target-${p.id}` },
          onclick: () => {
            if (a.needsName) {
              openSheet({ type: 'name', play: a, targetId: p.id });
            } else {
              S.sheet = null;
              sendPlay(a.cardIds, { targetId: p.id });
            }
          },
        }, avatarEl(roomP), h('span', { class: 'grow' }, p.name), h('span', { class: 'muted small' }, `${p.handCount} ${p.handCount === 1 ? 'card' : 'cards'}`));
      });
      return sheetWrap([h('h2', null, verb), h('div', { class: 'choice-list' }, choices), h('div', { class: 'sheet-actions' }, cancel())],
        { dismissable: true, label: verb });
    }

    if (sh.type === 'name') {
      const target = nameOf(view, sh.targetId);
      return sheetWrap([
        h('h2', null, `Which card do you want from ${target}?`),
        h('p', { class: 'muted' }, 'If they have one, they hand it over. If not, you get nothing.'),
        h('div', { class: 'sheet-cards' }, g.nameable.map((t) => cardEl(t, {
          small: true, key: `name-${t}`,
          onClick: () => {
            S.sheet = null;
            sendPlay(sh.play.cardIds, { targetId: sh.targetId, namedType: t });
          },
        }))),
        h('div', { class: 'sheet-actions' }, cancel()),
      ], { dismissable: true, label: 'Name a card' });
    }

    if (sh.type === 'peek') {
      const slots = sh.types.map((t, i) => h('div', { class: 'peek-slot' }, cardEl(t, { small: true }), i === 0 ? 'Next card' : `${i + 1}${ordSuffix(i + 1)} card`));
      return sheetWrap([
        h('h2', null, 'Top of the deck'),
        h('p', { class: 'muted' }, 'Only you can see this. The next card drawn is on the left.'),
        h('div', { class: 'peek-row' }, slots.length ? slots : h('p', null, 'The deck is empty.')),
        h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn btn-primary', dataset: { key: 'peek-ok' }, onclick: closeSheet }, 'Got it')),
      ], { dismissable: true, label: 'Top of the deck' });
    }

    if (sh.type === 'favor' && g.prompt && g.prompt.type === 'favor') {
      const to = nameOf(view, g.prompt.toId);
      const hand = g.me.hand.slice().sort((a, b) => (HAND_ORDER.indexOf(a.type) - HAND_ORDER.indexOf(b.type)) || (a.id - b.id));
      const picked = hand.find((c) => c.id === S.favorPick);
      return sheetWrap([
        h('h2', null, `${cap(to)} asked you for a Favor`),
        h('p', null, 'Pick one card to give them.'),
        h('div', { class: 'sheet-cards' }, hand.map((c) => cardEl(c.type, {
          small: true, key: `fav-${c.id}`, pressable: true, selected: S.favorPick === c.id,
          onClick: () => { S.favorPick = c.id; render(); },
        }))),
        picked ? h('p', { class: 'muted small' }, `${CARDS[picked.type].name}: ${CARDS[picked.type].text}`) : null,
        timerBar(),
        h('div', { class: 'sheet-actions' },
          h('button', {
            type: 'button', class: 'btn btn-primary', dataset: { key: 'favor-give' }, disabled: !picked || S.busy,
            onclick: () => act({ type: 'favor', cardId: S.favorPick }),
          }, picked ? `Give ${CARDS[picked.type].name}` : 'Pick a card')),
      ], { label: 'Give a card' });
    }

    if (sh.type === 'defuse' && g.prompt && g.prompt.type === 'defuse') {
      const n = g.prompt.deckCount;
      const pos = Math.min(Math.max(0, S.defusePos), n);
      let where;
      if (pos === 0) where = 'On top: the very next card drawn';
      else if (pos === n) where = 'At the bottom of the deck';
      else where = `${pos + 1}${ordSuffix(pos + 1)} card from the top`;
      const mineAgain = g.turnsLeft > 1;
      return sheetWrap([
        h('h2', null, 'Hide the Exploding Chicken'),
        h('p', null, 'Your Defuse saved you. Put the chicken back anywhere in the deck. Nobody else sees where.'),
        h('p', { class: 'range-label', 'aria-live': 'polite' }, where),
        h('label', { class: 'visually-hidden', for: 'defuse-range' }, 'Position in the deck'),
        h('input', {
          id: 'defuse-range', class: 'range', type: 'range', min: '0', max: String(n), step: '1', value: String(pos),
          dataset: { key: 'defuse-range' },
          oninput: (e) => { S.defusePos = Number(e.target.value); render(); },
        }),
        h('div', { class: 'row small muted', style: 'justify-content:space-between' }, h('span', null, 'Top'), h('span', null, 'Bottom')),
        mineAgain ? h('p', { class: 'warn small', style: 'margin-top:8px' }, 'You still have another turn after this one, so a chicken on top comes to you.') : null,
        h('div', { class: 'row', style: 'margin:10px 0' },
          h('button', { type: 'button', class: 'btn btn-secondary btn-small', dataset: { key: 'defuse-top' }, onclick: () => { S.defusePos = 0; render(); } }, 'Top'),
          h('button', { type: 'button', class: 'btn btn-secondary btn-small', dataset: { key: 'defuse-bottom' }, onclick: () => { S.defusePos = n; render(); } }, 'Bottom'),
          h('button', { type: 'button', class: 'btn btn-secondary btn-small', dataset: { key: 'defuse-random' }, onclick: () => act({ type: 'defuse', position: 'random' }) }, 'Random spot')),
        timerBar(),
        h('div', { class: 'sheet-actions' },
          h('button', {
            type: 'button', class: 'btn btn-primary', dataset: { key: 'defuse-confirm' }, disabled: S.busy,
            onclick: () => act({ type: 'defuse', position: pos }),
          }, 'Hide it here')),
      ], { label: 'Hide the Exploding Chicken' });
    }

    if (sh.type === 'alter' && g.prompt && g.prompt.type === 'alter') {
      const byId = new Map(g.prompt.cards.map((c) => [c.id, c]));
      const order = S.alterOrder.filter((id) => byId.has(id));
      const move = (i, d) => {
        const j = i + d;
        if (j < 0 || j >= order.length) return;
        const next = order.slice();
        [next[i], next[j]] = [next[j], next[i]];
        S.alterOrder = next;
        render();
      };
      const items = order.map((id, i) => {
        const c = byId.get(id);
        return h('div', { class: 'alter-item' },
          h('span', { class: 'alter-pos' }, i === 0 ? 'Next' : `${i + 1}${ordSuffix(i + 1)}`),
          cardEl(c.type, { small: true }),
          h('span', { class: 'alter-moves' },
            h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'aria-label': `Move ${CARDS[c.type].name} up`, disabled: i === 0, dataset: { key: `up-${id}` }, onclick: () => move(i, -1) }, '↑'),
            h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'aria-label': `Move ${CARDS[c.type].name} down`, disabled: i === order.length - 1, dataset: { key: `down-${id}` }, onclick: () => move(i, 1) }, '↓')));
      });
      return sheetWrap([
        h('h2', null, 'Rearrange the top cards'),
        h('p', null, 'Only you can see these. The top row is the next card drawn.'),
        h('div', { class: 'alter-list' }, items),
        timerBar(),
        h('div', { class: 'sheet-actions' },
          h('button', {
            type: 'button', class: 'btn btn-primary', dataset: { key: 'alter-confirm' }, disabled: S.busy,
            onclick: () => act({ type: 'alter', order }),
          }, 'Put them back')),
      ], { label: 'Rearrange the top cards' });
    }
    return null;
  }

  function ordSuffix(n) {
    const v = n % 100;
    if (v >= 11 && v <= 13) return 'th';
    return { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
  }

  function renderOver(view) {
    const g = view.game;
    if (!g || g.phase !== 'over') return null;
    const isHost = view.hostId === view.you;
    const won = g.winnerId === view.you;
    const winner = g.players.find((p) => p.id === g.winnerId);
    return h('div', { class: 'overlay' },
      h('div', { class: 'sheet over-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Game over' },
        h('div', { class: 'over-emoji', 'aria-hidden': 'true' }, won ? '🏆' : '🐔'),
        h('h2', null, won ? 'You win!' : `${winner ? winner.name : 'Someone'} wins!`),
        h('p', { class: 'muted' }, won ? 'Last chicken standing.' : 'Everyone else exploded.'),
        h('div', { class: 'sheet-actions' },
          isHost
            ? h('button', { type: 'button', class: 'btn btn-primary', dataset: { key: 'again' }, onclick: () => lobbyCall('back_to_lobby') }, 'Play again')
            : h('p', { class: 'muted' }, 'The host can start another round.'),
          h('button', { type: 'button', class: 'btn btn-secondary', dataset: { key: 'over-leave' }, onclick: leaveGame }, 'Leave'))));
  }

  // ---------- render ----------

  function render() {
    const app = document.getElementById('app');
    const active = document.activeElement;
    const focusKey = active && active.dataset ? active.dataset.key : null;
    const selStart = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    const hand = app.querySelector('.hand');
    const handScroll = hand ? hand.scrollLeft : 0;
    const sheet = document.querySelector('.sheet');
    const sheetScroll = sheet ? sheet.scrollTop : 0;
    const sheetTypeBefore = sheet ? sheet.getAttribute('aria-label') : null;

    const view = S.view;
    let screen;
    if (S.screen === 'room' && view) {
      screen = view.status === 'lobby' || !view.game ? renderLobby(view) : renderGame(view);
    } else {
      screen = renderHome();
    }
    const overlays = [];
    if (S.screen === 'room' && view) {
      const sheetEl = renderSheet(view);
      const over = view.status !== 'lobby' && view.game ? renderOver(view) : null;
      if (sheetEl) overlays.push(sheetEl);
      else if (over) overlays.push(over);
    }
    app.replaceChildren(screen, ...overlays);

    let screenKey = 'home';
    if (S.screen === 'room' && view) {
      screenKey = view.status === 'lobby' || !view.game ? `lobby:${view.code}` : `game:${view.code}:${view.gameNumber}`;
    }
    const newScreen = screenKey !== S.lastScreenKey;
    if (newScreen) {
      S.lastScreenKey = screenKey;
      window.scrollTo(0, 0);
      document.querySelectorAll('.flash').forEach((el) => el.remove()); // nothing left over from the last game
    }

    const newHand = app.querySelector('.hand');
    if (newHand) {
      newHand.scrollLeft = newScreen ? 0 : handScroll;
      const drawnId = view && view.game && view.game.me ? view.game.me.lastDrawnId : null;
      if (drawnId && drawnId !== S.scrolledToDrawn) {
        S.scrolledToDrawn = drawnId;
        const el = newHand.querySelector(`[data-key="card-${drawnId}"]`);
        if (el && newHand.scrollWidth > newHand.clientWidth) {
          newHand.scrollLeft = Math.max(0, el.offsetLeft - newHand.offsetLeft - (newHand.clientWidth - el.offsetWidth) / 2);
        }
      }
    }
    const newSheet = document.querySelector('.sheet');
    if (newSheet && sheet && newSheet.getAttribute('aria-label') === sheetTypeBefore) newSheet.scrollTop = sheetScroll;
    if (focusKey) {
      const el = app.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
      if (el && !el.disabled) {
        el.focus({ preventScroll: true });
        if (selStart !== null && typeof el.setSelectionRange === 'function') {
          try { el.setSelectionRange(selStart, selStart); } catch (e) { /* not a text input */ }
        }
      }
    }
    updateTimers();
    keepAwake(!!(view && view.status === 'playing' && S.screen === 'room'));

    const g = view && view.game;
    const myTurn = g && g.phase === 'turn' && g.currentId === view.you;
    document.title = myTurn ? 'Your turn! Exploding Chickens' : 'Exploding Chickens';
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !S.sheet) return;
    if (['rules', 'cards', 'card', 'menu', 'target', 'name', 'peek', 'leave'].includes(S.sheet.type)) closeSheet();
  });

  render();
  connect();
}());

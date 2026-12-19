// Content script for chess.com bot games.
//
// Reads the position (from bridge.js, or from the board's markup if that is
// unavailable), asks the engine to analyse it, and shows the result: a panel
// that says when a Brilliant or Great move is available, an optional arrow on
// the board, and chess.com-style labels for the last moves played.
(() => {
  'use strict';
  if (window.__moveSpotterContent) return;
  window.__moveSpotterContent = true;

  const BRIDGE = '__moveSpotterBridge__';
  const BOT_PATH = /^\/play\/computer(\/|$)/;
  const DEFAULTS = {
    enabled: true,
    alertOn: 'great', // 'brilliant' | 'great'
    reveal: 'click', // 'click' | 'auto'
    sound: true,
    showEval: true,
    showLastMoves: true,
    alertMate: true,
    thinkTime: 1500,
  };
  // Stop each search after this many positions. With several engine threads
  // that takes a fraction of a second; one thread stops at the time cap.
  const SEARCH_NODES = 3_000_000;
  // Alert on a forced checkmate in this many moves or fewer.
  const MATE_ALERT_MAX = 4;
  const MATE_COLOR = '#d94c8a';

  const CLASS_INFO = {
    brilliant: { label: 'Brilliant', symbol: '!!', color: '#26c2a3' },
    great: { label: 'Great', symbol: '!', color: '#749bbf' },
    best: { label: 'Best', symbol: '★', color: '#81b64c' },
    excellent: { label: 'Excellent', symbol: '👍', color: '#81b64c' },
    good: { label: 'Good', symbol: '✓', color: '#95b776' },
    inaccuracy: { label: 'Inaccuracy', symbol: '?!', color: '#f7c631' },
    mistake: { label: 'Mistake', symbol: '?', color: '#ffa459' },
    miss: { label: 'Miss', symbol: '✕', color: '#ff7769' },
    blunder: { label: 'Blunder', symbol: '??', color: '#fa412d' },
    forced: { label: 'Forced', symbol: '→', color: '#96af8b' },
  };

  // What the panel, arrow and badge show for a status: a move class, or a mate.
  function statusInfo(status) {
    if (status.cls === 'mate') return { label: 'Checkmate', symbol: `M${status.mate}`, color: MATE_COLOR };
    return CLASS_INFO[status.cls] || CLASS_INFO.best;
  }

  // Same thresholds as lib/analysis.js (expected points lost).
  function classifyLoss(loss) {
    if (loss < 0.0025) return 'best';
    if (loss <= 0.02) return 'excellent';
    if (loss <= 0.05) return 'good';
    if (loss <= 0.1) return 'inaccuracy';
    if (loss <= 0.2) return 'mistake';
    return 'blunder';
  }

  let settings = { ...DEFAULTS };
  let bridgeState = null;
  let view = null; // the position on screen, normalised
  let viewKey = '';
  let dead = false;

  const results = new Map(); // fen -> analysis result
  const pending = new Map(); // `${mode} ${fen}` -> promise
  const played = new Map(); // fen after a move -> { beforeFen, from, to, san, mover }
  const alerted = new Set();
  const revealed = new Set();

  const turnOf = (fen) => (fen ? fen.split(' ')[1] : null);
  const samePosition = (a, b) => !!a && !!b && a.split(' ').slice(0, 4).join(' ') === b.split(' ').slice(0, 4).join(' ');

  // ---------------------------------------------------------------- settings

  function alive() {
    if (dead) return false;
    try {
      if (chrome.runtime?.id) return true;
    } catch {
      // extension was reloaded or removed
    }
    teardown();
    return false;
  }

  chrome.storage.sync.get(DEFAULTS).then((s) => {
    settings = { ...DEFAULTS, ...s };
    refresh(true);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [k, { newValue }] of Object.entries(changes)) settings[k] = newValue ?? DEFAULTS[k];
    if (changes.thinkTime) results.clear();
    refresh(true);
  });

  // --------------------------------------------------------- board geometry

  // The board being played on: the one the bridge named, else the largest.
  function findBoard(boardId) {
    const byId = boardId && document.getElementById(boardId);
    if (byId && byId.getBoundingClientRect().width > 0) return byId;
    let best = null;
    let bestArea = 0;
    for (const b of document.querySelectorAll('wc-chess-board, chess-board')) {
      const r = b.getBoundingClientRect();
      if (r.width * r.height > bestArea) {
        best = b;
        bestArea = r.width * r.height;
      }
    }
    return best;
  }

  const median = (xs) => {
    const a = [...xs].sort((x, y) => x - y);
    return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  };

  // Where the squares really are on screen, worked out from where chess.com
  // draws its pieces (each piece element is one square and names its square
  // in its class). This holds whatever the orientation, board size or
  // coordinate style. The newer WebGL board draws on a canvas and has no
  // piece elements; then the element's box and `flippedHint` (chess.com's
  // own orientation setting, read by the bridge) are used.
  function boardGeometry(boardEl, flippedHint = null) {
    const rect = boardEl.getBoundingClientRect();
    const flipped = typeof flippedHint === 'boolean' ? flippedHint : boardEl.classList.contains('flipped');
    const fallback = { left: rect.left, top: rect.top, size: rect.width / 8, flipped, measured: false };
    const samples = [];
    for (const el of boardEl.querySelectorAll('.piece, .highlight')) {
      const m = /square-([1-8])([1-8])/.exec(el.getAttribute('class') || '');
      if (!m) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4) continue;
      samples.push({ f: +m[1] - 1, r: +m[2] - 1, cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width });
    }
    if (samples.length < 2 || !rect.width) return fallback;
    let size = median(samples.map((x) => x.w));
    if (Math.abs(size - rect.width / 8) > rect.width / 32) size = rect.width / 8;
    const fit = (flipped) => {
      const ox = samples.map((x) => x.cx - ((flipped ? 7 - x.f : x.f) + 0.5) * size);
      const oy = samples.map((x) => x.cy - ((flipped ? x.r : 7 - x.r) + 0.5) * size);
      const left = median(ox);
      const top = median(oy);
      // Spread of the fit, plus distance from the element's corner to break ties.
      let err = Math.abs(left - rect.left) + Math.abs(top - rect.top);
      for (let i = 0; i < samples.length; i++) err += Math.abs(ox[i] - left) + Math.abs(oy[i] - top);
      return { left, top, size, flipped, err, measured: true };
    };
    const normal = fit(false);
    const reversed = fit(true);
    return normal.err <= reversed.err ? normal : reversed;
  }

  // Is a piece of `color` drawn on `square`? null if the board has no piece
  // elements to check against.
  function pieceColorOn(boardEl, square) {
    if (!boardEl.querySelector('.piece')) return null;
    const cls = `square-${square.charCodeAt(0) - 96}${square[1]}`;
    for (const el of boardEl.getElementsByClassName(cls)) {
      const m = /(?:^|\s)([wb])[pnbrqk](?=\s|$)/.exec(el.getAttribute('class') || '');
      if (m && el.classList.contains('piece')) return m[1];
    }
    return '';
  }

  // ------------------------------------------------------------ board input

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data[BRIDGE] !== 'state') return;
    bridgeState = e.data.state;
    refresh();
  });
  window.postMessage({ [BRIDGE]: 'resend' }, location.origin);

  function fromBridge(s) {
    if (!s.fen) return null;
    if (s.event && !/bot|computer/i.test(s.event)) return { blocked: true };
    let myColor = s.playingAs === 2 ? 'b' : s.playingAs === 1 ? 'w' : null;
    if (!myColor) {
      const b = findBoard(s.boardId);
      myColor = (b ? boardGeometry(b, s.flipped).flipped : s.flipped) ? 'b' : 'w';
    }
    const opponent = (myColor === 'w' ? s.black : s.white) || 'Bot';
    // chess.com reports the game's final move even while you browse back
    // through the move list, so only trust it when it led to this position.
    const atEnd = !s.lastMove || !s.lastMove.afterFen || samePosition(s.lastMove.afterFen, s.fen);
    const lastMove = s.lastMove && s.lastMove.beforeFen && atEnd ? s.lastMove : null;
    return { fen: s.fen, myColor, flipped: s.flipped, gameOver: s.gameOver && atEnd, reviewing: !atEnd, lastMove, boardId: s.boardId, opponent };
  }

  // Fallback when chess.com's board object is not reachable: rebuild the
  // position from the piece elements (castling rights are guessed from where
  // the kings and rooks stand, and en passant is ignored).
  let domCandidate = null;
  function fromDom() {
    const board = findBoard(null);
    if (!board) return null;
    const grid = Array.from({ length: 8 }, () => Array(8).fill(null));
    for (const el of board.querySelectorAll('.piece')) {
      const cls = typeof el.className === 'string' ? el.className : el.getAttribute('class') || '';
      const piece = /(?:^|\s)([wb][pnbrqk])(?=\s|$)/.exec(cls);
      const sq = /square-([1-8])([1-8])/.exec(cls);
      if (piece && sq) grid[+sq[2] - 1][+sq[1] - 1] = piece[1];
    }
    const rows = [];
    for (let r = 7; r >= 0; r--) {
      let row = '';
      let empty = 0;
      for (let f = 0; f < 8; f++) {
        const pc = grid[r][f];
        if (!pc) {
          empty++;
          continue;
        }
        if (empty) row += empty;
        empty = 0;
        row += pc[0] === 'w' ? pc[1].toUpperCase() : pc[1];
      }
      if (empty) row += empty;
      rows.push(row);
    }
    let turn = 'w';
    let fullmove = 1;
    const list = document.querySelector('wc-simple-move-list, .move-list');
    if (list) {
      const selected = list.querySelector('.selected');
      const nodes = list.querySelectorAll('.node');
      const node = (selected && selected.closest('.node')) || nodes[nodes.length - 1];
      if (node) {
        turn = node.classList.contains('white-move') ? 'b' : 'w';
        const number = Number(node.closest('[data-whole-move-number]')?.dataset.wholeMoveNumber || 1);
        fullmove = turn === 'w' ? number + 1 : number;
      }
    }
    let castling = '';
    if (grid[0][4] === 'wk') castling += (grid[0][7] === 'wr' ? 'K' : '') + (grid[0][0] === 'wr' ? 'Q' : '');
    if (grid[7][4] === 'bk') castling += (grid[7][7] === 'br' ? 'k' : '') + (grid[7][0] === 'br' ? 'q' : '');
    const fen = `${rows.join('/')} ${turn} ${castling || '-'} - 0 ${fullmove}`;

    let lastMove = null;
    const marks = [...board.querySelectorAll('.highlight')]
      .map((el) => /square-([1-8])([1-8])/.exec(el.getAttribute('class') || ''))
      .filter(Boolean);
    if (marks.length === 2) {
      const sqName = (m) => 'abcdefgh'[+m[1] - 1] + m[2];
      const occupied = (m) => !!grid[+m[2] - 1][+m[1] - 1];
      const to = marks.find(occupied);
      const from = marks.find((m) => !occupied(m));
      if (to && from) lastMove = { from: sqName(from), to: sqName(to), san: null, beforeFen: null };
    }
    const flipped = boardGeometry(board).flipped;
    return { fen, myColor: flipped ? 'b' : 'w', flipped, gameOver: false, lastMove, boardId: board.id || null, opponent: 'Bot' };
  }

  function readView() {
    if (!BOT_PATH.test(location.pathname)) return null;
    if (bridgeState && bridgeState.api) return fromBridge(bridgeState);
    // Require the markup to be stable across two polls so that piece
    // animations are not read as positions.
    const dom = fromDom();
    if (!dom) return null;
    const key = dom.fen;
    if (domCandidate !== key) {
      domCandidate = key;
      return view;
    }
    if (dom.lastMove && view && !view.blocked && view.fen !== dom.fen && turnOf(view.fen) !== turnOf(dom.fen)) {
      dom.lastMove.beforeFen = view.fen;
    } else if (dom.lastMove && view && view.fen === dom.fen) {
      dom.lastMove.beforeFen = view.lastMove?.beforeFen || null;
    }
    return dom;
  }

  setInterval(() => {
    if (!bridgeState || !bridgeState.api) refresh();
  }, 300);

  // ---------------------------------------------------------------- engine

  function send(message) {
    if (!alive()) return Promise.resolve(null);
    try {
      return chrome.runtime.sendMessage(message).catch(() => null);
    } catch {
      teardown();
      return Promise.resolve(null);
    }
  }

  // Ask the engine page directly; if it is not running yet, have the
  // background script start it and try again.
  let engineStarting = null;
  function ensureEngine() {
    engineStarting ??= send({ type: 'ensureEngine' }).finally(() => {
      engineStarting = null;
    });
    return engineStarting;
  }

  async function analyzeRemote(payload) {
    const message = { target: 'offscreen', type: 'analyze', payload };
    let res = await send(message);
    if (res == null && alive()) {
      await ensureEngine();
      res = await send(message);
    }
    return res;
  }

  function score(r) {
    return (r.mode === 'full' ? 100 : 0) + (r.stopped ? 0 : 50) + (r.depth || 0);
  }

  function store(res) {
    if (res.gameOver) {
      res.bestEP = res.checkmate ? 0 : 0.5;
      res.depth = 99;
    }
    const old = results.get(res.fen);
    if (!old || score(res) >= score(old)) results.set(res.fen, res);
    if (results.size > 400) results.delete(results.keys().next().value);
  }

  function request(fen, mode, lastMove) {
    const have = results.get(fen);
    if (have && (have.gameOver || (!have.stopped && (have.mode === 'full' || mode === 'quick')))) {
      return Promise.resolve(have);
    }
    const key = `${mode} ${fen}`;
    if (pending.has(key)) return pending.get(key);
    const payload = {
      fen,
      mode,
      movetime: Number(settings.thinkTime) || DEFAULTS.thinkTime,
      // The thinking time is only a cap: the search stops once it has looked
      // at SEARCH_NODES positions.
      depth: 40,
      nodes: SEARCH_NODES,
      lastMove: lastMove ? { from: lastMove.from, to: lastMove.to } : null,
    };
    const p = analyzeRemote(payload)
      .then((res) => {
        if (res && !res.cancelled && !res.error && res.fen) store(res);
        else if (res?.error) console.debug('[Great-Move-O-Meter]', res.error);
        return res;
      })
      .finally(() => pending.delete(key));
    pending.set(key, p);
    return p;
  }

  // ------------------------------------------------------- classification

  function classifyPlayed(afterFen, checkMiss = true) {
    const pm = played.get(afterFen);
    if (!pm) return null;
    const before = results.get(pm.beforeFen);
    if (!before || before.bestEP == null) return { ...pm, cls: null };
    if (before.legalCount === 1) return { ...pm, cls: 'forced' };

    const line = before.lines.find((l) => l.from === pm.from && l.to === pm.to);
    const after = results.get(afterFen);
    let cls = null;
    if (line && (before.mode === 'full' || line.rank === 1)) {
      cls = line.cls;
    } else if (after && after.bestEP != null && (after.depth || 0) >= 8) {
      cls = classifyLoss(Math.max(0, before.bestEP - (1 - after.bestEP)));
    }
    // Miss: not punishing the opponent's mistake, without going on to lose.
    if (checkMiss && (cls === 'mistake' || cls === 'blunder') && after?.bestEP != null && 1 - after.bestEP >= 0.4) {
      const prev = classifyPlayed(pm.beforeFen, false);
      if (prev && (prev.cls === 'mistake' || prev.cls === 'blunder')) cls = 'miss';
    }
    return { ...pm, cls };
  }

  // ------------------------------------------------------------- main loop

  function refresh(force = false) {
    if (!alive()) return;
    let next = null;
    if (settings.enabled) next = readView();
    const key = next ? JSON.stringify([next.fen, next.flipped, next.gameOver, next.blocked, next.lastMove?.to]) : '';
    if (!force && key === viewKey) return;
    viewKey = key;
    view = next;
    // Load the engine as soon as a bot game is on screen.
    if (view && !view.blocked && !refresh.warmed) {
      refresh.warmed = true;
      ensureEngine();
    }
    onPosition();
  }

  function onPosition() {
    if (!view || view.blocked) {
      ui.hide();
      board.hide();
      setBadge('');
      return;
    }
    if (view.lastMove && view.lastMove.beforeFen) {
      played.set(view.fen, {
        beforeFen: view.lastMove.beforeFen,
        from: view.lastMove.from,
        to: view.lastMove.to,
        san: view.lastMove.san,
        mover: turnOf(view.lastMove.beforeFen),
      });
    }
    render();
    const fen = view.fen;
    const mode = !view.gameOver && turnOf(fen) === view.myColor ? 'full' : 'quick';
    request(fen, mode, view.lastMove).then(() => {
      if (!view || view.fen !== fen) return;
      render();
      // If the bot moved before its position was evaluated, evaluate it now
      // so its move can be labelled too.
      const before = view.lastMove?.beforeFen;
      if ((mode === 'full' || view.gameOver) && before && !results.has(before)) {
        request(before, 'quick', null).then(() => {
          if (view && view.fen === fen) render();
        });
      }
    });
  }

  function render() {
    if (!view || view.blocked) return;
    const fen = view.fen;
    const res = results.get(fen);
    const myTurn = turnOf(fen) === view.myColor;
    const ready = res && (res.gameOver || (res.mode === 'full' && res.lines?.length));
    const show = settings.reveal === 'auto' || revealed.has(fen);

    let status;
    if (view.gameOver || res?.gameOver) status = { kind: 'idle', title: 'Game over', sub: 'Your last moves are labelled below.' };
    else if (!myTurn && view.reviewing) status = { kind: 'idle', title: 'Viewing an earlier move', sub: 'Pick one of your own moves to check it.' };
    else if (!myTurn) status = { kind: 'idle', title: `${view.opponent} is thinking…` };
    else if (!ready) status = { kind: 'thinking', title: 'Looking for good moves…' };
    else {
      const mate = settings.alertMate && res.mateIn && res.mateIn <= MATE_ALERT_MAX ? res.mateIn : null;
      status = mate
        ? { kind: 'result', cls: 'mate', mate, moveCls: res.lines[0].cls }
        : { kind: 'result', cls: res.available?.cls || 'best' };
    }

    let move = null;
    if (status.cls === 'mate') move = res.lines[0];
    else if (status.kind === 'result' && res.available) move = res.lines.find((l) => l.rank === res.available.rank) || res.lines[0];

    ui.update({
      status,
      move,
      show,
      lines: status.kind === 'result' ? res.lines : [],
      stats: settings.showEval
        ? { win: winChance(res, myTurn), score: engineScore(res, myTurn, view.myColor) }
        : null,
      lastMoves: settings.showLastMoves ? lastMovesFor(fen) : [],
      stopped: !!res?.stopped,
    });

    const info = status.kind === 'result' ? statusInfo(status) : null;
    if (move && show) board.show(move, info, view);
    else board.hide();

    const alertable = status.kind === 'result' && wantsAlert(status.cls);
    setBadge(alertable ? info.symbol : '', alertable ? info.color : null);
    if (alertable && !res.stopped && !alerted.has(fen)) {
      alerted.add(fen);
      ui.pulse(info.color);
      if (settings.sound) chime(status.cls);
    }
  }

  function wantsAlert(cls) {
    if (cls === 'brilliant' || cls === 'mate') return true;
    return cls === 'great' && settings.alertOn !== 'brilliant';
  }

  // Your chance of winning, from the engine: expected score (a win counts 1,
  // a draw ½) on lichess's win-probability curve, the same one the move
  // labels use. Forced mates are shown as such.
  function winChance(res, myTurn) {
    if (res?.gameOver) {
      // Checkmate: the side to move has lost. Otherwise it's a draw.
      const pct = res.checkmate ? (myTurn ? 0 : 100) : 50;
      return { pct, text: res.checkmate ? (myTurn ? 'Lost' : 'Won') : 'Draw' };
    }
    if (!res || res.bestEP == null) return null;
    const mine = myTurn ? res.bestEP : 1 - res.bestEP;
    const pct = mine * 100;
    const top = res.lines?.[0];
    if (top?.scoreType === 'mate') {
      const m = top.score * (myTurn ? 1 : -1);
      return { pct, text: m > 0 ? `Mate in ${m}` : `Mated in ${-m}` };
    }
    let text = `${Math.round(pct)}%`;
    if (pct >= 99.5) text = '>99%';
    else if (pct <= 0.5) text = '<1%';
    return { pct, text };
  }

  // Stockfish's score in pawns (centipawns / 100), the number chess.com's
  // eval bar shows. Here it's from your side (+ is good for you); chess.com
  // shows it from White's side, so that version goes in the tooltip.
  function engineScore(res, myTurn, myColor) {
    const fmt = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1);
    const fmtMate = (m) => (m > 0 ? '' : '−') + 'M' + Math.abs(m);
    if (res?.gameOver) {
      const whiteWon = res.turn === 'b';
      const text = !res.checkmate ? '½-½' : whiteWon ? '1-0' : '0-1';
      const mineWon = res.checkmate && (whiteWon ? myColor === 'w' : myColor === 'b');
      return { text, good: mineWon, bad: res.checkmate && !mineWon, white: text };
    }
    const top = res?.lines?.[0];
    if (!top) return null;
    const mine = myTurn ? 1 : -1; // engine scores are for the side to move
    const toWhite = res.turn === 'w' ? 1 : -1;
    if (top.scoreType === 'mate') {
      const m = top.score * mine;
      return { text: fmtMate(m), good: m > 0, bad: m < 0, white: fmtMate(top.score * toWhite) };
    }
    const v = (top.score * mine) / 100;
    return { text: fmt(v), good: v >= 0.5, bad: v <= -0.5, white: fmt((top.score * toWhite) / 100) };
  }

  function lastMovesFor(fen) {
    const out = [];
    let f = fen;
    for (let i = 0; i < 2; i++) {
      const pm = classifyPlayed(f);
      if (!pm) break;
      out.push({ who: pm.mover === view.myColor ? 'You' : view.opponent, san: pm.san || `${pm.from}–${pm.to}`, cls: pm.cls });
      f = pm.beforeFen;
    }
    return out;
  }

  function setBadge(text, color) {
    if (setBadge.last === text) return;
    setBadge.last = text;
    send({ type: 'badge', text, color });
  }

  // ------------------------------------------------------------------ sound

  let audio = null;
  function chime(cls) {
    try {
      audio ??= new AudioContext();
      if (audio.state === 'suspended') audio.resume();
      const notes = cls === 'mate'
        ? [659.3, 830.6, 987.8, 1318.5, 1661.2]
        : cls === 'brilliant'
          ? [880, 1108.7, 1318.5, 1760]
          : [784, 1174.7];
      notes.forEach((freq, i) => {
        const t = audio.currentTime + i * 0.085;
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.16, t + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
        osc.connect(gain).connect(audio.destination);
        osc.start(t);
        osc.stop(t + 0.45);
      });
    } catch {
      // audio is a nicety
    }
  }

  // ----------------------------------------------------------- board arrow

  const board = (() => {
    const NS = 'http://www.w3.org/2000/svg';
    let host = null;
    let svg = null;
    let raf = 0;
    let current = null;

    let drawnFlipped = null;

    function ensure() {
      if (host) return;
      host = document.createElement('div');
      host.setAttribute('data-move-spotter', 'arrow');
      Object.assign(host.style, { position: 'fixed', pointerEvents: 'none', zIndex: '2147483000', left: '0', top: '0', width: '0', height: '0' });
      svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 8 8');
      svg.setAttribute('preserveAspectRatio', 'none');
      Object.assign(svg.style, { width: '100%', height: '100%', overflow: 'visible' });
      host.appendChild(svg);
      document.documentElement.appendChild(host);
    }

    function center(sq, flipped) {
      const file = sq.charCodeAt(0) - 97;
      const rank = Number(sq[1]) - 1;
      return flipped ? [7 - file + 0.5, rank + 0.5] : [file + 0.5, 7 - rank + 0.5];
    }

    function el(name, attrs) {
      const node = document.createElementNS(NS, name);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      return node;
    }

    function draw(flipped) {
      const { move, info } = current;
      drawnFlipped = flipped;
      svg.replaceChildren();
      const [x1, y1] = center(move.from, flipped);
      const [x2, y2] = center(move.to, flipped);
      for (const [x, y] of [[x1, y1], [x2, y2]]) {
        svg.appendChild(el('rect', { x: x - 0.5, y: y - 0.5, width: 1, height: 1, fill: info.color, opacity: 0.45 }));
      }
      // Knights get an L-shaped arrow, like chess.com's.
      const pts = [[x1, y1]];
      if (move.piece === 'n') pts.push(Math.abs(x2 - x1) > Math.abs(y2 - y1) ? [x2, y1] : [x1, y2]);
      pts.push([x2, y2]);
      const [px, py] = pts[pts.length - 2];
      const len = Math.hypot(x2 - px, y2 - py);
      const ux = (x2 - px) / len;
      const uy = (y2 - py) / len;
      const head = 0.42;
      const bx = x2 - ux * head;
      const by = y2 - uy * head;
      const body = pts.slice(0, -1).concat([[bx, by]]);
      svg.appendChild(el('polyline', {
        points: body.map((p) => p.join(',')).join(' '),
        fill: 'none', stroke: info.color, 'stroke-width': 0.2, 'stroke-linejoin': 'round', opacity: 0.9,
      }));
      const w = 0.24;
      svg.appendChild(el('polygon', {
        points: `${x2},${y2} ${bx - uy * w},${by + ux * w} ${bx + uy * w},${by - ux * w}`,
        fill: info.color, opacity: 0.9,
      }));
      // Classification badge on the destination square.
      const cx = x2 + 0.36;
      const cy = y2 - 0.36;
      svg.appendChild(el('circle', { cx, cy, r: 0.2, fill: info.color, stroke: '#fff', 'stroke-width': 0.03 }));
      const t = el('text', {
        x: cx, y: cy + 0.075, 'text-anchor': 'middle', 'font-size': info.symbol.length > 1 ? 0.19 : 0.24,
        'font-weight': 800, fill: '#fff', 'font-family': 'system-ui, sans-serif',
      });
      t.textContent = info.symbol;
      svg.appendChild(t);
    }

    function follow() {
      raf = 0;
      if (!current) return;
      const b = findBoard(current.boardId);
      // Only draw when the page shows the moving side's piece on the start
      // square, so the arrow can never point at something else.
      const color = b && pieceColorOn(b, current.move.from);
      if (!b || (color !== null && color !== current.color)) {
        host.style.display = 'none';
      } else {
        const g = boardGeometry(b, current.flipped);
        if (g.flipped !== drawnFlipped) draw(g.flipped);
        const side = `${g.size * 8}px`;
        Object.assign(host.style, { display: 'block', left: `${g.left}px`, top: `${g.top}px`, width: side, height: side });
      }
      raf = requestAnimationFrame(follow);
    }

    return {
      show(move, info, v) {
        ensure();
        const key = `${move.uci}|${info.symbol}`;
        const changed = !current || current.key !== key;
        current = { move, info, color: turnOf(v.fen), flipped: v.flipped, boardId: v.boardId, key };
        if (changed) drawnFlipped = null;
        if (!raf) follow();
      },
      hide() {
        current = null;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        if (host) host.style.display = 'none';
      },
      remove() {
        this.hide();
        host?.remove();
        host = null;
      },
    };
  })();

  // ------------------------------------------------------------------ panel

  const ui = (() => {
    let host = null;
    let root = null;
    let els = {};
    let customPos = null;
    let minimized = false;
    let placeTimer = 0;
    let lastShowClick = 0;

    chrome.storage.local.get({ panelPos: null, panelMin: false }).then((s) => {
      customPos = s.panelPos;
      minimized = s.panelMin;
      if (els.panel) {
        els.panel.classList.toggle('min', minimized);
        els.minbtn.textContent = minimized ? '+' : '–';
      }
    });

    const CSS = `
      :host { all: initial; }
      .panel { position: fixed; width: 268px; font: 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
        color: #e8e6e3; background: #262421; border: 1px solid #3c3a37; border-radius: 10px;
        box-shadow: 0 8px 24px rgba(0,0,0,.45); overflow: hidden; user-select: none; }
      .head { display: flex; align-items: center; gap: 8px; padding: 7px 8px 7px 10px; background: #1f1d1b; cursor: grab; }
      .head:active { cursor: grabbing; }
      .title { font-weight: 700; font-size: 12px; letter-spacing: .02em; color: #bab8b5; flex: 1; }
      .mini { display: none; min-width: 22px; height: 22px; border-radius: 11px; font-weight: 800; font-size: 12px;
        color: #fff; align-items: center; justify-content: center; padding: 0 6px; }
      .min .mini.on { display: inline-flex; }
      .btn { all: unset; cursor: pointer; color: #9e9b98; width: 22px; height: 22px; display: grid; place-items: center; border-radius: 5px; font-size: 15px; }
      .btn:hover { background: #3c3a37; color: #fff; }
      .body { padding: 10px 12px 12px; }
      .min .body { display: none; }
      .status { display: flex; gap: 10px; align-items: center; }
      .icon { flex: none; width: 34px; height: 34px; border-radius: 50%; display: grid; place-items: center;
        font-weight: 900; font-size: 15px; color: #fff; background: #3c3a37; }
      .headline { font-weight: 700; font-size: 15px; color: #fff; }
      .sub { color: #a7a6a2; font-size: 12px; margin-top: 1px; }
      .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; }
      .show { all: unset; cursor: pointer; background: #3c3a37; color: #fff; font-weight: 600; font-size: 12px; padding: 6px 10px; border-radius: 6px; }
      .show:hover { background: #4b4845; }
      .stats { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 10px; }
      .stat { background: #2f2c29; border-radius: 6px; padding: 5px 8px 6px; min-width: 0; }
      .stat .label { display: block; color: #8b8987; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; }
      .stat .value { display: block; color: #fff; font-size: 16px; font-weight: 800; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .stat .bar { height: 3px; border-radius: 2px; background: #4b4845; margin-top: 4px; overflow: hidden; }
      .stat .bar span { display: block; height: 100%; background: #81b64c; }
      .stat.stale .value, .stat.stale .bar { opacity: .45; }
      .stat .value.up { color: #a3d160; }
      .stat .value.down { color: #ff8f7a; }
      .lines { margin-top: 8px; display: grid; gap: 3px; }
      .line { display: grid; grid-template-columns: auto 1fr auto; gap: 8px; align-items: center; padding: 3px 6px; border-radius: 5px; background: #2f2c29; }
      .line .san { font-weight: 700; color: #fff; }
      .line .pv { color: #8b8987; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .line .ev { font-variant-numeric: tabular-nums; color: #bab8b5; font-size: 12px; }
      .pill { display: inline-flex; align-items: center; gap: 4px; font-weight: 700; font-size: 11px; color: #fff; border-radius: 9px; padding: 1px 7px 1px 5px; }
      .pill b { font-weight: 900; }
      .history { margin-top: 10px; border-top: 1px solid #3c3a37; padding-top: 8px; display: grid; gap: 4px; }
      .hist { display: flex; align-items: center; gap: 8px; font-size: 12px; }
      .hist .who { color: #8b8987; width: 74px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .hist .san { color: #fff; font-weight: 600; min-width: 44px; }
      .hist .wait { color: #6f6d6a; }
      .spin { width: 16px; height: 16px; border: 2px solid #5d5a57; border-top-color: #fff; border-radius: 50%; animation: s 0.8s linear infinite; }
      @keyframes s { to { transform: rotate(360deg); } }
      .pulse { animation: p 1.2s ease-out 2; }
      @keyframes p { 0% { box-shadow: 0 0 0 0 var(--pc), 0 8px 24px rgba(0,0,0,.45); }
        100% { box-shadow: 0 0 0 16px transparent, 0 8px 24px rgba(0,0,0,.45); } }
      .hidden { display: none !important; }
    `;

    function build() {
      host = document.createElement('div');
      host.setAttribute('data-move-spotter', 'panel');
      Object.assign(host.style, { position: 'fixed', zIndex: '2147483001', left: '0', top: '0' });
      root = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = CSS;
      root.appendChild(style);
      const panel = document.createElement('div');
      panel.className = 'panel';
      panel.innerHTML = `
        <div class="head">
          <span class="title">GREAT-MOVE-O-METER</span>
          <span class="mini"></span>
          <button class="btn minbtn" title="Minimise">–</button>
        </div>
        <div class="body">
          <div class="status">
            <div class="icon"></div>
            <div><div class="headline"></div><div class="sub"></div></div>
          </div>
          <div class="stats">
            <div class="stat win">
              <span class="label">Win chance</span><span class="value"></span>
              <div class="bar"><span></span></div>
            </div>
            <div class="stat score">
              <span class="label">Eval (pawns)</span><span class="value"></span>
            </div>
          </div>
          <div class="row actions">
            <button class="show"></button>
          </div>
          <div class="lines"></div>
          <div class="history"></div>
        </div>`;
      root.appendChild(panel);
      els = {
        panel,
        head: panel.querySelector('.head'),
        mini: panel.querySelector('.mini'),
        minbtn: panel.querySelector('.minbtn'),
        icon: panel.querySelector('.icon'),
        headline: panel.querySelector('.headline'),
        sub: panel.querySelector('.sub'),
        actions: panel.querySelector('.actions'),
        show: panel.querySelector('.show'),
        stats: panel.querySelector('.stats'),
        win: panel.querySelector('.win .value'),
        winTile: panel.querySelector('.win'),
        winBar: panel.querySelector('.win .bar span'),
        score: panel.querySelector('.score .value'),
        scoreTile: panel.querySelector('.score'),
        lines: panel.querySelector('.lines'),
        history: panel.querySelector('.history'),
      };
      panel.classList.toggle('min', minimized);
      els.minbtn.addEventListener('click', (e) => {
        e.stopPropagation();
        minimized = !minimized;
        panel.classList.toggle('min', minimized);
        els.minbtn.textContent = minimized ? '+' : '–';
        chrome.storage.local.set({ panelMin: minimized });
      });
      els.minbtn.textContent = minimized ? '+' : '–';
      els.show.addEventListener('click', () => {
        if (!view) return;
        lastShowClick = Date.now();
        if (revealed.has(view.fen)) revealed.delete(view.fen);
        else revealed.add(view.fen);
        render();
      });
      enableDrag();
      document.documentElement.appendChild(host);
      window.addEventListener('resize', place);
      window.addEventListener('scroll', place, { passive: true });
      place();
    }

    function enableDrag() {
      let start = null;
      els.head.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || e.target.closest('.btn')) return;
        const r = els.panel.getBoundingClientRect();
        start = { dx: e.clientX - r.left, dy: e.clientY - r.top };
        e.preventDefault();
      });
      window.addEventListener('mousemove', (e) => {
        if (!start) return;
        customPos = { left: e.clientX - start.dx, top: e.clientY - start.dy };
        place();
      });
      window.addEventListener('mouseup', () => {
        if (!start) return;
        start = null;
        chrome.storage.local.set({ panelPos: customPos });
      });
      els.head.addEventListener('dblclick', (e) => {
        if (e.target.closest('.btn')) return;
        customPos = null;
        chrome.storage.local.remove('panelPos');
        place();
      });
    }

    // Default spot: just right of the board, top-aligned; otherwise left of
    // it; otherwise the top-right corner of the window.
    function place() {
      if (!host || host.style.display === 'none') return;
      const w = els.panel.offsetWidth || 268;
      const h = els.panel.offsetHeight || 120;
      let left;
      let top;
      if (customPos) {
        ({ left, top } = customPos);
      } else {
        const b = findBoard(view?.boardId);
        const r = b ? b.getBoundingClientRect() : null;
        if (r && r.right + 12 + w <= innerWidth) {
          left = r.right + 12;
          top = r.top;
        } else if (r && r.left - 12 - w >= 0) {
          left = r.left - 12 - w;
          top = r.top;
        } else {
          left = innerWidth - w - 12;
          top = 12;
        }
      }
      left = Math.max(4, Math.min(left, innerWidth - w - 4));
      top = Math.max(4, Math.min(top, innerHeight - Math.min(h, 60)));
      els.panel.style.left = `${left}px`;
      els.panel.style.top = `${top}px`;
    }

    function pill(cls) {
      const info = CLASS_INFO[cls];
      const span = document.createElement('span');
      span.className = 'pill';
      span.style.background = info.color;
      const b = document.createElement('b');
      b.textContent = info.symbol;
      span.append(b, info.label);
      return span;
    }

    const HEADLINES = {
      brilliant: ['Brilliant move available!!', 'There is a strong sacrifice here.'],
      great: ['Great move available!', 'Only one move keeps you on track.'],
      best: ['No Brilliant or Great move', 'Just find the best move.'],
      forced: ['Forced move', 'You have only one legal move.'],
    };

    return {
      update(d) {
        if (!host) build();
        host.style.display = '';
        if (!placeTimer) placeTimer = setInterval(place, 400);
        const { status } = d;
        els.icon.replaceChildren();
        els.icon.style.background = '#3c3a37';
        els.mini.classList.remove('on');
        if (status.kind === 'thinking') {
          const s = document.createElement('div');
          s.className = 'spin';
          els.icon.appendChild(s);
          els.headline.textContent = status.title;
          els.sub.textContent = 'Stockfish is analysing your position.';
        } else if (status.kind === 'idle') {
          els.icon.textContent = '♞';
          els.headline.textContent = status.title;
          els.sub.textContent = status.sub || 'You will be told when your turn has a good move.';
        } else {
          const info = statusInfo(status);
          let [title, sub] = HEADLINES[status.cls] || HEADLINES.best;
          let play = 'Play';
          if (status.cls === 'mate') {
            const n = status.mate;
            title = `Checkmate in ${n} available!`;
            sub = n === 1 ? 'One move ends the game.' : `A forced mate in ${n} moves.`;
            if (status.moveCls === 'brilliant') sub += ' It starts with a Brilliant sacrifice!!';
            if (n > 1) play = 'Start with';
          }
          els.icon.textContent = info.symbol;
          els.icon.style.background = info.color;
          els.icon.style.fontSize = info.symbol.length > 2 ? '12px' : '';
          els.headline.textContent = title;
          els.sub.textContent = d.show && d.move ? `${play} ${d.move.san}` : sub;
          if (status.cls === 'brilliant' || status.cls === 'great' || status.cls === 'mate') {
            els.mini.textContent = info.symbol;
            els.mini.style.background = info.color;
            els.mini.classList.add('on');
          }
        }

        const hasMove = status.kind === 'result' && d.move;
        els.show.classList.toggle('hidden', !hasMove);
        els.show.textContent = d.show ? 'Hide move' : status.cls === 'best' ? 'Show best move' : 'Show move';
        els.actions.classList.toggle('hidden', !hasMove);

        els.stats.classList.toggle('hidden', !d.stats);
        if (d.stats) {
          const { win, score } = d.stats;
          // Between moves the engine needs a moment; keep the last figure,
          // dimmed, rather than flashing an empty tile.
          els.winTile.classList.toggle('stale', !win);
          if (win) {
            els.win.textContent = win.text;
            els.winBar.style.width = `${Math.max(0, Math.min(100, win.pct))}%`;
          } else if (!els.win.textContent) els.win.textContent = '…';
          els.winTile.title = 'Your chances from here with good play, by Stockfish (a draw counts as half a win)';
          els.scoreTile.classList.toggle('stale', !score);
          if (score) {
            els.score.textContent = score.text;
            els.score.classList.toggle('up', score.good);
            els.score.classList.toggle('down', score.bad);
            els.scoreTile.title = `Stockfish's score in pawns, from your side (+ is good for you). chess.com shows it from White's side: ${score.white}`;
          } else if (!els.score.textContent) els.score.textContent = '…';
        }

        els.lines.replaceChildren();
        if (d.show && d.lines.length > 1) {
          for (const l of d.lines) {
            const row = document.createElement('div');
            row.className = 'line';
            const san = document.createElement('span');
            san.className = 'san';
            san.textContent = l.san;
            const right = document.createElement('span');
            right.className = 'pv';
            right.textContent = l.pv.slice(1, 5).join(' ');
            row.append(san, right, pill(l.cls));
            els.lines.appendChild(row);
          }
        }

        els.history.replaceChildren();
        els.history.classList.toggle('hidden', !d.lastMoves.length);
        for (const m of d.lastMoves) {
          const row = document.createElement('div');
          row.className = 'hist';
          const who = document.createElement('span');
          who.className = 'who';
          who.textContent = m.who;
          const san = document.createElement('span');
          san.className = 'san';
          san.textContent = m.san;
          row.append(who, san);
          if (m.cls && CLASS_INFO[m.cls]) row.appendChild(pill(m.cls));
          else {
            const w = document.createElement('span');
            w.className = 'wait';
            w.textContent = '…';
            row.appendChild(w);
          }
          els.history.appendChild(row);
        }
        place();
      },
      pulse(color) {
        if (!els.panel || Date.now() - lastShowClick < 300) return;
        els.panel.style.setProperty('--pc', color);
        els.panel.classList.remove('pulse');
        void els.panel.offsetWidth;
        els.panel.classList.add('pulse');
      },
      hide() {
        if (host) host.style.display = 'none';
        clearInterval(placeTimer);
        placeTimer = 0;
      },
      remove() {
        this.hide();
        host?.remove();
        host = null;
      },
    };
  })();

  function teardown() {
    if (dead) return;
    dead = true;
    try {
      ui.remove();
      board.remove();
    } catch {
      // page is going away
    }
  }
})();

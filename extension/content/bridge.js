// Runs in the page's own JavaScript world so it can read chess.com's board
// object (wc-chess-board.game), which knows the exact position: side to move,
// castling and en-passant rights, the last move and which colour you play.
// It posts that state to the extension's content script. It only reads; it
// never moves pieces or changes the game.
(() => {
  const TAG = '__moveSpotterBridge__';
  if (window[TAG]) return;
  window[TAG] = true;

  let lastKey = '';

  const isBotPage = () => /^\/play\/computer(\/|$)/.test(location.pathname);
  const safe = (fn, fallback = null) => {
    try {
      const v = fn();
      return v === undefined ? fallback : v;
    } catch {
      return fallback;
    }
  };

  // The board being played on: the largest one, if the page has several.
  function findBoard() {
    let best = null;
    let bestArea = -1;
    for (const b of document.querySelectorAll('wc-chess-board')) {
      const r = b.getBoundingClientRect();
      if (r.width * r.height > bestArea) {
        best = b;
        bestArea = r.width * r.height;
      }
    }
    return best;
  }

  function read() {
    if (!isBotPage()) return { active: false };
    const board = findBoard();
    const game = board && board.game;
    if (!game || typeof game.getFEN !== 'function') return { active: true, api: false };
    const lm = safe(() => game.getLastMove());
    const headers = safe(() => game.getHeaders(), {}) || {};
    return {
      active: true,
      api: true,
      boardId: board.id || null,
      fen: safe(() => game.getFEN()),
      playingAs: safe(() => game.getPlayingAs()),
      // chess.com's own setting. The newer WebGL board has no 'flipped'
      // class and no piece elements, so this is the only reliable signal.
      flipped: safe(() => {
        const f = game.getOptions().flipped;
        return typeof f === 'boolean' ? f : null;
      }) ?? board.classList.contains('flipped'),
      gameOver: !!safe(() => game.isGameOver(), false),
      event: headers.Event || null,
      white: headers.White || null,
      black: headers.Black || null,
      lastMove: lm && lm.from && lm.to
        ? { from: lm.from, to: lm.to, san: lm.san || null, beforeFen: lm.beforeFen || null, afterFen: lm.fen || null }
        : null,
    };
  }

  function tick() {
    const state = read();
    const key = JSON.stringify(state);
    if (key === lastKey) return;
    lastKey = key;
    window.postMessage({ [TAG]: 'state', state }, location.origin);
  }

  window.addEventListener('message', (e) => {
    if (e.source === window && e.data && e.data[TAG] === 'resend') {
      lastKey = '';
      tick();
    }
  });

  // React to moves at once when the board's piece elements change. The WebGL
  // board draws on a canvas and changes no markup, so also poll often.
  let queued = false;
  const soon = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      tick();
    });
  };
  let observed = null;
  const observer = new MutationObserver(soon);
  setInterval(() => {
    const board = isBotPage() && findBoard();
    if (board && board !== observed) {
      observed = board;
      observer.disconnect();
      observer.observe(board, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    tick();
  }, 120);
  tick();
})();

// Turns Stockfish output into chess.com-style move classifications.
//
// chess.com grades a move by how many "expected points" it gives away compared
// with the engine's best move (expected points = win chance + half the draw
// chance, from 0 to 1). Their published thresholds:
//   Best        the engine's top move
//   Excellent   loses up to 0.02
//   Good        0.02 - 0.05
//   Inaccuracy  0.05 - 0.10
//   Mistake     0.10 - 0.20
//   Blunder     more than 0.20
// On top of that:
//   Brilliant   a best or near-best move that sacrifices a piece, where you are
//               not worse afterwards and were not already completely winning.
//   Great       a critical move: the only good one, every alternative being at
//               least a Mistake.
// chess.com's exact model is not public; this follows its published rules.

import { Chess } from '../vendor/chess.js';

export const MULTIPV = 4;

export const THRESHOLDS = {
  excellent: 0.02,
  good: 0.05,
  inaccuracy: 0.10,
  mistake: 0.20,
};

// Brilliant: you must not be in a bad position after the sacrifice...
const BRILLIANT_MIN_EP = 0.45;
// ...and must not already have been completely winning without it.
const COMPLETELY_WINNING_EP = 0.90;
// Great: the runner-up move must lose at least this much...
const GREAT_MIN_GAP = THRESHOLDS.inaccuracy;
// ...and must not still be comfortably winning anyway.
const GREAT_MAX_SECOND_EP = 0.80;
// Giving up this much material (pawn = 1) counts as a sacrifice: a minor
// piece for a pawn, or the exchange.
const SACRIFICE_MIN_MATERIAL = 2;

const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const ATTACKER_ORDER = { p: 1, n: 3, b: 3.25, r: 5, q: 9, k: 100 };

// Expected points for the side to move, from a UCI score (lichess's
// win-probability curve, which matches chess.com's closely enough).
export function expectedPoints(scoreType, score) {
  if (scoreType === 'mate') return score > 0 ? 1 : 0;
  return 1 / (1 + Math.exp(-0.00368208 * score));
}

export function classifyLoss(loss, isTopMove = false) {
  if (isTopMove || loss < 0.0025) return 'best';
  if (loss <= THRESHOLDS.excellent) return 'excellent';
  if (loss <= THRESHOLDS.good) return 'good';
  if (loss <= THRESHOLDS.inaccuracy) return 'inaccuracy';
  if (loss <= THRESHOLDS.mistake) return 'mistake';
  return 'blunder';
}

export function parseUci(uci) {
  const move = { from: uci.slice(0, 2), to: uci.slice(2, 4) };
  if (uci.length > 4) move.promotion = uci[4];
  return move;
}

// Static exchange evaluation: the material the side playing `move` (a capture)
// expects to net once the exchange on that square plays out.
function seeCapture(chess, move) {
  const gain = VALUE[move.captured] + (move.promotion ? VALUE[move.promotion] - 1 : 0);
  chess.move({ from: move.from, to: move.to, promotion: move.promotion });
  let reply = 0;
  const recaptures = chess.moves({ verbose: true }).filter((m) => m.to === move.to && m.captured);
  if (recaptures.length) {
    recaptures.sort((a, b) => ATTACKER_ORDER[a.piece] - ATTACKER_ORDER[b.piece]);
    reply = Math.max(0, seeCapture(chess, recaptures[0]));
  }
  chess.undo();
  return gain - reply;
}

// The most material the side to move can win with a capture right now.
function maxCaptureGain(chess) {
  let best = 0;
  for (const m of chess.moves({ verbose: true })) {
    if (m.captured) best = Math.max(best, seeCapture(chess, m));
  }
  return best;
}

// How much material the opponent can win by a capture after `move` is played.
function exposureAfter(chess, move) {
  chess.move({ from: move.from, to: move.to, promotion: move.promotion });
  const threat = chess.isGameOver() ? 0 : maxCaptureGain(chess);
  chess.undo();
  return threat;
}

function materialGained(move) {
  return (move.captured ? VALUE[move.captured] : 0) + (move.promotion ? VALUE[move.promotion] - 1 : 0);
}

// A move sacrifices material when it leaves more of your material capturable
// (net of anything it captured itself) than the safest legal move would.
// Pieces that are lost whatever you do, and free material you decline to
// grab, do not count.
function sacrificeScorer(chess, legal) {
  // The safest move's exposure is only needed when a candidate could be a
  // sacrifice, and the search can stop at the first move that exposes nothing.
  let safest = null;
  const safestExposure = () => {
    if (safest === null) {
      safest = Infinity;
      for (const m of legal) {
        safest = Math.min(safest, exposureAfter(chess, m));
        if (safest === 0) break;
      }
    }
    return safest;
  };
  return (move) => {
    const net = exposureAfter(chess, move) - materialGained(move);
    if (net < SACRIFICE_MIN_MATERIAL) return 0;
    return Math.max(0, net - safestExposure());
  };
}

function buildLines(chess, engineLines) {
  const lines = [];
  for (const raw of engineLines) {
    const pv = raw.pv || [];
    const pvSan = [];
    let first = null;
    for (const uci of pv.slice(0, 10)) {
      let mv;
      try {
        mv = chess.move(parseUci(uci));
      } catch {
        break;
      }
      if (!mv) break;
      if (!first) first = mv;
      pvSan.push(mv.san);
    }
    for (let i = 0; i < pvSan.length; i++) chess.undo();
    if (!first) continue;
    lines.push({
      rank: lines.length + 1,
      uci: pv[0],
      san: first.san,
      from: first.from,
      to: first.to,
      promotion: first.promotion || null,
      piece: first.piece,
      captured: first.captured || null,
      scoreType: raw.scoreType,
      score: raw.score,
      ep: expectedPoints(raw.scoreType, raw.score),
      pv: pvSan,
    });
  }
  return lines;
}

// engineResult: { lines: [{ scoreType, score, pv }], depth, stopped } from UciEngine.
// mode 'full' looks for Brilliant/Great moves; 'quick' only scores the position.
// lastMove: the opponent's move that led here ({ from, to }), if known.
export function classifyPosition(fen, engineResult, { mode = 'full', lastMove = null } = {}) {
  const chess = new Chess(fen);
  const me = chess.turn();
  const legal = chess.moves({ verbose: true });
  const inCheck = chess.inCheck();
  const lines = buildLines(chess, engineResult.lines || []);
  const result = {
    fen,
    mode,
    turn: me,
    legalCount: legal.length,
    inCheck,
    depth: engineResult.depth || 0,
    stopped: !!engineResult.stopped,
    lines,
    bestEP: null,
    mateIn: null,
    available: null,
  };
  if (!lines.length) return result;

  const best = lines[0];
  result.bestEP = best.ep;
  // Moves to a forced mate for the side to move ("mate 3" = mate in 3 moves), if any.
  result.mateIn = best.scoreType === 'mate' && best.score > 0 ? best.score : null;
  for (const l of lines) {
    l.loss = Math.max(0, best.ep - l.ep);
    l.cls = classifyLoss(l.loss, l.rank === 1);
  }

  if (legal.length === 1) {
    best.cls = 'forced';
    result.available = { cls: 'forced', rank: 1 };
    return result;
  }
  result.available = { cls: 'best', rank: 1 };
  if (mode !== 'full') return result;

  // Brilliant: a near-best move that gives material away.
  const materialGiven = sacrificeScorer(chess, legal);
  for (const l of lines) {
    l.materialGiven = materialGiven(l);
    l.sacrifice = l.materialGiven >= SACRIFICE_MIN_MATERIAL;
  }
  const quiet = lines.filter((l) => !l.sacrifice);
  // If every line shown is a sacrifice, the best quiet move is no better than the last line.
  const bestQuietEP = quiet.length ? Math.max(...quiet.map((l) => l.ep)) : lines[lines.length - 1].ep;
  const alreadyWinning = bestQuietEP >= COMPLETELY_WINNING_EP;
  for (const l of lines) {
    if (l.sacrifice && l.loss <= THRESHOLDS.excellent && l.ep >= BRILLIANT_MIN_EP && !alreadyWinning) {
      l.cls = 'brilliant';
    }
  }

  // Great: the only good move. Simple recaptures, grabbing loose material and
  // getting out of check are excluded: they are obvious, not critical finds.
  if (best.cls === 'best' && lines.length >= 2 && !inCheck) {
    const second = lines[1];
    const gap = best.ep - second.ep;
    const recapture = !!(lastMove && best.captured && best.to === lastMove.to);
    const freeMaterial = !!(best.captured && seeCapture(chess, best) >= SACRIFICE_MIN_MATERIAL);
    if (gap >= GREAT_MIN_GAP && second.ep <= GREAT_MAX_SECOND_EP && !recapture && !freeMaterial) {
      best.cls = 'great';
    }
  }

  const brilliant = lines.find((l) => l.cls === 'brilliant');
  result.available = brilliant
    ? { cls: 'brilliant', rank: brilliant.rank }
    : { cls: best.cls === 'great' ? 'great' : 'best', rank: 1 };
  return result;
}

// payload: { fen, mode, movetime, depth, nodes, lastMove }
export async function analyzePosition(engine, { fen, mode = 'full', movetime = 1500, depth = 18, nodes = null, lastMove = null }) {
  const chess = new Chess(fen);
  const legalCount = chess.moves().length;
  if (!legalCount) {
    return { fen, mode, turn: chess.turn(), gameOver: true, checkmate: chess.isCheckmate(), lines: [], available: null };
  }
  const multiPV = mode === 'full' ? Math.min(MULTIPV, legalCount) : 1;
  const time = legalCount === 1 ? Math.min(movetime, 400) : movetime;
  const started = Date.now();
  const res = await engine.analyze({ fen, multiPV, depth, nodes, movetime: time });
  if (res.cancelled) return { fen, mode, cancelled: true };
  const searched = Date.now();
  const result = classifyPosition(fen, res, { mode, lastMove });
  result.timing = { engineMs: searched - started, classifyMs: Date.now() - searched };
  return result;
}

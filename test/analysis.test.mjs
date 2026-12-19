// Runs the real Stockfish (lite, single-threaded WASM) under Node against
// positions with a known answer. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { UciEngine, parseInfo } from '../extension/lib/engine.js';
import { analyzePosition, classifyLoss, expectedPoints } from '../extension/lib/analysis.js';

const require = createRequire(import.meta.url);
let sf;
let engine;

before(() => {
  const init = require('stockfish');
  // Defer each command: the Node build must not be re-entered from its own output callback.
  engine = new UciEngine((cmd) => setImmediate(() => sf.processCommand(cmd)));
  sf = init('lite-single', (line) => engine.receive(line));
});

after(() => {
  sf.terminate?.();
  setTimeout(() => process.exit(0), 50).unref();
});

const opts = { movetime: 2500, depth: 18 };

test('parseInfo reads scores, bounds and pv', () => {
  const info = parseInfo('info depth 12 seldepth 18 multipv 2 score cp -35 upperbound nodes 123 nps 4 hashfull 1 tbhits 0 time 5 pv e2e4 e7e5');
  assert.equal(info.depth, 12);
  assert.equal(info.multipv, 2);
  assert.equal(info.scoreType, 'cp');
  assert.equal(info.score, -35);
  assert.equal(info.bound, 'upperbound');
  assert.deepEqual(info.pv, ['e2e4', 'e7e5']);
  const mate = parseInfo('info depth 5 multipv 1 score mate -3 wdl 0 0 1000 nodes 9 pv h7h8');
  assert.equal(mate.scoreType, 'mate');
  assert.equal(mate.score, -3);
  assert.deepEqual(mate.pv, ['h7h8']);
});

test('expected-points thresholds match chess.com', () => {
  assert.equal(classifyLoss(0, true), 'best');
  assert.equal(classifyLoss(0.015), 'excellent');
  assert.equal(classifyLoss(0.04), 'good');
  assert.equal(classifyLoss(0.08), 'inaccuracy');
  assert.equal(classifyLoss(0.15), 'mistake');
  assert.equal(classifyLoss(0.35), 'blunder');
  assert.equal(expectedPoints('cp', 0), 0.5);
  assert.equal(expectedPoints('mate', 2), 1);
  assert.equal(expectedPoints('mate', -2), 0);
});

test('Legal\'s mate queen sacrifice (Nxe5!!) is Brilliant', async () => {
  const fen = 'rn1qkbnr/ppp2p1p/3p2p1/4p3/2B1P1b1/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 0 5';
  const r = await analyzePosition(engine, { fen, ...opts });
  const nxe5 = r.lines.find((l) => l.san === 'Nxe5');
  assert.ok(nxe5, `Nxe5 should be among the top lines: ${r.lines.map((l) => l.san)}`);
  assert.ok(nxe5.sacrifice, 'Nxe5 leaves the queen hanging');
  assert.equal(nxe5.cls, 'brilliant');
  assert.equal(r.available.cls, 'brilliant');
});

test('a knight fork that is the only good move is Great', async () => {
  const fen = 'r3k3/pp6/8/1N6/8/8/PP6/4K3 w - - 0 1';
  const r = await analyzePosition(engine, { fen, ...opts });
  assert.equal(r.lines[0].san, 'Nc7+');
  assert.equal(r.lines[0].sacrifice, false);
  assert.equal(r.available.cls, 'great');
});

test('the opening position has nothing special', async () => {
  const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const r = await analyzePosition(engine, { fen, ...opts });
  assert.equal(r.available.cls, 'best');
  assert.ok(r.lines.length === 4);
  assert.ok(r.lines.every((l) => !l.sacrifice));
});

test('an ordinary trade is not a sacrifice', async () => {
  // Ruy Lopez Exchange: Bxc6 gives bishop for knight.
  const fen = 'r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4';
  const r = await analyzePosition(engine, { fen, ...opts });
  for (const l of r.lines) assert.equal(l.sacrifice, false, `${l.san} flagged as a sacrifice`);
  assert.notEqual(r.available.cls, 'brilliant');
});

test('an obvious recapture is not Great', async () => {
  const fen = 'r3k2r/pppp1ppp/4pB2/8/8/8/PPPPPPPP/R3K2R b KQkq - 0 1';
  const r = await analyzePosition(engine, { fen, ...opts, lastMove: { from: 'g5', to: 'f6' } });
  assert.equal(r.lines[0].san, 'gxf6');
  assert.equal(r.available.cls, 'best');
});

test('a single legal move is Forced', async () => {
  const fen = '7k/8/8/8/8/8/6q1/7K w - - 0 1';
  const r = await analyzePosition(engine, { fen, ...opts });
  assert.equal(r.legalCount, 1);
  assert.equal(r.available.cls, 'forced');
  assert.equal(r.lines[0].san, 'Kxg2');
});

test('mate in 1 is reported', async () => {
  // Scholar's mate: Qxf7#.
  const fen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
  const r = await analyzePosition(engine, { fen, ...opts });
  assert.equal(r.mateIn, 1);
  assert.equal(r.lines[0].san, 'Qxf7#');
});

test('mate in 2 is reported', async () => {
  // King and rook against a cornered king: 1.Kb6 and 2.Rh8#.
  const fen = 'k7/8/2K5/8/8/8/8/7R w - - 0 1';
  const r = await analyzePosition(engine, { fen, ...opts });
  assert.equal(r.mateIn, 2);
});

test('no mate means mateIn is null, and being mated is not reported', async () => {
  const quiet = await analyzePosition(engine, { fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', ...opts });
  assert.equal(quiet.mateIn, null);
  // Black to move, about to be mated by Qxf7#: Black has no mate of its own.
  const losing = await analyzePosition(engine, { fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 4 4', ...opts });
  assert.equal(losing.mateIn, null);
});

test('checkmate reports game over', async () => {
  const fen = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
  const r = await analyzePosition(engine, { fen, ...opts });
  assert.equal(r.gameOver, true);
  assert.equal(r.checkmate, true);
});

test('a newer request stops the running search', async () => {
  const first = analyzePosition(engine, { fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3', movetime: 5000, depth: 40 });
  await new Promise((r) => setTimeout(r, 600));
  const started = Date.now();
  const second = analyzePosition(engine, { fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', movetime: 300, depth: 40 });
  const a = await first;
  const b = await second;
  assert.equal(a.stopped, true);
  assert.ok(a.lines.length > 0, 'stopped search still returns its partial result');
  assert.equal(b.stopped, false);
  assert.ok(Date.now() - started < 2000, 'the second search was not stuck behind the first');
});

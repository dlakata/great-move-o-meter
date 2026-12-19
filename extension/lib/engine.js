// Minimal UCI driver for Stockfish.
//
// Transport-agnostic: give it a function that sends one command line to the
// engine, and call receive() with each line the engine prints. In the extension
// that is a Web Worker; in the tests it is the stockfish npm module.
//
// Only one search runs at a time. A new analyze() call stops the running
// search (whose caller still gets its partial result, flagged `stopped`) and
// skips any request that was queued behind it, so the newest position always
// wins.

const SINGLE_VALUE_KEYS = new Set([
  'seldepth', 'nodes', 'nps', 'time', 'hashfull', 'tbhits',
  'currmove', 'currmovenumber', 'cpuload',
]);

export function parseInfo(line) {
  const t = line.trim().split(/\s+/);
  if (t[0] !== 'info') return null;
  const out = {};
  for (let i = 1; i < t.length; i++) {
    const key = t[i];
    if (key === 'depth') out.depth = Number(t[++i]);
    else if (key === 'multipv') out.multipv = Number(t[++i]);
    else if (key === 'score') {
      out.scoreType = t[++i];
      out.score = Number(t[++i]);
      if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') out.bound = t[++i];
    } else if (key === 'wdl') i += 3;
    else if (key === 'pv') { out.pv = t.slice(i + 1); break; }
    else if (key === 'string') return null;
    else if (SINGLE_VALUE_KEYS.has(key)) i++;
  }
  return out;
}

export class UciEngine {
  constructor(send, { threads = 1, hash = 32 } = {}) {
    this.send = send;
    this.threads = threads;
    this.hash = hash;
    this.listeners = new Set();
    this.readyPromise = null;
    this.chain = Promise.resolve();
    this.seq = 0;
    this.searching = false;
  }

  receive(text) {
    for (const line of String(text).split('\n')) {
      if (!line) continue;
      for (const listener of [...this.listeners]) listener(line);
    }
  }

  waitFor(predicate) {
    return new Promise((resolve) => {
      const listener = (line) => {
        if (predicate(line)) {
          this.listeners.delete(listener);
          resolve(line);
        }
      };
      this.listeners.add(listener);
    });
  }

  init() {
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        const uciok = this.waitFor((l) => l === 'uciok');
        this.send('uci');
        await uciok;
        if (this.threads > 1) this.send(`setoption name Threads value ${this.threads}`);
        this.send(`setoption name Hash value ${this.hash}`);
        await this.isReady();
      })();
    }
    return this.readyPromise;
  }

  async isReady() {
    const ready = this.waitFor((l) => l === 'readyok');
    this.send('isready');
    await ready;
  }

  analyze(opts) {
    const token = ++this.seq;
    if (this.searching) this.send('stop');
    const run = this.chain.then(async () => {
      if (token !== this.seq) return { cancelled: true };
      await this.init();
      return this.search(opts, token);
    });
    this.chain = run.catch(() => {});
    return run;
  }

  // Stops at whichever limit comes first: depth, nodes searched, or time.
  async search({ fen, multiPV = 1, depth = 18, movetime = 1500, nodes = null }, token) {
    this.send(`setoption name MultiPV value ${multiPV}`);
    this.send(`position fen ${fen}`);
    await this.isReady();
    if (token !== this.seq) return { cancelled: true };

    // byDepth: depth -> Map(multipv -> line)
    const byDepth = new Map();
    const latest = new Map();
    this.searching = true;
    const bestmove = await new Promise((resolve) => {
      const listener = (line) => {
        if (line.startsWith('info ')) {
          const info = parseInfo(line);
          if (!info || !info.pv || !info.pv.length || info.bound || info.depth == null || !info.scoreType) return;
          const entry = { multipv: info.multipv || 1, depth: info.depth, scoreType: info.scoreType, score: info.score, pv: info.pv };
          if (!byDepth.has(entry.depth)) byDepth.set(entry.depth, new Map());
          byDepth.get(entry.depth).set(entry.multipv, entry);
          latest.set(entry.multipv, entry);
        } else if (line.startsWith('bestmove')) {
          this.listeners.delete(listener);
          resolve(line.split(/\s+/)[1]);
        }
      };
      this.listeners.add(listener);
      this.send(`go depth ${depth}${nodes ? ` nodes ${nodes}` : ''} movetime ${movetime}`);
    });
    this.searching = false;

    // Prefer the deepest iteration in which every requested line was reported,
    // so that scores being compared come from the same search depth.
    let chosen = null;
    let chosenDepth = 0;
    for (const [d, lines] of byDepth) {
      if (lines.size >= multiPV && d > chosenDepth) {
        chosen = lines;
        chosenDepth = d;
      }
    }
    if (!chosen) {
      chosen = latest;
      chosenDepth = Math.max(0, ...[...latest.values()].map((l) => l.depth));
    }
    const lines = [...chosen.values()].sort((a, b) => a.multipv - b.multipv);
    return { bestmove, depth: chosenDepth, lines, stopped: token !== this.seq };
  }
}

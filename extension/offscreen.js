// Hidden extension page that hosts Stockfish. A service worker cannot start a
// Web Worker, so the background script creates this offscreen document;
// content scripts then message it directly.
//
// Extension pages are cross-origin isolated (see manifest.json), which makes
// SharedArrayBuffer available, so the multi-threaded engine can run. If it
// fails to start, the single-threaded build is used instead.
import { UciEngine } from './lib/engine.js';
import { analyzePosition } from './lib/analysis.js';

const MULTI = 'engine/stockfish-19-lite.js';
const SINGLE = 'engine/stockfish-19-lite-single.js';

function launch(file, threads) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(file);
    const engine = new UciEngine((cmd) => worker.postMessage(cmd), { threads, hash: 64 });
    worker.onmessage = (e) => {
      if (typeof e.data === 'string') engine.receive(e.data);
    };
    const fail = (err) => {
      clearTimeout(timer);
      worker.terminate();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`${file} did not start`)), 10000);
    worker.onerror = (e) => fail(new Error(e.message || `${file} failed`));
    engine.init().then(() => {
      clearTimeout(timer);
      worker.onerror = (e) => console.error('Stockfish worker error', e.message || e);
      resolve(engine);
    });
  });
}

async function start() {
  // Leave a couple of cores for the browser and the game itself.
  const threads = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 2));
  if (self.crossOriginIsolated && typeof SharedArrayBuffer === 'function' && threads > 1) {
    try {
      return await launch(MULTI, threads);
    } catch (err) {
      console.warn('Multi-threaded Stockfish unavailable, using one thread:', err.message);
    }
  }
  return launch(SINGLE, 1);
}

const ready = start();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen' || msg.type !== 'analyze') return;
  ready
    .then(async (engine) => ({ ...(await analyzePosition(engine, msg.payload)), threads: engine.threads }))
    .then(sendResponse, (err) => sendResponse({ error: String(err?.message || err) }));
  return true;
});

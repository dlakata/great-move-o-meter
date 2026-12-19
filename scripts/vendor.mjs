// Copies the third-party runtime files the extension needs out of node_modules.
// Run with: npm run vendor
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ext = join(root, 'extension');

const files = [
  ['node_modules/stockfish/bin/stockfish-19-lite-single.js', 'engine/stockfish-19-lite-single.js'],
  ['node_modules/stockfish/bin/stockfish-19-lite-single.wasm', 'engine/stockfish-19-lite-single.wasm'],
  ['node_modules/stockfish/bin/stockfish-19-lite.js', 'engine/stockfish-19-lite.js'],
  ['node_modules/stockfish/bin/stockfish-19-lite.wasm', 'engine/stockfish-19-lite.wasm'],
  ['node_modules/stockfish/Copying.txt', 'engine/COPYING-stockfish.txt'],
  ['node_modules/chess.js/dist/esm/chess.js', 'vendor/chess.js'],
  ['node_modules/chess.js/LICENSE', 'vendor/LICENSE-chess.js.txt'],
];

for (const [from, to] of files) {
  const dest = join(ext, to);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(root, from), dest);
  console.log(`copied ${from} -> extension/${to}`);
}

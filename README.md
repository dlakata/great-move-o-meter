# Great-Move-O-Meter

A Chrome extension that tells you when a **Brilliant (!!)** or **Great (!)** move, or
a **checkmate in 4 moves or fewer**, is available in your chess.com games against bots, using chess.com's own move
labels. It runs Stockfish 19 (lite, WebAssembly) inside the extension: nothing is
sent anywhere.

It only switches on at `chess.com/play/computer`, and stays off in games against
people (chess.com's fair-play rules forbid engine help there).

## Install

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick the `extension/` folder.
3. Open <https://www.chess.com/play/computer> and start a game.

## What you see

A panel next to the board. On your turn it shows one of:

| Panel says | Meaning |
| --- | --- |
| **M2 Checkmate in 2 available** | A forced mate in 4 of your moves or fewer (M1–M4). Takes priority over the others. |
| **!! Brilliant move available** | A best or near-best move that sacrifices a piece, where you were not already completely winning. |
| **! Great move available** | The only good move: every alternative would be a Mistake or worse. Simple recaptures and grabbing loose pieces don't count. |
| **★ No Brilliant or Great move** | Nothing special; the best move is still one click away. |
| **→ Forced move** | You have only one legal move. |

Checkmate, Brilliant and Great positions also play a chime, pulse the panel and
put `M2`, `!!` or `!` on the toolbar icon. By default the move stays hidden until you click
**Show move**, so you can look for it yourself first. Showing it draws an arrow
on the board and lists the engine's top four moves with their labels.

Two figures sit under the headline:

- **Win chance**: your chances from here if both sides play well, from
  Stockfish's score. It uses lichess's curve (about 50% at level, 75% at
  +3, 95% at +8), and a draw counts as half a win. A forced mate shows as
  "Mate in N".
- **Eval (pawns)**: Stockfish's score in pawns, the same kind of number as
  chess.com's eval bar. It's from your side, so + is good for you even when
  you play black. chess.com shows it from White's side; hover the tile to see
  that version. A forced mate shows as `M3` (or `−M3` against you), and a
  finished game as `1-0`, `0-1` or `½-½`.

The eval isn't a material count. Stockfish scales it by how likely a win is,
so a safe extra piece plus a better position can come out at +8 even when
you're only a piece and a pawn up.

Below that, the last two moves (yours and the bot's) get chess.com-style
labels: Brilliant, Great, Best, Excellent, Good, Inaccuracy, Mistake, Miss,
Blunder or Forced. A bot Mistake or Blunder means there's something to punish.

Drag the panel by its title bar. Double-click the title bar to put it back next
to the board. Use **–** to collapse it.

## Settings (toolbar icon)

- Alert on Brilliant and Great moves, or Brilliant only.
- Alert on checkmate in 4 moves or fewer (on by default).
- Show the move only when you click, or right away.
- Chime, win chance and eval, and last-move labels on or off.
- Longest engine think, 0.5–5 s (default 1.5 s). This is a limit; each search
  normally ends sooner (see below).

## How the labels are worked out

chess.com rates a move by how many *expected points* (win chance plus half the
draw chance) it gives up compared with the engine's best move. It publishes these
thresholds: Excellent ≤ 0.02, Good ≤ 0.05, Inaccuracy ≤ 0.10, Mistake ≤ 0.20,
Blunder above that. The extension uses the same thresholds. It converts Stockfish
scores to expected points with lichess's win-probability curve. chess.com's exact
model isn't public, so labels will sometimes differ from chess.com's Game Review.

- A *sacrifice* is a move that leaves at least 2 points more of your material
  capturable (net of anything it captured) than your safest move would. That
  covers a piece for a pawn, or a rook for a minor piece. Pawn sacrifices don't
  count.
- *Brilliant* means a sacrifice that loses at most 0.02 against the best move,
  leaves you at least 45% expected points, and your best non-sacrificing move
  wasn't already winning (90% or more).
- *Great* means the runner-up move is at least 0.10 worse and below 80%.

## Speed

Stockfish runs multi-threaded, using all but two of your CPU cores (at most 8).
Each search stops after 3 million positions, which with 8 threads takes about
0.2–0.45 s. That is more positions than one thread covered in the old 1.5 s.
On a computer where threads aren't available, it falls back to one thread and
the time limit.

The arrow is placed from where chess.com actually draws the pieces, so it
lines up whatever the board's orientation or size. It's only drawn when the
moving side's piece is on the start square. chess.com's newer WebGL board
(`board-webgl-2d`) draws everything on a canvas, with no piece elements and no
`flipped` class. For that board, the orientation comes from chess.com's own
board setting (`game.getOptions().flipped`).

## Development

```bash
npm install          # Stockfish, chess.js and test tools, into ./node_modules
npm run vendor       # copy the engine and chess.js into extension/
npm test             # classifier tests against real Stockfish in Node
python3 scripts/make-icons.py   # redraw the toolbar icons
```

Layout:

- `extension/content/bridge.js` reads the position from chess.com's board object
  (`wc-chess-board.game`). It runs in the page's world and only reads.
- `extension/content/content.js` draws the panel and arrow and decides when to
  alert. If the board object isn't reachable, it reads the piece elements
  instead.
- `extension/background.js` creates the offscreen document that hosts the engine,
  and sets the toolbar badge. Content scripts send analysis requests straight to
  that document.
- `extension/offscreen.js`, `lib/engine.js` and `lib/analysis.js` hold the UCI
  driver and the classifier.

## License

Great-Move-O-Meter is free software under the GNU General Public License,
version 3 or (at your option) any later version. See [LICENSE](LICENSE).

It includes Stockfish.js, which is GPL-3.0 (see
`extension/engine/COPYING-stockfish.txt`), and chess.js, which is BSD-2-Clause
(see `extension/vendor/LICENSE-chess.js.txt`).

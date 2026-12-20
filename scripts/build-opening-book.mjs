import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outPath = path.resolve(__dirname, '..', 'src', 'engine', 'openingBook.json');

/**
 * Curated human opening lines (plies 1..10) weighted by Elo tier:
 * tiers = [under-1000, 1000-1400, 1400-1700, 1700-2000+]
 * Both White and Black sides covered across Solid (e4/d4) and Aggressive Tactical personas.
 */
const LINES = [
  // ================= SOLID PERSONA (e4 / d4 classical, London, Italian, QGD, Caro-Kann) =================
  // Italian Game / Giuoco Piano / Two Knights
  { persona: 'solid', name: 'Italian Giuoco Piano', weights: [45, 42, 36, 30], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd3', 'd6'] },
  { persona: 'solid', name: 'Italian Giuoco Pianissimo', weights: [35, 34, 34, 32], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'd3', 'Nf6', 'O-O', 'd6'] },
  { persona: 'solid', name: 'Italian vs Two Knights', weights: [32, 36, 34, 30], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'd3', 'Bc5', 'c3', 'd6'] },
  // Ruy Lopez
  { persona: 'solid', name: 'Ruy Lopez Morphy', weights: [18, 28, 38, 44], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7'] },
  { persona: 'solid', name: 'Ruy Lopez Berlin', weights: [12, 18, 26, 36], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'Nf6', 'O-O', 'Nxe4', 'Re1', 'Nd6'] },
  // Scotch Game
  { persona: 'solid', name: 'Scotch Classical', weights: [26, 30, 28, 25], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Nxd4', 'Bc5', 'Be3', 'Qf6'] },
  { persona: 'solid', name: 'Scotch Schmidt', weights: [22, 26, 26, 24], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Nxd4', 'Nf6', 'Nxc6', 'bxc6'] },
  // Four Knights
  { persona: 'solid', name: 'Four Knights', weights: [30, 26, 20, 14], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Nc3', 'Nf6', 'Bb5', 'Bb4', 'O-O', 'O-O'] },
  // Philidor / Petrov
  { persona: 'solid', name: 'Philidor Defense', weights: [26, 22, 16, 12], moves: ['e4', 'e5', 'Nf3', 'd6', 'd4', 'exd4', 'Nxd4', 'Nf6', 'Nc3', 'Be7'] },
  { persona: 'solid', name: 'Petrov Classical', weights: [16, 20, 24, 28], moves: ['e4', 'e5', 'Nf3', 'Nf6', 'Nxe5', 'd6', 'Nf3', 'Nxe4', 'd4', 'd5'] },
  // Against Sicilian (Solid Alapin & Closed)
  { persona: 'solid', name: 'Sicilian Alapin', weights: [32, 36, 34, 28], moves: ['e4', 'c5', 'c3', 'Nf6', 'e5', 'Nd5', 'd4', 'cxd4', 'Nf3', 'Nc6'] },
  { persona: 'solid', name: 'Sicilian Alapin d5', weights: [24, 28, 30, 28], moves: ['e4', 'c5', 'c3', 'd5', 'exd5', 'Qxd5', 'd4', 'Nf6', 'Nf3', 'e6'] },
  { persona: 'solid', name: 'Sicilian Closed', weights: [24, 24, 22, 20], moves: ['e4', 'c5', 'Nc3', 'Nc6', 'g3', 'g6', 'Bg2', 'Bg7', 'd3', 'd6'] },
  // Against French (Solid Exchange / Advance / Classical)
  { persona: 'solid', name: 'French Classical', weights: [24, 30, 34, 36], moves: ['e4', 'e6', 'd4', 'd5', 'Nc3', 'Nf6', 'Bg5', 'Be7', 'e5', 'Nfd7'] },
  { persona: 'solid', name: 'French Advance', weights: [30, 30, 26, 22], moves: ['e4', 'e6', 'd4', 'd5', 'e5', 'c5', 'c3', 'Nc6', 'Nf3', 'Qb6'] },
  { persona: 'solid', name: 'French Tarrasch', weights: [16, 22, 28, 32], moves: ['e4', 'e6', 'd4', 'd5', 'Nd2', 'Nf6', 'e5', 'Nfd7', 'Bd3', 'c5'] },
  // Against Caro-Kann (Solid Classical & Advance — also serves Black!)
  { persona: 'solid', name: 'Caro-Kann Classical', weights: [28, 34, 38, 40], moves: ['e4', 'c6', 'd4', 'd5', 'Nc3', 'dxe4', 'Nxe4', 'Bf5', 'Ng3', 'Bg6'] },
  { persona: 'solid', name: 'Caro-Kann Advance', weights: [32, 34, 34, 32], moves: ['e4', 'c6', 'd4', 'd5', 'e5', 'Bf5', 'Nf3', 'e6', 'Be2', 'c5'] },
  { persona: 'solid', name: 'Caro-Kann Exchange', weights: [28, 26, 22, 20], moves: ['e4', 'c6', 'd4', 'd5', 'exd5', 'cxd5', 'Bd3', 'Nc6', 'c3', 'Nf6'] },
  // Against Scandinavian
  { persona: 'solid', name: 'Scandinavian Main', weights: [34, 30, 26, 22], moves: ['e4', 'd5', 'exd5', 'Qxd5', 'Nc3', 'Qa5', 'd4', 'Nf6', 'Nf3', 'Bf5'] },
  // Against Pirc / Modern
  { persona: 'solid', name: 'Pirc Classical', weights: [24, 24, 24, 24], moves: ['e4', 'd6', 'd4', 'Nf6', 'Nc3', 'g6', 'Nf3', 'Bg7', 'Be2', 'O-O'] },
  // London System & d4 QGD (Solid White & Black)
  { persona: 'solid', name: 'London System', weights: [48, 44, 36, 26], moves: ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'e6', 'Nf3', 'Bd6', 'Bg3', 'O-O'] },
  { persona: 'solid', name: 'London vs Nf6', weights: [40, 38, 32, 24], moves: ['d4', 'Nf6', 'Bf4', 'd5', 'e3', 'c5', 'c3', 'Nc6', 'Nd2', 'e6'] },
  { persona: 'solid', name: 'Queen Gambit Declined', weights: [28, 34, 40, 44], moves: ['d4', 'd5', 'c4', 'e6', 'Nc3', 'Nf6', 'Bg5', 'Be7', 'e3', 'O-O'] },
  { persona: 'solid', name: 'Slav Defense', weights: [22, 28, 34, 38], moves: ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Nc3', 'dxc4', 'a4', 'Bf5'] },
  { persona: 'solid', name: 'Queen Gambit vs Nf6', weights: [22, 28, 34, 38], moves: ['d4', 'Nf6', 'c4', 'e6', 'Nf3', 'd5', 'Nc3', 'Be7', 'Bf4', 'O-O'] },
  { persona: 'solid', name: 'Nimzo-Indian Solid', weights: [14, 22, 32, 42], moves: ['d4', 'Nf6', 'c4', 'e6', 'Nc3', 'Bb4', 'e3', 'O-O', 'Bd3', 'd5'] },
  { persona: 'solid', name: 'English Solid', weights: [18, 22, 26, 28], moves: ['c4', 'e5', 'Nc3', 'Nf6', 'Nf3', 'Nc6', 'g3', 'Bb4', 'Bg2', 'O-O'] },
  { persona: 'solid', name: 'Reti Solid', weights: [16, 20, 24, 26], moves: ['Nf3', 'd5', 'g3', 'Nf6', 'Bg2', 'e6', 'O-O', 'Be7', 'd3', 'O-O'] },

  // ================= AGGRESSIVE TACTICAL PERSONA (Vienna, Fried Liver, Open Sicilian, KID, Gambits) =================
  // Vienna Game / Vienna Gambit
  { persona: 'aggressive', name: 'Vienna Gambit', weights: [48, 44, 38, 30], moves: ['e4', 'e5', 'Nc3', 'Nf6', 'f4', 'd5', 'fxe5', 'Nxe4', 'Nf3', 'Bg4'] },
  { persona: 'aggressive', name: 'Vienna Copycat', weights: [36, 32, 26, 20], moves: ['e4', 'e5', 'Nc3', 'Nc6', 'Bc4', 'Nf6', 'd3', 'Bc5', 'f4', 'd6'] },
  // Italian Knight Attack / Fried Liver / Evans Gambit
  { persona: 'aggressive', name: 'Italian Knight Attack', weights: [52, 44, 34, 24], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Ng5', 'd5', 'exd5', 'Na5'] },
  { persona: 'aggressive', name: 'Evans Gambit', weights: [34, 36, 32, 26], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'b4', 'Bxb4', 'c3', 'Ba5'] },
  // Scotch Gambit
  { persona: 'aggressive', name: 'Scotch Gambit', weights: [38, 38, 32, 24], moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Bc4', 'Bc5', 'c3', 'Nf6'] },
  // King's Gambit
  { persona: 'aggressive', name: 'Kings Gambit Accepted', weights: [32, 30, 24, 18], moves: ['e4', 'e5', 'f4', 'exf4', 'Nf3', 'g5', 'Bc4', 'Bg7', 'O-O', 'd6'] },
  // Open Sicilian (Najdorf / Dragon / Yugoslav — both White and Black!)
  { persona: 'aggressive', name: 'Sicilian Open Najdorf', weights: [24, 34, 44, 50], moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6'] },
  { persona: 'aggressive', name: 'Sicilian Dragon', weights: [30, 36, 38, 34], moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'g6'] },
  { persona: 'aggressive', name: 'Sicilian Classical', weights: [28, 34, 36, 34], moves: ['e4', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'e5'] },
  { persona: 'aggressive', name: 'Smith-Morra Gambit', weights: [36, 34, 28, 20], moves: ['e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3', 'Nc6', 'Nf3', 'd6'] },
  { persona: 'aggressive', name: 'Sicilian Grand Prix', weights: [32, 32, 28, 22], moves: ['e4', 'c5', 'Nc3', 'Nc6', 'f4', 'g6', 'Nf3', 'Bg7', 'Bb5', 'Nd4'] },
  // Aggressive vs French & Caro-Kann
  { persona: 'aggressive', name: 'French Winawer', weights: [22, 30, 38, 42], moves: ['e4', 'e6', 'd4', 'd5', 'Nc3', 'Bb4', 'e5', 'c5', 'a3', 'Bxc3+'] },
  { persona: 'aggressive', name: 'Caro-Kann Two Knights', weights: [30, 34, 36, 34], moves: ['e4', 'c6', 'Nc3', 'd5', 'Nf3', 'Bg4', 'h3', 'Bxf3', 'Qxf3', 'e6'] },
  { persona: 'aggressive', name: 'Caro-Kann Tal Variation', weights: [28, 32, 34, 32], moves: ['e4', 'c6', 'd4', 'd5', 'e5', 'Bf5', 'h4', 'h6', 'g4', 'Bd7'] },
  // Aggressive vs d4: King's Indian Defense, Grunfeld, Dutch, Queen's Gambit Accepted
  { persona: 'aggressive', name: 'Kings Indian Classical', weights: [32, 38, 44, 46], moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'Nf3', 'O-O'] },
  { persona: 'aggressive', name: 'Kings Indian Samisch', weights: [22, 28, 32, 34], moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'f3', 'O-O'] },
  { persona: 'aggressive', name: 'Kings Indian vs London', weights: [36, 38, 36, 32], moves: ['d4', 'Nf6', 'Bf4', 'g6', 'e3', 'Bg7', 'Nf3', 'O-O', 'Be2', 'd6'] },
  { persona: 'aggressive', name: 'Grunfeld Defense', weights: [14, 22, 32, 42], moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'd5', 'cxd5', 'Nxd5', 'e4', 'Nxc3'] },
  { persona: 'aggressive', name: 'Queens Gambit Accepted', weights: [28, 30, 28, 26], moves: ['d4', 'd5', 'c4', 'dxc4', 'Nf3', 'Nf6', 'e3', 'e6', 'Bxc4', 'c5'] },
  { persona: 'aggressive', name: 'Jobava London', weights: [38, 38, 34, 28], moves: ['d4', 'd5', 'Nc3', 'Nf6', 'Bf4', 'c5', 'e3', 'a6', 'Nf3', 'Nc6'] },
  // Aggressive Black vs e4/d4/c4/Nf3
  { persona: 'aggressive', name: 'Scandinavian Aggressive', weights: [30, 28, 22, 16], moves: ['e4', 'd5', 'exd5', 'Nf6', 'd4', 'Nxd5', 'c4', 'Nb6', 'Nf3', 'g6'] },
  { persona: 'aggressive', name: 'English Reversed Sicilian', weights: [24, 28, 30, 32], moves: ['c4', 'e5', 'Nc3', 'Nf6', 'Nf3', 'Nc6', 'e4', 'Bb4', 'd3', 'd6'] },
  { persona: 'aggressive', name: 'Reti Aggressive', weights: [22, 26, 28, 30], moves: ['Nf3', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'd4', 'O-O'] },
];

function posKey(chess) {
  const parts = chess.fen().split(/\s+/);
  // Normalize ep to '-' if no legal ep capture exists
  let ep = parts[3];
  if (ep !== '-') {
    const hasEp = chess.moves({ verbose: true }).some((m) => m.flags.includes('e'));
    if (!hasEp) ep = '-';
  }
  return `${parts[0]} ${parts[1]} ${parts[2]} ${ep}`;
}

const book = {
  version: 1,
  maxPly: 10,
  positions: {},
};

for (const line of LINES) {
  const chess = new Chess();
  for (let ply = 0; ply < line.moves.length && ply < 10; ply++) {
    const key = posKey(chess);
    const sanInput = line.moves[ply];
    const mv = chess.move(sanInput);
    if (!mv) {
      throw new Error(`Illegal opening move "${sanInput}" in line "${line.name}" at ply ${ply}`);
    }
    const uci = mv.from + mv.to + (mv.promotion ?? '');
    const nextKey = posKey(chess);

    if (!book.positions[key]) {
      book.positions[key] = { solid: [], aggressive: [] };
    }

    const bucket = book.positions[key][line.persona];
    let existing = bucket.find((e) => e.uci === uci);
    if (!existing) {
      existing = {
        uci,
        san: mv.san,
        name: line.name,
        nextKey,
        weights: [0, 0, 0, 0],
      };
      bucket.push(existing);
    }
    for (let t = 0; t < 4; t++) {
      existing.weights[t] += line.weights[t];
    }
  }
}

// Sort entries by sum of weights descending for deterministic output
for (const key of Object.keys(book.positions)) {
  for (const persona of ['solid', 'aggressive']) {
    book.positions[key][persona].sort((a, b) => {
      const sa = a.weights.reduce((x, y) => x + y, 0);
      const sb = b.weights.reduce((x, y) => x + y, 0);
      return sb - sa;
    });
  }
}

fs.writeFileSync(outPath, JSON.stringify(book, null, 2) + '\n', 'utf8');
console.log(
  `[build-opening-book] Wrote ${Object.keys(book.positions).length} verified positions to ${outPath}`
);

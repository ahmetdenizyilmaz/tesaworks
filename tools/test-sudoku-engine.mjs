import assert from 'node:assert/strict';
import '../examples/html-apps/sudoku/engine.js';
import '../examples/html-apps/sudoku/puzzles.js';

const {bit, cells, levels, puzzle, units, candidates, localCounts, solve, hint} = globalThis.Sudoku;

// Independent search, capped at two solutions to reject ambiguous puzzles.
function solutions(grid) {
  let index = -1, options = [];
  for (let i = 0; i < 81; i++) {
    if (grid[i]) continue;
    const choices = new Set([1,2,3,4,5,6,7,8,9]);
    for (let k = 0; k < 9; k++) {
      choices.delete(grid[i - i % 9 + k]);
      choices.delete(grid[i % 9 + 9 * k]);
      choices.delete(grid[i - i % 27 + i % 9 - i % 3 + 9 * Math.floor(k / 3) + k % 3]);
    }
    if (!choices.size) return 0;
    if (index < 0 || choices.size < options.length) {
      index = i;
      options = [...choices];
    }
  }
  if (index < 0) return 1;
  let count = 0;
  for (const d of options) {
    grid[index] = d;
    count += solutions(grid);
    grid[index] = 0;
    if (count > 1) break;
  }
  return count;
}

const bank = globalThis.SudokuPuzzles;
assert.equal(bank.length, levels.length);
assert.equal(new Set(bank.flat()).size, 256);
const techniques = new Set();
for (const [level, pool] of bank.entries()) {
  for (const encoded of pool) {
    assert.match(encoded, /^[0-9]{81}$/);
    const given = [...encoded].map(Number);
    assert.equal(solutions(given), 1, encoded);
    assert.equal(solve(given).level, level);
    const game = puzzle([encoded]);
    const result = solve(game);
    assert.equal(result.level, level);
    for (const unit of units) assert.equal(unit.map(i => result.board[i]).sort().join(''), '123456789');
    const removed = Array(81).fill(0);
    while (game.includes(0)) {
      const masks = candidates(game, removed);
      const step = hint(masks);
      techniques.add(step.title);
      for (const i of step.targets) {
        if (step.value) {
          assert.equal(result.board[i], step.value);
          game[i] = step.value;
        } else {
          assert.equal(step.remove & bit(result.board[i]), 0);
          removed[i] |= step.remove;
        }
      }
    }
  }
}
assert.equal(techniques.size, 4);

// For an empty grid each digit has 8! ways to finish the box, then 6! ways
// to finish each external arm. A corner cell rules out one digit equally.
const empty = Array(81).fill(0);
const base = 40320 * 720 ** 2;
for (const i of cells) {
  assert.deepEqual(localCounts(empty, candidates(empty), i).slice(1), Array(9).fill(base));
}
const masks = candidates(empty);
masks[0] &= ~bit(1);
assert.equal(localCounts(empty, masks, 0)[1], 0);
const counts = localCounts(empty, masks, 10);
assert.equal(counts[1], base);
assert.equal(counts[2], 7 * base / 8);
masks[0] = 0;
assert.ok(localCounts(empty, masks, 10).every(n => n === 0));

// Independently enumerate small, asymmetric local positions by backtracking.
function enumerate(board, removed, index) {
  const counts = Array(10).fill(0);
  const inside = new Set(units.filter(unit => unit.includes(index)).flat());
  const todo = [...inside].filter(i => !board[i]);
  function visit(k) {
    if (k === todo.length) { counts[board[index]]++; return; }
    const i = todo[k];
    for (const d of Sudoku.members[candidates(board, removed)[i]]) {
      board[i] = d;
      visit(k + 1);
      board[i] = 0;
    }
  }
  visit(0);
  return counts;
}
for (const encoded of bank[0].slice(0, 12)) {
  const board = [...encoded].map(Number);
  const index = board.indexOf(0);
  const removed = cells.map(i => i % 7 === 0 ? bit(4) : 0);
  assert.deepEqual(localCounts(board, candidates(board, removed), index), enumerate(board, removed, index));
}
console.log('PASS 256 unique puzzles, transformed grids, four hint techniques and local digit counts');

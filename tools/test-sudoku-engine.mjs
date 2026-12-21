import assert from 'node:assert/strict';
import '../examples/html-apps/sudoku/engine.js';
import '../examples/html-apps/sudoku/puzzles.js';

const {bit, levels, puzzle, units, candidates, solve, hint} = globalThis.Sudoku;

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
assert.equal(new Set(bank.flat()).size, 320);
let seed = 123;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
const techniques = new Set();
for (const [level, pool] of bank.entries()) {
  assert.equal(pool.length, 64);
  for (const encoded of pool) {
    assert.match(encoded, /^[0-9]{81}$/);
    const given = [...encoded].map(Number);
    assert.equal(solutions(given), 1, encoded);
    assert.equal(solve(given).level, level);
    if (level === 0) assert(given.filter(Boolean).length >= 37);
    if (level === 1) assert(given.filter(Boolean).length < 37);
    const game = puzzle([encoded], random);
    const result = solve(game);
    assert.equal(result.level, level);
    assert(result.rating >= [1, 1.5, 2.6, 4.5, 6.4][level]);
    for (const unit of units) assert.equal(unit.map(i => result.board[i]).sort().join(''), '123456789');
    const removed = Array(81).fill(0);
    while (game.includes(0)) {
      const masks = candidates(game, removed);
      const step = hint(masks);
      assert(step);
      const tr = hint(masks, true);
      assert.notEqual(tr.text, step.text);
      assert.deepEqual(tr.targets, step.targets);
      assert(step.level <= level);
      if (step.level === 4) assert(step.sources.length >= 4);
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
assert.deepEqual(techniques, new Set(['Naked single','Hidden single','Locked candidates','Naked pair',
  'Naked triple','Y-Wing','X-Wing','Skyscraper','XY-chain']));
console.log('PASS 320 unique puzzles, transformed grids and nine bilingual logical techniques');

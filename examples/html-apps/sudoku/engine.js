// Classic Sudoku. Bit 0 represents 1, through bit 8 for 9.
globalThis.Sudoku = (() => {
  const all = 511;
  const range = n => Array.from({length: n}, (_, i) => i);
  const cells = range(81);
  const digits = range(9).map(i => i + 1);
  const bit = d => 1 << (d - 1);
  const members = Array.from({length: 512}, (_, mask) => digits.filter(d => mask & bit(d)));
  const row = i => Math.floor(i / 9);
  const col = i => i % 9;
  const box = i => 3 * Math.floor(i / 27) + Math.floor(col(i) / 3);
  const ref = i => 'R' + (row(i) + 1) + 'C' + (col(i) + 1);
  const units = [row, col, box].flatMap(index => range(9).map(n => cells.filter(i => index(i) === n)));
  const houses = cells.map(i => [row(i), 9 + col(i), 18 + box(i)]);
  const peers = cells.map(i => cells.filter(j => i !== j && houses[i].some(u => units[u].includes(j))));
  const unitName = u => ['row ', 'column ', 'box '][row(u)] + (col(u) + 1);
  const levels = ['Easy', 'Medium', 'Hard', 'Expert'];

  function candidates(board, removed) {
    const used = units.map(unit => unit.reduce((mask, i) => board[i] ? mask | bit(board[i]) : mask, 0));
    return cells.map(i => board[i] ? 0 : all & ~(used[row(i)] | used[9 + col(i)] | used[18 + box(i)] | (removed?.[i] || 0)));
  }

  // Find one explainable move, from simple placements to eliminations.
  function hint(masks) {
    for (const i of cells) {
      if (members[masks[i]].length !== 1) continue;
      const d = members[masks[i]][0];
      return {level: 0, title: 'Naked single', text: d + ' is the only candidate left in ' + ref(i) + '.', targets: [i], value: d};
    }
    for (const [u, unit] of units.entries()) {
      for (const d of digits) {
        const spots = unit.filter(i => masks[i] & bit(d));
        if (spots.length !== 1) continue;
        return {level: 1, title: 'Hidden single', text: 'In ' + unitName(u) + ', only ' + ref(spots[0]) + ' can hold ' + d + '.', targets: spots, value: d};
      }
    }
    for (const [u, unit] of units.entries()) {
      for (const d of digits) {
        const spots = unit.filter(i => masks[i] & bit(d));
        if (spots.length < 2 || spots.length > 3) continue;
        for (const other of houses[spots[0]]) {
          if (other === u || !spots.every(i => houses[i].includes(other))) continue;
          const targets = units[other].filter(i => !spots.includes(i) && (masks[i] & bit(d)));
          if (targets.length) return {
            level: 2, title: 'Locked candidates', sources: spots, targets, remove: bit(d),
            text: 'In ' + unitName(u) + ', every ' + d + ' lies in ' + unitName(other) + '. Cross out ' + d + ' elsewhere in that ' + unitName(other).split(' ')[0] + '.'
          };
        }
      }
    }
    for (const [u, unit] of units.entries()) {
      for (const i of unit) {
        const pair = masks[i];
        if (members[pair].length !== 2) continue;
        const spots = unit.filter(j => masks[j] === pair);
        if (spots.length !== 2) continue;
        const targets = unit.filter(j => !spots.includes(j) && (masks[j] & pair));
        if (targets.length) return {
          level: 3, title: 'Naked pair', sources: spots, targets, remove: pair,
          text: spots.map(ref).join(' and ') + ' must share ' + members[pair].join(' and ') + '. Remove them from other cells in ' + unitName(u) + '.'
        };
      }
    }
    return null;
  }

  function solve(givens) {
    const board = [...givens], removed = Array(81).fill(0);
    let level = 0;
    while (board.includes(0)) {
      const step = hint(candidates(board, removed));
      if (!step) return null;
      level = Math.max(level, step.level);
      for (const i of step.targets) {
        if (step.value) board[i] = step.value;
        else removed[i] |= step.remove;
      }
    }
    if (units.some(unit => new Set(unit.map(i => board[i])).size !== 9)) return null;
    return {board, level};
  }

  function shuffle(array, random) {
    const out = [...array];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  // Permute digits, bands, stacks and their rows/columns. Every transformation
  // preserves the original rules, including which techniques solve the board.
  function puzzle(pool, random = Math.random) {
    const axis = () => shuffle(range(3), random).flatMap(k => shuffle(range(3), random).map(j => 3 * k + j));
    const rows = axis(), cols = axis(), symbols = [0, ...shuffle(digits, random)];
    const swap = random() < .5;
    const grid = pool[Math.floor(random() * pool.length)];
    return cells.map(i => {
      const r = rows[row(i)], c = cols[col(i)];
      return symbols[grid[swap ? c * 9 + r : r * 9 + c]];
    });
  }

  return {cells, digits, bit, members, ref, units, houses, peers, levels, candidates, hint, solve, shuffle, puzzle};
})();

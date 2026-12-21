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
  const levels = ['Easy', 'Medium', 'Hard', 'Expert', 'Master'];
  const levelsTr = ['Kolay', 'Orta', 'Zor', 'Uzman', 'Usta'];

  function candidates(board, removed) {
    const used = units.map(unit => unit.reduce((mask, i) => board[i] ? mask | bit(board[i]) : mask, 0));
    return cells.map(i => board[i] ? 0 : all & ~(used[row(i)] | used[9 + col(i)] | used[18 + box(i)] | (removed?.[i] || 0)));
  }

  // Two parallel lines with two possible locations each. If both ends line
  // up, they lock the two crossing lines. With one shared line at least one
  // of the two other ends must be true (a skyscraper).
  function linePattern(masks, tr) {
    for (const d of digits) {
      const mask = bit(d);
      for (const offset of [0, 9]) {
        const cross = offset ? row : col;
        const pairs = units.slice(offset, offset + 9)
          .map(unit => unit.filter(i => masks[i] & mask)).filter(pair => pair.length === 2);
        for (const [k, a] of pairs.entries()) {
          for (const b of pairs.slice(k + 1)) {
            const shared = a.map(cross).filter(n => b.some(i => cross(i) === n));
            if (!shared.length) continue;
            const sources = [...a, ...b];
            if (shared.length === 2) {
              const targets = cells.filter(i => masks[i] & mask && shared.includes(cross(i)) && !sources.includes(i));
              if (targets.length) return {
                level: 3, rating: 4.5, title: tr ? 'X-Kanat' : 'X-Wing', sources, targets, remove: mask,
                text: tr ? 'İki paralel çizgide ' + d + ' sadece bu dört köşeye gelebilir. Çapraz iki köşe dolacağı için kesişen çizgilerdeki diğer ' + d + ' adaylarını ele.'
                  : 'On two parallel ' + (offset ? 'columns' : 'rows') + ', ' + d + ' fits only at the four corners. Opposite corners must be filled. Remove ' + d + ' elsewhere on the crossing lines.'
              };
            } else {
              const ends = sources.filter(i => cross(i) !== shared[0]);
              const targets = peers[ends[0]].filter(i => !sources.includes(i) && masks[i] & mask && peers[ends[1]].includes(i));
              if (!targets.length) continue;
              const points = ends.map(ref).join(' / ');
              return {
                level: 3, rating: 4.8, title: tr ? 'Gökdelen' : 'Skyscraper', sources, targets, remove: mask,
                text: tr ? 'Hizalı iki uç aynı anda ' + d + ' olamaz. Diğer uçlardan (' + points + ') en az biri ' + d + ' olmalı. İkisini de gören hücrelerden bu adayı ele.'
                  : 'The two aligned ends cannot both be ' + d + '. At least one of ' + points + ' must be ' + d + '. Remove it from cells that see both.'
              };
            }
          }
        }
      }
    }
  }

  // A path of two-candidate cells. If the first endpoint isn't d, each
  // link forces the next one until the last endpoint must be d.
  function chain(masks, tr) {
    const pairs = cells.filter(i => members[masks[i]].length === 2);
    const queue = [];
    for (const i of pairs) for (const d of members[masks[i]]) {
      queue.push({path: [i], d, forced: masks[i] ^ bit(d), seen: new Set()});
    }
    // Breadth first, so a three-cell Y-Wing always wins over a longer chain.
    for (const link of queue) {
      const {path, d, forced, seen} = link;
      const start = path[0], end = path.at(-1);
      if (path.length >= 3 && forced === bit(d)) {
        const targets = peers[start].filter(i => masks[i] & forced && peers[end].includes(i) && !path.includes(i));
        if (targets.length) {
          const short = path.length === 3;
          const route = path.map(i => ref(i) + ' (' + members[masks[i]].join('/') + ')').join(' → ');
          return {
            level: short ? 3 : 4, rating: short ? 5 : Math.min(9, 5.6 + path.length * .2),
            title: short ? (tr ? 'Y-Kanat' : 'Y-Wing') : (tr ? 'XY zinciri' : 'XY-chain'),
            sources: path, targets, remove: forced,
            text: (tr ? ref(start) + ' hücresinde ' + d + ' yoksa zincir ' + ref(end) + ' hücresini ' + d + ' olmaya zorlar. İki ucu da gören hücrelerden bu rakamı ele.'
              : 'If ' + ref(start) + ' is not ' + d + ', following the pairs forces ' + ref(end) + ' to be ' + d + '. Eliminate it from cells that see both ends.') + '\n\n' + route
          };
        }
      }
      for (const next of peers[end]) {
        if (!(masks[next] & forced) || members[masks[next]].length !== 2 || path.includes(next)) continue;
        const key = next * 512 + forced;
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push({path: [...path, next], d, forced: masks[next] ^ forced, seen});
      }
    }
  }

  // Always exhaust simpler deductions first. Ratings are our own scale for
  // the hardest required move, independent of the number of steps taken.
  function hint(masks, tr = false) {
    const unitName = u => (tr ? (col(u) + 1) + '. ' + ['satır', 'sütun', 'kutu'][row(u)]
      : ['row ', 'column ', 'box '][row(u)] + (col(u) + 1));
    for (const i of cells) {
      if (members[masks[i]].length !== 1) continue;
      const d = members[masks[i]][0];
      return {level: 0, rating: 1, title: tr ? 'Tek aday' : 'Naked single',
        text: tr ? ref(i) + ' için tek aday ' + d + '.' : d + ' is the only candidate left in ' + ref(i) + '.', targets: [i], value: d};
    }
    for (const [u, unit] of units.entries()) {
      for (const d of digits) {
        const spots = unit.filter(i => masks[i] & bit(d));
        if (spots.length !== 1) continue;
        return {level: 1, rating: u >= 18 ? 1.5 : 2, title: tr ? 'Gizli tek' : 'Hidden single',
          text: tr ? unitName(u) + ' içinde ' + d + ' sadece ' + ref(spots[0]) + ' hücresine gelebilir.'
            : 'In ' + unitName(u) + ', only ' + ref(spots[0]) + ' can hold ' + d + '.', targets: spots, value: d};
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
            level: 2, rating: u >= 18 ? 2.6 : 2.8, title: tr ? 'Kilitli adaylar' : 'Locked candidates', sources: spots, targets, remove: bit(d),
            text: tr ? unitName(u) + ' içinde tüm ' + d + ' adayları ' + unitName(other) + ' ile kesişiyor. İkinci bölgenin kalanından ' + d + ' adayını ele.'
              : 'In ' + unitName(u) + ', every ' + d + ' lies in ' + unitName(other) + '. Remove ' + d + ' from the rest of ' + unitName(other) + '.'
          };
        }
      }
    }
    for (const count of [2, 3]) {
      for (const [u, unit] of units.entries()) {
        const options = unit.filter(i => masks[i] && members[masks[i]].length <= count);
        for (let a = 0; a < options.length; a++) for (let b = a + 1; b < options.length; b++) {
          const pair = [options[a], options[b]];
          for (const spots of count === 2 ? [pair] : options.slice(b + 1).map(i => [...pair, i])) {
            const mask = spots.reduce((m, i) => m | masks[i], 0);
            if (members[mask].length !== count) continue;
            const targets = unit.filter(j => !spots.includes(j) && (masks[j] & mask));
            const values = members[mask].join(', ');
            if (targets.length) return {
              level: 2, rating: count === 2 ? 3 : 3.6,
              title: count === 2 ? (tr ? 'Açık çift' : 'Naked pair') : (tr ? 'Açık üçlü' : 'Naked triple'),
              sources: spots, targets, remove: mask,
              text: tr ? unitName(u) + ' içinde işaretli hücrelere yalnızca ' + values + ' gelebilir. Bu rakamları diğer hücrelerden ele.'
                : 'The highlighted cells must share ' + values + '. Remove those digits elsewhere in ' + unitName(u) + '.'
            };
          }
        }
      }
    }
    return linePattern(masks, tr) || chain(masks, tr) || null;
  }

  function solve(givens) {
    const board = [...givens], removed = Array(81).fill(0);
    let level = 0, rating = 1;
    while (board.includes(0)) {
      const step = hint(candidates(board, removed));
      if (!step) return null;
      level = Math.max(level, step.level);
      rating = Math.max(rating, step.rating);
      for (const i of step.targets) {
        if (step.value) board[i] = step.value;
        else removed[i] |= step.remove;
      }
    }
    if (units.some(unit => new Set(unit.map(i => board[i])).size !== 9)) return null;
    return {board, level, rating: +rating.toFixed(1)};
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

  return {cells, digits, bit, members, ref, units, houses, peers, levels, levelsTr, candidates, hint, solve, shuffle, puzzle};
})();

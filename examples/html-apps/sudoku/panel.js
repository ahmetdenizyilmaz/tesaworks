(async () => {
  const {cells, digits, bit, members, ref, levels, peers, candidates, localCounts, hint, solve, puzzle} = Sudoku;
  const $ = selector => document.querySelector(selector);
  const dialog = $('dialog');
  const sdk = window.TesaWorks;
  const key = 'sudoku-v1';
  let state, answer, mode = 'place', checked = false, preview = null;
  let message = '', error = false;
  let since = null, writes = Promise.resolve();

  function warn(text) {
    $('#warning').textContent = text;
    $('#warning').hidden = false;
  }

  function save() {
    const snapshot = {...state, elapsed: elapsed()};
    if (!sdk) {
      try { localStorage.setItem(key, JSON.stringify(snapshot)); }
      catch { warn('Storage unavailable. This game will last until you close it.'); }
      return;
    }
    const data = structuredClone(snapshot);
    writes = writes.then(() => sdk.storage.set(key, data, 'panel'))
      .catch(() => warn('Could not save this game. Check the app storage limit.'));
  }

  function elapsed() {
    return state.elapsed + (since === null ? 0 : performance.now() - since);
  }

  function time() {
    const seconds = Math.floor(elapsed() / 1000);
    return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
  }

  const won = () => state.board.every((d, i) => d === answer[i]);
  function syncClock() {
    const running = !document.hidden && document.hasFocus() && !dialog.open && !won();
    if (running && since === null) since = performance.now();
    if (!running && since !== null) {
      state.elapsed = elapsed();
      since = null;
      save();
    }
    $('time').textContent = time();
  }

  function modal(title, details, actions, kind = '') {
    dialog.className = kind;
    $('#heading').textContent = title;
    $('#details').textContent = details;
    $('#choices').replaceChildren();
    for (const [label, fn, style] of actions) {
      const button = document.createElement('button');
      button.textContent = label;
      button.className = style || '';
      button.onclick = () => {
        dialog.close();
        fn?.();
      };
      $('#choices').append(button);
    }
    dialog.showModal();
    syncClock();
  }

  function validSave(s) {
    const ints = (a, n) => Array.isArray(a) && a.length === 81 && a.every(x => Number.isInteger(x) && x >= 0 && x <= n);
    const history = stack => Array.isArray(stack) && stack.length <= 200 && stack.every(move =>
      Array.isArray(move) && move.length && move.length <= 81 && move.every(change =>
        Array.isArray(change) && change.length === 7 && cells.includes(change[0]) && !s.given[change[0]] &&
        change.slice(1).every((v, i) => Number.isInteger(v) && v >= 0 && v <= (i % 3 === 0 ? 9 : 511))));
    return s && ints(s.given, 9) && ints(s.board, 9) && ints(s.notes, 511) && ints(s.removed, 511) &&
      s.given.every((d, i) => !d || d === s.board[i]) && Number.isFinite(s.elapsed) && s.elapsed >= 0 &&
      cells.includes(s.selected) && Number.isInteger(s.level) && levels[s.level] &&
      history(s.undo) && history(s.redo) && solve(s.given);
  }

  function start(level, given = puzzle(SudokuPuzzles[level])) {
    const masks = candidates(given);
    const options = cells.filter(i => members[masks[i]].length >= 3);
    const selected = options.find(i => localCounts(given, masks, i).filter(Boolean).length > 1)
      ?? options[0] ?? given.indexOf(0);
    state = {
      given, board: [...given], selected, level, notes: Array(81).fill(0), removed: Array(81).fill(0),
      elapsed: 0, undo: [], redo: [], auto: state?.auto ?? false, odds: state?.odds ?? true, light: state?.light ?? false
    };
    answer = solve(given).board;
    since = null;
    mode = 'place';
    checked = false;
    message = '';
    render();
    save();
  }

  function newGame() {
    const progress = state.undo.length && !won();
    modal('New game', progress ? 'Choose a difficulty to replace this puzzle and its progress.' : 'Choose a difficulty. Every puzzle has one solution.', [
      ...levels.map((name, level) => [name, () => start(level), 'level' + (level === state.level ? ' primary' : '')]),
      ['Cancel'], ['Restart this board', () => start(state.level, state.given)]
    ]);
  }

  function mistakes() {
    return cells.filter(i => state.board[i] ? state.board[i] !== answer[i] : state.removed[i] & bit(answer[i]));
  }

  function change(i, value, notes = 0, removed = 0) {
    return [i, state.board[i], state.notes[i], state.removed[i], value, notes, removed];
  }

  function apply(move, forward = true, fresh = true) {
    if (fresh) {
      state.redo = [];
      state.undo.push(move);
      if (state.undo.length > 200) state.undo.shift();
    }
    for (const [i, before, notes, removed, after, nextNotes, nextRemoved] of move) {
      state.board[i] = forward ? after : before;
      state.notes[i] = forward ? nextNotes : notes;
      state.removed[i] = forward ? nextRemoved : removed;
    }
    state.selected = move[0][0];
    message = '';
    checked = false;
    render();
    save();
    if (won()) modal('Puzzle complete', levels[state.level] + '  ·  ' + time() + '\nAll 81 cells are correct.', [
      ['View board'], ['New game', newGame, 'primary']
    ]);
  }

  function history(forward) {
    const move = (forward ? state.redo : state.undo).pop();
    if (!move) return;
    (forward ? state.undo : state.redo).push(move);
    apply(move, forward, false);
  }

  function status(text, problem = false) {
    $('#status').textContent = text;
    $('#status').classList.toggle('error', problem);
  }

  function enter(d, action = mode, i = state.selected) {
    if (state.given[i] || won()) return status('Choose an editable cell.');
    if (!d) {
      if (state.board[i] || state.notes[i] || state.removed[i]) apply([change(i, 0)]);
      return;
    }
    if (action === 'place') {
      apply([change(i, state.board[i] === d ? 0 : d)]);
      return;
    }
    if (state.board[i]) return status('Erase the entry before editing marks.');
    const mask = bit(d);
    if (!(candidates(state.board)[i] & mask)) return status(d + ' is already in this row, column or box.');
    const n = state.notes[i], x = state.removed[i];
    if (action === 'exclude') apply([change(i, 0, n, x ^ mask)]);
    else apply([change(i, 0, x & mask ? n | mask : n ^ mask, x & ~mask)]);
  }

  function showHint() {
    if (won()) return;
    const [bad] = mistakes();
    if (bad !== undefined) {
      const d = answer[bad];
      const filled = state.board[bad];
      preview = {targets: [bad]};
      render();
      modal('Review ' + ref(bad), filled ? 'This entry prevents a valid solution.' : d + ' needs to stay in the candidate list.', [
        ['Back'], [filled ? 'Erase' : 'Restore ' + d, () => apply([change(bad, 0, state.notes[bad], state.removed[bad] & ~bit(d))]), 'primary']
      ], 'hint');
      return;
    }
    const masks = candidates(state.board, state.removed);
    const step = hint(masks);
    if (!step) return status('No simple move left. Check your entries.');
    preview = step;
    render();
    modal(step.title, step.text, [['Back'], ['Apply step', () => {
      apply(step.targets.map(i => step.value ? change(i, step.value) :
        change(i, 0, state.notes[i], state.removed[i] | (masks[i] & step.remove))));
    }, 'primary']], 'hint');
  }

  function select(i, focus = false) {
    state.selected = i;
    message = '';
    render();
    if (focus) tiles[i].focus({preventScroll: true});
  }

  const tiles = cells.map(i => {
    const button = document.createElement('button');
    button.onclick = e => {
      const d = Number(e.target.dataset.digit);
      if (d && mode === 'exclude' && i === state.selected) enter(d);
      else select(i);
    };
    button.oncontextmenu = e => {
      e.preventDefault();
      const d = Number(e.target.dataset.digit);
      if (d) enter(d, 'exclude', i);
      else select(i);
    };
    $('#board').append(button);
    return button;
  });

  const keys = digits.map(d => {
    const button = document.createElement('button');
    button.dataset.digit = d;
    button.innerHTML = '<strong>' + d + '</strong><small></small>';
    button.onclick = () => enter(d);
    button.oncontextmenu = e => { e.preventDefault(); enter(d, 'exclude'); };
    $('#keys').append(button);
    return button;
  });

  function drawCell(i, raw, bad) {
    const button = tiles[i];
    const {board, selected, notes, removed, given, auto} = state;
    const d = board[i], match = board[selected];
    const conflict = d && peers[i].some(j => board[j] === d);
    button.tabIndex = selected === i ? 0 : -1;
    button.className = [
      'cell', selected === i ? 'selected' : peers[selected].includes(i) && 'peer',
      d && d === match && 'match', d && !given[i] && 'written', (conflict || bad.includes(i)) && 'bad',
      preview?.targets.includes(i) && 'target', preview?.sources?.includes(i) && 'source'
    ].filter(Boolean).join(' ');
    button.setAttribute('aria-pressed', String(i === selected));
    let label = ref(i) + (d ? (given[i] ? ' clue ' : ' entry ') + d : ' empty');
    const shown = raw[i] & ((auto || mode === 'exclude') ? 511 : notes[i] | removed[i]);
    if (!shown) button.textContent = d || '';
    else {
      button.classList.add('marked');
      label += ', candidates ' + members[shown & ~removed[i]].join(' ');
      if (shown & removed[i]) label += ', excluded ' + members[shown & removed[i]].join(' ');
      button.innerHTML = digits.map(n => {
        const mask = bit(n);
        if (!(shown & mask)) return '<small></small>';
        const css = removed[i] & mask ? 'out' : match === n ? 'highlight' : notes[i] & mask ? 'noted' : '';
        return '<small data-digit="' + n + '" class="' + css + '">' + n + '</small>';
      }).join('');
    }
    button.setAttribute('aria-label', label);
  }

  function render() {
    const {board, selected: i, notes, removed, odds} = state;
    const raw = candidates(board), masks = raw.map((m, j) => m & ~removed[j]);
    const bad = checked ? mistakes() : [];
    const remaining = members[masks[i]].length;
    const counts = odds && !board[i] ? localCounts(board, masks, i) : null;
    const total = counts?.reduce((sum, n) => sum + n, 0);
    const best = total && Math.max(...counts);
    const finished = won();

    document.documentElement.classList.toggle('light', state.light);
    $('#theme use').setAttribute('href', state.light ? '#moon' : '#sun');
    $('#level').textContent = levels[state.level];
    $('#position').textContent = ref(i);
    $('progress').value = board.filter(Boolean).length;
    $('#filled').textContent = $('progress').value + ' / 81';
    $('#undo').disabled = !state.undo.length;
    $('#redo').disabled = !state.redo.length;
    $('#erase').disabled = finished || !!state.given[i] || !(board[i] || notes[i] || removed[i]);
    $('#check').disabled = $('#hint').disabled = $('#pause').disabled = finished;
    $('#auto').setAttribute('aria-pressed', state.auto);
    $('#odds').setAttribute('aria-pressed', odds);
    for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', mode === b.dataset.mode);
    for (const j of cells) drawCell(j, raw, bad);
    for (const d of digits) {
      const key = keys[d - 1], mask = bit(d);
      const out = !!(removed[i] & mask && raw[i] & mask);
      const valid = !!(raw[i] & mask);
      const dim = board[i] ? board.filter(n => n === d).length === 9 : !valid;
      key.className = [
        dim && 'dim', out ? 'out' : !board[i] && notes[i] & mask && 'noted',
        board[i] === d && 'current', best && counts[d] === best && 'best'
      ].filter(Boolean).join(' ');
      const percent = total ? 100 * counts[d] / total : null;
      const text = total && valid && !out ? (
        percent > 0 && percent < 1 ? '<1%' : percent > 99 && percent < 100 ? '>99%' : Math.round(percent) + '%'
      ) : '';
      key.lastElementChild.textContent = text;
      key.lastElementChild.hidden = !text;
      key.title = d + (out ? ' excluded' : text ? ' · ' + text + ' of local arrangements' : '');
      key.setAttribute('aria-label', key.title);
    }
    if (message) status(message, error);
    else if (finished) status('Puzzle complete in ' + time());
    else if (board[i]) status(state.given[i] ? 'Fixed clue. Select an empty cell.' : 'Your entry. Use Erase to clear it.');
    else if (!remaining || (odds && !total)) status('No valid fit here. Review entries and exclusions.', true);
    else if (mode === 'exclude') status('Tap a digit to cross it out or restore it.');
    else if (mode === 'note') status('Tap a digit to toggle a pencil mark.');
    else status(remaining + (remaining === 1 ? ' candidate' : ' candidates') +
      (odds ? ' · Odds use this row, column and box.' : ' · Right-click a digit to exclude it.'));
    syncClock();
  }

  function setMode(next) {
    mode = next;
    message = '';
    render();
  }
  for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
  for (const option of ['auto', 'odds', 'light']) {
    $(option === 'light' ? '#theme' : '#' + option).onclick = () => {
      state[option] = !state[option];
      message = '';
      render();
      save();
    };
  }
  $('#undo').onclick = () => history(false);
  $('#redo').onclick = () => history(true);
  $('#erase').onclick = () => enter(0);
  $('#hint').onclick = showHint;
  $('#check').onclick = () => {
    const bad = mistakes();
    checked = true;
    error = !!bad.length;
    message = error ? 'Review the highlighted entries or exclusions.' : 'All entries and exclusions look good.';
    if (error) state.selected = bad[0];
    render();
  };
  $('#new').onclick = newGame;
  $('#pause').onclick = () => modal('Paused', levels[state.level] + '  ·  ' + time(), [['Resume', null, 'primary']], 'pause');
  $('#help').onclick = () => modal('How to play', [
    'Use each digit once per row, column and 3×3 box. Select a cell with the mouse or arrow keys.',
    'P · Place a digit. N · Toggle pencil marks. X · Cross out or restore a candidate. You can also right-click a small digit or number key.',
    'A · Auto notes show legal digits in every cell. Your pencil marks stay highlighted. Only exclusions affect the odds.',
    'O · Local odds show the share of valid arrangements of this row, column and box that use each digit, respecting current entries and exclusions. Other cells can still change the answer.',
    'H · Hint explains one move. Delete clears a cell. Ctrl+Z and Ctrl+Y undo and redo.'
  ].join('\n\n'), [['Got it', null, 'primary']]);
  dialog.onclose = () => {
    if (dialog.open) return;
    preview = null;
    render();
  };

  document.addEventListener('keydown', e => {
    if (dialog.open || !state || e.altKey || e.isComposing) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
      if (k !== 'z' && k !== 'y') return;
      history(k === 'y' || e.shiftKey);
    } else if (/^[1-9]$/.test(k)) enter(Number(k));
    else if (['delete', 'backspace', '0'].includes(k)) enter(0);
    else if (['p', 'n', 'x', 'escape'].includes(k)) setMode(k === 'x' ? 'exclude' : k === 'n' ? 'note' : 'place');
    else if (['a', 'o', 'h'].includes(k)) $({a:'#auto', o:'#odds', h:'#hint'}[k]).click();
    else if (k.startsWith('arrow')) {
      const i = state.selected;
      const delta = {arrowleft: i % 9 ? -1 : 8, arrowright: i % 9 === 8 ? -8 : 1, arrowup: -9, arrowdown: 9};
      select((i + 81 + delta[k]) % 81, true);
    } else return;
    e.preventDefault();
  });

  let saved;
  try {
    if (sdk) await sdk.ready;
    saved = sdk ? await sdk.storage.get(key, null, 'panel') : JSON.parse(localStorage.getItem(key));
  } catch {
    warn('Could not read your last game.');
  }
  $('main').hidden = false;
  const restored = validSave(saved);
  if (restored) {
    state = saved;
    answer = restored.board;
    render();
  } else start(0);

  document.addEventListener('visibilitychange', syncClock);
  window.addEventListener('blur', syncClock);
  window.addEventListener('focus', syncClock);
  setInterval(() => { if (since !== null) $('time').textContent = time(); }, 1000);
})().catch(err => {
  console.error(err);
  document.querySelector('#warning').hidden = false;
  document.querySelector('#warning').textContent = 'Sudoku could not load. Refresh this panel to retry.';
});

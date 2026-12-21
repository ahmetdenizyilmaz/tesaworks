(async () => {
  const {cells, digits, bit, members, ref, levels, levelsTr, peers, candidates, hint, solve, puzzle} = Sudoku;
  const $ = selector => document.querySelector(selector);
  const dialog = $('dialog');
  const sdk = window.TesaWorks;
  const key = 'sudoku-v1';
  const blank = () => Array(81).fill(0);
  const t = (en, tr) => state?.tr ? tr : en;
  const levelName = i => t(levels, levelsTr)[i];
  const won = () => state.board.every((d, i) => d === answer[i]);
  const clock = ms => [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
  const elapsed = () => state.elapsed + (since === null ? 0 : performance.now() - since);
  const dayKey = () => {
    const now = new Date();
    return now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
  };
  // 'idle' accepts either input order, 'lock' waits for a digit, and the
  // empty string routes input to the selected cell or the pinned digit.
  let state, answer, rating, mode = 'place', locked = 0, picking = '';
  let checked = false, preview = null, since = null, writes = Promise.resolve();

  function warn(text) {
    $('#warning').textContent = text;
    $('#warning').hidden = false;
  }

  function save() {
    const snapshot = {...state, elapsed: elapsed()};
    if (!sdk) {
      try { localStorage.setItem(key, JSON.stringify(snapshot)); }
      catch { warn(t('Storage unavailable. This game will last until you close it.', 'Bu oyun yalnızca pencere kapatılana kadar saklanabilir.')); }
      return;
    }
    const data = structuredClone(snapshot);
    writes = writes.then(() => sdk.storage.set(key, data, 'panel'))
      .catch(() => warn(t('Could not save this game. Check the app storage limit.', 'Oyun kaydedilemedi. Depolama alanını kontrol et.')));
  }

  function syncClock() {
    const running = !document.hidden && document.hasFocus() && !dialog.open && !won();
    if (running && since === null) since = performance.now();
    if (!running && since !== null) {
      state.elapsed = elapsed();
      since = null;
      save();
    }
    $('time').textContent = clock(elapsed());
  }

  function button(parent, label, fn, style = '') {
    const b = document.createElement('button');
    b.className = style;
    b.textContent = label;
    b.onclick = fn;
    parent.append(b);
    return b;
  }

  function modal(title, details, actions, kind = '') {
    dialog.className = kind;
    $('#heading').textContent = title;
    $('#details').textContent = details;
    $('#content').replaceChildren();
    $('#choices').replaceChildren();
    for (const [label, fn, style, sub] of actions) {
      const b = button($('#choices'), label, () => {
        dialog.close();
        fn?.();
      }, style);
      if (sub) {
        const line = document.createElement('span');
        line.textContent = sub;
        b.append(line);
      }
    }
    dialog.showModal();
    dialog.scrollTop = 0;
    syncClock();
  }

  function validSave(s) {
    const ints = (a, n) => Array.isArray(a) && a.length === 81 && a.every(x => Number.isInteger(x) && x >= 0 && x <= n);
    const history = stack => Array.isArray(stack) && stack.length <= 200 && stack.every(move =>
      Array.isArray(move) && move.length && move.length <= 81 && move.every(c =>
        Array.isArray(c) && cells.includes(c[0]) && (c.length === 7 || c.length === 9) &&
        (!s.given[c[0]] || c.length === 9 && c[1] === s.given[c[0]] && c[4] === c[1]) &&
        c.slice(1).every((v, i) => Number.isInteger(v) && v >= 0 && v <= (i >= 6 || i % 3 === 0 ? 9 : 511))));
    return s && ints(s.given, 9) && ints(s.board, 9) && ints(s.notes, 511) && ints(s.removed, 511) &&
      (!s.colors || ints(s.colors, 9)) && s.given.every((d, i) => !d || d === s.board[i]) &&
      Number.isFinite(s.elapsed) && s.elapsed >= 0 && cells.includes(s.selected) &&
      Number.isInteger(s.level) && levels[s.level] && history(s.undo) && history(s.redo) && solve(s.given);
  }

  function resetInput() {
    locked = 0;
    picking = '';
    checked = false;
    mode = 'place';
    preview = null;
  }

  function start(level, given, daily = 0) {
    if (!given) {
      // The daily seed depends only on the local calendar date, never a profile.
      let seed = daily;
      const rng = daily ? () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296 : Math.random;
      given = puzzle(SudokuPuzzles[level], rng);
    }
    const masks = candidates(given);
    const selected = cells.find(i => members[masks[i]].length >= 3) ?? given.indexOf(0);
    state = {
      given, board: [...given], selected, level, daily, notes: blank(), removed: blank(), colors: blank(),
      elapsed: 0, undo: [], redo: [], errors: 0, completed: false,
      auto: state?.auto ?? false, light: state?.light ?? !matchMedia('(prefers-color-scheme: dark)').matches,
      tr: state?.tr ?? navigator.language.startsWith('tr'), timer: state?.timer ?? true,
      live: state?.live ?? false, limit: state?.limit ?? false, accent: state?.accent ?? 'blue',
      stats: state?.stats ?? [], lastDaily: state?.lastDaily ?? 0
    };
    ({board: answer, rating} = solve(given));
    since = null;
    resetInput();
    picking = 'idle';
    render();
    save();
  }

  function newGame() {
    const progress = (state.undo.length || state.redo.length) && !won();
    const desc = t(['Single candidates', 'Hidden singles', 'Locks, pairs & triples', 'Wings & skyscrapers', 'Longer XY-chains'],
      ['Tek adaylar', 'Gizli tekler', 'Kilitler, çiftler ve üçlüler', 'Kanatlar ve gökdelenler', 'Uzun XY zincirleri']);
    const day = dayKey();
    modal(t('New game', 'Yeni oyun'), progress ? t('Starting a puzzle replaces your current progress.', 'Yeni bir oyun mevcut ilerlemenin yerini alır.')
      : t('Choose a level by the hardest step required.', 'Gereken en zor adıma göre bir seviye seç.'), [
      ...levels.map((_, l) => [levelName(l), () => start(l), 'level' + (l === state.level && !state.daily ? ' active' : ''), desc[l]]),
      [t('Daily puzzle', 'Günlük oyun'), () => start(2, undefined, day), 'level daily', (state.lastDaily === day ? '✓ ' : '') + levelName(2) + ' · ' + new Date().toLocaleDateString(t('en-GB', 'tr-TR'), {month:'short', day:'numeric'})],
      [t('Cancel', 'İptal')], [t('Restart this board', 'Baştan başla'), () => start(state.level, state.given, state.daily)]
    ], 'new-game');
  }

  function stats() {
    modal(t('Statistics', 'İstatistikler'), t('Completed puzzles in this panel', 'Bu panelde tamamlanan oyunlar'), [
      [t('Back', 'Geri'), menu], [t('Done', 'Kapat'), null, 'primary']
    ], 'statistics');
    const table = document.createElement('table');
    const row = values => {
      const line = table.insertRow();
      for (const value of values) line.insertCell().textContent = value;
    };
    row(t(['Level','Solved','Best','Average'], ['Seviye','Çözülen','En iyi','Ortalama']));
    levels.forEach((_, l) => {
      const s = state.stats[l];
      row([levelName(l), s?.count || 0, s ? clock(s.best) : '–', s ? clock(s.total / s.count) : '–']);
    });
    $('#content').append(table);
  }

  function menu() {
    modal('Sudoku', '', [
      [t('New game', 'Yeni oyun'), newGame, 'primary'], [t('Statistics', 'İstatistikler'), stats],
      [t('How to play', 'Nasıl oynanır?'), help], [t('Resume', 'Devam et')]
    ], 'settings');
    function toggle(id, label, option) {
      const b = button($('#content'), label, () => {
        state[option] = !state[option];
        if (option === 'limit') state.errors = 0;
        b.setAttribute('aria-pressed', state[option]);
        render();
        save();
      }, 'toggle');
      b.id = id;
      b.setAttribute('aria-pressed', state[option]);
    }
    toggle('live', t('Show mistakes', 'Yanlışları göster'), 'live');
    toggle('limit', t('Three-mistake limit', 'Üç hata sınırı'), 'limit');
    toggle('timer', t('Show timer', 'Süreyi göster'), 'timer');
    toggle('auto', t('Auto notes', 'Otomatik notlar'), 'auto');
    toggle('night', t('Light theme', 'Açık tema'), 'light');
    const colors = document.createElement('div');
    colors.className = 'accents';
    colors.textContent = t('Highlight', 'Vurgu rengi');
    $('#content').append(colors);
    for (const [accent, label] of [['blue','Mavi'],['jade','Yeşil'],['plum','Mor'],['amber','Kehribar']]) {
      const b = button(colors, '', () => {
        state.accent = accent;
        for (const c of colors.children) c.setAttribute('aria-pressed', c === b);
        render();
        save();
      });
      b.dataset.accent = accent;
      b.setAttribute('aria-pressed', state.accent === accent);
      b.setAttribute('aria-label', t(accent, label));
    }
    const lang = button($('#content'), t('Language   ·   Türkçe', 'Dil   ·   English'), () => {
      state.tr = !state.tr;
      render();
      save();
      menu();
      $('#language').focus();
    });
    lang.id = 'language';
  }

  function help() {
    modal(t('How to play', 'Nasıl oynanır?'), t([
      'Use 1–9 once in each row, column and box. Select a cell or use the arrow keys.',
      'Pin a digit with Lock or Shift + 1–9, then tap several cells. Press Esc to release it. Select the same cell twice to choose a digit first.',
      'N toggles notes. F fills or clears pencil marks. A toggles automatic candidates. X or right-click excludes a candidate. C colors cells. P returns to normal entry.',
      'H explains a logical step. Press it again to apply. Delete erases. U or Ctrl+Z undoes. Ctrl+Y redoes.',
      'Small counts show how many of each number are left. The rating measures the hardest logical step.'
    ], [
      'Her satır, sütun ve kutuda 1–9 rakamlarını birer kez kullan. Bir hücre seç veya ok tuşlarıyla ilerle.',
      'Sabitle düğmesi veya Shift + 1–9 ile bir rakamı sabitle, sonra hücrelere dokun. Esc ile bırak. Önce rakam seçmek için hücreye iki kez dokun.',
      'N not modunu açar. F notları doldurur veya temizler. A otomatik adayları açar. X veya sağ tık ile aday ele. C hücreleri boyar. P normal girişe döner.',
      'H bir adımı açıklar. Tekrar basarsan uygular. Delete siler. U veya Ctrl+Z geri alır. Ctrl+Y yineler.',
      'Küçük sayılar her rakamdan kaç tane kaldığını gösterir. Puan, en zor mantık adımını ölçer.'
    ]).join('\n\n'), [[t('Back', 'Geri'), menu], [t('Done', 'Kapat'), null, 'primary']]);
  }

  function mistakes() {
    return cells.filter(i => state.board[i] ? state.board[i] !== answer[i] : state.removed[i] & bit(answer[i]));
  }

  // Old saves contain seven fields. Only color edits need the optional last two.
  function change(i, value, notes = 0, removed = 0) {
    return [i, state.board[i], state.notes[i], state.removed[i], value, notes, removed];
  }

  function paint(i, color) {
    return [...change(i, state.board[i], state.notes[i], state.removed[i]), state.colors[i], color];
  }

  function apply(move, forward = true, fresh = true, selection = move[0]?.[0]) {
    if (!move.length) return;
    if (fresh) {
      state.redo = [];
      state.undo.push(move);
      if (state.undo.length > 200) state.undo.shift();
    }
    for (const [i, before, notes, removed, after, nextNotes, nextRemoved, oldColor, newColor] of move) {
      state.board[i] = forward ? after : before;
      state.notes[i] = forward ? nextNotes : notes;
      state.removed[i] = forward ? nextRemoved : removed;
      if (newColor !== undefined) state.colors[i] = forward ? newColor : oldColor;
    }
    state.selected = selection;
    checked = false;
    const complete = won();
    if (complete && !state.completed) {
      const ms = elapsed();
      if (!state.daily || state.daily !== state.lastDaily) {
        const s = state.stats[state.level] ??= {count: 0, best: ms, total: 0};
        s.count++;
        s.total += ms;
        s.best = Math.min(ms, s.best);
      }
      if (state.daily) state.lastDaily = state.daily;
      state.completed = true;
      resetInput();
    }
    if (locked && mode === 'place' && state.board.filter(n => n === locked).length >= 9) {
      locked = 0;
      picking = 'idle';
    }
    render();
    save();
    if (complete) modal(t('Puzzle complete', 'Oyun tamamlandı'), levelName(state.level) + (state.timer ? '  ·  ' + clock(elapsed()) : ''), [
      [t('View board', 'Tahtayı gör')], [t('New game', 'Yeni oyun'), newGame, 'primary']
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

  function place(i, d) {
    const changes = [change(i, d)];

    // Prune manual marks as part of the same undoable placement.
    for (const j of peers[i]) if (!state.board[j] && state.notes[j] & bit(d)) {
      changes.push(change(j, 0, state.notes[j] & ~bit(d), state.removed[j]));
    }
    if (state.limit && d !== answer[i]) state.errors++;
    apply(changes);
    if (state.limit && state.errors >= 3) {
      state.limit = false;
      state.errors = 0;
      save();
      modal(t('Three mistakes', 'Üç hata'), t('Retry this board or continue without a limit.', 'Baştan başla veya sınırsız devam et.'), [
        [t('Restart', 'Baştan başla'), () => { state.limit = true; start(state.level, state.given, state.daily); }],
        [t('Keep playing', 'Devam et'), null, 'primary']
      ], 'limit');
    }
  }

  function enter(d, action = mode, i = state.selected) {
    if (won()) return;
    if (picking && !locked) return status(t('Select a cell first.', 'Önce bir hücre seç.'));
    if (action === 'color') return apply([paint(i, state.colors[i] === d ? 0 : d)]);
    if (state.given[i]) return status(t('Choose an editable cell.', 'Boş bir hücre seç.'));
    if (!d) {
      if (state.board[i] || state.notes[i] || state.removed[i]) apply([change(i, 0)]);
      else if (state.colors[i]) apply([paint(i, 0)]);
      return;
    }
    if (action === 'place') {
      if (state.board[i] === d) apply([change(i, 0)]);
      else place(i, d);
      return;
    }
    if (state.board[i]) return status(t('Erase the entry before editing marks.', 'Not yazmadan önce rakamı sil.'));
    const mask = bit(d);
    if (!(candidates(state.board)[i] & mask)) return status(t('Digit already used in this row, column or box.', 'Rakam bu satır, sütun veya kutuda var.'));
    const n = state.notes[i], x = state.removed[i];
    if (action === 'exclude') apply([change(i, 0, n, x ^ mask)]);
    else apply([change(i, 0, x & mask ? n | mask : n ^ mask, x & ~mask)]);
  }

  function fill() {
    if (won()) return;
    const masks = candidates(state.board, state.removed);
    const clear = cells.every(i => (state.notes[i] & masks[i]) === masks[i]);
    const edits = cells.filter(i => !state.board[i] && state.notes[i] !== (clear ? 0 : masks[i]))
      .map(i => change(i, 0, clear ? 0 : masks[i], state.removed[i]));
    state.auto = false;
    resetInput();
    if (!clear) mode = 'note';
    if (edits.length) apply(edits, true, true, state.selected);
    else { render(); save(); }
  }

  function showHint() {
    if (won()) return;
    resetInput();
    const [bad] = mistakes();
    const back = [t('Back', 'Geri')];
    if (bad !== undefined) {
      const filled = state.board[bad];
      preview = {targets: [bad]};
      render();
      modal(t('Review ', 'Kontrol et · ') + ref(bad), filled ? t('This entry prevents a valid solution.', 'Bu rakam çözümü engelliyor.')
        : t('A necessary candidate was excluded here.', 'Gerekli bir aday elenmiş.'), [
        back, [filled ? t('Erase', 'Sil') : t('Restore', 'Geri yükle'), () => apply([change(bad, 0, state.notes[bad], state.removed[bad] & ~bit(answer[bad]))]), 'primary']
      ], 'hint');
      return;
    }
    const masks = candidates(state.board, state.removed);
    const step = hint(masks, state.tr);
    if (!step) return status(t('No pattern found. Undo a move and try again.', 'Örüntü bulunamadı. Bir adımı geri alıp tekrar dene.'));
    preview = step;
    render();
    modal(step.title, step.text, [back, [t('Apply step', 'Adımı uygula'), () => {
      if (step.value) return place(step.targets[0], step.value);
      apply(step.targets.map(i => change(i, 0, state.notes[i] & ~step.remove, state.removed[i] | (masks[i] & step.remove))));
    }, 'primary']], 'hint');
  }

  function select(i, focus = false) {
    state.selected = i;
    picking = '';
    checked = false;
    render();
    if (focus) tiles[i].focus({preventScroll: true});
  }

  function toggleLock() {
    picking = picking !== 'lock' && !locked ? 'lock' : '';
    locked = 0;
    render();
  }

  function digit(d, pin = false) {
    if (won()) return;
    if (pin || picking || locked) {
      if (mode === 'place' && state.board.filter(n => n === d).length >= 9) return;
      locked = locked === d ? 0 : d;
      picking = '';
      render();
    } else enter(d);
  }

  const tiles = cells.map(i => {
    const b = button($('#board'), '', e => {
      const d = Number(e.target.dataset.digit);
      if (locked) {
        if (mode === 'place' && state.board[i] && state.board[i] !== locked) return;
        enter(locked, mode, i);
      }
      else if (d && mode === 'exclude' && i === state.selected) enter(d);
      else if (!picking && i === state.selected) toggleLock();
      else select(i);
    });
    b.oncontextmenu = e => {
      e.preventDefault();
      const d = Number(e.target.dataset.digit);
      if (d) {
        locked = 0;
        picking = '';
        enter(d, 'exclude', i);
      }
      else select(i);
    };
    return b;
  });

  const keys = digits.map(d => {
    const b = button($('#keys'), '', e => digit(d, e.shiftKey));
    b.dataset.digit = d;
    b.innerHTML = '<strong>' + d + '</strong>';
    b.oncontextmenu = e => {
      e.preventDefault();
      if (mode !== 'color') enter(d, 'exclude');
    };
    return b;
  });

  function drawCell(i, raw, bad) {
    const b = tiles[i];
    const {board, selected, notes, removed, given, auto} = state;
    const d = board[i], match = mode === 'color' || picking ? 0 : locked || board[selected];
    const conflict = d && peers[i].some(j => board[j] === d);
    const active = !picking && !locked && !preview;
    b.tabIndex = selected === i ? 0 : -1;
    b.dataset.paint = state.colors[i];
    b.className = [
      'cell', active && (selected === i ? 'selected' : peers[selected].includes(i) && 'peer'),
      d && d === match && 'match', d && !given[i] && 'written', (conflict || bad.includes(i)) && 'bad',
      preview?.targets.includes(i) && 'target', preview?.sources?.includes(i) && 'source'
    ].filter(Boolean).join(' ');
    b.setAttribute('aria-pressed', String(active && i === selected));
    let label = ref(i) + (d ? (given[i] ? t(' clue ', ' sabit ') : t(' entry ', ' girilen ')) + d : t(' empty', ' boş'));
    if (state.colors[i]) label += t(', color ', ', renk ') + state.colors[i];
    const shown = raw[i] & ((auto || mode === 'exclude' || preview?.remove) ? 511 : notes[i] | removed[i]);
    if (!shown) b.textContent = d || '';
    else {
      b.classList.add('marked');
      label += t(', candidates ', ', adaylar ') + members[shown & ~removed[i]].join(' ');
      if (shown & removed[i]) label += t(', excluded ', ', elenenler ') + members[shown & removed[i]].join(' ');
      b.innerHTML = digits.map(n => {
        const mask = bit(n);
        if (!(shown & mask)) return '<small></small>';
        const cross = preview?.targets.includes(i) && preview.remove & mask;
        const css = removed[i] & mask || cross ? 'out' : match === n ? 'highlight' : notes[i] & mask ? 'noted' : '';
        return '<small data-digit="' + n + '" class="' + css + '">' + n + '</small>';
      }).join('');
    }
    b.setAttribute('aria-label', label);
  }

  function label(id, text, shortcut = '') {
    const b = $('#' + id);
    b.setAttribute('aria-label', text);
    b.title = text + (shortcut ? ' (' + shortcut + ')' : '');
    if (!b.closest('section')) return;
    const span = b.querySelector('span') || b.appendChild(document.createElement('span'));
    span.textContent = text;
  }

  function labels() {
    document.documentElement.lang = t('en', 'tr');
    label('new', t('New game', 'Yeni oyun'));
    label('pause', t('Pause', 'Duraklat'));
    label('menu', t('Menu', 'Menü'), 'Esc');
    label('theme', t('Switch theme', 'Temayı değiştir'));
    label('undo', t('Undo', 'Geri al'), 'U');
    label('redo', t('Redo', 'Yinele'), 'Ctrl+Y');
    label('erase', t('Erase', 'Sil'), 'Del');
    label('note', t('Notes', 'Not'), 'N');
    label('color', t('Color', 'Renk'), 'C');
    label('hint', t('Hint', 'İpucu'), 'H');
    label('exclude', t('Exclude', 'Ele'), 'X');
    label('check', t('Check', 'Kontrol'));
    label('lock', t('Lock', 'Sabitle'), 'L');
  }

  function render() {
    const {board, selected: i, notes, removed} = state;
    const raw = candidates(board);
    const bad = checked ? mistakes() : state.live ? cells.filter(j => board[j] && board[j] !== answer[j]) : [];
    const finished = won(), colors = mode === 'color';
    document.documentElement.classList.toggle('light', state.light);
    document.documentElement.dataset.accent = state.accent;
    if (document.documentElement.lang !== t('en', 'tr') || !$('#undo span')) labels();
    $('#theme use').setAttribute('href', state.light ? '#moon' : '#sun');
    $('#level').textContent = levelName(state.level);
    $('#rating').textContent = rating.toFixed(1).replace('.', t('.', ','));
    $('time').hidden = !state.timer;
    $('#undo').disabled = !state.undo.length;
    $('#redo').disabled = !state.redo.length;
    $('#erase').disabled = finished || !!picking || (colors ? !state.colors[i] : state.given[i] || !(board[i] || notes[i] || removed[i] || state.colors[i]));
    for (const b of document.querySelectorAll('#check,#hint,#pause,#lock,#fill,[data-mode]')) b.disabled = finished;
    label('fill', cells.every(j => !(raw[j] & ~removed[j] & ~notes[j])) ? t('Clear', 'Temizle') : t('Fill', 'Doldur'), 'F');
    $('#lock').setAttribute('aria-pressed', !!locked || picking === 'lock');
    for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', mode === b.dataset.mode);
    for (const j of cells) drawCell(j, raw, bad);
    $('#keys').setAttribute('aria-label', colors ? t('Colors', 'Renkler') : t('Digits', 'Rakamlar'));
    for (const d of digits) {
      const key = keys[d - 1], mask = bit(d);
      const left = Math.max(0, 9 - board.filter(n => n === d).length);
      const out = !colors && !picking && !locked && !!(removed[i] & mask && raw[i] & mask);
      const current = locked || (!picking && (colors ? state.colors[i] : board[i]));
      key.className = [
        !colors && !left && 'dim', out ? 'out' : !colors && !picking && !locked && !board[i] && notes[i] & mask && 'noted',
        current === d && 'current'
      ].filter(Boolean).join(' ');
      key.dataset.paint = colors ? d : 0;
      key.dataset.left = colors ? '' : left;
      key.title = colors ? t('Color ', 'Renk ') + d : d + (out ? t(' excluded', ' elendi') : t(' · ' + left + ' left', ' · kalan ' + left));
      key.setAttribute('aria-label', key.title);
      key.setAttribute('aria-pressed', d === locked);
    }
    if (checked) status(bad.length ? t('Review the marked entries or exclusions.', 'İşaretli rakamları veya elemeleri kontrol et.')
      : t('All entries and exclusions look good.', 'Girişler ve elemeler doğru.'), !!bad.length);
    else if (finished) status(t('Puzzle complete', 'Oyun tamamlandı') + (state.timer ? ' · ' + clock(elapsed()) : ''));
    else if (picking && !locked) status(colors ? t('Choose a color to lock.', 'Bir renk sabitle.') : t('Select a cell or pick a digit to lock.', 'Hücre seç veya bir rakamı sabitle.'));
    else if (locked) status(locked + ' · ' + t('Tap cells to apply. Esc to release.', 'Hücrelere dokun. Esc ile bırak.'));
    else if (mode === 'exclude') status(t('Tap a candidate to cross it out or restore it.', 'Adaya dokunarak ele veya geri al.'));
    else if (mode === 'note') status(t('Choose a digit to toggle a note.', 'Not eklemek veya silmek için rakam seç.'));
    else if (colors) status(t('Choose a color. Tap it again to clear.', 'Renk seç. Silmek için tekrar dokun.'));
    else {
      const parts = [];
      if (state.daily) parts.push(t('Daily puzzle', 'Günlük oyun'));
      if (state.limit) parts.push(t('Mistakes ', 'Hata ') + state.errors + '/3');
      if (state.auto) parts.push(t('Auto notes', 'Otomatik notlar'));
      parts.push(t('Remaining ', 'Kalan ') + board.filter(n => !n).length);
      status(parts.join('  ·  '));
    }
    syncClock();
  }

  function setMode(next) {
    const idle = picking === 'idle';
    resetInput();
    if (idle) picking = 'idle';
    mode = next;
    render();
  }
  for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => setMode(mode === b.dataset.mode ? 'place' : b.dataset.mode);
  $('#theme').onclick = () => {
    state.light = !state.light;
    render();
    save();
  };
  $('#undo').onclick = () => history(false);
  $('#redo').onclick = () => history(true);
  $('#erase').onclick = () => enter(0);
  $('#lock').onclick = toggleLock;
  $('#fill').onclick = fill;
  $('#hint').onclick = showHint;
  $('#check').onclick = () => {
    resetInput();
    checked = true;
    state.selected = mistakes()[0] ?? state.selected;
    render();
  };
  $('#new').onclick = newGame;
  $('#menu').onclick = menu;
  $('#pause').onclick = () => modal(t('Paused', 'Duraklatıldı'), levelName(state.level) + (state.timer ? '  ·  ' + clock(elapsed()) : ''),
    [[t('Resume', 'Devam et'), null, 'primary']], 'pause');
  dialog.oncancel = e => {
    if (dialog.classList.contains('limit')) e.preventDefault();
  };
  dialog.onclose = () => {
    if (dialog.open) return;
    preview = null;
    render();
  };

  document.addEventListener('keydown', e => {
    if (!state || e.altKey || e.isComposing) return;
    const k = e.key.toLowerCase();
    if (dialog.open) {
      if (preview && k === 'h' && !e.repeat && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        $('#choices .primary').click();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (k !== 'z' && k !== 'y') return;
      history(k === 'y' || e.shiftKey);
    } else if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) digit(Number(e.code.at(-1)), true);
    else if (/^[1-9]$/.test(k)) digit(Number(k));
    else if (['delete', 'backspace', '0'].includes(k)) enter(0);
    else if (k === 'escape') {
      if (mode !== 'place' || locked || picking === 'lock' || checked) setMode('place');
      else menu();
    } else if (k === 'p') setMode('place');
    else if (k === 'a') {
      state.auto = !state.auto;
      render();
      save();
    } else if (['n','x','c','f','l','h','u'].includes(k)) {
      $({n:'#note', x:'#exclude', c:'#color', f:'#fill', l:'#lock', h:'#hint', u:'#undo'}[k]).click();
    } else if (k.startsWith('arrow')) {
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
    state = {colors: blank(), stats: [], tr: navigator.language.startsWith('tr'), timer: true, accent: 'blue', errors: 0, ...saved};
    delete state.odds;
    ({board: answer, rating} = restored);
    render();
  } else start(0);

  document.addEventListener('visibilitychange', syncClock);
  window.addEventListener('blur', syncClock);
  window.addEventListener('focus', syncClock);
  setInterval(() => { if (since !== null) $('time').textContent = clock(elapsed()); }, 1000);
})().catch(err => {
  console.error(err);
  document.querySelector('#warning').hidden = false;
  document.querySelector('#warning').textContent = 'Sudoku could not load. Refresh this panel to retry.';
});

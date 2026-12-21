(async () => {
  const $ = selector => document.querySelector(selector);
  const sdk = window.TesaWorks;
  const settings = $('#settings'), info = $('#info');
  const key = 'contextle-v1';
  const keyboards = {
    en: ['QWERTYUIOP','ASDFGHJKL','ZXCVBNM'],
    tr: ['QWERTYUIOPĞÜ','ASDFGHJKLŞİ','ZXCVBNMÖÇ']
  };
  const banks = Object.fromEntries(Object.entries(ContextleWords).map(([lang, rows]) =>
    [lang, new Set(rows.join(' ').split(/\s+/))]));
  const today = new Date();
  const dateString = d => [d.getFullYear(), ...[d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2,'0'))].join('-');
  const languageName = lang => lang === 'tr' ? 'Türkçe' : 'English';
  const upper = (word, lang) => word.toLocaleUpperCase(lang);
  let game, draft = '', granted = false, writes = Promise.resolve(), serial = 0;
  let record = {won: 0, played: 0};
  const answer = () => upper(game.word, game.language);
  const won = () => game.guesses.at(-1) === answer();
  const over = () => game.guesses.length === 6 || won();
  const useChats = () => $('#setup').elements.source.value === 'chats';

  function warn() {
    $('#warning').textContent = 'Storage unavailable. Progress may be lost on close.';
    $('#warning').hidden = false;
  }

  function save() {
    // Save one round per panel. Never persist the vocabulary response.
    const data = structuredClone({game, record});
    if (sdk) writes = writes.then(() => sdk.storage.set(key, data, 'panel')).catch(warn);
    else {
      try { localStorage.setItem(key, JSON.stringify(data)); } catch { warn(); }
    }
  }

  function valid(g) {
    if (!g || !['en','tr'].includes(g.language) || !banks[g.language].has(g.word)) return false;
    const alphabet = keyboards[g.language].join('');
    return ['bank','chats'].includes(g.source) &&
      (g.source === 'bank' || (granted && Number.isSafeInteger(g.frequency) && g.frequency > 0)) &&
      Array.isArray(g.guesses) && g.guesses.length <= 6 &&
      g.guesses.every(s => typeof s === 'string' && s.length === g.word.length && [...s].every(c => alphabet.includes(c)));
  }

  // Reserve exact positions first, then spend each unused letter at most once.
  function score(guess, word) {
    const rest = new Map();
    const marks = [...guess].map((c, i) => {
      if (c === word[i]) return 'exact';
      rest.set(word[i], (rest.get(word[i]) || 0) + 1);
      return 'miss';
    });
    return marks.map((mark, i) => {
      const c = guess[i];
      if (mark === 'exact' || !rest.get(c)) return mark;
      rest.set(c, rest.get(c) - 1);
      return 'near';
    });
  }

  function feedback(text, error = false) {
    $('#status').textContent = text;
    $('#status').classList.toggle('error', error);
  }

  function drawDraft() {
    const row = $('#board .active');
    if (!row) return;
    [...row.children].forEach((tile, i) => {
      tile.textContent = draft[i] || '';
      tile.classList.toggle('cursor', i === draft.length);
    });
    feedback(draft.length === game.word.length ? 'Press Enter to submit' :
      'Try ' + (game.guesses.length + 1) + ' of 6 · Enter ' + game.word.length + ' letters');
  }

  function render(animate = false) {
    const {word, language, source, guesses} = game;
    const personal = source === 'chats';
    $('#source use').setAttribute('href', personal ? '#chat' : '#book');
    $('#source span').textContent = [personal ? 'My chats' : 'Word bank', languageName(language), word.length + ' letters'].join(' · ');
    $('#personalize').textContent = personal ? 'Change source' : 'Play from chats';
    $('#record').textContent = record.won + ' won · ' + record.played + ' played';
    $('#board').style.setProperty('--n', word.length);
    $('#board').replaceChildren();
    const ranks = ['miss','near','exact'], known = new Map();
    for (let i = 0; i < 6; i++) {
      const row = document.createElement('div');
      const guess = guesses[i];
      const marks = guess ? score(guess, answer()) : [];
      row.className = 'attempt';
      if (animate && i === guesses.length - 1) row.classList.add('confirmed');
      if (i === guesses.length && !over()) row.classList.add('active');
      for (let j = 0; j < word.length; j++) {
        const tile = document.createElement('span');
        if (guess) {
          const letter = guess[j], mark = marks[j];
          tile.className = mark;
          tile.textContent = letter;
          tile.setAttribute('aria-label', letter + ' ' + ({near:'elsewhere', exact:'exact', miss:'absent'})[mark]);
          if (ranks.indexOf(mark) > ranks.indexOf(known.get(letter))) known.set(letter, mark);
        }
        row.append(tile);
      }
      $('#board').append(row);
    }
    $('#keyboard').replaceChildren();
    keyboards[language].forEach((line, i) => {
      const row = document.createElement('div');
      row.className = 'keys';
      const labels = [...line];
      if (i === 2) { labels.unshift('Enter'); labels.push('Backspace'); }
      for (const letter of labels) {
        const b = document.createElement('button');
        b.dataset.key = letter;
        b.setAttribute('aria-label', letter);
        b.disabled = over();
        b.onclick = () => input(letter);
        if (letter.length > 1) {
          b.className = 'action';
          b.innerHTML = '<svg><use href="#' + (letter === 'Enter' ? 'enter' : 'back') + '"/></svg>';
        } else {
          b.textContent = letter;
          b.className = known.get(letter) || '';
        }
        row.append(b);
      }
      $('#keyboard').append(row);
    });
    $('#result').hidden = !over();
    if (over()) feedback(won() ? 'Solved in ' + guesses.length + ' of 6' : 'Round complete');
    else drawDraft();
  }

  function input(letter) {
    if (over() || settings.open || info.open) return;
    if (letter === 'Enter') {
      if (draft.length !== game.word.length) return feedback('Enter all ' + game.word.length + ' letters first.', true);
      if (game.guesses.includes(draft)) return feedback('Already tried. Choose another guess.', true);
      game.guesses.push(draft);
      draft = '';
      if (over()) {
        record.played++;
        if (won()) record.won++;
      }
      save();
      render(true);
      if (over()) showInfo(true);
    } else {
      if (letter === 'Backspace') draft = draft.slice(0, -1);
      else if (letter.length === 1 && draft.length < game.word.length && keyboards[game.language].join('').includes(letter)) draft += letter;
      drawDraft();
    }
  }

  function showInfo(result) {
    $('#eyebrow').textContent = result ? (won() ? 'Solved in ' + game.guesses.length + ' of 6' : 'The word was') : 'Contextle';
    $('#title').classList.toggle('answer', result);
    $('#title').textContent = result ? answer() : 'How to play';
    const history = game.frequency === 1 ? 'once' : game.frequency + ' times';
    $('#details').textContent = result ? (game.source === 'chats' ?
      'You used this word ' + history + ' in the selected chat history.\n\n' + periodText(game.period) :
      'From the ' + languageName(game.language) + ' word bank.') :
      'Guess the word in six tries. Type on your keyboard or tap the letters. Any full row of letters counts as a guess.\n\nMint · Right letter, right position.\nGold · Right letter, different position.\nGray · No copies of this letter left to match.\n\nTry My chats to play with words you use. Only dictionary matches and their counts reach the game.';
    $('#next').textContent = result ? 'Play again' : 'Got it';
    $('#next').onclick = () => {
      info.close();
      if (result) openSetup(game.source);
    };
    info.showModal();
  }

  function periodText(period) {
    if (period?.startDate) return period.startDate + ' – ' + period.endDate;
    return [...$('#period').options].find(o => o.value === String(period?.days))?.textContent || '';
  }

  function start(source, language, entries, period) {
    const fresh = entries.filter(item => item.word !== game?.word);
    const pool = fresh.length ? fresh : entries;
    const item = pool[Math.floor(Math.random() * pool.length)];
    game = {source, language, word: item.word, guesses: []};
    if (source === 'chats') {
      game.period = period;
      game.frequency = item.frequency;
    }
    draft = '';
    save();
    render();
  }

  function bank(language, length) {
    const pool = [...banks[language]].filter(word => word.length === length);
    start('bank', language, pool.map(word => ({word})));
  }

  function updateSetup() {
    serial++;
    $('#start-round').disabled = false;
    $('#start-round').textContent = 'Start round';
    $('#notice').textContent = game.guesses.length && !over() ? 'Starting a round replaces your current game.' : '';
    $('#history').hidden = !useChats();
    const custom = useChats() && $('#period').value === 'custom';
    $('#dates').hidden = !custom;
    $('#start').disabled = $('#end').disabled = !custom;
    $('#explain').textContent = useChats() ?
      'Use dictionary words from your own Codex, Claude Code and Antigravity prompts on this PC.' :
      'Play offline with the built-in word list. No chat access needed.';
    if (!useChats()) return;
    $('#access').hidden = !sdk?.vocabulary;
    if (!sdk?.vocabulary) {
      $('#notice').textContent = 'Open Contextle in the updated TesaWorks app to use chats. Word bank works here.';
      $('#start-round').disabled = true;
    } else if (!granted) {
      $('#notice').textContent = 'Allow chat vocabulary in App permissions, then save. Only matching words and counts are shared.';
    }
  }

  async function permissions() {
    try { granted = !!(sdk?.vocabulary && (await sdk.getInfo()).permissions?.vocabulary); }
    catch { granted = false; }
  }

  function openSetup(source) {
    $('#setup').elements.source.value = source;
    $('#language').value = game.language;
    $('#length').value = game.word.length;
    const period = game.period;
    $('#period').value = period?.startDate ? 'custom' : String(period?.days ?? 30);
    const from = new Date(today);
    from.setDate(from.getDate() - 29);
    $('#start').value = period?.startDate ?? dateString(from);
    $('#end').value = period?.endDate ?? dateString(today);
    updateSetup();
    settings.showModal();
  }

  async function play(event) {
    event.preventDefault();
    const language = $('#language').value, wordLength = Number($('#length').value);
    if (!useChats()) {
      bank(language, wordLength);
      settings.close();
      return;
    }
    const period = $('#period').value === 'custom' ?
      {startDate: $('#start').value, endDate: $('#end').value} : {days: Number($('#period').value)};
    if ('startDate' in period && (!period.startDate || !period.endDate || period.startDate > period.endDate)) {
      $('#notice').textContent = 'Choose a valid start and end date.';
      return;
    }
    const request = ++serial;
    const active = () => settings.open && serial === request;
    $('#start-round').disabled = true;
    $('#start-round').textContent = 'Finding words…';
    try {
      await permissions();
      if (!active()) return;
      if (!granted) {
        $('#notice').textContent = 'Open App permissions, allow vocabulary access and save. Then start the round again.';
        return;
      }
      const entries = await sdk.vocabulary.get({language, wordLength, ...period, userMessagesOnly: true});
      if (!active()) return;
      const matches = entries.filter(({word, frequency}) => banks[language].has(word) &&
        word.length === wordLength && Number.isSafeInteger(frequency) && frequency > 0);
      if (!matches.length) {
        $('#notice').textContent = 'No matching words in that history. Try a longer period, another length or Word bank.';
        return;
      }
      start('chats', language, matches, period);
      settings.close();
    } catch {
      if (active()) $('#notice').textContent = 'Could not read vocabulary. Check App permissions or try Word bank.';
    } finally {
      if (active()) {
        $('#start-round').disabled = false;
        $('#start-round').textContent = 'Start round';
      }
    }
  }

  $('#setup').onsubmit = play;
  $('#setup').onchange = updateSetup;
  $('#access').onclick = async () => {
    try { await sdk.ui.openPermissions(); }
    catch { $('#notice').textContent = 'Open Contextle permissions from the Apps menu.'; }
  };
  $('#new').onclick = $('#source').onclick = () => openSetup(game.source);
  $('#personalize').onclick = () => openSetup('chats');
  $('#help').onclick = () => showInfo(false);
  $('#result').onclick = () => showInfo(true);
  for (const button of document.querySelectorAll('.close')) button.onclick = () => button.closest('dialog').close();
  for (let n = 4; n <= 10; n++) $('#length').add(new Option(n + ' letters', n));
  $('#start').max = $('#end').max = dateString(today);
  document.addEventListener('keydown', e => {
    if (!game || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || info.open || settings.open || over()) return;
    const key = e.key;
    if (key === 'Enter' && !draft && e.target.matches?.('button:not([data-key])')) return;
    if (key !== 'Backspace' && key !== 'Enter' && key.length !== 1) return;
    if (key === ' ') return;
    e.preventDefault();
    const letter = game.language === 'en' && /[iİı]/.test(key) ? 'I' : upper(key, game.language);
    input(key.length === 1 ? letter : key);
  });

  let saved;
  try {
    if (sdk) await sdk.ready;
    saved = sdk ? await sdk.storage.get(key, null, 'panel') : JSON.parse(localStorage.getItem(key));
  } catch { warn(); }
  await permissions();
  if (Number.isSafeInteger(saved?.record?.played) && Number.isSafeInteger(saved.record.won) &&
      saved.record.won >= 0 && saved.record.won <= saved.record.played) record = saved.record;
  if (valid(saved?.game)) {
    game = saved.game;
    render();
  } else bank('en', 5);
  $('main').hidden = false;

  window.addEventListener('focus', async () => {
    if (!sdk) return;
    const before = granted;
    await permissions();
    if (before === granted) return;
    if (!granted && game.source === 'chats') {
      info.close();
      bank(game.language, game.word.length);
      feedback('Chat access off · Switched to Word bank');
    }
    if (settings.open) updateSetup();
  });
})().catch(err => {
  console.error(err);
  document.querySelector('#warning').hidden = false;
  document.querySelector('#warning').textContent = 'Could not open Contextle. Refresh this panel to try again.';
});

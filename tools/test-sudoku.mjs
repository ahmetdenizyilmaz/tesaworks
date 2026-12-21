// Run with node tools/test-sudoku.mjs. No network or TesaWorks profile required.
import {chromium, expect} from '@playwright/test';

const browser = await chromium.launch({channel: 'msedge', headless: true});
const page = await browser.newPage({locale: 'en-US', colorScheme:'dark', viewport: {width: 1040, height: 730}});
const errors = [];
page.on('pageerror', err => errors.push(err.message));
page.on('request', req => { if (!req.url().startsWith('file:')) errors.push(req.url()); });
const read = () => page.evaluate(() => JSON.parse(localStorage.getItem('sudoku-v1')));
const cell = i => page.locator('.cell').nth(i);
const number = d => page.locator('#keys button').nth(d - 1);
const press = key => page.keyboard.press(key);
const click = id => page.locator('#' + id).click();

try {
  await page.goto(new URL('../examples/html-apps/sudoku/index.html', import.meta.url).href);
  await expect(page.locator('.cell')).toHaveCount(81);
  for (const [width, height] of [[280,420],[320,460],[420,600],[580,350],[680,700],[720,980],[800,600],[1040,730]]) {
    await page.setViewportSize({width, height});
    const fits = await page.evaluate(() => {
      const board = document.querySelector('#board').getBoundingClientRect();
      return document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight + 1 &&
        board.width > 210 && Math.abs(board.height - board.width) < 1 &&
        [...document.querySelectorAll('#keys button')].every(b => b.scrollHeight <= b.clientHeight + 1);
    });
    expect(fits, width + 'x' + height).toBeTruthy();
  }
  await click('new');
  await page.getByRole('button', {name: 'Expert'}).click();
  const {given, selected} = await read();
  const {answer, choices} = await page.evaluate(({given, selected}) => ({
    answer: Sudoku.solve(given).board, choices: Sudoku.members[Sudoku.candidates(given)[selected]]
  }), {given, selected});
  const right = answer[selected], wrong = choices.find(n => n !== right);
  const clue = given.findIndex(Boolean);
  await cell(clue).click();
  await press('5');
  expect((await read()).board).toEqual(given);
  await cell(selected).click();
  await press('n');
  await press(String(right));
  await expect(cell(selected).locator('.noted')).toHaveText(String(right));
  await press('x');
  await number(wrong).click();
  await expect(cell(selected).locator('.out')).toHaveText(String(wrong));
  await expect(number(wrong)).toHaveAccessibleName(wrong + ' excluded');
  await press('Control+z');
  await expect(cell(selected).locator('.out')).toHaveCount(0);
  await press('Control+y');
  await cell(selected).locator('.out').click();
  await expect(cell(selected).locator('.out')).toHaveCount(0);
  await number(wrong).click({button: 'right'});
  await press('p');
  await press('a');
  await click('theme');
  // Simulate a prior version with local odds enabled. Keep the game and
  // marks, without leaking answers through text, keyboard, or tooltips.
  // Stop the clock first so the unload handler cannot overwrite the fixture.
  await click('pause');
  await page.evaluate(() => {
    const game = JSON.parse(localStorage.getItem('sudoku-v1'));
    localStorage.setItem('sudoku-v1', JSON.stringify({...game, odds: true}));
  });
  await page.reload();
  expect(await read()).toHaveProperty('odds', true);
  await press('o');
  await expect(page.locator('#odds, #keys .best, #keys small, #keys [title*="%"], #keys [aria-label*="%"]')).toHaveCount(0);
  await expect(page.locator('#keys button')).toHaveText(['1','2','3','4','5','6','7','8','9']);
  for(const d of [1,2,3,4,5,6,7,8,9]) {
    await expect(number(d)).toHaveAttribute('data-left', String(9 - given.filter(n => n === d).length));
  }
  await expect(page.locator('#status')).not.toContainText(/odds|%/i);
  await expect(cell(selected).locator('.out')).toHaveText(String(wrong));
  await expect(cell(selected).locator('.noted')).toHaveText(String(right));
  await expect(page.locator('html')).toHaveClass('light');
  await click('menu');
  await expect(page.locator('#auto')).toHaveAttribute('aria-pressed','true');
  await press('Escape');
  await press(String(wrong));
  expect(await read()).not.toHaveProperty('odds');
  await click('check');
  await expect(cell(selected)).toHaveClass(/bad/);
  await press('h');
  await expect(page.locator('h2')).toHaveText(/Review/);
  await page.locator('#choices .primary').click();
  await expect(cell(selected)).not.toHaveClass(/written/);
  await click('hint');
  await expect(page.locator('.target').first()).toBeVisible();
  await page.locator('#choices .primary').click();
  await expect(page.locator('dialog')).toBeHidden();
  await click('pause');
  const paused = await page.locator('time').textContent();
  await page.waitForTimeout(1100);
  await expect(page.locator('time')).toHaveText(paused);
  await press('Escape');
  await click('new');
  await page.getByRole('button', {name: 'Restart this board'}).click();
  expect((await read()).board).toEqual(given);
  expect((await read()).undo).toEqual([]);
  await press('ArrowDown');
  await expect(cell((selected + 9) % 81)).toHaveClass(/selected/);
  for (const [i, d] of given.entries()) {
    if (d) continue;
    await cell(i).click();
    await press(String(answer[i]));
  }
  await expect(page.locator('h2')).toHaveText('Puzzle complete');
  await page.reload();
  await expect(page.locator('#status')).toContainText('Puzzle complete');
  await press('u');
  await press('Control+y');
  await press('Escape');
  expect((await read()).stats[3].count).toBe(1);
  await click('menu');
  await page.getByRole('button', {name:'Statistics'}).click();
  await expect(page.locator('table tr').nth(4).locator('td').nth(1)).toHaveText('1');
  await press('Escape');
  await click('new');
  await page.getByRole('button', {name:'Master'}).click();
  const master = await read();
  expect(master.level).toBe(4);
  expect(parseFloat(await page.locator('#rating').textContent())).toBeGreaterThanOrEqual(6.4);
  const solved = await page.evaluate(g => Sudoku.solve(g).board, master.given);
  const d = solved.find(n => solved.filter((v,i) => v === n && !master.given[i]).length >= 3);
  const empties = solved.map((n,i) => n === d && !master.given[i] ? i : -1).filter(i => i >= 0);
  await number(d).click();
  await expect(number(d)).toHaveAttribute('aria-pressed','true');
  for(const i of empties) await cell(i).click();
  await expect(number(d)).toHaveAttribute('data-left','0');
  await expect(number(d)).toHaveAttribute('aria-pressed','false');
  await press('f');
  const filled = await read();
  expect(filled.notes).toEqual(await page.evaluate(g=>Sudoku.candidates(g),filled.board));
  const marked = filled.notes.findIndex(Boolean);
  await press('f');
  expect((await read()).notes.every(n=>!n)).toBe(true);
  await press('u');
  expect((await read()).notes).toEqual(filled.notes);
  await press('c');
  const fixed = master.given.findIndex(Boolean);
  await cell(fixed).click();
  await number(5).click();
  await expect(cell(fixed)).toHaveAttribute('data-paint','5');
  await press('u');
  await expect(cell(fixed)).toHaveAttribute('data-paint','0');
  await click('redo');
  await page.reload();
  await expect(cell(fixed)).toHaveAttribute('data-paint','5');
  await click('menu');
  await click('timer');
  await click('live');
  await click('language');
  await expect(page.locator('html')).toHaveAttribute('lang','tr');
  await press('Escape');
  await expect(page.locator('#level')).toHaveText('Usta');
  await expect(page.locator('time')).toBeHidden();
  await cell(marked).click();
  const wrongEntry = solved[marked] % 9 + 1;
  await press(String(wrongEntry));
  await expect(cell(marked)).toHaveClass(/bad/);
  await press('u');
  await click('menu');
  await click('limit');
  await press('Escape');
  for (let i=0; i<3; i++) {
    await press(String(wrongEntry));
    if (i < 2) await press('u');
  }
  await expect(page.locator('#heading')).toHaveText('Üç hata');
  await page.locator('#choices .primary').click();
  expect((await read()).limit).toBe(false);
  await click('new');
  await page.getByRole('button',{name:/Günlük oyun/}).click();
  const daily = await read();
  await click('new');
  await page.getByRole('button',{name:/Günlük oyun/}).click();
  expect((await read()).given).toEqual(daily.given);
  await press('h');
  await expect(page.locator('dialog')).toBeVisible();
  await press('h');
  expect((await read()).undo.length).toBe(1);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang','tr');
  await expect(page.locator('#status')).toContainText('Günlük oyun');
  await click('pause');
  await page.evaluate(() => localStorage.setItem('sudoku-v1', '{"board":[1]}'));
  await page.reload();
  await expect(page.locator('#level')).toHaveText('Easy');
  await click('new');
  await page.getByRole('button', {name:'Master'}).click();
  const path = await page.evaluate(() => {
    const steps = [];
    for (let i = 0; i < 200; i++) {
      document.querySelector('#hint').click();
      if (!document.querySelector('dialog.hint[open]')) break;
      steps.push(document.querySelector('#heading').textContent);
      document.querySelector('#choices .primary').click();
      if (document.querySelector('#heading').textContent === 'Puzzle complete') break;
    }
    return steps;
  });
  expect(path).toContain('XY-chain');
  await expect(page.locator('#heading')).toHaveText('Puzzle complete');
  expect(errors).toEqual([]);
  console.log('PASS offline play, notes, exclusions, spoiler-free keypad, undo/redo, saves, daily puzzles, colors, Turkish, limits, Master hints and statistics');
} finally {
  await browser.close();
}

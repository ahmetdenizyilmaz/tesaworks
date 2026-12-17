// Run with node tools/test-sudoku.mjs. No network or TesaWorks profile required.
import {chromium, expect} from '@playwright/test';

const browser = await chromium.launch({channel: 'msedge', headless: true});
const page = await browser.newPage({viewport: {width: 1040, height: 730}});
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
  await expect(page.locator('#status')).not.toContainText(/odds|%/i);
  await expect(cell(selected).locator('.out')).toHaveText(String(wrong));
  await expect(cell(selected).locator('.noted')).toHaveText(String(right));
  await expect(page.locator('html')).toHaveClass('light');
  await expect(page.locator('#auto')).toHaveAttribute('aria-pressed','true');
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
  await page.evaluate(() => localStorage.setItem('sudoku-v1', '{"board":[1]}'));
  await page.reload();
  await expect(page.locator('#level')).toHaveText('Easy');
  expect(errors).toEqual([]);
  console.log('PASS responsive offline play, notes, exclusion, spoiler-free keypad, undo/redo, saved state, hints, pause, restart, completion and invalid save recovery');
} finally {
  await browser.close();
}

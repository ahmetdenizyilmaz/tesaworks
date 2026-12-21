// Standalone gameplay + controlled SDK responses. No network or real profile.
import {chromium, expect} from '@playwright/test';

const browser = await chromium.launch({channel: 'msedge', headless: true});
const url = new URL('../examples/html-apps/contextle/index.html', import.meta.url).href;
const errors = [];
async function open(fakeHost) {
  const p = await browser.newPage({offline: true});
  p.on('pageerror', e => errors.push(e.message));
  p.on('request', r => {if (!r.url().startsWith('file:')) errors.push(r.url());});
  if (fakeHost) await p.addInitScript(() => {
    window.access = true;
    window.requests = [];
    window.TesaWorks = {
      ready: Promise.resolve(),
      getInfo: async () => ({permissions:{vocabulary:window.access}}),
      storage: {
        set: async (key, data, scope) => localStorage.setItem(scope + key, JSON.stringify(data)),
        get: async (key, _, scope) => JSON.parse(localStorage.getItem(scope + key))
      },
      vocabulary: {get: async params => {
        window.requests.push(params);
        if (params.days === 1) return [];
        const word = params.language === 'en' ? 'cache' : 'ırmak';
        return [{word:'unknown-name', frequency:2}, {word, frequency:7}];
      }}
    };
  });
  await p.goto(url);
  await expect(p.locator('#board .attempt')).toHaveCount(6);
  return p;
}
async function guess(p, word) {
  await p.keyboard.type(word);
  await p.keyboard.press('Enter');
}
async function fits(p) {
  for (const [width,height] of [[280,420],[340,570],[540,350],[650,620],[900,720],[1400,900]]) {
    await p.setViewportSize({width,height});
    const fits = await p.evaluate(() => {
      const b = document.querySelector('#board').getBoundingClientRect();
      return document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight + 1 &&
        [...document.querySelectorAll('#board span')].every(tile => {
          const r = tile.getBoundingClientRect();
          return r.width >= 16 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1 && r.left >= 0 && r.right < innerWidth;
        });
    });
    expect(fits, width + ' × ' + height).toBeTruthy();
  }
}

try {
  const standalone = await open(false);
  await fits(standalone);
  await standalone.click('#personalize');
  await expect(standalone.locator('#notice')).toContainText('Word bank works here');
  await standalone.locator('.sources label').first().click();
  await standalone.selectOption('#language','tr');
  await standalone.selectOption('#length','10');
  await standalone.click('#start-round');
  await fits(standalone);
  await standalone.click('[data-key="İ"]');
  await standalone.click('[data-key="Ğ"]');
  await standalone.click('[data-key="Backspace"]');
  await expect(standalone.locator('.active')).toHaveText('İ');
  await standalone.keyboard.press('Backspace');
  for (const c of 'ABCDEF') await guess(standalone, c.repeat(10));
  await expect(standalone.locator('#eyebrow')).toHaveText('The word was');
  await standalone.reload();
  await expect(standalone.locator('#record')).toHaveText('0 won · 1 played');
  await standalone.close();

  const p = await open(true);
  expect(await p.evaluate(() => requests)).toEqual([]);
  await p.click('#personalize');
  await p.selectOption('#period', '1');
  await p.click('#start-round');
  await expect(p.locator('#notice')).toContainText('No matching words');
  await p.selectOption('#period','custom');
  await p.fill('#start','2025-05-01');
  await p.fill('#end','2025-05-31');
  await p.click('#start-round');
  await expect(p.locator('#source')).toContainText('My chats');
  expect(await p.evaluate(() => requests.at(-1))).toEqual({
    language:'en',wordLength:5,userMessagesOnly:true,startDate:'2025-05-01',endDate:'2025-05-31'
  });
  await expect(p.locator('body')).not.toContainText('CACHE');
  await guess(p,'CHEER');
  expect(await p.locator('.attempt').first().locator('span').evaluateAll(tiles => tiles.map(t => t.className)))
    .toEqual(['exact','near','near','miss','miss']);
  await expect(p.locator('[data-key="E"]')).toHaveClass('near');
  await guess(p,'CHEER');
  await expect(p.locator('#status')).toHaveText(/Already tried/);
  await p.reload();
  await expect(p.locator('.attempt').first()).toHaveText('CHEER');
  await guess(p,'CACHE');
  await expect(p.locator('#title')).toHaveText('CACHE');
  await expect(p.locator('#details')).toContainText('7 times');
  await expect(p.locator('#record')).toHaveText('1 won · 1 played');
  await p.click('#next');
  await p.selectOption('#language','tr');
  await p.selectOption('#period','30');
  await p.click('#start-round');
  for (const c of 'IRMAK') await p.click('[data-key="' + c + '"]');
  await p.click('[data-key="Enter"]');
  await expect(p.locator('#title')).toHaveText('IRMAK');
  await p.evaluate(() => {window.access = false;window.dispatchEvent(new Event('focus'));});
  await expect(p.locator('#source')).toContainText('Word bank');
  await expect(p.locator('#info')).toBeHidden();
  await p.click('#personalize');
  await p.click('#start-round');
  await expect(p.locator('#notice')).toContainText('allow vocabulary');
  expect(await p.evaluate(() => requests.length)).toBe(1);
  expect(errors).toEqual([]);
  console.log('PASS offline startup, layouts, EN/TR input, repeated letters, dates, empty history, restore, scoring, revocation');
} finally {
  await browser.close();
}

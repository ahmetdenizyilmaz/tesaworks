// Run with Vite on 127.0.0.1:1420. All provider and native events are synthetic.
import { chromium, expect } from '@playwright/test';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const url = 'http://127.0.0.1:1420/tools/recovery-fixture.html';

async function check(name, test) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(url);
    await page.waitForFunction(() => !!window.el);
    await test(page);
    expect(errors).toEqual([]);
    console.log('PASS', name);
  } finally { await page.close(); }
}

try {
  await check('API stream survives a group change, ignores stale events and restores local history', async page => {
    await page.evaluate(async () => {
      const { MosaicLayout } = await load.mosaic();
      const { useLayoutStore: L } = await load.layout();
      const { useGroupStore: G, ensurePanelAtLevel } = await load.groups();
      const { useInstanceStore: I } = await load.instances();
      const { useLlmChatStore: C } = await load.chats();
      const folder = G.getState().createGroup(null, 'folder');
      ensurePanelAtLevel(folder, null, 'group');
      const id = I.getState().addInstance({ cwd: '', model: 'test', panelView: 'chat',
        llmConfig: { provider: 'ollama', model: 'test' } }, 'Offline chat');
      L.getState().addPanel(id, 'llm');
      Object.assign(window, { chats: C.getState, groups: G.getState, layout: L.getState, id, folder });
      root.render(el(MosaicLayout));
    });
    const input = page.locator('textarea');
    await input.fill('private example');
    await input.press('Enter');
    await page.waitForFunction(() => calls.some(c => c.cmd === 'llm_send_message'));
    await page.evaluate(async () => {
      window.requestId = calls.find(c => c.cmd === 'llm_send_message').args.requestId;
      await emit('llm-chunk-' + id, { requestId, content: 'first' });
      groups().enterGroup(folder);
      groups().commitEnterGroup();
      groups().clearTransition();
    });
    await expect(input).toHaveCount(0);
    const hidden = await page.evaluate(async () => {
      await emit('llm-done-' + id, 'old');
      await emit('llm-chunk-' + id, { requestId: 'old', content: 'wrong turn' });
      await emit('llm-chunk-' + id, { requestId, content: 'second' });
      await emit('llm-done-' + id, requestId);
      const result = chats().getConversation(id);
      groups().jumpToLevel(null);
      groups().clearTransition();
      return result;
    });
    expect(hidden.isStreaming).toBe(false);
    expect(hidden.messages.at(-1).content).toBe('firstsecond');
    await expect(input).toBeEnabled();
    const result = await page.evaluate(async () => {
      const { serializeWorkspace, deserializeWorkspace } = await load.workspace();
      const backup = JSON.stringify(serializeWorkspace());
      deserializeWorkspace(JSON.parse(backup));
      const next = layout().tabOrder.find(key => layout().panelTypes[key] === 'llm');
      return [backup.includes('private example'), chats().getConversation(next).messages.map(m => m.content)];
    });
    expect(result).toEqual([false, ['private example', 'firstsecond']]);
  });

  await check('Claude and Codex resume across nested groups without duplicating a root session', async page => {
    const state = await page.evaluate(async () => {
      const { useLayoutStore: L } = await load.layout();
      const { useInstanceStore: I } = await load.instances();
      const { useGroupStore: G, ensurePanelAtLevel } = await load.groups();
      const { openSession, openSessionIds } = await load.sessions();
      const { findCodexPanel, focusCodexPanel } = await load.codex();
      const resume = sessionId => openSession({ sessionId, panelView: 'terminal', cwd: 'C:/sample' });
      const sid = crypto.randomUUID(), childSid = crypto.randomUUID(), thread = crypto.randomUUID();
      const first = resume(sid);
      const codex = I.getState().addInstance({ cwd: '.', agentProvider: 'codex', model: 'test' });
      I.getState().updateInstance(codex, { codexThreadId: thread, codexHasTurns: true });
      L.getState().addPanel(codex);
      const enter = parent => {
        const folder = G.getState().createGroup(parent, 'folder');
        ensurePanelAtLevel(folder, parent, 'group');
        G.getState().enterGroup(folder);
        G.getState().commitEnterGroup();
        G.getState().clearTransition();
        return folder;
      };
      enter(enter(null));
      const child = resume(childSid);
      const found = openSessionIds().has(sid) && findCodexPanel(thread) === codex;
      const root = resume(sid) === first && L.getState().focusedId === first;
      const nested = resume(childSid) === child && L.getState().focusedId === child && G.getState().groupStack.length === 2;
      focusCodexPanel(codex);
      return { found, root, nested, codex: L.getState().focusedId === codex, count: I.getState().instances.size };
    });
    expect(state).toEqual({ found: true, root: true, nested: true, codex: true, count: 3 });
  });

  await check('Settings blocks Agent Board acknowledgement until dismissal', async page => {
    await page.evaluate(async () => {
      const { default: Board } = await load.board();
      const { SettingsDialog } = await load.settings();
      await import('/src/styles/global.css');
      window.command = cmd => cmd === 'board_snapshot' ? {
        enabled: true, tags: [{ id: 1, name: 'Doc', description: 'Guides' }],
        entries: [{ tagId: 1, id: 42, path: 'example.md', title: 'New guide',
          provider: 'codex', sessionName: 'Session', sessionKey: 's', unread: true, done: false }],
      } : null;
      window.render = open => root.render(el('div', null,
        el('div', { style: { width: 480, height: 430, margin: '140px auto' } }, el(Board)),
        open && el(SettingsDialog, { isOpen: true, onClose: () => {} })));
      render(true);
    });
    await expect(page.locator('.board-row')).toBeVisible();
    await expect(page.locator('.dialog-overlay')).toBeVisible();
    const seen = () => page.evaluate(() => calls.filter(c => c.cmd === 'board_mark_seen').map(c => c.args.ids));
    await page.waitForTimeout(300);
    expect(await seen()).toEqual([]);
    await page.evaluate(() => render(false));
    await expect.poll(seen).toEqual([[42]]);
  });

  await check('disabled autosave never writes the restored workspace or a queued change', async page => {
    const result = await page.evaluate(async () => {
      const { useAutoSave } = await load.autoSave();
      const { useSettingsStore: S } = await load.preferences();
      const { serializeWorkspace } = await load.workspace();
      const { openSession } = await load.sessions();
      const { officeReady } = await load.storage();
      await officeReady;
      const key = 'tessera-autosave', before = JSON.stringify(serializeWorkspace());
      localStorage.setItem(key, before);
      S.getState().updateSettings({ autoSave: false });
      function Host() { useAutoSave(); return null; }
      root.render(el(Host));
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      await wait(100);
      const create = () => openSession({ sessionId: crypto.randomUUID(), cwd: '.', panelView: 'terminal' });
      create();
      await wait(450);
      const initial = localStorage.getItem(key) === before;
      S.getState().updateSettings({ autoSave: true });
      await wait(100);
      create();
      S.getState().updateSettings({ autoSave: false });
      await wait(450);
      return [initial, localStorage.getItem(key) === before];
    });
    expect(result).toEqual([true, true]);
  });

  await check('finished turns without usage leave the polling queue', async page => {
    await page.evaluate(async () => {
      const { useWorkerActivity } = await load.activity();
      const { useOfficeGameStore: O } = await load.office();
      const { officeReady } = await load.storage();
      await officeReady;
      const now = Date.now();
      O.setState({ startedAt: now - 3600000 });
      const records = Array.from({ length: 1001 }, (_, i) => ({
        id: 'row' + i, kind: 'turn', status: 'completed', startedAt: now - 120000 - i,
        updatedAt: now - 119000 - i, sessionId: 's', prompt: 'test',
        actor: { id: 'p', name: 'worker', provider: 'openrouter', model: 'test' },
        usageNote: i % 2 ? 'Provider did not report token usage.' : null,
      }));
      window.queries = [];
      window.command = (cmd, args) => {
        if (cmd === 'office_prices') return {};
        if (cmd !== 'activity_list') return null;
        queries.push(args.refreshIds.length);
        const rows = records.filter(r => r.startedAt >= args.since && (!args.before || r.startedAt < args.before.at));
        return { health: {}, hasMore: rows.length > args.limit, records: rows.slice(0, args.limit) };
      };
      window.officeState = O.getState;
      function Host() { useWorkerActivity(); return null; }
      root.render(el(Host));
    });
    await page.waitForFunction(() => queries.length > 3, null, { timeout: 15000 });
    expect(await page.evaluate(() => [officeState().pendingRecords.length, officeState().completedTasks, Math.max(...queries)]))
      .toEqual([0, 1001, 0]);
  });

  await check('Office migration, quota, reload and late usage reconciliation', async page => {
    const result = await page.evaluate(async () => {
      localStorage.setItem('tessera-office', JSON.stringify({
        version: 3, state: { currency: 123, startedAt: Date.now() - 1000000, ledger: {} },
      }));
      const { useOfficeGameStore: O } = await load.office();
      const { officeReady, flushOffice } = await load.storage();
      await officeReady;
      const migrated = O.getState().currency;
      const { restoreOnce, saveNow } = await load.workspace();
      const { openSession } = await load.sessions();
      restoreOnce();
      const now = Date.now(), actor = { id: 'p', name: 'worker', provider: 'claude', model: 'test' };
      const record = { kind: 'turn', status: 'completed', startedAt: now, updatedAt: now,
        actor, sessionId: 's', prompt: 'example', usage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 } };
      for (let i = 0; i < 16; i++) {
        O.getState().settleUsageBatch(Array.from({ length: 1000 }, (_, j) => ({ ...record, id: i + '-' + j })));
      }
      for (let i = 0; i < 12; i++) openSession({ sessionId: crypto.randomUUID(), panelView: 'terminal', cwd: '.' });
      saveNow();
      const after = JSON.parse(localStorage.getItem('tessera-autosave')).instances.length;
      await flushOffice();
      const earned = O.getState().currency;
      await O.persist.rehydrate();
      O.getState().settleUsage({ ...record, id: '0-0' });
      const noDuplicates = earned === O.getState().currency;
      O.getState().settleUsage({ ...record, id: '0-0', usage: { ...record.usage, input: 5000 } });
      await flushOffice();
      return { migrated, after, noDuplicates, lateUsage: O.getState().currency > earned,
        tasks: O.getState().completedTasks, legacy: localStorage.getItem('tessera-office') };
    });
    expect(result).toEqual({ migrated: 123, after: 12, noDuplicates: true, lateUsage: true, tasks: 16000, legacy: null });
    await page.reload();
    await page.waitForFunction(() => !!window.el);
    expect(await page.evaluate(async () => {
      const { useOfficeGameStore: O } = await load.office();
      const { officeReady } = await load.storage();
      await officeReady;
      return Object.keys(O.getState().ledger).length;
    })).toBe(16000);
  });
} finally { await browser.close(); }

// How much work does the window do while nobody touches it? Compares two built
// pages with the same pretended backend, so no agent, account or window is used.
//   node node_modules/vite/bin/vite.js build --outDir .tmp/bench/new --emptyOutDir
//   node tools/bench-idle.mjs old=.tmp/bench/old new=.tmp/bench/new [seconds]
// PROFILE=1 lists the busiest functions (build with --minify false), SHOT=<path> keeps pictures,
// SILENT=1 lets every agent stop first.
// 26 Claude terminals (2 visible and working, 24 in folders, 3 of them printing),
// one visible Codex chat that streams, one in a folder, and two paired computers.
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const builds = process.argv.slice(2).filter(a => a.includes('=')).map(a => [a.slice(0, a.indexOf('=')), path.resolve(a.slice(a.indexOf('=') + 1))]);
const seconds = Number(process.argv.slice(2).find(a => /^\d+$/.test(a)) || 60);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };

function pretend() {
  const HOUR = 3600e3, folders = ['g1', 'g2', 'g3', 'g4'], ids = [];
  const config = provider => ({ agentProvider: provider, panelView: provider === 'codex' ? 'chat' : 'terminal', cwd: 'C:\\work', model: '', systemPrompt: '', permissionMode: 'default',
    dangerouslySkipPermissions: false, allowedTools: [], maxBudget: 0, agentMode: false, codex: { effort: '', sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user', instructions: '', executablePath: '', terminal: false } });
  const add = (id, provider = 'claude') => (ids.push(id), { id, name: id, color: '#4a9eff', config: config(provider), claudeSessionId: provider === 'claude' ? `session-${id}` : undefined, codexThreadId: provider === 'codex' ? `thread-${id}` : undefined, codexHasTurns: provider === 'codex' || undefined });
  const instances = [add('v1'), add('v2'), add('chat1', 'codex')];
  const groups = {}, steal = { x: .5, y: .5 };
  folders.forEach((g, n) => {
    const childIds = Array.from({ length: 6 }, (_, i) => `${g}p${i}`);
    instances.push(...childIds.map(id => add(id)));
    if (!n) { childIds.push('chat2'); instances.push(add('chat2', 'codex')); }
    groups[g] = { id: g, name: g, color: '#888', childIds, layoutConfig: null, panelRects: {}, focusedChildId: childIds[0], activeChildId: childIds[0], stealFraction: steal };
  });
  const tabOrder = ['v1', 'v2', 'chat1', ...folders];
  const panelTypes = Object.fromEntries([...ids.map(id => [id, 'terminal']), ...folders.map(id => [id, 'group'])]);
  if (!localStorage.getItem('tessera-autosave')) {
    localStorage.setItem('tessera-autosave', JSON.stringify({ version: 3, savedAt: Date.now(), instances, groups, plugins: [], windows: [],
      layout: { tabOrder, activeTabId: 'v1', focusedId: 'v1', layoutConfig: null, panelRects: {}, stealFraction: steal, panelTypes, widgetKinds: {} } }));
    sessionStorage.setItem('splash-shown', '1');
  }
  const count = window.count = { calls: {}, saves: 0, savedBytes: 0, events: 0 };
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) { count.saves++; count.savedBytes += key.length + value.length; return set.call(this, key, value); };

  const callbacks = new Map(), listeners = new Map(); let next = 1;
  const emit = (event, payload) => { for (const [id, l] of listeners) if (l.event === event) { count.events++; callbacks.get(l.handler)?.({ event, id, payload }); } };
  window.emitPretended = emit;
  const peers = ['Laptop', 'Studio'].map(name => ({ deviceId: name, name, address: '10.0.0.2', connected: true, paired: true, online: true, status: 'connected', panels: [] }));
  const lan = () => ({ revision: 1, sharing: true, listening: true, listenError: null, deviceId: 'me', name: 'PC', fingerprint: 'AA', port: 1, addresses: ['10.0.0.1'], peers: structuredClone(peers), pendingRequests: [] });
  const now = Date.now();
  const records = ids.map((id, i) => ({ id: `r${i}`, instanceId: id, panelId: id, sessionId: `s${i}`, provider: 'claude', status: 'completed', startedAt: now - HOUR, endedAt: now - HOUR + 5000, updatedAt: now - HOUR,
    actor: { instanceId: id, name: id, provider: 'claude', model: 'claude-opus-5-6' }, prompt: 'x'.repeat(3000), response: 'y'.repeat(6000), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, tools: [] }));
  const hidden = window.hiddenTerminals = new Set();
  const answers = {
    lan_status: lan, activity_list: a => ({ records: a?.query?.since > now || a?.since > now ? [] : structuredClone(records), total: records.length, nextCursor: null, hasMore: false, health: [] }),
    pty_capabilities: () => ({ windowsPty: { backend: 'conpty', buildNumber: 26200 } }), pty_spawn: a => { started.set(a.claudeSessionId.slice(8), a.id); return null; },
    pty_hidden: a => { a.hidden ? hidden.add(a.id) : hidden.delete(a.id); return null; }, pty_held: () => ({}), live_panel_ids: () => [],
    codex_discover: () => ({ models: [], account: { account: null, requiresOpenaiAuth: false }, executable: 'codex' }),
    codex_configure: a => started.set(a.threadId.slice(7), a.id) && ({ generation: `gen-${a.id}`, threadId: a.threadId, thread: { id: a.threadId, cwd: 'C:\\work', updatedAt: 1, turns: [] }, events: [], requests: [], busy: false, alive: true, materialized: true, resumable: true }),
    computer_control_status: () => ({ enabled: false, installed: false, running: false }), office_prices: () => ({}), panels_keeping_awake: () => ({}),
    'plugin:app|version': () => '0.0.0', 'plugin:path|resolve_directory': () => 'C:\\Users\\me', 'plugin:path|join': a => a.paths.join('\\'), 'plugin:fs|exists': () => false,
    'plugin:window|is_maximized': () => true, 'plugin:window|scale_factor': () => 1, 'plugin:window|is_focused': () => true,
    'plugin:event|listen': a => { const id = next++; listeners.set(id, { event: a.event, handler: a.handler }); return id; },
    'plugin:event|unlisten': a => { listeners.delete(a.eventId); return null; }, 'plugin:event|emit': a => { emit(a.event, a.payload); return null; },
  };
  const LISTS = /(^|_)(list|recent|targets|models|runs|files|commands|dirs|agents)(_|$)|^processes|^plugin:window\|(available_monitors|get_all)|^scan_/;
  // A restored panel has a new id, so agents are known by their panel's name.
  const started = window.started = new Map(), turns = new Set();
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } }, plugins: {},
    transformCallback(callback, once) { const id = next++; callbacks.set(id, data => { if (once) callbacks.delete(id); return callback(data); }); return id; },
    unregisterCallback: id => callbacks.delete(id), runCallback: (id, data) => callbacks.get(id)?.(data), callbacks, convertFileSrc: p => p,
    invoke: async (command, args) => { count.calls[command] = (count.calls[command] ?? 0) + 1; const answer = answers[command]; return answer ? answer(args) : LISTS.test(command) ? [] : null; },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_event, id) => listeners.delete(id) };

  /** Agents at work. The app groups what a terminal prints: 5 ms, or 100 ms once told that nobody sees it. */
  window.work = on => {
    clearInterval(window.working); if (!on) return;
    const waiting = new Map(), sent = new Map(); let n = 0; const from = performance.now(); let done = 0;
    const print = (id, text) => waiting.set(id, (waiting.get(id) ?? '') + text);
    window.working = setInterval(() => {
      const time = performance.now();
      for (const due = Math.floor((time - from) / 10); done < due; done++) { // every 10 ms
        n++;
        if (n % 10 === 0) for (const id of ['v1', 'v2', 'g1p1']) print(id, `\x1b[s\x1b[5;1H\x1b[38;5;${n % 200}m✻ Working… (${n})\x1b[0m\x1b[K\x1b[u`);
        for (const id of ['g2p2', 'g3p3']) print(id, `\x1b[32mok\x1b[0m test ${n} finished in ${n % 97} ms\r\n`);
        if (n % 3 === 0) for (const id of ['chat1', 'chat2']) {
          const turn = Math.floor(n / 1500), item = `i${turn}`;
          if (!turns.has(id + item)) { turns.add(id + item); codex(id, 'turn/started', { turn: { id: `t${turn}`, status: 'inProgress', items: [] } }); codex(id, 'item/started', { item: { id: item, type: 'agentMessage', text: '' } }); }
          codex(id, 'item/agentMessage/delta', { itemId: item, delta: n % 60 ? ` word${n}` : `\n\n- **point** \`code${n}\`\n` });
        }
        if (n % 200 === 0) emit('system-update', { cpuPercent: n % 90, memoryUsedGb: 40, memoryTotalGb: 128, memoryPercent: 30 });
      }
      for (const [id, text] of waiting) if (time - (sent.get(id) ?? 0) >= (hidden.has(started.get(id)) ? 100 : 5)) { waiting.delete(id); sent.set(id, time); emit(`pty-data-${started.get(id)}`, text); }
    }, 5);
  };
  const sequence = {};
  const codex = (id, method, params) => started.has(id) && emit('codex-event', { id: started.get(id), generation: `gen-${started.get(id)}`, sequence: sequence[id] = (sequence[id] ?? 0) + 1, message: { method, params: { threadId: `thread-${id}`, turnId: 't', ...params } } });
}

function busiest(name, profile) {
  const self = new Map(), total = new Map(), nodes = new Map(profile.nodes.map(n => [n.id, n])), parent = new Map();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const label = n => `${n.callFrame.functionName || '(anonymous)'} ${n.callFrame.url.split('/').at(-1).replace(/-[\w-]{8}\.js$/, '')}:${n.callFrame.lineNumber}`;
  profile.samples.forEach((id, i) => {
    const time = profile.timeDeltas[i] / 1e4 / ((profile.endTime - profile.startTime) / 1e6), seen = new Set();
    self.set(label(nodes.get(id)), (self.get(label(nodes.get(id))) ?? 0) + time);
    for (let at = id; at; at = parent.get(at)) { const l = label(nodes.get(at)); if (!seen.has(l)) { seen.add(l); total.set(l, (total.get(l) ?? 0) + time); } }
  });
  for (const [what, list] of [['itself', self], ['with what it calls', total]]) {
    console.log(`${name}: % of the time, ${what}`);
    for (const [l, t] of [...list].filter(([l]) => !l.startsWith('(idle)') && !l.startsWith('(root)')).sort((a, b) => b[1] - a[1]).slice(0, what === 'itself' ? 22 : 45)) console.log('  ', t.toFixed(2).padStart(6), l);
  }
}

async function measure([name, folder]) {
  const server = createServer(async (request, response) => {
    const file = path.join(folder, decodeURIComponent(new URL(request.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
    try { response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream'); response.end(await readFile(file)); } catch { response.statusCode = 404; response.end(); }
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--enable-precise-memory-info'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } }), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(pretend);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => window.started.has('v1') && window.started.has('v2'), null, { timeout: 30000 });
    // "What's new" opens after an update.
    const news = page.locator('.dialog-overlay');
    await news.waitFor({ timeout: 3000 }).then(() => news.getByRole('button').last().click(), () => {});
    // Look into every folder once, so that its terminals run.
    for (const g of ['g1', 'g2', 'g3', 'g4']) {
      const tab = page.locator('.tab-item', { has: page.locator(`.tab-name:text-is("${g}")`) });
      await tab.click({ timeout: 10000 });
      await page.waitForTimeout(600); // a second click is a double click, which renames
      if (await tab.count()) await tab.click({ timeout: 10000 });
      await page.waitForFunction(g => [0, 1, 2, 3, 4, 5].every(i => window.started.has(`${g}p${i}`)) && (g !== 'g1' || window.started.has('chat2')), g, { timeout: 15000 }).catch(async () => { throw new Error(`${name}: the terminals of ${g} did not start: ${await page.evaluate(() => [...window.started.keys()])}`); });
      await page.getByTitle('Go back one level').click({ timeout: 10000 });
      await page.locator('.tab-name:text-is("v1")').waitFor({ timeout: 10000 });
      await page.waitForTimeout(600);
    }
    await page.evaluate(() => window.work(true));
    await page.waitForTimeout(8000);
    const cdp = await browser.newBrowserCDPSession(), session = await page.context().newCDPSession(page);
    await session.send('Performance.enable');
    const read = async () => {
      const cpu = { renderer: 0, GPU: 0, browser: 0 };
      for (const p of (await cdp.send('SystemInfo.getProcessInfo')).processInfo) if (p.type in cpu) cpu[p.type] += p.cpuTime;
      const metrics = Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
      return { at: performance.now(), cpu, metrics, count: await page.evaluate(() => structuredClone(window.count)) };
    };
    // A page that failed would look wonderfully cheap.
    const working = async when => {
      const seen = await page.evaluate(() => ({ failed: document.body.innerText.includes('Something went wrong'), terminals: document.querySelectorAll('.xterm').length, chat: document.body.innerText.match(/word\d+/g)?.at(-1) }));
      if (seen.failed || seen.terminals < 2 || !seen.chat) throw new Error(`${name}: the page does not show the working panels ${when}: ${JSON.stringify(seen)}`);
      return seen.chat;
    };
    const firstWord = await working('before');
    if (process.env.SILENT) { await page.evaluate(() => window.work(false)); await page.waitForTimeout(1500); }
    if (process.env.PROFILE) { await session.send('Profiler.enable'); await session.send('Profiler.start'); }
    const a = await read();
    await page.waitForTimeout(seconds * 1000);
    const b = await read();
    if (process.env.PROFILE) busiest(name, (await session.send('Profiler.stop')).profile);
    const took = (b.at - a.at) / 1000, share = key => +(100 * (b.cpu[key] - a.cpu[key]) / took).toFixed(1),
      per = (key, times = 1) => +(times * (b.metrics[key] - a.metrics[key]) / took).toFixed(1);
    const animations = await page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running').map(a => `${a.animationName ?? a.transitionProperty}: ${a.effect.target.className}${a.effect.pseudoElement ?? ''}`));
    if (await working('after') === firstWord && !process.env.SILENT) throw new Error(`${name}: the chat did not go on`);
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${name}.png` });
    await page.evaluate(() => window.work(false));
    await session.send('HeapProfiler.collectGarbage');
    const heap = (await session.send('Runtime.getHeapUsage')).usedSize / 1e6;
    const pids = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter(p => p.type === 'renderer').map(p => p.id);
    const memory = Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pids.join(',')} | Measure-Object PrivateMemorySize64 -Sum).Sum`]).toString()) / 1e6;
    const calls = Object.entries(b.count.calls).map(([c, n]) => [c, n - (a.count.calls[c] ?? 0)]).filter(([, n]) => n).sort((x, y) => y[1] - x[1]);
    return { name, 'page CPU %': share('renderer'), 'GPU process CPU %': share('GPU'), 'main thread busy %': per('TaskDuration', 100), 'scripts %': per('ScriptDuration', 100), 'styles and layout %': +(per('RecalcStyleDuration', 100) + per('LayoutDuration', 100)).toFixed(1), 'style updates /s': per('RecalcStyleCount'), 'layouts /s': per('LayoutCount'), 'running animations': animations.length, 'JS heap MB': +heap.toFixed(1), 'page private MB': +memory.toFixed(0),
      'events to page /s': +((b.count.events - a.count.events) / took).toFixed(0), 'storage writes': b.count.saves - a.count.saves, 'stored KB': +((b.count.savedBytes - a.count.savedBytes) / 1000).toFixed(0),
      'calls to Rust': calls.reduce((s, [, n]) => s + n, 0), calls: calls.slice(0, 6), animations, errors: [...new Set(errors)].slice(0, 5) };
  } finally { await browser.close(); server.close(); }
}
// At the same time, each in its own browser: both see the same computer.
const results = await Promise.all(builds.map(measure));
for (const key of Object.keys(results[0]).slice(1, -3)) console.log(key.padEnd(24), results.map(r => `${r.name} ${String(r[key]).padStart(8)}`).join('   '));
for (const r of results) console.log(r.name, 'calls', JSON.stringify(r.calls), 'animations', JSON.stringify(r.animations), r.errors.length ? `ERRORS ${JSON.stringify(r.errors)}` : 'no page errors');

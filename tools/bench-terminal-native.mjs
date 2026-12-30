// Compare both terminal renderers with real panels in a real WebView2 window.
// 1. npm run dev   2. Run the isolated window_validation example with
//    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9231
// 3. node tools/bench-terminal-native.mjs [rounds]
import { chromium } from '@playwright/test';
const rounds = Number(process.argv[2] || 3), seconds = 4, panels = 6;
const browser = await chromium.connectOverCDP('http://127.0.0.1:9231');
const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('localhost:1420'));
if (!page) throw new Error('Only the window_validation example may be used for this benchmark.');
const cdp = await browser.newBrowserCDPSession(), session = await page.context().newCDPSession(page);
const cpu = async () => {
  const total = { renderer: 0, GPU: 0, browser: 0 };
  for (const p of (await cdp.send('SystemInfo.getProcessInfo')).processInfo) if (p.type in total) total[p.type] += p.cpuTime;
  return total;
};
// Tauri locks its bridge, so give the fixture's fake backend another name.
await page.route(/\/(node_modules\/\.vite\/deps|src|tools)\/.*\.(js|jsx|ts|tsx)(\?|$)/, async route => {
  const response = await route.fetch();
  await route.fulfill({ response, body: (await response.text()).replaceAll('__TAURI_INTERNALS__', '__MOCK_INTERNALS__').replaceAll('__TAURI_EVENT_PLUGIN_INTERNALS__', '__MOCK_EVENTS__') });
});
await page.route('**/panels-native', route => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>
<script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script>
<script type="module" src="/tools/panel-ui-fixture.jsx"></script>` }));
const results = { dom: [], webgl: [] };
let info;
async function run(renderer) {
  await page.goto('http://localhost:1420/panels-native');
  await page.waitForFunction(() => !!window.showMosaic);
  await page.evaluate(({ gpu, panels }) => { window.settingsStore.getState().updateSettings({ gpuTerminals: gpu }); window.showMosaic(panels); }, { gpu: renderer === 'webgl', panels });
  await page.waitForFunction(panels => document.querySelectorAll('.xterm').length === panels, panels);
  await page.waitForTimeout(1500);
  await session.send('Performance.enable');
  const busy = async () => (await session.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value;
  const [c0, b0] = [await cpu(), await busy()];
  const r = await page.evaluate(seconds => new Promise(resolve => {
    let seed = 1, n = 0; const rnd = max => (seed = seed * 16807 % 2147483647) % max;
    const words = 'const export async function return await panel terminal render layout update import value'.split(' ');
    const line = () => { let out = '', len = 0; while (len < 58) { const w = words[rnd(words.length)]; out += `\x1b[38;5;${17 + rnd(200)}m${w}\x1b[0m `; len += w.length + 1; } return out + '\r\n'; };
    const start = performance.now(), gaps = []; let last = start;
    const frame = now => { gaps.push(now - last); last = now; if (now - start < seconds * 1000) requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    const timer = setInterval(() => {
      n++;
      for (const id of window.terminals.keys()) window.__MOCK_INTERNALS__.invoke('plugin:event|emit', { event: `pty-data-${id}`, payload: line() + line() });
      if (performance.now() - start < seconds * 1000) return;
      clearInterval(timer); gaps.sort((a, b) => a - b);
      const canvas = document.querySelector('.xterm-screen > canvas:not(.xterm-link-layer)'), gl = canvas?.getContext('webgl2');
      resolve({ fps: gaps.length / seconds, p95: gaps[Math.floor(gaps.length * .95)], updates: n / seconds, gpuTerminals: document.querySelectorAll('.xterm-screen > canvas:not(.xterm-link-layer)').length,
        dpr: devicePixelRatio, engine: navigator.userAgent.match(/Edg\/[\d.]+/)?.[0], device: gl?.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL) });
    }, 16);
  }), seconds);
  const [c1, b1] = [await cpu(), await busy()];
  if (process.env.SHOT && !results[renderer].length) await page.screenshot({ path: `${process.env.SHOT}-${renderer}.png` });
  if (r.device) info = `${r.engine}, scale ${r.dpr}, ${r.device}`;
  const share = key => 100 * (c1[key] - c0[key]) / seconds;
  results[renderer].push({ fps: r.fps, slowestFrames: r.p95, updates: r.updates, gpuTerminals: r.gpuTerminals, mainThread: 100 * (b1 - b0) / seconds, pageCpu: share('renderer'), gpuCpu: share('GPU'), browserCpu: share('browser') });
}
for (let i = 0; i < rounds; i++) for (const r of i % 2 ? ['webgl', 'dom'] : ['dom', 'webgl']) await run(r);
const median = list => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
for (const r of ['dom', 'webgl']) console.log(r.padEnd(6), JSON.stringify(Object.fromEntries(Object.keys(results[r][0]).map(k => [k, +median(results[r].map(x => x[k])).toFixed(1)]))));
console.log(info);
await browser.close();

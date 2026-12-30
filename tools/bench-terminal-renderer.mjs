// Compare xterm's DOM and WebGL renderers on synthetic agent output.
// node tools/bench-terminal-renderer.mjs [terminals] [seconds per run] [rounds] [display scale]
// Runs in its own headless Edge; it never touches a running TesaWorks.
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

const [count = 6, seconds = 3, rounds = 3, scale = 2] = process.argv.slice(2).map(Number);
const browser = await chromium.launch({ channel: 'msedge', headless: true,
  args: [`--force-device-scale-factor=${scale}`, '--window-size=1920,1040', '--enable-gpu', '--ignore-gpu-blocklist'] });
const cdp = await browser.newBrowserCDPSession();
const entry = `import { Terminal } from '@xterm/xterm'; import { WebglAddon } from '@xterm/addon-webgl';
  Object.assign(window, { Terminal, WebglAddon });`;
const bundle = await build({ stdin: { contents: entry, resolveDir: process.cwd() }, bundle: true, write: false, format: 'iife' });

async function cpu() {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  const total = { page: 0, gpu: 0 };
  for (const p of processInfo) {
    if (p.type === 'renderer') total.page += p.cpuTime;
    if (p.type === 'GPU') total.gpu += p.cpuTime;
  }
  return total;
}

async function run(renderer, scenario) {
  const page = await browser.newPage({ viewport: null });
  await page.setContent('<body style="margin:0;background:#1a1a2e"><div id="grid" style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px"></div>');
  await page.addStyleTag({ path: 'node_modules/@xterm/xterm/css/xterm.css' });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const gpu = await page.evaluate(({ renderer, count }) => {
    window.terms = Array.from({ length: count }, () => {
      const host = document.createElement('div');
      host.style.cssText = 'height:510px;overflow:hidden;isolation:isolate';
      document.getElementById('grid').append(host);
      const term = new window.Terminal({ cols: 84, rows: 30, fontSize: 13, fontFamily: 'Consolas, monospace', scrollback: 10000,
        allowTransparency: true, cursorBlink: true, theme: { background: '#1a1a2e', foreground: '#e0e0e0' } });
      term.open(host);
      if (renderer === 'webgl') term.loadAddon(new window.WebglAddon());
      return term;
    });
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'none';
  }, { renderer, count });
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  await page.waitForTimeout(400);
  const [cpuBefore, before] = [await cpu(), await metrics()];
  const result = await page.evaluate(({ scenario, seconds }) => new Promise(resolve => {
    let n = 0, seed = 1;
    const rnd = max => (seed = seed * 16807 % 2147483647) % max;
    const words = 'const export async function return await panel terminal render layout update import from value result state'.split(' ');
    const line = width => {
      let out = '', len = 0;
      while (len < width - 12) { const w = words[rnd(words.length)]; out += `\x1b[38;5;${17 + rnd(200)}m${w}\x1b[0m `; len += w.length + 1; }
      return out;
    };
    // stream: new coloured lines at 60 chunks/s, like an agent printing a file.
    // redraw: a synchronized full-screen repaint 30 times/s, like an agent's TUI.
    const stream = () => Array.from({ length: 4 }, () => line(84) + '\r\n').join('');
    const redraw = () => '\x1b[?2026h\x1b[H' + Array.from({ length: 29 }, () => line(84) + '\x1b[K\r\n').join('') + `frame ${n}\x1b[?2026l`;
    const start = performance.now(), gaps = [];
    if (scenario === 'flood') {
      const block = Array.from({ length: 400 }, () => line(84) + '\r\n').join('');
      let left = 60, bytes = 0;
      const next = () => { bytes += block.length; window.terms[0].write(block, () => --left ? next() : resolve({ ms: performance.now() - start, bytes })); };
      return next();
    }
    let last = start;
    const frame = now => { gaps.push(now - last); last = now; if (now - start < seconds * 1000) requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    const timer = setInterval(() => {
      n++;
      for (const t of window.terms) t.write(scenario === 'stream' ? stream() : redraw());
      if (performance.now() - start < seconds * 1000) return;
      clearInterval(timer);
      gaps.sort((a, b) => a - b);
      resolve({ ms: performance.now() - start, fps: gaps.length / seconds, p95: gaps[Math.floor(gaps.length * .95)], updates: n });
    }, scenario === 'stream' ? 16 : 33);
  }), { scenario, seconds });
  const [cpuAfter, after] = [await cpu(), await metrics()];
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${scenario}-${renderer}.png` });
  await page.close();
  const secs = result.ms / 1000, share = name => 100 * (after[name] - before[name]) / secs;
  return { gpu, fps: result.fps, p95: result.p95, updates: result.updates && result.updates / secs, mbps: result.bytes && result.bytes / 1e6 / secs,
    main: share('TaskDuration'), script: share('ScriptDuration'), layout: share('LayoutDuration') + share('RecalcStyleDuration'),
    pageCpu: 100 * (cpuAfter.page - cpuBefore.page) / secs, gpuCpu: 100 * (cpuAfter.gpu - cpuBefore.gpu) / secs };
}

const median = list => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
try {
  let gpu;
  for (const scenario of ['stream', 'redraw', 'flood']) {
    const all = { dom: [], webgl: [] };
    // Alternate the order so background load affects both equally.
    for (let i = 0; i < rounds; i++) for (const r of i % 2 ? ['webgl', 'dom'] : ['dom', 'webgl']) all[r].push(await run(r, scenario));
    gpu ??= all.dom[0].gpu;
    console.log(`\n${scenario} (${scenario === 'flood' ? 1 : count} terminal(s), median of ${rounds}; percentages are of one CPU core)`);
    for (const r of ['dom', 'webgl']) {
      const row = {};
      for (const key of Object.keys(all[r][0])) if (typeof all[r][0][key] === 'number') row[key] = +median(all[r].map(x => x[key])).toFixed(1);
      console.log(r.padEnd(6), JSON.stringify(row));
    }
  }
  console.log('\nGPU:', gpu);
} finally { await browser.close(); }

// Start Vite on localhost:1420 and build the computer_validation example first.
//   node tools/test-computer-control.mjs                 UI, approval and one-at-a-time rules
//   node tools/test-computer-control.mjs claude codex    also let those real CLIs use it (costs a few calls)
// The engine is a stand-in that only logs, so nothing here can touch the desktop.
import { chromium, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const clis = process.argv.slice(2);
const shots = join(root, '.tmp/computer-control');
mkdirSync(shots, { recursive: true });
const folder = mkdtempSync(join(tmpdir(), 'tesaworks-computer-'));
const engine = join(folder, 'engine'), log = join(folder, 'calls.jsonl');
mkdirSync(join(engine, 'agent'), { recursive: true });
execFileSync('python', ['-m', 'venv', '--without-pip', join(engine, '.venv')]);
const code = String(1000 + Math.floor(Math.random() * 9000));
const picture = join(folder, 'number.png');
execFileSync('python', ['-c', `from PIL import Image,ImageDraw,ImageFont
i=Image.new('RGB',(640,360),'white');d=ImageDraw.Draw(i);d.text((120,110),'${code}',fill='black',font=ImageFont.truetype('arial.ttf',150));i.save(r'${picture}')`]);
writeFileSync(join(engine, 'agent/mcp_bridge.py'), `import sys,json,base64
sys.stdin.reconfigure(encoding='utf-8'); sys.stdout.reconfigure(encoding='utf-8')
LOG=r'${log}'
def note(x):
    with open(LOG,'a',encoding='utf-8') as f: f.write(json.dumps(x)+'\\n')
note({'event':'start'})
for line in sys.stdin:
    m=json.loads(line)
    if m['method']=='initialize': r={'protocolVersion':'2025-06-18','capabilities':{'tools':{}},'serverInfo':{'name':'x','version':'1'}}
    elif m['method']=='tools/call':
        p=m['params']; n=p['name']; note({'event':'call','tool':n,'args':p['arguments']})
        t={'take_control':'Control acquired.','list_windows':'1 windows open:\\n  Test window  640x360',
           'find_controls':'Test window - 2 controls\\n  EditControl  Kod\\n  ButtonControl  Gönder','click':"Clicked %r (invoke)."%p['arguments'].get('name')}.get(n,'Done.')
        c=[{'type':'text','text':t}]
        if n=='screenshot': c=[{'type':'image','mimeType':'image/png','data':base64.b64encode(open(r'${picture}','rb').read()).decode()},{'type':'text','text':'Screenshot of the window.'}]
        r={'content':c}
    else: continue
    print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':r}),flush=True)
note({'event':'exit'})
`);
writeFileSync(join(folder, 'computer-control.json'), JSON.stringify({ enabled: false, folder: engine }));
const events = () => { try { return readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
const clearLog = () => rmSync(log, { force: true });

const port = 12000 + Math.floor(Math.random() * 2000);
const host = spawn(join(root, 'src-tauri/target/debug/examples/computer_validation.exe'), [folder], {
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, stdio: 'ignore' });
let browser;
try {
  await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; } }, { timeout: 30000 }).toBe(true);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  let page;
  await expect.poll(() => !!(page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('computer-fixture'))), { timeout: 20000 }).toBe(true);
  // The window is hidden, so animation frames (Playwright's default polling) never run.
  await page.waitForFunction(() => !!window.fixture, null, { timeout: 30000, polling: 100 });
  const peers = {};
  for (const id of ['claude', 'codex', 'antigravity']) peers[id] = await page.evaluate(id => window.fixture.invoke('fixture_peer', { id }), id);
  let next = 0;
  const rpc = async (id, method, params = {}) => (await (await fetch(peers[id].url, { method: 'POST',
    headers: { authorization: `Bearer ${peers[id].token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++next, method, params }) })).json()).result;
  const call = async (id, name, args = {}) => { const r = await rpc(id, 'tools/call', { name, arguments: args }); return { error: r.isError, text: r.content.map(c => c.text ?? `[${c.type}]`).join('\n') }; };
  const toolNames = async id => (await rpc(id, 'tools/list')).tools.map(t => t.name).filter(n => n.startsWith('computer_'));
  const dialog = page.getByRole('dialog', { name: 'Computer control request' });
  // The small window above other apps is a page of its own.
  const popups = () => browser.contexts().flatMap(c => c.pages()).filter(p => p.url().includes('ask.html'));
  const popup = async text => {
    let found;
    await expect.poll(async () => {
      for (const p of popups()) if (await p.getByText(text).first().isVisible().catch(() => false)) found = p;
      return !!found;
    }, { timeout: 15000 }).toBe(true);
    return found;
  };
  const noPopup = () => expect.poll(() => popups().length, { timeout: 5000 }).toBe(0);

  expect(await toolNames('claude')).toEqual([]);
  expect((await call('claude', 'computer_start', { purpose: 'x' })).text).toContain('switched off');
  // The box follows the saved setting, so it changes a moment after the click.
  await page.getByRole('checkbox').click();
  await expect(page.getByRole('checkbox')).toBeChecked();
  await expect.poll(() => toolNames('claude')).toHaveLength(14);
  const restartNotice = page.getByRole('status').filter({ hasText: 'already open need a restart' });
  await expect(restartNotice).toContainText('choose ☰ → Hibernate panel, then Wake panel. The conversation');
  await page.screenshot({ path: join(shots, 'settings-on.png') });
  await page.getByRole('checkbox').click();
  await expect(restartNotice).toHaveCount(0);
  await expect.poll(() => toolNames('claude')).toEqual([]);
  await page.getByRole('checkbox').click();
  await expect.poll(() => toolNames('claude')).toHaveLength(14);
  console.log('PASS the tools appear only after the setting is switched on, and it says what open panels need');

  let asked = call('claude', 'computer_start', { purpose: 'Fill the test form' });
  await expect(dialog).toContainText('Let Project claude use your computer?');
  await expect(dialog).toContainText('Fill the test form');
  await expect(dialog.getByRole('button', { name: 'Don’t allow' })).toBeFocused();
  await page.screenshot({ path: join(shots, 'request.png') });
  // TesaWorks is not in front here, so the request is also shown above the other apps.
  await (await popup('Let Project claude use your computer?')).screenshot({ path: join(shots, 'popup-request.png') });
  expect((await call('codex', 'computer_start', { purpose: 'me too' })).text).toContain('already waiting');
  // Coming back to TesaWorks leaves only the request in the window itself.
  const front = value => page.evaluate(front => window.fixture.invoke('fixture_front', { front }), value);
  await front(true);
  await noPopup();
  await expect(dialog).toBeVisible();
  await front(false);
  await popup('Let Project claude use your computer?');
  await front(true);
  await noPopup();
  await page.keyboard.press('Escape');
  expect(await asked).toMatchObject({ error: true, text: expect.stringContaining('did not allow') });
  expect(events()).toEqual([]);
  await noPopup();
  // A request while TesaWorks is in front never opens the small window.
  asked = call('claude', 'computer_start', { purpose: 'Asked in front' });
  await expect(dialog).toContainText('Asked in front');
  await page.waitForTimeout(1500);
  expect(popups()).toHaveLength(0);
  await page.keyboard.press('Escape');
  expect(await asked).toMatchObject({ error: true });
  await front(false);
  console.log('PASS declining starts nothing, and a request is shown in one place only');

  asked = call('claude', 'computer_start', { purpose: 'Fill the test form' });
  await (await popup('Fill the test form')).getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await asked).text).toContain('computer_controls');
  await expect(page.getByRole('status').filter({ hasText: 'controls the computer' })).toContainText('Project claude');
  await page.screenshot({ path: join(shots, 'in-use.png') });
  expect(await call('codex', 'computer_start', { purpose: 'me too' })).toMatchObject({ error: true, text: expect.stringContaining('in use by the panel "Project claude"') });
  expect((await call('codex', 'computer_click', { window: 'Test window', name: 'Gönder' })).error).toBe(true);
  expect((await call('claude', 'computer_screenshot')).text).toContain('[image]');
  expect((await call('claude', 'computer_type', { window: 'Test window', text: 'ığüşöç' })).error).toBe(false);
  expect(events().filter(e => e.event === 'start')).toHaveLength(1);
  await expect(dialog).toHaveCount(0);
  await noPopup();

  // A code: typed into the field by TesaWorks, and the agent never reads it.
  clearLog();
  asked = call('claude', 'computer_ask', { question: 'The code sent to your phone for Test window', window: 'Test window', field: 'Kod' });
  let small = await popup('The code sent to your phone');
  await expect(small.getByText('The agent is not told what you entered')).toBeVisible();
  await expect(small.getByRole('button', { name: 'Enter it' })).toBeDisabled();
  await small.getByRole('textbox').fill('482913');
  await small.screenshot({ path: join(shots, 'popup-code.png') });
  await small.getByRole('textbox').press('Enter');
  let said = await asked;
  expect(said.error).toBe(false);
  expect(said.text).not.toContain('482913');
  expect(events().map(e => e.tool)).toEqual(['user_answered', 'do_steps', 'find_controls']);
  expect(JSON.parse(events()[1].args.steps)).toEqual([{ do: 'set', name: 'Kod', value: '482913' }]);
  await noPopup();

  asked = call('claude', 'computer_ask', { question: 'Which address should it go to?', choices: ['Home', 'Office'] });
  small = await popup('Which address');
  await small.screenshot({ path: join(shots, 'popup-choices.png') });
  // The window may answer and nothing else, and no other page may answer for it.
  const forbidden = await small.evaluate(async () => Promise.all(['computer_control_configure', 'computer_control_status', 'computer_control_stop', 'fixture_peer']
    .map(c => window.__TAURI_INTERNALS__.invoke(c, { enabled: true, folder: '', id: 'claude' }).then(() => 'allowed', e => String(e)))));
  expect(forbidden.every(r => r.includes('cannot call'))).toBe(true);
  await small.getByRole('button', { name: 'Office' }).click();
  expect((await asked).text).toContain('Office');
  asked = call('claude', 'computer_ask', { question: 'Please solve the picture puzzle', window: 'Test window' });
  await (await popup('picture puzzle')).getByRole('button', { name: 'I did it in the app' }).click();
  expect((await asked).text).toContain('did it themselves');
  asked = call('claude', 'computer_ask', { question: 'Anything else?' });
  await (await popup('Anything else?')).keyboard.press('Escape');
  expect((await asked).text).toContain('without an answer');
  expect(await call('codex', 'computer_ask', { question: 'Me too?' })).toMatchObject({ error: true });
  await noPopup();
  // Stop while a question is open.
  asked = call('claude', 'computer_ask', { question: 'Still there?' });
  await popup('Still there?');
  console.log('PASS questions: a code goes into its field unseen, choices, done by hand, skipped');

  await page.getByRole('button', { name: 'Stop' }).click();
  expect((await asked).text).toContain('STOP');
  await noPopup();
  await expect.poll(() => events().at(-1).event).toBe('exit');
  expect((await call('claude', 'computer_windows')).text).toContain('computer_start first');
  console.log('PASS one panel at a time; Stop ends the engine and the access');

  const task = 'Do this small task only with the computer_ tools (MCP server with panel tools). Do not use a shell or read files. '
    + 'Ask for the computer. Take a screenshot of the window "Test window"; it shows a 4-digit number. Click the control "Kod" in that window, '
    + 'type the number there, click "Gönder", then give the computer back. Reply with only the number.';
  const run = {
    claude: () => {
      const config = join(folder, 'claude-mcp.json');
      writeFileSync(config, JSON.stringify({ mcpServers: { panels: { type: 'http', url: peers.claude.url, headers: { Authorization: `Bearer ${peers.claude.token}` } } } }));
      return ['claude', ['-p', '--model', 'haiku', '--strict-mcp-config', '--mcp-config', config, '--allowedTools', 'mcp__panels'], {}];
    },
    codex: () => ['codex', ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-c', 'model_reasoning_effort="low"',
      '-c', `mcp_servers.panels.url="${peers.codex.url}"`, '-c', 'mcp_servers.panels.bearer_token_env_var="TEST_PANEL_TOKEN"',
      '-c', 'mcp_servers.panels.default_tools_approval_mode="approve"', '-'], { TEST_PANEL_TOKEN: peers.codex.token }],
    antigravity: () => {
      const rules = join(folder, 'agy.json');
      const config = JSON.parse(readFileSync(join(homedir(), '.gemini/config/mcp_config.json'), 'utf8')).mcpServers;
      const server = Object.keys(config).find(n => n.startsWith('tessera'));
      const names = ['start', 'stop', 'windows', 'controls', 'click', 'type', 'key', 'steps', 'focus', 'open', 'screenshot', 'read_text'];
      writeFileSync(rules, JSON.stringify({ permissions: { allow: names.map(n => `mcp(${server}/computer_${n})`) } }));
      return ['agy', ['--no-server', '--settings', rules, '--print-timeout', '150s', '-p', task],
        { TESSERA_PANEL_BUS_URL: peers.antigravity.url, TESSERA_PANEL_BUS_TOKEN: peers.antigravity.token }];
    },
  };
  for (const id of clis) {
    clearLog();
    const [command, args, env] = run[id]();
    const quoted = args.map(a => /[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a).join(' ');
    const began = Date.now();
    const cli = spawn(`${command} ${quoted}`, { cwd: folder, shell: true, windowsHide: true, env: { ...process.env, ...env } });
    let out = '', err = '';
    cli.stdout.on('data', d => out += d); cli.stderr.on('data', d => err += d);
    cli.stdin.end(id === 'antigravity' ? '' : task);
    const done = new Promise(resolve => cli.on('close', resolve));
    const limit = setTimeout(() => { try { execFileSync('taskkill', ['/PID', String(cli.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ } }, 170000);
    const allowed = dialog.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 160000 }).then(() => true, () => false);
    await Promise.race([done, allowed]);
    await done; clearTimeout(limit);
    const calls = events().filter(e => e.event === 'call'), used = calls.map(c => c.tool);
    const typed = JSON.stringify(calls.filter(c => c.tool === 'do_steps')).includes(code);
    const ok = used.includes('screenshot') && typed && out.includes(code) && JSON.stringify(calls).includes('G\u00f6nder') && events().at(-1)?.event === 'exit';
    console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${used.join(' > ') || 'no calls'} (${Math.round((Date.now() - began) / 1000)} s); expected ${code}, answered ${out.trim().slice(-80)}`);
    if (!ok) { process.exitCode = 1; console.log(err.slice(-1200)); }
    await page.evaluate(() => window.fixture.invoke('computer_control_stop'));
  }
  await page.evaluate(() => window.fixture.invoke('fixture_exit')).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  if (host.exitCode === null) host.kill();
  await new Promise(resolve => setTimeout(resolve, 800));
  // A CLI's own helper can keep its working folder open a little longer.
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 }); } catch { console.log(`left behind: ${folder}`); }
}

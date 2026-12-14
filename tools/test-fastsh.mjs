// Start Vite at 127.0.0.1:1420, build --example fastsh_validation, then run this file.
// Uses a disposable installation and no model, credential, or agent CLI.
import { chromium, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'tesaworks-fastsh-test-'));
const home = join(root,'codex-profile');
await mkdir(home);
// Exercise checksum failure and recovery without touching the real install.
const cache = join(root,'fastsh','1.4.3',process.arch === 'arm64' ? 'arm64' : 'x86_64');
await mkdir(cache,{recursive:true});
await writeFile(join(cache,'fastsh.exe'),'invalid cached release');
const port = 12000 + Math.floor(Math.random() * 3000);
const fixture = fileURLToPath(new URL('../src-tauri/target/debug/examples/fastsh_validation.exe', import.meta.url));
const child = spawn(fixture, [root], {
  windowsHide: true,
  stdio: ['ignore','ignore','pipe'],
  env: {...process.env, CODEX_HOME:home, OPENAI_API_KEY:'', CODEX_API_KEY:'', WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port + ' --disable-background-timer-throttling'},
});
const exit = new Promise(resolve => child.once('exit', resolve));
let browser, page, stderr = '', lastPid;
child.stderr.on('data', chunk => { stderr += chunk; });
function running(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
try {
  await expect.poll(async () => {
    try { return (await fetch('http://127.0.0.1:' + port + '/json/version')).ok; }
    catch { return false; }
  }, {timeout:30000}).toBe(true);
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  await expect.poll(() => {
    page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('fastsh-fixture'));
    return !!page;
  }, {timeout:20000}).toBe(true);
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => {console.error(String(e.stack).slice(0,400)); errors.push(e.message);});
  page.on('console', msg => { if(msg.type()==='error') console.error(msg.text().slice(0,250)); });
  page.on('response', res => { if(res.status()>=400) console.error(res.url().slice(0,220),res.status()); });
  await page.reload();
  const status = () => page.evaluate(() => window.invokeFixture('fastsh_status'));
  const register = (id,allow=true) => page.evaluate(args => window.invokeFixture('fixture_panel', args), {id,allow});
  const rpc = (panel,id,method,params={},headers={}) => fetch(panel.url+'/'+id, {
    method: 'POST',
    headers:{'Content-Type':'application/json', Authorization:'Bearer '+panel.token,...headers},
    body: JSON.stringify({jsonrpc:'2.0',id:7,method,params}),
  });
  const query = async (...args) => {
    const res = await rpc(...args);
    expect(res.status).toEqual(200);
    const body = await res.json();
    expect(body.id).toBe(7);
    return body.result;
  };
  const cmd = {name:'run',arguments:{cmd:'cat sample.txt'}};
  const open = () => page.getByRole('button', {name:/Performance/}).click();
  await open();
  const enable = page.getByRole('switch', {name:'Enable Fastsh'});
  const prefer = page.getByRole('switch', {name:'Prefer Fastsh'});
  await expect(enable).toBeChecked();
  await expect(prefer).toBeChecked();
  const updates = page.getByRole('switch',{name:'Check for updates at startup'});
  await expect(updates).toBeChecked();
  await expect(page.locator('.fastsh-state')).toHaveText('Running',{timeout:100000});
  const first = await status();
  expect(running(first.pid)).toBe(true);
  const benchmark = page.getByRole('button', {name:'Benchmark Fastsh'});
  await benchmark.click();
  await expect(page.getByRole('button', {name:'Running benchmark…'})).toBeDisabled();
  await expect(page.evaluate(()=>window.invokeFixture('fastsh_benchmark'))).rejects.toThrow(/already running/);
  await expect(page.locator('.fastsh-results b')).toHaveCount(3, {timeout:60000});
  const times = await page.locator('.fastsh-results b').allTextContents();
  expect(times.every(t=>parseFloat(t)>0 && t.endsWith(' ms'))).toBe(true);
  expect(await status()).toMatchObject({calls:0,commands:0,active:0,failed:0,elapsedMs:0});
  console.log('PASS PowerShell, Fastsh, Fastsh batch medians', times);
  expect((await readFile(join(cache,'fastsh.exe'))).subarray(0,2).toString()).toBe('MZ');
  const claude = await register('claude'), openCode = await register('opencode'), agy = await register('agy');
  const codex = await register('codex');
  expect((await rpc(claude,'opencode','tools/list')).status).toBe(401);
  expect((await rpc(claude,'claude','tools/list',{}, {Origin:'https://example.org'})).status).toBe(403);
  const init = await query(claude,'claude','initialize',{protocolVersion:'2025-06-18'});
  expect(init.instructions).toContain('Prefer Fastsh');
  expect((await query(claude,'claude','tools/list')).tools.map(t=>t.name)).toEqual(['run','run_batch']);
  const bridge = (await query(agy,'agy','tools/list')).tools.map(t=>t.name);
  expect(bridge).toEqual(expect.arrayContaining(['list_panels','fastsh_run','fastsh_run_batch']));
  // A disconnected Codex thread has no effective permission snapshot.
  expect((await query(codex,'codex','tools/call',cmd)).isError).toBe(true);
  const calls = await Promise.all([
    query(claude,'claude','tools/call',cmd),
    query(openCode,'opencode','tools/call',{name:'run_batch',arguments:{cmds:['pwd','cat sample.txt']}}),
    query(agy,'agy','tools/call',{...cmd,name:'fastsh_run'}),
  ]);
  for (const [i,name] of ['claude','opencode','agy'].entries()) {
    expect(calls[i].content[0].text).toContain('hello-'+name);
  }
  await register('claude',false);
  expect((await query(claude,'claude','tools/list')).tools).toEqual([]);
  expect((await query(claude,'claude','tools/call',cmd)).isError).toBe(true);
  expect((await status()).commands).toBe(4);
  // Mirror agy's stdio connection using the exact production bridge.
  const bridgeReply = execFileSync(fixture,['--panel-mcp-bridge'],{
    input:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:27,params:{...cmd,name:'fastsh_run'}})+'\n',
    encoding:'utf8',windowsHide:true,timeout:15000,
    env:{...process.env,TESSERA_PANEL_BUS_URL:agy.url+'/agy',TESSERA_PANEL_BUS_TOKEN:agy.token}
  });
  expect(JSON.parse(bridgeReply).result.content[0].text).toContain('hello-agy');
  if (process.argv.includes('--claude')) {
    const profile = join(root,'claude-profile');
    await mkdir(profile);
    await register('claude');
    const server = {type:'http',url:claude.url+'/claude',headers:{Authorization:'Bearer '+claude.token}};
    await writeFile(join(profile,'.claude.json'),JSON.stringify({mcpServers:{'tesaworks-fastsh':server}}));
    const list = execFileSync('claude.exe',['mcp','list'],{
      cwd:join(root,'claude'),encoding:'utf8',windowsHide:true,timeout:20000,
      env:{...process.env,CLAUDE_CONFIG_DIR:profile,USERPROFILE:profile,HOME:profile,
        ANTHROPIC_API_KEY:'',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'}
    });
    expect(list).toMatch(/tesaworks-fastsh[^\n]+Connected/i);
    console.log('PASS real Claude Code MCP health check using a disposable profile.');
  }
  await page.evaluate(()=>window.invokeFixture('panel_hibernation_restore',{ids:['opencode']}));
  expect((await query(openCode,'opencode','tools/call',cmd)).isError).toBe(true);
  await page.evaluate(()=>window.invokeFixture('panel_wake',{id:'opencode'}));
  if (process.argv.includes('--codex')) {
    const reply = await page.evaluate(()=>window.invokeFixture('fixture_codex'));
    expect(JSON.stringify(reply)).toContain('hello-codex');
    console.log('PASS real Codex app-server tool call with an empty profile.');
  }
  await updates.click();
  await expect(updates).not.toBeChecked();
  await prefer.click();
  await expect(prefer).not.toBeChecked();
  expect((await query(openCode,'opencode','initialize')).instructions).not.toContain('Prefer Fastsh');
  await page.locator('summary').click();
  await page.screenshot({path:join(tmpdir(),'tesaworks-fastsh-test.png')});
  await enable.click();
  await expect(enable).not.toBeChecked();
  await expect(prefer).toBeDisabled();
  await expect(benchmark).toBeDisabled();
  await expect(page.evaluate(()=>window.invokeFixture('fastsh_benchmark'))).rejects.toThrow(/Start Fastsh/);
  await expect.poll(()=>running(first.pid)).toBe(false);
  expect((await query(openCode,'opencode','tools/call',cmd)).isError).toBe(true);
  expect((await query(agy,'agy','tools/list')).tools.some(t=>t.name.startsWith('fastsh_'))).toBe(false);
  const persisted = JSON.parse(await readFile(join(root,'fastsh','settings.json'),'utf8'));
  expect(persisted).toEqual({enabled:false,prefer:false,checkUpdates:false});
  await page.reload();
  await open();
  await expect(enable).not.toBeChecked();
  await enable.click();
  await expect(page.locator('.fastsh-state')).toHaveText('Running',{timeout:10000});
  await expect(prefer).not.toBeChecked();
  lastPid = (await status()).pid;
  expect(lastPid).not.toBe(first.pid);
  expect((await query(openCode,'opencode','tools/call',cmd)).content[0].text).toContain('hello-opencode');
  // The PID belongs exclusively to the test host's disposable installation.
  process.kill(lastPid);
  await expect.poll(async()=> {
    const now=await status();
    return !!now.pid && now.pid!==lastPid;
  },{timeout:20000}).toBe(true);
  lastPid=(await status()).pid;
  expect((await query(openCode,'opencode','tools/call',cmd)).content[0].text).toContain('hello-opencode');
  await page.getByRole('button',{name:'Check for updates'}).click();
  await expect(page.locator('.fastsh-update [role=status]')).toHaveText(/Up to date|GitHub release/,{timeout:25000});
  expect(errors).toEqual([]);
} catch (e) {
  console.error(stderr.slice(-450),page?.url(),(await page?.content().catch(()=>''))?.slice(-650),await page?.locator('body').innerText().catch(()=> ''));
  throw e;
} finally {
  if (page) await page.evaluate(()=>window.invokeFixture('fixture_exit')).catch(()=>{});
  await browser?.close().catch(()=>{});
  if (child.exitCode === null) {
    await Promise.race([exit,new Promise(r=>setTimeout(r,4000))]);
    if (child.exitCode === null) child.kill();
  }
  await exit;
  if (lastPid) await expect.poll(()=>running(lastPid)).toBe(false);
  await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:500});
}
console.log('PASS native settings, isolation, MCP routing, command results, disable, re-enable, update check and shutdown.');

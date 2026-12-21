// Run with Vite on port 1420 and the html_plugin_validation example built.
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'Contextle test ö-'));
// Real sandboxed WebView2 game packages, isolated from the user's TesaWorks profile.
import {chromium,expect} from '@playwright/test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
const exe=fileURLToPath(new URL('../src-tauri/target/debug/examples/html_plugin_validation.exe',import.meta.url));
let child,browser,page,port=9850+Math.floor(Math.random()*100),stderr='';
const errors=[];
const invoke=(command,args={})=>page.evaluate(({command,args})=>window.htmlTest.invoke(command,args),{command,args});
async function probe(id,expression){const r=await invoke('validation_eval',{id,expression});if(!r.ok)throw Error(r.error);return r.value;}
async function launch(){
 port++;child=spawn(exe,[],{windowsHide:true,stdio:['ignore','ignore','pipe'],env:{...process.env,CONTEXTLE_TEST_HOME: home,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`}});child.stderr.on('data',d=>stderr+=d);console.log('Owned games validation PID',child.pid);
 await expect.poll(async()=>{try{return(await fetch(`http://127.0.0.1:${port}/json/version`)).ok;}catch{return false;}},{timeout:25000}).toBe(true);
 browser=await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
 await expect.poll(()=>{page=browser.contexts().flatMap(c=>c.pages()).find(p=>p.url().includes('html-plugin-fixture.html'));return !!page;},{timeout:20000}).toBe(true);
 page.on('pageerror',e=>errors.push(e.message));await page.waitForFunction(()=>!!window.htmlTest);
}

async function finish() {
  if (page) await invoke('validation_exit').catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (child?.exitCode === null) {
    await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 5000))]);
    if (child.exitCode === null) child.kill();
  }
}

const plugin = 'html-tessera.game-contextle';
const deny = {network:[], panels:[], targets:[]};
try {
  await launch();
  await invoke('html_plugin_set_enabled',{plugin,enabled:true});
  await invoke('html_plugin_permissions',{plugin,grants:deny});
  await page.evaluate(name=>window.htmlTest.plugins.getState().setPluginRemoved(name,false),plugin);
  await page.getByRole('button',{name:'Apps',exact:true}).click();
  await page.getByRole('button',{name:'App library…',exact:true}).click();
  await page.getByLabel('App category').selectOption('Games');
  await page.getByRole('button',{name:'Open Contextle',exact:true}).click();
  const id = await page.evaluate(()=>window.htmlTest.layout.getState().activeTabId);
  const run = expression => probe(id,expression);
  const tap = selector => run(`(document.querySelector('${selector}').click(), true)`);
  const source = () => run('document.querySelector("#source span")?.textContent');
  await expect.poll(async()=>source().catch(()=>''),{timeout:25000}).toContain('Word bank');
  const blocked = () => run("TesaWorks.vocabulary.get().then(()=>false, e=>String(e))");
  expect(await blocked()).toContain('Vocabulary access is off');
  await tap('#personalize');
  await tap('#access');
  await page.getByLabel('Allow vocabulary access on this computer').check();
  await page.getByRole('button',{name:'Save permissions'}).click();
  await expect(page.getByLabel('Allow vocabulary access on this computer')).toHaveCount(0);
  await page.getByLabel('Close add-on manager').click();
  expect((await run('TesaWorks.getInfo()')).permissions).toEqual({...deny, vocabulary:true});
  expect(await run('TesaWorks.vocabulary.get()')).toEqual([]);
  await tap('#start-round');
  await expect.poll(()=>run('document.querySelector("#notice").textContent')).toContain('No matching words');
  console.log('PASS native Games, consent through UI, empty profile fallback');
  mkdirSync(join(home,'.codex'));
  writeFileSync(join(home,'.codex','history.jsonl'),JSON.stringify({
    text:'CACHE cache cache. UnknownProject42',ts:Math.floor(Date.now()/1000),session_id:'private-session'
  }));
  expect(await run('TesaWorks.vocabulary.get({days:30,wordLength:5,language:"en",userMessagesOnly:true})'))
    .toEqual([{word:'cache',frequency:3}]);
  await tap('#start-round');
  await expect.poll(source).toContain('My chats');
  for (const key of ['C','A','C','H','E','Enter']) await tap('[data-key="'+key+'"]');
  await expect.poll(()=>run('document.querySelector("#details").textContent')).toContain('3 times');
  await expect.poll(()=>run('TesaWorks.storage.get("contextle-v1",null,"panel").then(s=>s?.record.won)')).toBe(1);
  await invoke('browser_panel_action',{id,action:'reload'});
  await expect.poll(async()=>run('document.querySelector("#record")?.textContent').catch(()=>''),{timeout:10000}).toContain('1 won');
  await invoke('html_plugin_permissions',{plugin,grants:deny});
  expect(await blocked()).toContain('Vocabulary access is off');
  await run('(window.dispatchEvent(new Event("focus")),true)');
  await expect.poll(source).toContain('Word bank');
  expect(errors).toEqual([]);
  console.log('PASS native personalized play, SDK payload, reload and revocation');
} catch(error) {
  console.error(stderr.slice(-1500)); throw error;
} finally {
  await finish();
  rmSync(home,{recursive:true,force:true});
}

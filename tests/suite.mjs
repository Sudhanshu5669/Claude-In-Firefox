// Feature suite against local test pages (no internet needed).
// Run: npm test   (from the repo root or server/)   or   node tests/suite.mjs
// Uses a throwaway browser profile, headless; your own browser is untouched.
import fs from 'node:fs';
import http from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {REAL, REPO, SERVER_ENTRY, setup} from './harness.mjs';

const {WebSocket: WS} = createRequire(path.join(REPO, 'server', 'package.json'))('ws');
const wsOutcome = (port, origin) =>
  new Promise(resolve => {
    const w = new WS(`ws://127.0.0.1:${port}`, {headers: {origin}});
    w.on('open', () => {
      w.close();
      resolve('open');
    });
    w.on('error', () => resolve('refused'));
    setTimeout(() => resolve('timeout'), 3000);
  });
const httpStatus = (port, origin, method = 'POST', urlPath = '/rpc') =>
  new Promise(resolve => {
    const headers = {'content-type': 'application/json', ...(origin ? {origin} : {})};
    const req = http.request({host: '127.0.0.1', port, path: urlPath, method, headers}, res => resolve(res.statusCode));
    req.on('error', () => resolve('error'));
    req.end(method === 'POST' ? JSON.stringify({method: 'listTabs', params: {}}) : undefined);
  });

const WEB = 38990;
const PAY = 38991; // second port = a cross-origin iframe

const PAGE = `<!doctype html><html><head><title>Gap test</title>
<style>#menu #sub{display:none} #menu:hover #sub{display:block} #drop,#dz{width:200px;height:60px;border:2px dashed #888}</style></head><body>
<h1>Gap test</h1>
<main><p>${'Main article content about agents. '.repeat(15)}</p></main>
<nav>NAVONLY footer words</nav>
<x-shop></x-shop>
<iframe src="/frame" style="width:420px;height:90px"></iframe><br>
<iframe src="http://localhost:${PAY}/pay" style="width:420px;height:90px"></iframe><br>
<label><input type="checkbox" id="agree"> I agree</label>
<label>Country <select id="country"><option value="in">India</option><option value="us">United States</option></select></label>
<input id="ctl" placeholder="Controlled field">
<input id="kb" placeholder="Keyboard field" value="hello">
<div contenteditable="true" id="ed" aria-label="Message box" style="border:1px solid #999;min-height:24px"></div>
<div id="menu" tabindex="0" aria-label="Hover menu">Menu<div id="sub"><a href="#x">Hidden item</a></div></div>
<button id="ctx">Right click me</button><div id="ctxmenu" hidden><button>Copy link</button></div>
<button id="dbl">Double me</button><span id="dblout">0</span>
<button id="alerter" onclick="alert('Saved!'); document.body.dataset.confirmed = confirm('Really?')">Alert me</button>
<input type="range" id="vol" min="0" max="100" value="0" style="width:300px" aria-label="Volume">
<div draggable="true" id="card">Card</div><div id="drop">Drop here</div>
<div id="dz" aria-label="Drop files">Files here</div>
<input type="file" id="pick" aria-label="Pick file">
<a href="/report.txt" download>Download report</a> <a href="/app" id="go">Go to app</a> <a href="/app?blank=1" target="_blank">Open in new tab</a>
<form id="sf" action="/app" method="get"><input name="q" id="q" aria-label="Search query"></form>
<div id="late"></div>
<input type="date" id="day" aria-label="Trip day"><input type="time" id="clock" aria-label="Trip time">
<input type="datetime-local" id="moment" aria-label="Trip moment"><input type="month" id="mon" aria-label="Trip month"><input type="week" id="wk" aria-label="Trip week">
<script>
window.pageSecret = 'from-page-world';
customElements.define('x-shop', class extends HTMLElement { constructor(){ super(); const sr = this.attachShadow({mode:'closed'});
  sr.innerHTML = '<button id="sb">Shadow Buy</button>'; sr.getElementById('sb').onclick = () => { document.body.dataset.shadow = 'clicked'; }; } });
let state = '';
const ctl = document.getElementById('ctl');
ctl.addEventListener('input', e => { if (!e.isTrusted) ctl.value = state; else state = ctl.value; });
document.getElementById('ctx').addEventListener('contextmenu', e => { e.preventDefault(); document.getElementById('ctxmenu').hidden = false; });
document.getElementById('dbl').addEventListener('dblclick', () => { document.getElementById('dblout').textContent = 'double'; });
const drop = document.getElementById('drop');
document.getElementById('card').addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'card-1'));
drop.addEventListener('dragover', e => e.preventDefault());
drop.addEventListener('drop', e => { e.preventDefault(); drop.textContent = 'dropped ' + e.dataTransfer.getData('text/plain'); });
const dz = document.getElementById('dz');
dz.addEventListener('dragover', e => e.preventDefault());
dz.addEventListener('drop', e => { e.preventDefault(); dz.textContent = 'file ' + (e.dataTransfer.files[0] && e.dataTransfer.files[0].name); });
document.getElementById('pick').addEventListener('change', e => { document.body.dataset.picked = e.target.files[0].name + ':' + e.target.files[0].size; });
addEventListener('message', e => { document.body.dataset['pay' + e.data.k] = e.data.v; });
console.log('boot ok'); console.error('boom-error');
fetch('/api/items?x=1'); fetch('/missing');
setTimeout(() => { document.getElementById('late').textContent = 'LATE TEXT'; }, 1500);
</script></body></html>`;
const FRAME = `<!doctype html><body style="margin:0"><input placeholder="Frame email"><button onclick="document.body.dataset.ok=1">Frame OK</button></body>`;
const PAYFRAME = `<!doctype html><title>Pay</title><body style="margin:0">
<input placeholder="Card number" oninput="parent.postMessage({k:'card',v:this.value},'*')">
<button onclick="parent.postMessage({k:'paid',v:'yes'},'*')">Pay now</button></body>`;
const APP = `<!doctype html><html><head><title>App</title><style>body{margin:0;overflow:hidden}#panel{position:fixed;inset:0;overflow:auto}</style></head><body><div id="panel"><div style="height:5000px">Tall panel</div></div></body></html>`;

const web = http
  .createServer((req, res) => {
    const u = req.url.split('?')[0];
    res.setHeader('content-type', 'text/html');
    if (u === '/') return res.end(PAGE);
    if (u === '/frame') return res.end(FRAME);
    if (u === '/app') return res.end(APP);
    if (u === '/report.txt') {
      res.setHeader('content-type', 'text/plain');
      res.setHeader('content-disposition', 'attachment; filename="report.txt"');
      return res.end('report body');
    }
    if (u === '/api/items') {
      res.setHeader('content-type', 'application/json');
      return res.end('{"items":[1,2,3]}');
    }
    res.statusCode = 404;
    res.end('nope');
  })
  .listen(WEB);
const pay = http.createServer((req, res) => res.end(PAYFRAME)).listen(PAY);
const BASE = `http://127.0.0.1:${WEB}`;

const t = await setup({name: 'suite'});
const {tool, check, userPage, outDir} = t;
const upFile = path.join(outDir, 'upload-me.txt');
fs.mkdirSync(outDir, {recursive: true});
fs.writeFileSync(upFile, 'hi');

const evalWith = toolFn => async expression => {
  const r = await toolFn('pilot_eval', {expression}, {quiet: true});
  try {
    return JSON.parse(r.txt.split('\n')[0]);
  } catch {
    return r.txt;
  }
};
const ev = evalWith(tool);
const step = async (name, fn) => {
  try {
    await fn();
  } catch (err) {
    check(name, false, `threw ${err.message}`);
  }
};
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise(r => setTimeout(r, 150));
  }
};

let ok = false;
let other = null;
try {
  if (!REAL) await userPage.goto('about:blank');
  const started = await tool('pilot_start', {initialUrl: `${BASE}/`});
  console.log(`  ${started.txt.split('\n')[0]}`);
  check('pilot_start connects and opens the page', !started.error && /Connected to/.test(started.txt), started.txt.slice(0, 120));
  if (!REAL) await userPage.bringToFront();

  // --- reading
  const s = await tool('pilot_snapshot', {});
  check('closed shadow DOM button listed', /Shadow Buy/.test(s.txt));
  check('same-origin iframe input listed', /Frame email/.test(s.txt));
  check('checkbox state shown', /I agree.*unchecked/.test(s.txt));
  check('select shows chosen option', /="India"/.test(s.txt));
  const frameLine = s.txt.split('\n').find(l => /\[f\d+\] iframe/.test(l)) || '';
  check('cross-origin iframe summarised in one line', /controls; pilot_snapshot frame=f\d+/.test(frameLine), frameLine.trim());
  const fid = (/\[(f\d+)\]/.exec(frameLine) || [])[1];
  await step('snapshot frame=', async () => {
    const fs_ = await tool('pilot_snapshot', {frame: fid});
    check('snapshot frame= lists the iframe controls', /Card number/.test(fs_.txt) && /f\d+:e\d+/.test(fs_.txt));
  });
  const q = await tool('pilot_snapshot', {query: 'country'});
  check('query finds select', /Country/.test(q.txt) && q.txt.split('\n').length < 8);
  const qc = await tool('pilot_snapshot', {query: 'card number'});
  check('query searches cross-origin iframes', /\[f\d+:e\d+\].*Card number/.test(qc.txt));
  const few = await tool('pilot_snapshot', {maxElements: 3});
  check('truncated snapshot says there is more', /more elements/.test(few.txt));

  // --- clicking and typing
  await tool('pilot_click', {text: 'Shadow Buy', snapshot: 'none'});
  check('click inside closed shadow root', (await ev('document.body.dataset.shadow')) === 'clicked');
  const miss = await tool('pilot_click', {text: 'Shadow Buyy', snapshot: 'none'});
  check('not found suggests closest controls', miss.error && /Closest: \[e\d+\].*Shadow Buy/.test(miss.txt), miss.txt.slice(0, 120));
  await tool('pilot_fill', {text: 'Frame email', value: 'a@b.co'});
  check('fill inside same-origin iframe', (await ev("document.querySelector('iframe').contentDocument.querySelector('input').value")) === 'a@b.co');
  await tool('pilot_fill', {text: 'Card number', value: '4242'});
  check('fill inside cross-origin iframe', await until(async () => (await ev('document.body.dataset.paycard')) === '4242'));
  await tool('pilot_click', {text: 'Pay now', snapshot: 'none'});
  check('click inside cross-origin iframe', await until(async () => (await ev('document.body.dataset.paypaid')) === 'yes'));
  await tool('pilot_fill', {text: 'I agree', value: 'true'});
  check('checkbox via fill', (await ev("document.getElementById('agree').checked")) === true);
  await tool('pilot_fill', {text: 'Country', value: 'United States'});
  check('select by option text', (await ev("document.getElementById('country').value")) === 'us');
  await tool('pilot_fill', {text: 'Controlled field', value: 'typed for real'});
  check('typing reaches the page as trusted input', (await ev("document.getElementById('ctl').value")) === 'typed for real');
  await tool('pilot_fill', {text: 'Message box', value: 'hello editor'});
  check('contenteditable', (await ev("document.getElementById('ed').innerText.trim()")) === 'hello editor');
  await tool('pilot_click', {selector: '#kb', snapshot: 'none'});
  await tool('pilot_press', {key: 'ctrl+a Backspace'});
  check('ctrl+a Backspace', (await ev("document.getElementById('kb').value")) === '');
  await tool('pilot_fill', {value: 'no target'});
  check('type into focused element', (await ev("document.getElementById('kb').value")) === 'no target');
  await tool('pilot_press', {key: 'Backspace', repeat: 3});
  check('key repeat', (await ev("document.getElementById('kb').value")) === 'no tar');
  const h = await tool('pilot_click', {text: 'Hover menu', hover: true});
  check('hover reveals a CSS :hover submenu', /Hidden item/.test(h.txt), h.txt.split('\n').slice(-3).join(' | '));
  await tool('pilot_click', {selector: '#ctx', button: 'right', snapshot: 'none'});
  check('right click custom menu', (await ev("document.getElementById('ctxmenu').hidden")) === false);
  await tool('pilot_click', {selector: '#dbl', clicks: 2, snapshot: 'none'});
  check('double click', (await ev("document.getElementById('dblout').textContent")) === 'double');
  await step('drag slider', async () => {
    const box = await ev("(() => { const r = document.getElementById('vol').getBoundingClientRect(); return [r.left + 4, r.top + r.height / 2, r.right - 4]; })()");
    await tool('pilot_drag', {from: `${box[0]},${box[1]}`, to: `${box[2]},${box[1]}`, snapshot: 'none'});
    check('drag slider', Number(await ev("document.getElementById('vol').value")) > 80);
  });
  await tool('pilot_drag', {from: '#card', to: '#drop', snapshot: 'none'});
  check('HTML5 drag and drop', (await ev("document.getElementById('drop').textContent")) === 'dropped card-1');
  await tool('pilot_upload', {selector: '#dz', filePaths: [upFile]});
  check('drop files on a drop zone', (await ev("document.getElementById('dz').textContent")) === 'file upload-me.txt');
  await tool('pilot_upload', {selector: '#pick', filePaths: [upFile]});
  check('file input upload', (await ev('document.body.dataset.picked')) === 'upload-me.txt:2');
  const coords = await ev("(() => { const r = document.getElementById('dbl').getBoundingClientRect(); return [r.left + r.width/2, r.top + r.height/2]; })()");
  await ev("document.getElementById('dbl').onclick = () => { document.getElementById('dblout').textContent = 'xy'; }; 1");
  await tool('pilot_click', {x: coords[0], y: coords[1], snapshot: 'none'});
  check('click at x,y', (await ev("document.getElementById('dblout').textContent")) === 'xy');
  const al = await tool('pilot_click', {text: 'Alert me'});
  check('alert/confirm answered and reported', /alert: Saved! \(accepted\)/.test(al.txt) && (await ev('document.body.dataset.confirmed')) === 'true', al.txt.split('\n').slice(0, 4).join(' | '));

  // --- downloads
  await tool('pilot_click', {text: 'Download report', snapshot: 'none'});
  const dl = await tool('pilot_downloads', {wait: true, timeout: 10000});
  check('download reported with saved path', /complete .*report.*\.txt/.test(dl.txt), dl.txt.split('\n')[0]);
  const saved = /^complete (.*report[^\\/]*\.txt) /m.exec(dl.txt)?.[1];
  if (REAL && saved && fs.existsSync(saved)) fs.rmSync(saved);

  // --- page data
  check('eval REPL with const + await', (await ev("const a = await fetch('/api/items').then(r => r.json()); a.items.length")) === 3);
  check('eval sees page globals', (await ev('window.pageSecret')) === 'from-page-world');
  const r1 = await tool('pilot_read', {});
  check('read prefers main content', /Main article/.test(r1.txt) && !/NAVONLY/.test(r1.txt));
  const r2 = await tool('pilot_read', {find: 'NAVONLY'});
  check('read find scans whole page', /NAVONLY/.test(r2.txt));
  const c = await tool('pilot_logs', {});
  check('console captured from page load', /log: boot ok/.test(c.txt), c.txt.slice(0, 120));
  const ce = await tool('pilot_logs', {onlyErrors: true});
  check('console errors', /boom-error/.test(ce.txt) && !/boot ok/.test(ce.txt));
  const n = await tool('pilot_logs', {kind: 'network', pattern: 'api|missing'});
  check('network requests from page load', /200 GET xhr .*api\/items/.test(n.txt) && /404 GET/.test(n.txt), n.txt.slice(0, 160));
  await ev("document.getElementById('late').textContent = ''; setTimeout(() => { document.getElementById('late').textContent = 'LATE TEXT'; }, 1200); 1");
  const w = await tool('pilot_wait', {text: 'LATE TEXT', snapshot: 'none'});
  check('wait for text', /^ok/.test(w.txt));

  // --- capture
  const shot = await tool('pilot_screenshot', {region: [0, 0, 240, 120], inline: true, name: 'zoom'});
  check('region zoom screenshot', /saved/.test(shot.txt) && shot.r.content.some(x => x.type === 'image'));
  const vshot = await tool('pilot_screenshot', {inline: true, name: 'vp'});
  check('screenshot gives click coords', /click coords/.test(vshot.txt));
  const full = await tool('pilot_screenshot', {fullPage: true, name: 'full'});
  check('full page screenshot', /saved .*full\.jpg/.test(full.txt), full.txt);

  // --- navigation
  const nt = await tool('pilot_click', {text: 'Open in new tab'});
  check('target=_blank link opens a new agent tab', /new agent tab \d+/.test(nt.txt), nt.txt.slice(0, 120));
  check('first tab stays current after a new-tab link', (await ev('location.pathname')) === '/');
  const newTabId = Number(/new agent tab (\d+)/.exec(nt.txt)?.[1]);
  if (newTabId) await tool('pilot_close_tab', {tabId: newTabId}, {quiet: true});
  await tool('pilot_fill', {text: 'Search query', value: 'kittens', submit: true});
  check('submit=true submits the form (Enter)', (await ev('location.search')) === '?q=kittens');
  await tool('pilot_navigate', {url: 'back'});
  await tool('pilot_click', {text: 'Go to app', snapshot: 'none'});
  check('click that navigates waits for the new page', (await ev('location.pathname')) === '/app');
  const sc = await tool('pilot_scroll', {direction: 'down'});
  check('scroll falls back to inner panel', (await ev("document.getElementById('panel').scrollTop")) > 0, sc.txt);
  await tool('pilot_scroll', {direction: 'down', x: 300, y: 300});
  check('scroll panel at x,y', (await ev("document.getElementById('panel').scrollTop")) > 600);
  await tool('pilot_navigate', {url: 'back'});
  check('navigate back', (await ev('location.pathname')) === '/');
  const b = await tool('pilot_batch', {
    steps: [
      {action: 'fill', text: 'Keyboard field', value: 'batch'},
      {action: 'hover', text: 'Hover menu'},
      {action: 'wait', text: 'Gap test'},
      {action: 'press', key: 'Escape'},
    ],
  });
  check('batch', !/FAILED/.test(b.txt), b.txt.split('\n').slice(0, 2).join(' | '));

  // --- stealth mode (human pacing)
  await step('stealth mode', async () => {
    await tool('pilot_start', {stealth: true});
    const t0 = Date.now();
    await tool('pilot_fill', {selector: '#kb', value: 'stealth', clear: true, snapshot: 'none'});
    const elapsed = Date.now() - t0;
    check('stealth typing entered correct value', (await ev("document.getElementById('kb').value")) === 'stealth');
    check('stealth typing has human pacing', elapsed >= 300, `${elapsed}ms`);
    const tc = Date.now();
    await tool('pilot_click', {selector: '#dbl', snapshot: 'none'});
    check('stealth click has human dwell time', Date.now() - tc >= 80, `${Date.now() - tc}ms`);
  });

  // --- date and time inputs must get the exact value, however the rest is typed
  const PICKERS = [
    ['day', '2027-03-14'],
    ['clock', '18:45'],
    ['moment', '2027-03-14T18:45'],
    ['mon', '2027-03'],
    ['wk', '2027-W11'],
  ];
  for (const [mode, stealth] of [['stealth', true], ['default', false]]) {
    await step(`date and time inputs (${mode})`, async () => {
      await tool('pilot_start', {stealth});
      await ev("document.querySelectorAll('#day,#clock,#moment,#mon,#wk').forEach(e => { e.value = ''; }); 1");
      const wrong = [];
      for (const [id, value] of PICKERS) {
        await tool('pilot_fill', {selector: `#${id}`, value, snapshot: 'none'});
        const got = await ev(`document.getElementById('${id}').value`);
        if (got !== value) wrong.push(`${id}=${got}`);
      }
      check(`date and time inputs filled (${mode})`, !wrong.length, wrong.join(' '));
    });
  }
  await step('badly formatted date', async () => {
    const bad = await tool('pilot_fill', {selector: '#day', value: '14/03/2027', snapshot: 'none'});
    check('badly formatted date is refused and the field kept', bad.error && /YYYY-MM-DD/.test(bad.txt) && (await ev("document.getElementById('day').value")) === '2027-03-14', bad.txt.slice(0, 120));
  });

  // --- a web page (or another extension) must not be able to drive the bridge
  await ev(
    `await fetch('http://127.0.0.1:${t.port}/rpc', {method: 'POST', body: JSON.stringify({method: 'openTab', params: {url: '${BASE}/app?pwned=1', groupTitle: 'Claude'}})}).then(r => r.status, () => 'blocked')`,
  );
  await new Promise(r => setTimeout(r, 500));
  check('web page cannot call the bridge', !/pwned/.test((await tool('pilot_tabs', {}, {quiet: true})).txt));
  check('bridge rejects web origins', (await httpStatus(t.port, 'https://evil.example')) === 403);
  check('bridge /rpc refuses extension origins too', (await httpStatus(t.port, 'moz-extension://00000000-0000-4000-8000-000000000000')) === 403);
  check('bridge refuses a Chrome extension (ws)', (await wsOutcome(t.port, `chrome-extension://${'a'.repeat(32)}`)) === 'refused');
  check('bridge refuses a web page socket', (await wsOutcome(t.port, 'https://evil.example')) === 'refused');
  const live = await tool('pilot_tabs', {}, {quiet: true});
  check('real extension is connected', !live.error && !/not connected/.test(live.txt), live.txt.slice(0, 80));
  const wsState = await ev(
    `await new Promise(r => { const w = new WebSocket('ws://127.0.0.1:${t.port}'); w.onopen = () => r('open'); w.onerror = () => r('refused'); setTimeout(() => r('timeout'), 3000); })`,
  );
  check('web page cannot pose as the extension', wsState !== 'open', wsState);
  await step('uuid pin', async () => {
    const {spawn} = await import('node:child_process');
    const pinned = '11111111-2222-4333-8444-555555555555';
    const p = spawn(process.execPath, [SERVER_ENTRY], {env: {...process.env, FIREFOX_PILOT_PORT: '38996', FIREFOX_PILOT_EXTENSION_UUIDS: pinned}, stdio: ['pipe', 'ignore', 'ignore']});
    await new Promise(r => setTimeout(r, 1200));
    const okPinned = await wsOutcome(38996, `moz-extension://${pinned}`);
    const otherExt = await wsOutcome(38996, 'moz-extension://99999999-2222-4333-8444-555555555555');
    p.kill();
    check('FIREFOX_PILOT_EXTENSION_UUIDS pins the extension', okPinned === 'open' && otherExt === 'refused', `${okPinned}/${otherExt}`);
  });

  // --- two Claude Code sessions sharing one browser
  await step('sessions', async () => {
    other = t.spawnServer();
    await other.tool('pilot_open', {url: `${BASE}/app`});
    const ev2 = evalWith(other.tool);
    check('second session gets its own tab', (await ev2('location.pathname')) === '/app');
    check('first session keeps its tab', (await ev('location.pathname')) === '/');
    const tabs = await tool('pilot_tabs', {});
    check('tab list marks the other session', /other Claude session/.test(tabs.txt));
    const closed = await other.tool('pilot_close_group', {});
    check('close_group keeps the other session tabs', /kept 1/.test(closed.txt), closed.txt);
    check('first session still works after', (await ev('location.pathname')) === '/');
  });

  // --- recording
  await tool('pilot_record_start', {format: 'gif', fps: 8, name: 'suite'});
  await tool('pilot_scroll', {direction: 'down'});
  await new Promise(r => setTimeout(r, 1500));
  const g = await tool('pilot_record_stop');
  check('gif recording', /suite\.gif/.test(g.txt), g.txt.split('\n').join(' | '));
  if (!REAL) check("user's own tab stayed in front", (await userPage.evaluate(() => document.visibilityState)) === 'visible');

  // --- the session that owns the bridge closes: the other one takes over
  await step('exit with Claude Code', async () => {
    const {spawn} = await import('node:child_process');
    const p = spawn(process.execPath, [SERVER_ENTRY], {env: {...process.env, FIREFOX_PILOT_PORT: '38997'}, stdio: ['pipe', 'ignore', 'ignore']});
    await new Promise(r => setTimeout(r, 1200));
    p.stdin.end();
    const code = await new Promise(r => {
      p.on('exit', c => r(c));
      setTimeout(() => (p.kill(), r('still running')), 4000);
    });
    check('server exits when Claude Code closes it (frees the port)', code === 0, String(code));
  });

  if (!REAL)
    await step('takeover', async () => {
      t.kill();
      const after = await other.tool('pilot_open', {url: `${BASE}/app`, newTab: true});
      check('second session takes over the bridge when the first exits', !after.error && /tab \d+/.test(after.txt), after.txt.slice(0, 80));
    });
} finally {
  ok = await t.finish();
  web.close();
  pay.close();
}
process.exit(ok ? 0 : 1);

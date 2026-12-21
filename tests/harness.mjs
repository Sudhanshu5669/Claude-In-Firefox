// Test harness: a throwaway profile of a Gecko browser (Firefox or any fork:
// Zen, LibreWolf, Floorp, Waterfox...), headless by default, with a copy of the
// extension pointed at a test port, plus the MCP server(s) on that port.
// Never touches your real browser profile or the live bridge (38965).
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(REPO, 'server', 'package.json'));
const puppeteer = require('puppeteer-core');
const TEST_CACHE = path.join(os.homedir(), '.cache', 'claude-in-firefox-tests');

// FIREFOX_PATH wins. Otherwise: a browser in the test cache (put there by
// scripts/get-firefox.mjs, as a download or a --copy of any fork), then installed ones.
const EXE = /^(firefox|zen|librewolf|floorp|waterfox)(\.exe)?$/i;
function inCache() {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4 || !fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && e.name === 'Contents') {
        const macos = path.join(p, 'MacOS');
        const exe = fs.existsSync(macos) && fs.readdirSync(macos).find(f => EXE.test(f));
        if (exe) found.push(path.join(macos, exe));
      } else if (e.isDirectory()) walk(p, depth + 1);
      else if (EXE.test(e.name) && !dir.includes('.app')) found.push(p);
    }
  };
  walk(TEST_CACHE, 0);
  return found;
}

export function findFirefox() {
  const fromCache = inCache();
  const c = [
    process.env.FIREFOX_PATH,
    ...fromCache,
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
    '/Applications/LibreWolf.app/Contents/MacOS/librewolf',
    '/usr/bin/firefox',
    '/usr/bin/librewolf',
    'C:/Program Files/Mozilla Firefox/firefox.exe',
  ];
  const found = c.find(p => p && fs.existsSync(p));
  if (!found) throw new Error('No Firefox-based browser found: set FIREFOX_PATH, or run `npm run test:firefox`.');
  return found;
}

// Starting a Gecko browser installs an update it has already downloaded, into
// the app itself, even with a throwaway profile. Never do that to someone's
// browser from a test: refuse, and say how to avoid it.
export function pendingUpdate(exe) {
  const app = exe.includes('.app/') ? exe.slice(0, exe.indexOf('.app/') + 4) : path.dirname(exe);
  const dirs = [path.join(path.dirname(app), 'updates', '0'), path.join(app, 'updates', '0')];
  if (process.platform === 'darwin') {
    dirs.push(path.join(os.homedir(), 'Library', 'Caches', 'Mozilla', 'updates', app.replace(/\.app$/, ''), 'updates', '0'));
  }
  for (const d of dirs) {
    const f = path.join(d, 'update.status');
    if (fs.existsSync(f) && /pending|applied/.test(fs.readFileSync(f, 'utf8'))) return d;
  }
  return null;
}

// REAL=1 runs against your own browser, where the extension is already loaded
// on the normal port. Agent tabs open in the background; close Claude Code
// first so the test server can own the port.
export const REAL = process.env.REAL === '1';
export const HEADFUL = process.env.HEADFUL === '1';
export const NO_GROUPS = process.env.NO_GROUPS === '1';

// BUNDLE=1 runs everything against dist/server.mjs (the single file that ships to npm and the
// plugin) instead of server/index.mjs. Build it first: node scripts/build.mjs.
export const SERVER_ENTRY = process.env.BUNDLE === '1' ? path.join(REPO, 'dist', 'server.mjs') : path.join(REPO, 'server', 'index.mjs');

export async function setup({port = 38999, name = 'test', serverEnv = {}} = {}) {
  if (REAL) port = Number(process.env.FIREFOX_PILOT_PORT || 38965);
  const work = path.join(os.tmpdir(), 'claude-in-firefox-tests', name);
  fs.rmSync(work, {recursive: true, force: true});
  const extDir = path.join(work, 'ext');
  fs.cpSync(path.join(REPO, 'extension'), extDir, {recursive: true});
  const bg = path.join(extDir, 'background.js');
  let bgSrc = fs.readFileSync(bg, 'utf8').replace('const BRIDGE_PORT = 38965;', `const BRIDGE_PORT = ${port};`);
  // NO_GROUPS=1: behave like a fork without a working tab-group API (tracked tabs).
  if (NO_GROUPS) bgSrc = bgSrc.replace("let nativeGroups = typeof browser.tabs.group === 'function' && Boolean(browser.tabGroups);", 'let nativeGroups = false;');
  fs.writeFileSync(bg, bgSrc);
  const outDir = path.join(work, 'out');
  const profile = path.join(work, 'profile');
  fs.mkdirSync(path.join(outDir, 'downloads'), {recursive: true});
  fs.mkdirSync(profile, {recursive: true});

  const servers = [];
  function spawnServer(env = {}) {
    const srv = spawn(process.execPath, [SERVER_ENTRY], {
      env: {...process.env, FIREFOX_PILOT_PORT: String(port), FIREFOX_PILOT_OUTPUT_DIR: outDir, ...serverEnv, ...env},
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    servers.push(srv);
    let buf = '';
    const waiting = new Map();
    srv.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) {
          const msg = JSON.parse(line);
          waiting.get(msg.id)?.(msg);
        }
      }
    });
    let nid = 1;
    const rpc = (method, params) => {
      const id = nid++;
      srv.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id, method, params})}\n`);
      return new Promise(r => waiting.set(id, r));
    };
    const ready = (async () => {
      await rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'tests', version: '0'}});
      srv.stdin.write(`${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`);
    })();
    async function tool(toolName, args = {}, {quiet = false} = {}) {
      await ready;
      const t0 = Date.now();
      const res = await rpc('tools/call', {name: toolName, arguments: args});
      const r = res.result || res.error;
      const txt = (r.content || []).map(c => (c.type === 'text' ? c.text : `<${c.type}>`)).join('\n') || r.message || '';
      const ms = Date.now() - t0;
      if (!quiet) console.log(`  ${toolName} ${JSON.stringify(args).slice(0, 90)} (${ms}ms)${r.isError ? ' ERROR' : ''}`);
      return {txt, r, ms, error: Boolean(r.isError || res.error)};
    }
    return {tool, rpc, ready, kill: () => srv.kill()};
  }

  const main = spawnServer();
  await main.ready;
  const checks = [];
  const check = (label, ok, extra = '') => {
    checks.push([label, Boolean(ok)]);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra ? `  ${extra}` : ''}`);
  };
  const summary = () => {
    const failed = checks.filter(c => !c[1]).map(c => c[0]);
    if (checks.length) console.log(`\n${checks.length - failed.length}/${checks.length} passed${failed.length ? `\nFAILED: ${failed.join('; ')}` : ''}`);
    return failed.length === 0;
  };
  if (REAL) {
    async function finish() {
      const ok = summary();
      await main.tool('pilot_close_group', {}, {quiet: true}).catch(() => {});
      for (const s of servers) s.kill();
      return ok;
    }
    return {...main, spawnServer, browser: null, userPage: null, outDir, port, check, finish};
  }

  const executablePath = findFirefox();
  const pending = pendingUpdate(executablePath);
  if (pending) {
    for (const s of servers) s.kill();
    throw new Error(
      `${executablePath} has a downloaded update waiting (${pending}). Starting it would install that update into the app. ` +
        'Restart that browser once yourself to apply it, or point FIREFOX_PATH at a copy of the app in another folder.',
    );
  }
  const browser = await puppeteer.launch({
    browser: 'firefox',
    executablePath,
    headless: !HEADFUL,
    userDataDir: profile,
    defaultViewport: null,
    extraPrefsFirefox: {
      'app.update.auto': false,
      'app.update.disabledForTesting': true,
      'app.update.checkInstallTime': false,
      'browser.tabs.groups.enabled': true,
      'browser.download.folderList': 2,
      'browser.download.dir': path.join(outDir, 'downloads'),
      'browser.download.useDownloadDir': true,
      'browser.download.always_ask_before_handling_new_types': false,
      'browser.download.alwaysOpenPanel': false,
      'browser.download.panel.shown': true,
      'browser.helperApps.neverAsk.saveToDisk': 'text/plain,application/octet-stream',
      'browser.sessionstore.resume_from_crash': false,
      'browser.shell.checkDefaultBrowser': false,
      'datareporting.policy.dataSubmissionEnabled': false,
      'toolkit.telemetry.reportingpolicy.firstRun': false,
    },
  });
  await browser.installExtension(extDir);
  const userPage = (await browser.pages())[0] || (await browser.newPage());
  const engine = await userPage.evaluate(() => navigator.userAgent).catch(() => '');
  console.log(`browser: ${executablePath}\n         ${engine}`);
  async function finish() {
    const ok = summary();
    await browser.close().catch(() => {});
    for (const s of servers) s.kill();
    return ok;
  }
  return {...main, spawnServer, browser, userPage, outDir, port, check, finish};
}

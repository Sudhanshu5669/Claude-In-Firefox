#!/usr/bin/env node
// Claude in Firefox — MCP server.
// Bridges Claude Code to the "Claude in Firefox" extension running inside the
// user's own Firefox (or any Firefox fork: Zen, LibreWolf, Floorp, Waterfox...)
// over a local WebSocket, so the agent works in its own tab group in the same
// browser. Adds background recording, file-based screenshots and token-lean
// tool output.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {McpServer} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {WebSocketServer} from 'ws';
import {z} from 'zod';

import * as recorder from './recorder.mjs';

const VERSION = '0.1.0';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.join(path.resolve(__dirname, '..'), 'extension');
const DEFAULT_GROUP_TITLE = process.env.FIREFOX_PILOT_GROUP || 'Claude';
const DEFAULT_GROUP_COLOR = process.env.FIREFOX_PILOT_COLOR || 'orange';
const DEFAULT_STEALTH = process.env.FIREFOX_PILOT_STEALTH === '1' || process.env.FIREFOX_PILOT_STEALTH === 'true';
const BRIDGE_PORT = Number(process.env.FIREFOX_PILOT_PORT || 38965);
const OUTPUT_ROOT = process.env.FIREFOX_PILOT_OUTPUT_DIR;
const RECORDINGS_DIR = OUTPUT_ROOT ? path.join(OUTPUT_ROOT, 'recordings') : path.join(os.homedir(), 'Videos', 'claude-in-firefox');
const SCREENSHOTS_DIR = OUTPUT_ROOT ? path.join(OUTPUT_ROOT, 'screenshots') : path.join(os.homedir(), 'Pictures', 'claude-in-firefox');
const MAX_UPLOAD_BYTES = 48 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Extension bridge (HTTP + WebSocket on 127.0.0.1). The first Claude Code
// session owns the port; later sessions forward their calls to it over POST /rpc.
// ---------------------------------------------------------------------------
const bridge = {
  isServerOwner: false,
  socket: null,
  hello: null,
  origin: null,
  nextId: 1,
  pending: new Map(),
};

// Who may connect. Firefox gives every extension install a random internal
// UUID (moz-extension://<uuid>), so unlike Chrome there is no fixed ID to pin
// by default: any Firefox extension origin is accepted, and web pages never are
// (a page can't send a moz-extension Origin). To pin your install, set
// FIREFOX_PILOT_EXTENSION_UUIDS=<uuid>[,<uuid>] (`claude-in-firefox check`
// prints the connected one).
const PINNED_UUIDS = new Set(
  String(process.env.FIREFOX_PILOT_EXTENSION_UUIDS || '')
    .split(',')
    .map(x => x.trim().toLowerCase())
    .filter(Boolean),
);
const warnedOrigins = new Set();

function allowedExtensionOrigin(origin) {
  const m = /^moz-extension:\/\/([0-9a-f-]{36})$/i.exec(String(origin || ''));
  if (!m) return false;
  if (!PINNED_UUIDS.size || PINNED_UUIDS.has(m[1].toLowerCase())) return true;
  if (!warnedOrigins.has(m[1])) {
    warnedOrigins.add(m[1]);
    // On stderr, which Claude Code keeps in its MCP log, so "not connected" isn't a mystery.
    console.error(
      `[claude-in-firefox] refused extension ${m[1]}: it is not in FIREFOX_PILOT_EXTENSION_UUIDS. ` +
        'If you reinstalled the extension, its UUID changed: update the setting (claude-in-firefox check shows the new one).',
    );
  }
  return false;
}

function startBridgeServer() {
  return new Promise(resolve => {
    const httpServer = http.createServer((req, res) => {
      const origin = req.headers.origin;
      if (req.method === 'GET' && req.url === '/health') {
        // The extension probes this before opening its socket; other sessions too.
        if (origin && !allowedExtensionOrigin(origin)) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({ok: true, version: VERSION, connected: Boolean(bridge.socket && bridge.socket.readyState === 1), hello: bridge.hello, origin: bridge.origin}));
        return;
      }
      if (req.method === 'POST' && req.url === '/rpc') {
        // Only other Claude Code sessions (Node, no Origin header) drive the
        // browser through /rpc. Web pages always send an Origin, and the
        // extension never needs this endpoint, so any Origin is refused: a
        // site (or another extension) can't drive your logged-in browser.
        if (origin || !String(req.headers['content-type'] || '').startsWith('application/json')) {
          res.writeHead(origin ? 403 : 415);
          res.end();
          return;
        }
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', async () => {
          try {
            const {method, params} = JSON.parse(body || '{}');
            const result = await handleBridgeMethod(method, params);
            res.writeHead(200, {'content-type': 'application/json'});
            res.end(JSON.stringify({ok: true, result}));
          } catch (err) {
            res.writeHead(500, {'content-type': 'application/json'});
            res.end(JSON.stringify({ok: false, error: err?.message || String(err)}));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({
      server: httpServer,
      maxPayload: 64 * 1024 * 1024,
      // Only a Firefox extension may connect; a web page can't fake its Origin.
      verifyClient: ({origin}) => allowedExtensionOrigin(origin),
    });
    // Port already taken (another session owns the bridge): the http error
    // handler below makes this process a client; the ws copy must not crash it.
    wss.on('error', () => {});
    wss.on('connection', (ws, req) => {
      const origin = req.headers.origin;
      if (bridge.origin && bridge.origin !== origin && bridge.socket?.readyState === 1) {
        console.error(`[claude-in-firefox] a different extension (${origin}) replaced the connection from ${bridge.origin}.`);
      }
      bridge.socket = ws;
      bridge.origin = origin;
      ws.on('message', raw => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (msg.type === 'hello') {
          bridge.hello = msg;
          return;
        }
        if (msg.type === 'ping') return;
        if (msg.type === 'frame') {
          recorder.addFrame(msg.recId, msg.data, msg.ts);
          return;
        }
        if (msg.type === 'recordEnded') {
          recorder.markEnded(msg.recId, msg.reason);
          return;
        }
        if (msg.id && bridge.pending.has(msg.id)) {
          const {resolve: res, reject: rej} = bridge.pending.get(msg.id);
          bridge.pending.delete(msg.id);
          if (msg.ok) res(msg.result);
          else rej(new Error(msg.error || 'Extension bridge error'));
        }
      });
      ws.on('close', () => {
        if (bridge.socket === ws) {
          bridge.socket = null;
          bridge.hello = null;
        }
      });
    });

    httpServer.on('error', () => {
      bridge.isServerOwner = false;
      httpServer.close();
      resolve();
    });
    httpServer.listen(BRIDGE_PORT, '127.0.0.1', () => {
      bridge.isServerOwner = true;
      resolve();
    });
  });
}

function sendLocalBridgeCommand(method, params = {}, timeoutMs = 60000) {
  if (!bridge.socket || bridge.socket.readyState !== 1) {
    return Promise.reject(new Error('EXTENSION_NOT_CONNECTED'));
  }
  const id = `rpc_${bridge.nextId++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bridge.pending.delete(id);
      reject(new Error(`Extension bridge timeout for ${method}`));
    }, timeoutMs);
    bridge.pending.set(id, {
      resolve: val => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: err => {
        clearTimeout(timer);
        reject(err);
      },
    });
    bridge.socket.send(JSON.stringify({id, method, params}));
  });
}

// Runs in the port-owning process. Recording needs server-side state (frames
// arrive on this process's socket), so it is handled here, not in the caller.
async function handleBridgeMethod(method, params = {}) {
  if (method === 'recordStart') {
    const session = recorder.createSession({
      outputDir: params.outputDir || RECORDINGS_DIR,
      tabId: params.tabId,
      format: params.format,
      fps: params.fps,
      maxSeconds: params.maxSeconds,
      name: params.name,
    });
    session.onAutoStop = s => {
      sendLocalBridgeCommand('recordStop', {recId: s.recId}).catch(() => {});
      recorder.finalize(s.recId).then(r => (lastAutoStopped = r)).catch(() => {});
    };
    try {
      const res = await sendLocalBridgeCommand('recordStart', {...params, recId: session.recId});
      session.tabId = res.tabId;
      session.url = res.url;
      return {...res, outputDir: path.dirname(session.outFile)};
    } catch (err) {
      await recorder.finalize(session.recId).catch(() => {});
      throw err;
    }
  }
  if (method === 'recordStop') {
    const active = recorder.listSessions();
    const recId = params.recId || active[active.length - 1]?.recId;
    if (!recId) {
      if (lastAutoStopped) {
        const r = lastAutoStopped;
        lastAutoStopped = null;
        return r;
      }
      throw new Error('No recording is running.');
    }
    await sendLocalBridgeCommand('recordStop', {recId}).catch(() => {});
    return await recorder.finalize(recId, {keepFrames: params.keepFrames});
  }
  if (method === 'recordStatus') {
    return {active: recorder.listSessions(), ffmpeg: Boolean(recorder.findFfmpeg())};
  }
  return await sendLocalBridgeCommand(method, params);
}
let lastAutoStopped = null;

// When the session that owned the bridge port closes, the next session to
// notice takes the port over, and the extension reconnects to it.
let lastTakeover = 0;
async function takeOverBridge() {
  if (bridge.isServerOwner || Date.now() - lastTakeover < 1000) return;
  lastTakeover = Date.now();
  await startBridgeServer();
}

async function bridgeHealth() {
  if (bridge.isServerOwner) return {connected: Boolean(bridge.socket && bridge.socket.readyState === 1), hello: bridge.hello};
  const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`);
  return res.ok ? await res.json() : {connected: false};
}

async function isBridgeConnected(waitMs = 0) {
  let deadline = Date.now() + waitMs;
  for (;;) {
    try {
      if ((await bridgeHealth()).connected) return true;
    } catch {
      await takeOverBridge();
      // Just took the port: give the extension time to reconnect (it backs
      // off up to 15 s while nothing is listening).
      if (bridge.isServerOwner) deadline = Math.max(deadline, Date.now() + 16000);
    }
    if (Date.now() >= deadline) return false;
    await new Promise(r => setTimeout(r, 200));
  }
}

// One id per Claude Code session (MCP server process), so several sessions
// sharing one browser each keep their own current tab.
const SESSION_ID = `s${process.pid}-${Math.random().toString(36).slice(2, 6)}`;

const state = {
  groupTitle: DEFAULT_GROUP_TITLE,
  groupColor: DEFAULT_GROUP_COLOR,
  // Standalone by default: the agent never takes over the user's tab or focus.
  background: process.env.FIREFOX_PILOT_BACKGROUND !== '0',
  stealth: DEFAULT_STEALTH,
};

async function callExtensionBridge(method, params = {}) {
  const full = {
    groupTitle: state.groupTitle,
    groupColor: state.groupColor,
    background: state.background,
    stealth: state.stealth,
    session: SESSION_ID,
    ...params,
  };
  if (bridge.isServerOwner) return await handleBridgeMethod(method, full);
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/rpc`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({method, params: full}),
    });
  } catch {
    // Owner went away: take over and wait for the extension to reconnect.
    await takeOverBridge();
    if (!(await isBridgeConnected(16000))) throw new Error('EXTENSION_NOT_CONNECTED');
    return await callExtensionBridge(method, params);
  }
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || 'Extension RPC failed');
  return json.result;
}

await startBridgeServer();

const SETUP_HINT = [
  'The Claude in Firefox extension is not connected.',
  'Ask the user to add it to their Firefox (or Zen, LibreWolf, Floorp, Waterfox...) once:',
  '- signed build: open the claude-in-firefox .xpi file in the browser and confirm, or',
  `- for now: about:debugging#/runtime/this-firefox -> Load Temporary Add-on -> pick ${fs.existsSync(EXTENSION_DIR) ? path.join(EXTENSION_DIR, 'manifest.json') : 'extension/manifest.json from the claude-in-firefox install folder'} (removed when the browser restarts).`,
  'Then click the extension icon (badge shows ON) and call pilot_start again. `npx claude-in-firefox check` diagnoses the rest.',
].join('\n');

async function requireBridge(waitMs = 1200) {
  if (!(await isBridgeConnected(waitMs))) throw new Error(SETUP_HINT);
}

// ---------------------------------------------------------------------------
// Token-lean page output
// Snapshots are one line per element. After an action we send only what
// changed since the last snapshot of that tab (stable uids make this work).
// ---------------------------------------------------------------------------
const lastSnapshots = new Map(); // key -> {url, lines}

function elementLine(el) {
  const kind = el.role || (el.type ? `${el.tag}:${el.type}` : el.tag);
  let line = `[${el.uid}] ${kind}`;
  if (el.label) line += ` "${el.label}"`;
  if (el.value) line += ` =${JSON.stringify(el.value)}`;
  if (el.href && el.href !== '#') line += ` ->${el.href}`;
  if (el.state) line += ` (${el.state})`;
  return line;
}

function formatSnapshot(snap, {mode = 'full', key} = {}) {
  if (!snap) return '';
  if (snap.error) return `${snap.url || ''}\n(${snap.error})`;
  const lines = new Map((snap.elements || []).map(el => [el.uid, elementLine(el)]));
  const cacheKey = key ?? 'active';
  const prev = lastSnapshots.get(cacheKey);
  lastSnapshots.set(cacheKey, {url: snap.url, lines});
  const header = `${snap.title || ''}\n${snap.url || ''}${snap.dialogs ? `\n${snap.dialogs.join('\n')}` : ''}${snap.matches !== undefined ? `\n${snap.matches} match(es)` : ''}`;

  if (mode === 'diff' && prev && prev.url === snap.url) {
    const added = [];
    const changed = [];
    for (const [uid, line] of lines) {
      if (!prev.lines.has(uid)) added.push(line);
      else if (prev.lines.get(uid) !== line) changed.push(line);
    }
    let removed = 0;
    for (const uid of prev.lines.keys()) if (!lines.has(uid)) removed++;
    if (!added.length && !changed.length && !removed) return `${header}\n(no visible change)`;
    const out = [header];
    if (changed.length) out.push('changed:', ...changed);
    if (added.length) out.push('new:', ...added);
    if (removed) out.push(`(${removed} element(s) gone)`);
    return out.join('\n');
  }
  const out = [header, ...lines.values()];
  if (snap.more) out.push('(more elements: use query=, viewportOnly, or a higher maxElements)');
  return out.join('\n');
}

function text(t) {
  return {content: [{type: 'text', text: t}]};
}

const snapshotMode = z.enum(['diff', 'full', 'none']).optional().describe('Page state to return (default diff).');
const tabIdArg = z.number().optional();

function outputForAction(res, mode = 'diff', prefix = '') {
  if (mode === 'none' || !res?.snapshot) return text(prefix || 'ok');
  return text(`${prefix ? `${prefix}\n` : ''}${formatSnapshot(res.snapshot, {mode})}`);
}

function saveImage(base64, format, name) {
  fs.mkdirSync(SCREENSHOTS_DIR, {recursive: true});
  const ext = format === 'png' ? 'png' : 'jpg';
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
  const file = path.join(SCREENSHOTS_DIR, `${(name || `shot_${ts}`).replace(/[^\w.-]+/g, '_')}.${ext}`);
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
  return file;
}

// pilot_eval takes REPL-style code: statements, const/let, top-level await,
// and the last expression is the result. The page has no parser to ask, so the
// function body is worked out here with V8 (compile only, nothing runs here).
const AsyncFunction = (async () => {}).constructor;
const compiles = body => {
  try {
    new AsyncFunction(body);
    return true;
  } catch {
    return false;
  }
};
export function replBody(code) {
  const src = String(code).trim().replace(/;+\s*$/, '');
  if (!src) return 'return undefined';
  if (compiles(`return (${src}\n)`)) return `return (${src}\n)`;
  const cuts = [];
  for (let i = src.length - 1; i > 0 && cuts.length < 300; i--) if (src[i] === ';' || src[i] === '\n' || src[i] === '}') cuts.push(i);
  for (const i of cuts) {
    const tail = src.slice(i + 1).trim().replace(/;+\s*$/, '');
    if (!tail || /^(const|let|var|function|class|if|for|while|do|switch|try|return|throw|import|export|else|catch|finally)\b/.test(tail)) continue;
    const body = `${src.slice(0, i + 1)}\nreturn (${tail}\n)`;
    if (compiles(body)) return body;
  }
  return src;
}

const MIME = {txt: 'text/plain', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', html: 'text/html', zip: 'application/zip', mp4: 'video/mp4', mp3: 'audio/mpeg', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'};

// ---------------------------------------------------------------------------
// MCP tools. Descriptions are kept short on purpose: every tool schema is sent
// to the model on every turn.
// ---------------------------------------------------------------------------
const INSTRUCTIONS = [
  'Drives the user\'s own Firefox (or Firefox fork) in a dedicated "Claude" tab group, never their other tabs. Start with pilot_start, then pilot_open/pilot_search, pilot_snapshot (uids stay valid, use query= for a few matches), act with pilot_click/pilot_fill/pilot_press, and check with pilot_wait/pilot_read. Actions return a diff, not a new snapshot.',
  'Agent tabs stay behind the user\'s tabs; their mouse and keyboard are never used.',
  'Save tokens: snapshot:"none" when you do not need the diff, pilot_batch for known sequences, pilot_read find=..., screenshots go to files (inline:true only to look).',
  'Record with pilot_record_start/pilot_record_stop. Downloads: click, then pilot_downloads wait=true. If the extension is not connected, tell the user to add the Claude in Firefox extension to their browser and click its icon.',
].join('\n');

const server = new McpServer({name: 'claude-in-firefox', version: VERSION}, {instructions: INSTRUCTIONS});

server.registerTool(
  'pilot_start',
  {
    description: 'Attach to the user\'s Firefox via the extension and prepare the agent tab group.',
    inputSchema: {
      initialUrl: z.string().optional(),
      background: z.boolean().optional().describe('Default true (never takes focus). false = bring agent tabs to front to watch.'),
      stealth: z.boolean().optional().describe('Human-like pacing: typing cadence, mouse paths, click dwell times.'),
    },
  },
  async ({initialUrl, background, stealth}) => {
    if (typeof background === 'boolean') state.background = background;
    if (typeof stealth === 'boolean') state.stealth = stealth;
    // The extension retries with backoff (up to 15 s) while Claude Code was closed.
    if (!(await isBridgeConnected(16000))) throw new Error(SETUP_HINT);
    const res = await callExtensionBridge('ensureGroup', {initialUrl, stealth: state.stealth});
    const grouping = res.groups ? 'tab group' : 'tracked tabs (this browser\'s tab-group API is unavailable)';
    return text(
      `Connected to ${res.browser || 'Firefox'}. "${state.groupTitle}" ${grouping}: ${res.tabs?.length ?? 0} tab(s). Mode: ${state.background ? 'background' : 'foreground'}. Stealth: ${state.stealth ? 'on' : 'off'}.${res.opened ? `\nOpened ${res.opened.url}` : ''}`,
    );
  },
);

server.registerTool(
  'pilot_tabs',
  {description: 'List agent tabs (and any running recordings).', inputSchema: {}},
  async () => {
    await requireBridge();
    const res = await callExtensionBridge('listTabs');
    const recs = (await callExtensionBridge('recordStatus').catch(() => ({active: []}))).active;
    const lines = (res.tabs || []).map(t => {
      const rec = recs.find(r => r.tabId === t.tabId);
      return `${t.current ? '*' : ' '}[${t.tabId}] ${t.title.slice(0, 60)} | ${t.url.slice(0, 100)}${t.other ? ' | other Claude session' : ''}${rec ? ` | REC ${rec.recId} ${rec.seconds}s` : ''}`;
    });
    return text(lines.length ? lines.join('\n') : `No tabs in "${state.groupTitle}".`);
  },
);

server.registerTool(
  'pilot_open',
  {
    description: 'Open a URL in the current agent tab (newTab=true for another tab). Returns the page snapshot.',
    inputSchema: {url: z.string(), newTab: z.boolean().optional(), tabId: tabIdArg},
  },
  async ({url, newTab = false, tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('openTab', {url, newTab, tabId});
    return text(`tab ${res.tabId}\n${formatSnapshot(res.snapshot)}`);
  },
);

server.registerTool(
  'pilot_select_tab',
  {description: 'Bring an agent tab to the front.', inputSchema: {tabId: tabIdArg, urlIncludes: z.string().optional()}},
  async ({tabId, urlIncludes}) => {
    await requireBridge();
    const res = await callExtensionBridge('selectTab', {tabId, urlIncludes});
    return text(`Now on [${res.tabId}] ${res.title}`);
  },
);

server.registerTool(
  'pilot_navigate',
  {
    description: 'Navigate an agent tab. Returns the page snapshot.',
    inputSchema: {url: z.string().describe('URL, or back / forward / reload.'), tabId: tabIdArg},
  },
  async ({url, tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('navigate', {url, tabId});
    return text(formatSnapshot(res.snapshot));
  },
);

server.registerTool(
  'pilot_search',
  {
    description: 'Search the web in an agent tab. Returns the results snapshot.',
    inputSchema: {query: z.string(), engine: z.enum(['google', 'duckduckgo', 'bing']).optional(), newTab: z.boolean().optional(), tabId: tabIdArg},
  },
  async ({query, engine = 'duckduckgo', newTab = false, tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('search', {query, engine, newTab, tabId});
    return text(formatSnapshot(res.snapshot));
  },
);

server.registerTool(
  'pilot_snapshot',
  {
    description: 'List interactive elements as [uid] lines (stable uids; sees shadow DOM and iframes). query= finds elements by words, best first.',
    inputSchema: {
      query: z.string().optional().describe('e.g. "login button", "search box".'),
      frame: z.string().optional().describe('List one cross-origin iframe, e.g. "f2".'),
      viewportOnly: z.boolean().optional(),
      maxElements: z.number().optional().describe('Default 60 (20 with query).'),
      tabId: tabIdArg,
    },
  },
  async ({query, frame, maxElements, viewportOnly, tabId}) => {
    await requireBridge();
    const snap = await callExtensionBridge('snapshot', {query, frame, maxElements: maxElements ?? (query ? 20 : 60), viewportOnly, tabId});
    // Filtered or frame results must not replace the cached full snapshot used for diffs.
    return text(formatSnapshot(snap, query || frame ? {key: 'find'} : {}));
  },
);

const targetArgs = {
  uid: z.string().optional(),
  selector: z.string().optional(),
  text: z.string().optional().describe('Visible text/label to match.'),
};

server.registerTool(
  'pilot_click',
  {
    description: 'Click (or hover) an element, or a point x,y in viewport CSS px from a screenshot.',
    inputSchema: {
      ...targetArgs,
      x: z.number().optional(),
      y: z.number().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clicks: z.number().optional().describe('2 = double, 3 = triple.'),
      modifiers: z.string().optional().describe('e.g. "ctrl+shift".'),
      hover: z.boolean().optional().describe('Move there without clicking.'),
      stealth: z.boolean().optional(),
      snapshot: snapshotMode,
      tabId: tabIdArg,
    },
  },
  async ({snapshot = 'diff', ...args}) => {
    await requireBridge();
    const res = await callExtensionBridge('click', {...args, withSnapshot: snapshot !== 'none'});
    if (res.note) return text(`"${res.clickedLabel}" is a dropdown; ${res.note}`);
    const prefix = `${args.hover ? 'hovered' : 'clicked'} "${res.clickedLabel}"${res.newTab ? `; it opened in new agent tab ${res.newTab} (pilot_select_tab or tabId to use it)` : ''}`;
    return outputForAction(res, snapshot, prefix);
  },
);

server.registerTool(
  'pilot_fill',
  {
    description: 'Set a field: text input, rich editor, select (option text), checkbox/radio (true/false), date/time. No target = type into the focused element.',
    inputSchema: {
      value: z.string(),
      ...targetArgs,
      clear: z.boolean().optional().describe('Replace existing text (default true with a target).'),
      submit: z.boolean().optional().describe('Press Enter after.'),
      typing: z.boolean().optional().describe('Key-by-key typing (autocomplete fields).'),
      stealth: z.boolean().optional(),
      snapshot: z.enum(['diff', 'full', 'none']).optional().describe('Default none.'),
      tabId: tabIdArg,
    },
  },
  async ({snapshot = 'none', ...args}) => {
    await requireBridge();
    const res = await callExtensionBridge('fill', {...args, withSnapshot: snapshot !== 'none'});
    return outputForAction(res, snapshot, `filled "${res.label}"${res.note || ''}`);
  },
);

server.registerTool(
  'pilot_drag',
  {
    description: 'Drag from one element/point to another (sliders, sortable lists, kanban, canvas).',
    inputSchema: {from: z.string().describe('uid, CSS selector, or "x,y".'), to: z.string().describe('uid, CSS selector, or "x,y".'), snapshot: snapshotMode, tabId: tabIdArg},
  },
  async ({from, to, snapshot = 'diff', tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('drag', {from, to, tabId, withSnapshot: snapshot !== 'none'});
    return outputForAction(res, snapshot, `dragged "${res.from}" -> "${res.to}"`);
  },
);

server.registerTool(
  'pilot_upload',
  {
    description: 'Attach local files to a file input or drop them on a drop zone (no OS file dialog).',
    inputSchema: {filePaths: z.array(z.string()).min(1).describe('Absolute paths.'), uid: z.string().optional(), selector: z.string().optional(), tabId: tabIdArg},
  },
  async ({filePaths, uid, selector, tabId}) => {
    await requireBridge();
    // The extension can't read your disk: the files are read here and sent over.
    let total = 0;
    const files = filePaths.map(p => {
      const st = fs.statSync(p);
      if (!st.isFile()) throw new Error(`Not a file: ${p}`);
      total += st.size;
      if (total > MAX_UPLOAD_BYTES) throw new Error(`Uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB in total.`);
      const ext = path.extname(p).slice(1).toLowerCase();
      return {name: path.basename(p), type: MIME[ext] || '', lastModified: st.mtimeMs, base64: fs.readFileSync(p).toString('base64')};
    });
    const res = await callExtensionBridge('upload', {files, uid, selector, tabId});
    return text(`${res.dropped ? 'dropped' : 'uploaded'} ${filePaths.length} file(s)`);
  },
);

server.registerTool(
  'pilot_scroll',
  {
    description: 'Scroll the page, or the panel under uid/x,y. uid without direction = scroll it into view.',
    inputSchema: {
      direction: z.enum(['down', 'up', 'left', 'right', 'top', 'bottom']).optional(),
      pixels: z.number().optional().describe('Default 600.'),
      uid: z.string().optional(),
      selector: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      tabId: tabIdArg,
    },
  },
  async args => {
    await requireBridge();
    const res = await callExtensionBridge('scroll', args);
    if (res.direction === 'into view') return text(`scrolled "${res.label}" into view`);
    if (res.moved === false) return text(`can't scroll ${res.direction} (already at the end)`);
    const what = res.inner ? ` panel${res.label ? ` "${res.label}"` : ''}` : '';
    return text(`scrolled${what} ${res.direction} (at ${res.y}/${res.height}px)`);
  },
);

server.registerTool(
  'pilot_press',
  {
    description: 'Press keys in the agent tab.',
    inputSchema: {
      key: z.string().describe('Space-separated keys/combos: "Enter", "ctrl+a Backspace", "ArrowDown".'),
      repeat: z.number().optional(),
      stealth: z.boolean().optional(),
      tabId: tabIdArg,
    },
  },
  async ({key, repeat, stealth, tabId}) => {
    await requireBridge();
    await callExtensionBridge('press', {key, repeat, stealth, tabId});
    return text(`pressed ${key}${repeat > 1 ? ` x${repeat}` : ''}`);
  },
);

server.registerTool(
  'pilot_read',
  {
    description: 'Read page text (main article first). Prefer find= to get only matching lines.',
    inputSchema: {
      find: z.string().optional().describe('Comma-separated words.'),
      uid: z.string().optional().describe('Only this element.'),
      all: z.boolean().optional().describe('Whole page, not just main content.'),
      maxChars: z.number().optional().describe('Default 4000.'),
      tabId: tabIdArg,
    },
  },
  async ({maxChars = 4000, find, uid, all, tabId}) => {
    await requireBridge();
    const data = await callExtensionBridge('read', {maxChars: find ? 200000 : maxChars, uid, all: all || Boolean(find), tabId});
    let body = data.text;
    if (find) {
      const words = find.split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
      const hits = body.split('\n').filter(l => words.some(w => l.toLowerCase().includes(w)));
      body = hits.join('\n').slice(0, maxChars) || '(no matching lines)';
    }
    const scope = data.scope === 'main' ? ' [main content; all=true for whole page]' : '';
    return text(`${data.title}\n${data.url}${scope}\n\n${body}${!find && data.truncated ? '\n...[truncated]' : ''}`);
  },
);

server.registerTool(
  'pilot_eval',
  {
    description: 'Run JavaScript in the agent tab (statements, await OK; last expression is returned as JSON).',
    inputSchema: {expression: z.string(), tabId: tabIdArg},
  },
  async ({expression, tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('eval', {source: replBody(expression), tabId});
    const note = res.sandbox ? '\n(ran in the extension sandbox: this page\'s CSP blocks eval. DOM works; page globals are on window.wrappedJSObject)' : '';
    return text(`${JSON.stringify(res.value ?? null)}${note}`);
  },
);

server.registerTool(
  'pilot_wait',
  {
    description: 'Wait until text/selector appears (or is gone), or for ms. Faster than fixed sleeps.',
    inputSchema: {
      text: z.string().optional(),
      selector: z.string().optional(),
      gone: z.boolean().optional(),
      ms: z.number().optional(),
      timeout: z.number().optional().describe('Default 10000.'),
      snapshot: z.enum(['diff', 'full', 'none']).optional().describe('Default diff.'),
      tabId: tabIdArg,
    },
  },
  async ({snapshot = 'diff', ...args}) => {
    await requireBridge();
    const res = await callExtensionBridge('wait', {...args, withSnapshot: snapshot !== 'none'});
    const what = args.text || args.selector ? `"${args.text || args.selector}"${args.gone ? ' gone' : ''}` : `${res.ms}ms`;
    if (!res.ok) return text(`timeout after ${res.ms}ms waiting for ${what}`);
    return outputForAction(res, snapshot, `ok ${what} (${res.ms}ms)`);
  },
);

server.registerTool(
  'pilot_logs',
  {
    description: 'Console messages or network requests of the agent tab (current site). Use pattern to filter.',
    inputSchema: {
      kind: z.enum(['console', 'network']).optional().describe('Default console.'),
      pattern: z.string().optional().describe('Regex on text/URL.'),
      onlyErrors: z.boolean().optional(),
      clear: z.boolean().optional(),
      limit: z.number().optional().describe('Default 50.'),
      tabId: tabIdArg,
    },
  },
  async args => {
    await requireBridge();
    const res = await callExtensionBridge('logs', args);
    if (!res.lines.length) return text(`no ${args.kind || 'console'} entries${args.pattern ? ` matching ${args.pattern}` : ''}`);
    const more = res.total > res.lines.length ? `(${res.total - res.lines.length} earlier omitted)\n` : '';
    return text(more + res.lines.join('\n'));
  },
);

server.registerTool(
  'pilot_screenshot',
  {
    description: 'Screenshot an agent tab, even in the background. Saves a file and returns its path; inline=true only when you must see it.',
    inputSchema: {
      fullPage: z.boolean().optional(),
      uid: z.string().optional().describe('Only this element.'),
      region: z.array(z.number()).length(4).optional().describe('Zoom into [x0,y0,x1,y1] viewport px.'),
      png: z.boolean().optional().describe('PNG instead of JPEG.'),
      maxWidth: z.number().optional(),
      inline: z.boolean().optional().describe('Also show it to you (small JPEG).'),
      clean: z.boolean().optional().describe('Hide the agent cursor/HUD.'),
      name: z.string().optional(),
      tabId: tabIdArg,
    },
  },
  async ({fullPage, uid, region, png, maxWidth, inline, clean, name, tabId}) => {
    await requireBridge();
    const format = png ? 'png' : 'jpeg';
    const res = await callExtensionBridge('screenshot', {fullPage, uid, region, format, quality: 85, maxWidth, clean, tabId, preview: Boolean(inline)});
    const file = saveImage(res.base64, res.format, name);
    const kb = Math.round((res.base64.length * 3) / 4 / 1024);
    const content = [{type: 'text', text: `saved ${file} (${kb} KB)`}];
    if (inline && res.preview) {
      // Send the model a small preview, not the full-resolution file.
      content.push({type: 'image', data: res.preview.base64, mimeType: 'image/jpeg'});
      if (res.preview.viewport && res.preview.imgWidth) {
        // Lets the model click what it sees: pilot_click x,y are viewport CSS px.
        const r = Math.round((res.preview.cssWidth / res.preview.imgWidth) * 1000) / 1000;
        content[0].text += `\nclick coords: x,y = image px × ${r}`;
      }
    }
    return {content};
  },
);

server.registerTool(
  'pilot_record_start',
  {
    description: 'Record an agent tab to video in the background. Only that tab is captured; the user can keep working elsewhere.',
    inputSchema: {
      tabId: tabIdArg,
      format: z.enum(['mp4', 'webm', 'gif', 'avi']).optional().describe('Default mp4.'),
      fps: z.number().min(1).max(30).optional().describe('Default 10.'),
      maxSeconds: z.number().optional().describe('Auto-stop, default 600.'),
      name: z.string().optional(),
    },
  },
  async ({tabId, format = 'mp4', fps = 10, maxSeconds = 600, name}) => {
    await requireBridge();
    const maxWidth = Number(process.env.FIREFOX_PILOT_REC_WIDTH || 1280);
    const quality = Number(process.env.FIREFOX_PILOT_REC_QUALITY || 70);
    const badge = process.env.FIREFOX_PILOT_REC_BADGE !== '0';
    const res = await callExtensionBridge('recordStart', {tabId, format, fps, maxWidth, quality, maxSeconds, badge, name});
    return text(`recording ${res.recId} on tab ${res.tabId} (${res.url || ''}). Stop with pilot_record_stop.`);
  },
);

server.registerTool(
  'pilot_record_stop',
  {description: 'Stop a recording (default: latest) and return the video path.', inputSchema: {recId: z.string().optional()}},
  async ({recId}) => {
    const keepFrames = process.env.FIREFOX_PILOT_KEEP_FRAMES === '1';
    const res = await callExtensionBridge('recordStop', {recId, keepFrames});
    if (!res.path) return text(res.note || 'No video produced.');
    return text(`saved ${res.path}\n${res.seconds}s, ${res.frames} frames, ${res.size}, ${Math.round(res.bytes / 1024)} KB, ${res.encoder}${res.endReason ? `, ${res.endReason}` : ''}`);
  },
);

const BATCH_METHODS = {click: 'click', hover: 'click', fill: 'fill', press: 'press', scroll: 'scroll', navigate: 'navigate', wait: 'wait', drag: 'drag'};

server.registerTool(
  'pilot_batch',
  {
    description: 'Run several steps in one call (each step takes the same args as its pilot_ tool); stops at the first error and returns one page diff.',
    inputSchema: {
      steps: z
        .array(
          z.object({
            action: z.enum(['click', 'hover', 'fill', 'press', 'scroll', 'navigate', 'wait', 'drag']),
            uid: z.string().optional(),
            selector: z.string().optional(),
            text: z.string().optional(),
            value: z.string().optional(),
            submit: z.boolean().optional(),
            key: z.string().optional(),
            stealth: z.boolean().optional(),
            direction: z.enum(['down', 'up', 'left', 'right', 'top', 'bottom']).optional(),
            url: z.string().optional(),
            ms: z.number().optional(),
            x: z.number().optional(),
            y: z.number().optional(),
            from: z.string().optional(),
            to: z.string().optional(),
          }),
        )
        .min(1),
      snapshot: snapshotMode,
      tabId: tabIdArg,
    },
  },
  async ({steps, snapshot = 'diff', tabId}) => {
    await requireBridge();
    const done = [];
    for (const [i, {action, ...s}] of steps.entries()) {
      try {
        const args = {...s, tabId, withSnapshot: false};
        if (action === 'hover') args.hover = true;
        if (action === 'press' && !args.key) args.key = 'Enter';
        const res = await callExtensionBridge(BATCH_METHODS[action], args);
        if (action === 'wait' && res && res.ok === false) throw new Error(`timeout after ${res.ms}ms`);
        done.push(`${i + 1}.${action} ok`);
      } catch (err) {
        done.push(`${i + 1}.${action} FAILED: ${err.message}`);
        break;
      }
    }
    if (snapshot === 'none') return text(done.join('\n'));
    const snap = await callExtensionBridge('snapshot', {maxElements: 60, tabId});
    return text(`${done.join('\n')}\n${formatSnapshot(snap, {mode: snapshot})}`);
  },
);

server.registerTool(
  'pilot_downloads',
  {
    description: 'Recent downloads with their saved file paths. wait=true waits for the one just started to finish.',
    inputSchema: {wait: z.boolean().optional(), timeout: z.number().optional(), limit: z.number().optional()},
  },
  async args => {
    await requireBridge();
    const list = await callExtensionBridge('downloads', args);
    if (!list.length) return text('no downloads');
    return text(list.map(d => `${d.state}${d.error ? ` (${d.error})` : ''} ${d.file || '(no file yet)'} ${d.bytes ? `${Math.round(d.bytes / 1024)}KB` : ''} <- ${String(d.url).slice(0, 100)}`).join('\n'));
  },
);

server.registerTool(
  'pilot_close_tab',
  {description: 'Close one agent tab.', inputSchema: {tabId: tabIdArg}},
  async ({tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('closeTab', {tabId});
    return text(`closed tab ${res.closedTabId}`);
  },
);

server.registerTool(
  'pilot_close_group',
  {description: 'Close every agent tab (never the user\'s tabs).', inputSchema: {}},
  async () => {
    await requireBridge();
    const res = await callExtensionBridge('closeGroup');
    return text(`closed ${res.closedCount ?? 0} tab(s)${res.kept ? `; kept ${res.kept} used by another Claude session` : ''}`);
  },
);

// Every tool schema is resent to the model each turn; drop the "$schema" URL
// the SDK adds to each one (no use to the model).
const listTools = server.server._requestHandlers?.get('tools/list');
if (listTools) {
  server.server._requestHandlers.set('tools/list', async (req, extra) => {
    const res = await listTools(req, extra);
    for (const t of res.tools || []) {
      delete t.inputSchema?.$schema;
      delete t.outputSchema?.$schema;
    }
    return res;
  });
}

const transport = new StdioServerTransport();
await server.connect(transport);

// Claude Code closes stdin when it exits. Exit with it, or this process would
// keep holding the bridge port with nobody attached.
for (const ev of ['end', 'close']) process.stdin.on(ev, () => process.exit(0));

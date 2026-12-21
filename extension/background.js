// Claude in Firefox: background script (persistent MV2 page, so the bridge
// socket stays open). Works in Firefox and its forks (Zen, LibreWolf, Floorp,
// Waterfox, ...): it only uses standard WebExtension APIs, and uses native tab
// groups where the browser's tab-group API works, tracked tabs where it doesn't.
const DEFAULT_GROUP_TITLE = 'Claude';
const DEFAULT_GROUP_COLOR = 'orange';
const BRIDGE_PORT = 38965;
const BRIDGE_WS_URL = `ws://127.0.0.1:${BRIDGE_PORT}`;
const TARGET = '[data-claude-target="1"]';

let ws = null;
// Background mode: agent tabs are never brought to the front, so the user can
// keep working in their own tabs while the agent acts (and records) behind them.
let backgroundMode = true;
// Stealth mode: human pacing (typing cadence, mouse paths, dwell times).
let stealthMode = false;
const cursorPositions = new Map(); // tabId -> {x, y}
let reconnectTimer = null;
let keepaliveTimer = null;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const randomBetween = (min, max) => min + Math.random() * (max - min);
const randomInt = (min, max) => Math.floor(randomBetween(min, max + 1));
function randomGaussian(mean, stdev) {
  const u = 1 - Math.random();
  const v = Math.random();
  return mean + Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v) * stdev;
}

// ---------------------------------------------------------------------------
// Bridge connection
// ---------------------------------------------------------------------------
function setBadge(connected) {
  browser.browserAction.setBadgeText({text: connected ? 'ON' : '...'}).catch(() => {});
  browser.browserAction.setBadgeBackgroundColor({color: connected ? '#C96442' : '#64748B'}).catch(() => {});
}

// While Claude Code isn't running nothing listens on the port. Back off (2s ->
// 15s) between tries; reset as soon as a connection succeeds.
let failures = 0;
let nextTryAt = 0;
const backoffMs = () => Math.min(2000 * 2 ** failures, 15000);

function scheduleReconnect(delayMs = backoffMs()) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, delayMs);
}

let probing = false;
function connectWs() {
  if (Date.now() < nextTryAt) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (probing) return;
  probing = true;
  // Ask quietly first: a refused WebSocket is logged in the browser console
  // every time, a caught fetch failure is not.
  fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {cache: 'no-store'})
    .then(r => r.ok)
    .catch(() => false)
    .then(up => {
      probing = false;
      if (up) openSocket();
      else {
        failures++;
        setBadge(false);
        scheduleReconnect();
      }
    });
}

let browserInfo = null;
async function getBrowserInfo() {
  if (!browserInfo) browserInfo = await browser.runtime.getBrowserInfo().catch(() => ({name: 'Firefox', version: '?'}));
  return browserInfo;
}

function openSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    const socket = new WebSocket(BRIDGE_WS_URL);
    ws = socket;
    socket.onopen = async () => {
      socket.__opened = true;
      failures = 0;
      nextTryAt = 0;
      setBadge(true);
      const info = await getBrowserInfo();
      socket.send(
        JSON.stringify({
          type: 'hello',
          extensionId: browser.runtime.id,
          version: browser.runtime.getManifest().version,
          browser: {name: info.name, version: info.version, vendor: info.vendor},
          tabGroups: nativeGroups,
        }),
      );
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      keepaliveTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type: 'ping'}));
      }, 15000);
    };
    socket.onmessage = async event => {
      let req;
      try {
        req = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!req?.id || !req?.method) return;
      try {
        const result = await dispatchCommand(req.method, req.params || {});
        socket.send(JSON.stringify({id: req.id, ok: true, result}));
      } catch (err) {
        socket.send(JSON.stringify({id: req.id, ok: false, error: err?.message || String(err)}));
      }
    };
    socket.onclose = ev => {
      if (ws === socket) ws = null;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      setBadge(false);
      // A bridge that was up and went away is usually another Claude Code
      // session taking over the port: retry fast first, then back off.
      if (socket.__opened) {
        failures = 0;
        nextTryAt = 0;
        scheduleReconnect(700);
        return;
      }
      if (!ev?.wasClean) failures++;
      nextTryAt = Date.now() + backoffMs() - 50;
      scheduleReconnect();
    };
    socket.onerror = () => {
      try {
        socket.close();
      } catch {}
    };
  } catch {
    setBadge(false);
    failures++;
    scheduleReconnect();
  }
}

function sendBridgeEvent(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

// A persistent page keeps running, so a plain timer replaces Chrome's alarms.
setInterval(connectWs, 24000);
browser.runtime.onStartup.addListener(() => connectWs());
// Clicking the icon retries right away, skipping the backoff.
browser.browserAction.onClicked.addListener(() => {
  failures = 0;
  nextTryAt = 0;
  connectWs();
});
browser.tabs.onActivated.addListener(() => connectWs());

// ---------------------------------------------------------------------------
// Agent tabs. Every agent tab is remembered with a session value (so the set
// survives an extension reload or a browser restart). Where the browser's
// tab-group API works, agent tabs also live in a native tab group; in forks
// where it doesn't (or before Firefox 138), the tracked set is the group.
// ---------------------------------------------------------------------------
const agentTabs = new Map(); // tabId -> group title
const groupedTabs = new Set(); // tabs placed in a native group by us
let nativeGroups = typeof browser.tabs.group === 'function' && Boolean(browser.tabGroups);
let groupError = '';

async function register(tabId, title) {
  agentTabs.set(tabId, title);
  await browser.sessions?.setTabValue(tabId, 'claudeGroup', title).catch(() => {});
}

function unregister(tabId) {
  agentTabs.delete(tabId);
  groupedTabs.delete(tabId);
  browser.sessions?.removeTabValue(tabId, 'claudeGroup').catch(() => {});
}

const registryReady = (async () => {
  const tabs = await browser.tabs.query({}).catch(() => []);
  for (const t of tabs) {
    const g = await browser.sessions?.getTabValue(t.id, 'claudeGroup').catch(() => undefined);
    if (g) agentTabs.set(t.id, g);
  }
})();

async function findGroup(groupTitle) {
  if (!nativeGroups) return null;
  try {
    const groups = await browser.tabGroups.query({title: groupTitle});
    return groups[0] ?? null;
  } catch {
    return null;
  }
}

const grouping = new Set(); // tabs being put into a group right now

async function addToGroup(tabId, groupTitle, color) {
  if (!nativeGroups) return null;
  grouping.add(tabId);
  try {
    const existing = await findGroup(groupTitle);
    const tab = await browser.tabs.get(tabId);
    const groupId = await browser.tabs.group(
      existing && existing.windowId === tab.windowId
        ? {groupId: existing.id, tabIds: [tabId]}
        : {tabIds: [tabId], createProperties: {windowId: tab.windowId}},
    );
    groupedTabs.add(tabId);
    await browser.tabGroups.update(groupId, {title: groupTitle, color, collapsed: false}).catch(() => {});
    return groupId;
  } catch (err) {
    // This browser has the API but grouping fails (some forks replace tab
    // groups with their own feature): track tabs ourselves from now on.
    nativeGroups = false;
    groupError = err?.message || String(err);
    return null;
  } finally {
    grouping.delete(tabId);
  }
}

browser.tabs.onUpdated.addListener((tabId, info) => {
  if (!('groupId' in info) || !nativeGroups || grouping.has(tabId)) return;
  // A tab the user drags out of the agent group is theirs again; one they
  // drag in becomes an agent tab.
  (async () => {
    if (groupedTabs.has(tabId) && info.groupId === -1) unregister(tabId);
    else if (info.groupId !== -1) {
      const g = await browser.tabGroups.get(info.groupId).catch(() => null);
      // A group being created has no title yet: nothing to decide.
      if (!g?.title) return;
      const ours = [...new Set(agentTabs.values())].includes(g.title);
      if (ours && !agentTabs.has(tabId)) {
        await register(tabId, g.title);
        groupedTabs.add(tabId);
      } else if (!ours && groupedTabs.has(tabId)) unregister(tabId);
    }
  })().catch(() => {});
});

async function listGroupTabs(groupTitle = DEFAULT_GROUP_TITLE) {
  await registryReady;
  const all = await browser.tabs.query({});
  const group = await findGroup(groupTitle);
  if (group) {
    for (const t of all) {
      if (t.groupId === group.id && !agentTabs.has(t.id)) {
        await register(t.id, groupTitle);
        groupedTabs.add(t.id);
      }
    }
  }
  const tabs = all.filter(t => agentTabs.get(t.id) === groupTitle).sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  return {
    groupId: group?.id ?? null,
    title: groupTitle,
    mode: group ? 'group' : 'tracked',
    windowId: tabs[0]?.windowId,
    tabs: tabs.map(t => ({tabId: t.id, index: t.index, windowId: t.windowId, active: t.active, url: t.url || '', title: t.title || ''})),
  };
}

// Several Claude Code sessions can share one browser. Each session gets its
// own current tab; a tab belongs to the session that opened or last used it,
// and a tab whose session has been quiet for 10 minutes can be adopted.
const tabOwner = new Map(); // tabId -> session
const sessionTab = new Map(); // session -> tabId
const sessionSeen = new Map(); // session -> last command time
const SESSION_IDLE_MS = 10 * 60 * 1000;

function claimTab(tabId, session = 'default') {
  tabOwner.set(tabId, session);
  sessionTab.set(session, tabId);
}

function ownedByOther(tabId, session) {
  const owner = tabOwner.get(tabId);
  if (!owner || owner === session) return false;
  return Date.now() - (sessionSeen.get(owner) || 0) < SESSION_IDLE_MS;
}

async function targetWindow(groupTitle) {
  const info = await listGroupTabs(groupTitle);
  if (info.windowId !== undefined) return info.windowId;
  const win = await browser.windows.getLastFocused({windowTypes: ['normal']}).catch(() => null);
  if (win?.id !== undefined) return win.id;
  return (await browser.windows.getAll({windowTypes: ['normal']}).catch(() => []))[0]?.id;
}

async function openTab(url = 'about:blank', groupTitle = DEFAULT_GROUP_TITLE, color = DEFAULT_GROUP_COLOR, session = 'default') {
  const windowId = await targetWindow(groupTitle);
  // Open blank and register before loading, so the page hooks (dialogs,
  // console) are in place from the first document.
  const tab = await browser.tabs.create({url: 'about:blank', active: !backgroundMode, ...(windowId !== undefined ? {windowId} : {})});
  await register(tab.id, groupTitle);
  await addToGroup(tab.id, groupTitle, color);
  claimTab(tab.id, session);
  if (url && url !== 'about:blank') {
    await browser.tabs.update(tab.id, {url});
    await waitForTabReady(tab.id, 10000, true);
  }
  const fresh = await browser.tabs.get(tab.id).catch(() => tab);
  await ensureHelpers(tab.id, 0, `Claude • ${fresh.title || 'Ready'}`);
  return {tabId: fresh.id, windowId: fresh.windowId, url: fresh.url || url, title: fresh.title || '', stealth: stealthMode};
}

async function resolveGroupTab(tabId, groupTitle = DEFAULT_GROUP_TITLE, session = 'default') {
  const info = await listGroupTabs(groupTitle);
  if (tabId !== undefined && tabId !== null) {
    const found = info.tabs.find(t => t.tabId === tabId);
    if (!found) throw new Error(`Tab ${tabId} is not one of the "${groupTitle}" agent tabs.`);
    if (!ownedByOther(found.tabId, session)) claimTab(found.tabId, session);
    return found;
  }
  const mine = info.tabs.find(t => t.tabId === sessionTab.get(session));
  if (mine) return mine;
  const free = info.tabs.filter(t => !ownedByOther(t.tabId, session));
  const pick = free.find(t => t.active) || free[free.length - 1];
  if (pick) {
    claimTab(pick.tabId, session);
    return pick;
  }
  return await openTab('about:blank', groupTitle, DEFAULT_GROUP_COLOR, session);
}

async function ensureGroup(groupTitle, color, initialUrl, session) {
  const existing = await listGroupTabs(groupTitle);
  if (initialUrl || existing.tabs.length === 0) {
    const opened = await openTab(initialUrl || 'about:blank', groupTitle, color, session);
    return {opened, ...(await listGroupTabs(groupTitle))};
  }
  return existing;
}

async function closeGroup(groupTitle, session) {
  const info = await listGroupTabs(groupTitle);
  if (!info.tabs.length) return {closedCount: 0};
  // Never close tabs another Claude Code session is still using.
  const ids = info.tabs.filter(t => !ownedByOther(t.tabId, session)).map(t => t.tabId);
  if (!ids.length) return {closedCount: 0, kept: info.tabs.length};
  await browser.tabs.remove(ids);
  const kept = info.tabs.length - ids.length;
  return {closedCount: ids.length, ...(kept ? {kept} : {})};
}

// ---------------------------------------------------------------------------
// Running code in agent pages
// ---------------------------------------------------------------------------
async function execIn(tabId, func, args = [], frameId = 0) {
  const res = await browser.scripting.executeScript({target: {tabId, frameIds: [frameId ?? 0]}, func, args, injectImmediately: true});
  const r = res?.[0];
  if (!r) throw new Error('The page did not answer (it may be loading or restricted).');
  if (r.error) throw r.error instanceof Error ? r.error : new Error(String(r.error?.message || r.error));
  return r.result;
}

// Call a method of the in-page engine (extension/dom.js).
const D = (tabId, frameId, method, ...args) => execIn(tabId, (m, a) => window.__claudeDom[m](...a), [method, args], frameId);

const RESTRICTED = 'Firefox does not let extensions script this page (about: pages, addons.mozilla.org, other extensions, PDF viewer, reader view). Open a normal web page.';

async function ensureHelpers(tabId, frameId = 0, statusText) {
  try {
    await browser.scripting.executeScript({
      target: {tabId, frameIds: [frameId]},
      files: frameId === 0 ? ['dom.js', 'overlay.js'] : ['dom.js'],
      injectImmediately: true,
    });
    await D(tabId, frameId, 'installHooks');
    if (statusText) await execIn(tabId, msg => window.__claudePilotOverlay?.setStatus(msg), [statusText]);
    return true;
  } catch {
    return false;
  }
}

// Resolves as soon as the page DOM is usable (interactive), not when every
// image and ad has finished.
async function waitForTabReady(tabId, timeoutMs = 10000, leftBlank = false) {
  const start = Date.now();
  await sleep(60);
  while (Date.now() - start < timeoutMs) {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) return null;
    if (leftBlank && tab.url === 'about:blank' && Date.now() - start < 3000) {
      await sleep(40);
      continue;
    }
    if (tab.status === 'complete') return tab;
    if (/^(https?|file):/.test(tab.url || '')) {
      const rs = await execIn(tabId, () => document.readyState).catch(() => null);
      if ((rs === 'interactive' || rs === 'complete') && navOf(tabId).committed !== false) return tab;
    }
    await sleep(100);
  }
  return await browser.tabs.get(tabId).catch(() => null);
}

// ---------------------------------------------------------------------------
// Navigation, page hooks, console and network capture
// ---------------------------------------------------------------------------
const nav = new Map(); // tabId -> {started, committed, stopped, same}
const navOf = tabId => {
  if (!nav.has(tabId)) nav.set(tabId, {});
  return nav.get(tabId);
};
const resetNav = tabId => nav.set(tabId, {});

const consoleLog = new Map(); // tabId -> [{level, text}]
const netLog = new Map(); // tabId -> Map(requestId -> entry)
const dialogLog = new Map(); // tabId -> ["confirm: Leave site? (accepted)"]
const tabOrigin = new Map();
const frameAliases = new Map(); // tabId -> {byId: Map, byAlias: Map, next}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

browser.webNavigation.onBeforeNavigate.addListener(d => {
  if (d.frameId === 0 && agentTabs.has(d.tabId)) navOf(d.tabId).started = true;
});

browser.webNavigation.onCommitted.addListener(d => {
  if (!agentTabs.has(d.tabId)) return;
  if (d.frameId === 0) {
    navOf(d.tabId).committed = true;
    const origin = originOf(d.url);
    if (tabOrigin.has(d.tabId) && tabOrigin.get(d.tabId) !== origin) {
      consoleLog.delete(d.tabId);
      netLog.delete(d.tabId);
    }
    tabOrigin.set(d.tabId, origin);
    frameAliases.delete(d.tabId);
  }
  // Answer dialogs and capture the console from the first moment of the new
  // document, in the page and in each of its frames.
  ensureHooks(d.tabId, d.frameId);
});

async function ensureHooks(tabId, frameId) {
  for (let i = 0; i < 3; i++) {
    try {
      await browser.scripting.executeScript({target: {tabId, frameIds: [frameId]}, files: ['dom.js'], injectImmediately: true});
      await D(tabId, frameId, 'installHooks');
      return;
    } catch {
      await sleep(50);
    }
  }
}

for (const ev of ['onHistoryStateUpdated', 'onReferenceFragmentUpdated']) {
  browser.webNavigation[ev].addListener(d => {
    if (d.frameId === 0 && agentTabs.has(d.tabId)) navOf(d.tabId).same = true;
  });
}
browser.webNavigation.onErrorOccurred.addListener(d => {
  if (d.frameId === 0 && agentTabs.has(d.tabId) && !navOf(d.tabId).committed) navOf(d.tabId).stopped = true;
});

browser.runtime.onMessage.addListener((msg, sender) => {
  const tabId = sender.tab?.id;
  if (tabId === undefined || !agentTabs.has(tabId) || !msg?.claude) return;
  if (msg.claude === 'console') {
    const list = consoleLog.get(tabId) || [];
    list.push({level: msg.level, text: String(msg.text).slice(0, 400)});
    if (list.length > 400) list.splice(0, list.length - 400);
    consoleLog.set(tabId, list);
  } else if (msg.claude === 'dialog') {
    const list = dialogLog.get(tabId) || [];
    list.push(msg.text);
    dialogLog.set(tabId, list.slice(-5));
  }
});

function netOf(tabId) {
  let m = netLog.get(tabId);
  if (!m) netLog.set(tabId, (m = new Map()));
  return m;
}
const NET_TYPE = {xmlhttprequest: 'xhr', main_frame: 'document', sub_frame: 'iframe', stylesheet: 'css', imageset: 'image'};
const ALL_URLS = {urls: ['<all_urls>']};
browser.webRequest.onBeforeRequest.addListener(d => {
  if (!agentTabs.has(d.tabId)) return;
  const m = netOf(d.tabId);
  m.set(d.requestId, {method: d.method, url: d.url, type: NET_TYPE[d.type] || d.type, status: 'pending'});
  if (m.size > 500) m.delete(m.keys().next().value);
}, ALL_URLS);
browser.webRequest.onCompleted.addListener(d => {
  const e = netLog.get(d.tabId)?.get(d.requestId);
  if (!e) return;
  e.status = d.statusCode;
  if (d.responseSize) e.size = d.responseSize;
  if (d.fromCache) e.cached = true;
}, ALL_URLS);
browser.webRequest.onErrorOccurred.addListener(d => {
  const e = netLog.get(d.tabId)?.get(d.requestId);
  if (e) e.status = /ABORTED/.test(d.error) ? 'canceled' : `failed ${d.error}`;
}, ALL_URLS);

// After an action: if it started a main-frame navigation, wait for the new
// page; otherwise return after a short look. likelyNav widens the look for
// links and submit buttons.
async function settle(tabId, likelyNav = false) {
  const lookUntil = Date.now() + (likelyNav ? 500 : 60);
  for (;;) {
    await sleep(25);
    const n = navOf(tabId);
    if (n.started || n.committed) break;
    if (Date.now() >= lookUntil) return;
  }
  const end = Date.now() + 10000;
  const softEnd = Date.now() + 1500;
  for (;;) {
    const n = navOf(tabId);
    if (n.committed) {
      await waitForTabReady(tabId, Math.max(0, end - Date.now()));
      return;
    }
    // Same-document change, download, or a cancelled navigation.
    if (n.same || n.stopped) return;
    if (Date.now() > softEnd) {
      const t = await browser.tabs.get(tabId).catch(() => null);
      if (t?.status !== 'loading') return;
    }
    if (Date.now() > end) return;
    await sleep(30);
  }
}

// ---------------------------------------------------------------------------
// Frames. Cross-origin iframes (payment fields, embedded forms) are separate
// documents the top page can't read, so they are scripted one frame at a
// time and get short aliases (f1, f2, ...) for their uids.
// ---------------------------------------------------------------------------
function aliasOf(tabId, frameId) {
  let a = frameAliases.get(tabId);
  if (!a) frameAliases.set(tabId, (a = {byId: new Map(), byAlias: new Map(), next: 1}));
  if (!a.byId.has(frameId)) {
    const alias = `f${a.next++}`;
    a.byId.set(frameId, alias);
    a.byAlias.set(alias, frameId);
  }
  return a.byId.get(frameId);
}
const frameOfAlias = (tabId, alias) => frameAliases.get(tabId)?.byAlias.get(alias);

async function crossOriginFrames(tabId) {
  const frames = await browser.webNavigation.getAllFrames({tabId}).catch(() => []);
  const top = frames?.find(f => f.frameId === 0);
  if (!top) return [];
  const topOrigin = originOf(top.url);
  const out = [];
  for (const f of frames) {
    if (f.parentFrameId !== 0 || !/^https?:/.test(f.url) || originOf(f.url) === topOrigin) continue;
    const size = await execIn(tabId, () => [innerWidth, innerHeight, document.title], [], f.frameId).catch(() => null);
    if (!size || size[0] <= 4 || size[1] <= 4) continue;
    out.push({frameId: f.frameId, alias: aliasOf(tabId, f.frameId), href: f.url, title: size[2]});
    if (out.length >= 8) break;
  }
  return out;
}

async function frameOffset(tabId, frameId) {
  return await execIn(
    tabId,
    id => {
      const D = window.__claudeDom;
      for (const f of D.all('iframe, frame')) {
        let fid = null;
        try {
          fid = browser.runtime.getFrameId(f);
        } catch {}
        if (fid !== id) continue;
        const b = D.box(f);
        return {x: b.x + f.clientLeft, y: b.y + f.clientTop};
      }
      return null;
    },
    [frameId],
  ).catch(() => null);
}

async function frameSnapshot(tabId, fr, limit, query) {
  if (!(await ensureHelpers(tabId, fr.frameId))) return null;
  const r = await D(tabId, fr.frameId, 'snapshot', limit, false, query || '').catch(() => null);
  if (!r) return null;
  r.elements = r.elements.map(e => ({...e, uid: `${fr.alias}:${e.uid}`}));
  return r;
}

const hostOf = href => {
  try {
    return new URL(href).host;
  } catch {
    return href.slice(0, 40);
  }
};

async function buildPageSnapshot(tabId, maxElements = 80, viewportOnly = false, query = '', frame = null) {
  if (!(await ensureHelpers(tabId))) throw new Error(RESTRICTED);
  for (let i = 0; i < 10; i++) {
    const pending = await D(tabId, 0, 'framesPending').catch(() => 0);
    if (!pending) break;
    await sleep(100);
  }
  if (frame) {
    // Controls of one cross-origin iframe ("f2" from a snapshot line).
    const fr = (await crossOriginFrames(tabId)).find(f => f.alias === frame);
    if (!fr) throw new Error(`Frame ${frame} not found (take a new snapshot).`);
    const r = await frameSnapshot(tabId, fr, maxElements, query);
    if (!r) throw new Error(`Frame ${frame} can't be scripted.`);
    return {...r, title: `[frame ${hostOf(fr.href)}] ${r.title}`};
  }
  const result = await D(tabId, 0, 'snapshot', maxElements, Boolean(viewportOnly), query || '');
  // One summary line per cross-origin iframe (keeps snapshots short); a query
  // also searches inside them.
  for (const fr of await crossOriginFrames(tabId)) {
    const r = await frameSnapshot(tabId, fr, query ? maxElements : 200, query);
    if (!r || !result) continue;
    if (query) {
      result.elements.push(...r.elements);
      result.matches = (result.matches || 0) + (r.matches || 0);
    } else if (r.elements.length) {
      result.elements.push({
        uid: fr.alias,
        tag: 'iframe',
        type: '',
        role: '',
        label: `${hostOf(fr.href)}${fr.title ? ` - ${fr.title.slice(0, 30)}` : ''}`,
        href: '',
        value: '',
        state: `${r.elements.length}${r.more ? '+' : ''} controls; pilot_snapshot frame=${fr.alias}`,
      });
    }
  }
  const dialogs = dialogLog.get(tabId);
  if (dialogs?.length && result) {
    result.dialogs = dialogs;
    dialogLog.delete(tabId);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Locating targets (also inside cross-origin iframes)
// ---------------------------------------------------------------------------
async function locateInFrame(tabId, frameId, opts, instant) {
  if (!(await ensureHelpers(tabId, frameId))) return null;
  const r = await D(tabId, frameId, 'locate', {...opts, instant: true, clickAnim: false}).catch(() => null);
  if (!r?.found) return null;
  const off = await frameOffset(tabId, frameId);
  if (!off) return null;
  const q = r.rect;
  r.rect = {x: q.x + off.x, y: q.y + off.y, width: q.width, height: q.height, cx: q.cx + off.x, cy: q.cy + off.y};
  if (!instant) {
    await execIn(tabId, (x, y, l) => window.__claudePilotOverlay?.moveTo(x, y, l, 200), [r.rect.cx, r.rect.cy, r.label]).catch(() => {});
  }
  return {...r, frameId};
}

async function locateAndAnimate(tabId, opts) {
  const instant = backgroundMode && !recordings.has(tabId);
  const m = /^(f\d+):(e\d+)$/.exec(opts.uid || '');
  if (m) {
    const frameId = frameOfAlias(tabId, m[1]);
    const r = frameId != null && (await locateInFrame(tabId, frameId, {...opts, uid: m[2]}, instant));
    if (!r) throw new Error(`Not found: uid ${opts.uid} (the frame changed; take a new snapshot).`);
    return r;
  }
  if (!(await ensureHelpers(tabId))) throw new Error(RESTRICTED);
  const result = await D(tabId, 0, 'locate', {...opts, instant});
  if (result?.found && result.frame != null) {
    // The point is inside a cross-origin iframe: act there, in its coordinates.
    const inner = await locateInFrame(tabId, result.frame, {...opts, uid: null, selector: null, text: null, x: result.fx, y: result.fy}, true);
    if (!inner) throw new Error(`Can't reach the frame at ${opts.x},${opts.y}.`);
    return {...inner, rect: result.rect, px: result.fx, py: result.fy, byPoint: true};
  }
  if (!result?.found && !opts.uid && (opts.text || opts.selector)) {
    // Not on the page itself: try cross-origin iframes (card fields, embedded forms).
    for (const fr of await crossOriginFrames(tabId)) {
      const r = await locateInFrame(tabId, fr.frameId, opts, instant);
      if (r) return r;
    }
  }
  if (!result?.found) {
    const {uid, selector, text} = opts;
    const what = uid ? `uid ${uid}` : selector ? `selector ${selector}` : `text "${text}"`;
    const hint = uid ? ' (uids reset when the page changes)' : '';
    const near = result?.near?.length ? ` Closest: ${result.near.join(' | ')}` : ' Run pilot_snapshot.';
    throw new Error(`Not found: ${what}${hint}.${near}`);
  }
  const byPoint = !opts.uid && !opts.selector && !opts.text && typeof opts.x === 'number';
  return {...result, frameId: 0, byPoint, px: opts.x, py: opts.y};
}

// Where an action aims: the marked element, or a point in that frame.
const aim = loc => (loc.byPoint ? [null, loc.px, loc.py] : [TARGET, null, null]);

// ---------------------------------------------------------------------------
// Input helpers (stealth pacing lives here; the events themselves in dom.js)
// ---------------------------------------------------------------------------
async function stealthPath(tabId, frameId, tx, ty) {
  const cur = cursorPositions.get(tabId) || {x: Math.max(80, tx - randomBetween(120, 220)), y: Math.max(80, ty - randomBetween(80, 180))};
  const dx = tx - cur.x;
  const dy = ty - cur.y;
  const dist = Math.hypot(dx, dy);
  const steps = dist < 4 ? 1 : Math.min(20, Math.max(5, Math.floor(dist / 25)));
  const bend = (Math.random() - 0.5) * Math.min(dist * 0.35, 70);
  const midX = (cur.x + tx) / 2 - (dist ? (dy / dist) * bend : 0);
  const midY = (cur.y + ty) / 2 + (dist ? (dx / dist) * bend : 0);
  for (let i = 1; i <= steps; i++) {
    const t = 1 - Math.pow(1 - i / steps, 3);
    const inv = 1 - t;
    let x = inv * inv * cur.x + 2 * inv * t * midX + t * t * tx;
    let y = inv * inv * cur.y + 2 * inv * t * midY + t * t * ty;
    if (i < steps) {
      x += (Math.random() - 0.5) * 1.5;
      y += (Math.random() - 0.5) * 1.5;
    }
    if (frameId === 0) await D(tabId, 0, 'moveTo', Math.round(x), Math.round(y)).catch(() => {});
    await sleep(randomInt(6, 15));
  }
  cursorPositions.set(tabId, {x: tx, y: ty});
}

async function clickAt(tabId, loc, {button = 'left', clicks = 1, modifiers = '', stealth = false} = {}) {
  if (stealth) {
    await stealthPath(tabId, loc.frameId, loc.rect.cx, loc.rect.cy);
    await sleep(Math.max(35, Math.min(110, Math.round(randomGaussian(65, 18)))));
  }
  cursorPositions.set(tabId, {x: loc.rect.cx, y: loc.rect.cy});
  const [sel, x, y] = aim(loc);
  const r = await D(tabId, loc.frameId, 'click', sel, x, y, {button, clicks, modifiers});
  if (stealth) await sleep(randomInt(30, 60));
  return r;
}

// The frame that has keyboard focus: the top page, or a cross-origin iframe
// focused inside it.
async function focusedFrame(tabId) {
  return (
    (await execIn(tabId, () => {
      const a = window.__claudeDom?.deepActive();
      if (a && (a.tagName === 'IFRAME' || a.tagName === 'FRAME')) {
        try {
          return browser.runtime.getFrameId(a);
        } catch {}
      }
      return 0;
    }).catch(() => 0)) || 0
  );
}

async function pressKeys(tabId, keys, repeat = 1, {stealth = false, frameId} = {}) {
  const fid = frameId ?? (await focusedFrame(tabId));
  if (fid) await ensureHelpers(tabId, fid);
  const combos = String(keys).trim().split(/\s+/).filter(Boolean);
  let submitted = false;
  for (let i = 0; i < repeat; i++) {
    for (const c of combos) {
      const r = await D(tabId, fid, 'press', c);
      if (r?.submitted) submitted = true;
      if (stealth) await sleep(randomInt(35, 75));
    }
    if (stealth && i < repeat - 1) await sleep(randomInt(60, 120));
  }
  return {submitted};
}

async function typeText(tabId, frameId, value, perKey, stealth) {
  if (!perKey && !stealth) {
    if (!(await D(tabId, frameId, 'insert', value))) throw new Error('Nothing editable has focus here: click a field first, or give uid/text/selector.');
    return;
  }
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    await D(tabId, frameId, 'press', ch === '\n' ? 'Enter' : ch === ' ' ? 'Space' : ch);
    if (stealth && i < value.length - 1) {
      let flight = Math.max(40, Math.min(180, Math.round(randomGaussian(85, 25))));
      if (ch === ' ') flight += randomInt(35, 90);
      else if (/[.,!?;:]/.test(ch)) flight += randomInt(50, 130);
      else if (/[A-Z]/.test(ch)) flight += randomInt(20, 50);
      if (Math.random() < 0.04) flight += randomInt(100, 200);
      await sleep(flight);
    }
  }
}

function normalizeUrl(url) {
  const u = String(url || '').trim();
  if (!u || /^[a-z][a-z0-9+.-]*:/i.test(u)) return u || 'about:blank';
  return `https://${u}`;
}

const focusProps = () => (backgroundMode ? {} : {active: true});

async function prepTab(tabId) {
  if (!backgroundMode) await browser.tabs.update(tabId, {active: true}).catch(() => {});
}

// ---------------------------------------------------------------------------
// Screenshots: tabs.captureTab renders any tab, including hidden ones, and
// takes a rect in page (document) coordinates, so full pages and elements
// need no scrolling tricks.
// ---------------------------------------------------------------------------
async function shrinkImage(dataUrl, maxWidth, quality = 0.6) {
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, maxWidth / bmp.width);
  const w = Math.round(bmp.width * k);
  const h = Math.round(bmp.height * k);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  return {base64: canvas.toDataURL('image/jpeg', quality).split(',')[1], imgWidth: w};
}

async function setHud(tabId, visible) {
  await execIn(tabId, v => {
    const h = document.getElementById('__claude_pilot_hud_host__');
    if (h) h.style.visibility = v ? 'visible' : 'hidden';
  }, [visible]).catch(() => {});
}

async function takeScreenshot(tabId, params) {
  const format = params.format === 'png' ? 'png' : 'jpeg';
  if (!(await ensureHelpers(tabId))) throw new Error(RESTRICTED);
  const m = await execIn(
    tabId,
    (uid, sel) => {
      const D = window.__claudeDom;
      const out = {sx: scrollX, sy: scrollY, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, pw: 0, ph: 0, el: null};
      const se = document.scrollingElement || document.documentElement;
      out.pw = Math.max(se.scrollWidth, innerWidth);
      out.ph = Math.max(se.scrollHeight, innerHeight);
      if (uid || sel) {
        const el = uid ? D.byUid(uid) : D.one(sel);
        if (!el) return {...out, missing: true};
        el.scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'});
        const r = D.box(el);
        out.sx = scrollX;
        out.sy = scrollY;
        out.el = {x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height};
      }
      return out;
    },
    [params.uid && !params.uid.includes(':') ? params.uid : null, params.selector || null],
  );
  if (m.missing) throw new Error('Screenshot target element not found. Run pilot_snapshot first.');
  const region = Array.isArray(params.region) && params.region.length === 4 ? params.region : null;
  let rect;
  if (region) {
    const [x0, y0, x1, y1] = region;
    rect = {x: m.sx + Math.min(x0, x1), y: m.sy + Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0)};
  } else if (m.el) rect = m.el;
  else if (params.fullPage) rect = {x: 0, y: 0, width: m.pw, height: Math.min(m.ph, 16000)};
  else rect = {x: m.sx, y: m.sy, width: m.vw, height: m.vh};
  rect.width = Math.max(1, Math.round(rect.width));
  rect.height = Math.max(1, Math.round(rect.height));
  const maxWidth = params.maxWidth || 0;
  // Regions are zoomed (re-rendered at up to 2x) so small UI is readable.
  let scale = region ? Math.min(2 * m.dpr, Math.max(m.dpr, (maxWidth || 900) / rect.width)) : m.dpr;
  if (maxWidth && !region) scale = Math.min(scale, maxWidth / rect.width);
  // Very tall pages: keep the image within what the renderer allows.
  scale = Math.min(scale, 32000 / rect.height, 16000 / rect.width);
  if (params.clean) await setHud(tabId, false);
  try {
    const dataUrl = await browser.tabs.captureTab(tabId, {format, ...(format === 'jpeg' ? {quality: params.quality ?? 80} : {}), rect, scale});
    const out = {
      base64: dataUrl.split(',')[1],
      format,
      cssWidth: Math.round(rect.width),
      imgWidth: Math.round(rect.width * scale),
      viewport: !region && !m.el && !params.fullPage,
    };
    if (params.preview) {
      const p = await shrinkImage(dataUrl, params.previewWidth || 1024).catch(() => null);
      if (p) out.preview = {...p, cssWidth: out.cssWidth, viewport: out.viewport};
    }
    return out;
  } finally {
    if (params.clean) await setHud(tabId, true);
  }
}

// ---------------------------------------------------------------------------
// Recording: the agent tab is captured (captureTab works while it is hidden)
// at the requested rate and the JPEG frames stream to the companion, which
// encodes the video. Only that tab is ever captured.
// ---------------------------------------------------------------------------
const recordings = new Map(); // tabId -> {recId, opts, frames, running}

async function setRecBadge(tabId, on) {
  await execIn(tabId, v => window.__claudePilotOverlay?.setRecording?.(v), [on]).catch(() => {});
}

async function recordLoop(tabId, rec) {
  const gap = 1000 / Math.max(1, rec.opts.fps);
  while (rec.running) {
    const t0 = Date.now();
    try {
      const tab = await browser.tabs.get(tabId);
      const scale = Math.min(1, rec.opts.maxWidth / Math.max(1, tab.width || rec.opts.maxWidth));
      const dataUrl = await browser.tabs.captureTab(tabId, {format: 'jpeg', quality: rec.opts.quality, scale});
      if (!rec.running) break;
      sendBridgeEvent({type: 'frame', recId: rec.recId, ts: t0, data: dataUrl.split(',')[1]});
      rec.frames++;
    } catch {
      if (!agentTabs.has(tabId)) break;
    }
    await sleep(Math.max(5, gap - (Date.now() - t0)));
  }
}

browser.tabs.onUpdated.addListener(async (tabId, info) => {
  const rec = recordings.get(tabId);
  if (!rec || info.status !== 'complete') return;
  // A navigation drops the overlay: put the REC badge back.
  await ensureHelpers(tabId);
  if (rec.opts.badge) await setRecBadge(tabId, true);
});

browser.tabs.onRemoved.addListener(tabId => {
  const owner = tabOwner.get(tabId);
  tabOwner.delete(tabId);
  if (owner && sessionTab.get(owner) === tabId) sessionTab.delete(owner);
  nav.delete(tabId);
  consoleLog.delete(tabId);
  netLog.delete(tabId);
  frameAliases.delete(tabId);
  agentTabs.delete(tabId);
  groupedTabs.delete(tabId);
  const rec = recordings.get(tabId);
  if (!rec) return;
  rec.running = false;
  recordings.delete(tabId);
  sendBridgeEvent({type: 'recordEnded', recId: rec.recId, reason: 'tab closed'});
});

async function recordStart(tabId, params) {
  if (recordings.has(tabId)) throw new Error(`Tab ${tabId} is already being recorded (${recordings.get(tabId).recId}).`);
  const opts = {
    quality: params.quality ?? 70,
    maxWidth: params.maxWidth ?? 1280,
    fps: Math.min(params.fps ?? 10, 30),
    badge: params.badge !== false,
  };
  const rec = {recId: params.recId, opts, frames: 0, running: true};
  recordings.set(tabId, rec);
  await ensureHelpers(tabId);
  if (opts.badge) await setRecBadge(tabId, true);
  rec.loop = recordLoop(tabId, rec);
  return {recId: params.recId, tabId};
}

async function recordStop(recId) {
  for (const [tabId, rec] of recordings) {
    if (recId && rec.recId !== recId) continue;
    rec.running = false;
    recordings.delete(tabId);
    await rec.loop?.catch(() => {});
    if (rec.opts.badge) await setRecBadge(tabId, false);
    return {recId: rec.recId, tabId, frames: rec.frames};
  }
  return {recId, frames: 0, missing: true};
}

// ---------------------------------------------------------------------------
// Commands from the companion
// ---------------------------------------------------------------------------
async function dispatchCommand(method, params) {
  if (typeof params.background === 'boolean') backgroundMode = params.background;
  if (typeof params.stealth === 'boolean') stealthMode = params.stealth;
  params.session = params.session || 'default';
  sessionSeen.set(params.session, Date.now());
  const groupTitle = params.groupTitle || DEFAULT_GROUP_TITLE;
  const groupColor = params.groupColor || DEFAULT_GROUP_COLOR;
  const isStealth = typeof params.stealth === 'boolean' ? params.stealth : stealthMode;

  switch (method) {
    case 'ensureGroup': {
      const res = await ensureGroup(groupTitle, groupColor, params.initialUrl, params.session);
      const info = await getBrowserInfo();
      return {...res, browser: `${info.name} ${info.version}`, groups: nativeGroups, groupError};
    }
    case 'listTabs': {
      const info = await listGroupTabs(groupTitle);
      const mine = sessionTab.get(params.session);
      info.tabs = info.tabs.map(t => ({...t, current: t.tabId === mine, other: ownedByOther(t.tabId, params.session)}));
      return info;
    }
    case 'openTab': {
      const groupHasTabs = (await listGroupTabs(groupTitle)).tabs.length > 0;
      if (params.newTab === false && groupHasTabs) {
        const cur = await resolveGroupTab(params.tabId, groupTitle, params.session);
        resetNav(cur.tabId);
        await browser.tabs.update(cur.tabId, {url: normalizeUrl(params.url), ...focusProps()});
        await settle(cur.tabId, true);
        await waitForTabReady(cur.tabId);
        return {tabId: cur.tabId, snapshot: await buildPageSnapshot(cur.tabId, 60).catch(e => ({title: '', url: params.url, elements: [], error: e.message}))};
      }
      const tabInfo = await openTab(normalizeUrl(params.url), groupTitle, groupColor, params.session);
      return {tabInfo, tabId: tabInfo.tabId, snapshot: await buildPageSnapshot(tabInfo.tabId, 60).catch(() => null)};
    }
    case 'selectTab': {
      const info = await listGroupTabs(groupTitle);
      const match = info.tabs.find(t => (params.tabId !== undefined && t.tabId === params.tabId) || (params.urlIncludes && t.url.includes(params.urlIncludes)));
      if (!match) throw new Error(`Matching tab not found among the "${groupTitle}" agent tabs.`);
      claimTab(match.tabId, params.session);
      const tab = await browser.tabs.update(match.tabId, {active: true});
      await browser.windows.update(tab.windowId, {focused: true}).catch(() => {});
      await ensureHelpers(tab.id, 0, `Claude • ${tab.title || ''}`);
      return {tabId: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || ''};
    }
    case 'navigate': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const how = String(params.url || '').trim().toLowerCase();
      resetNav(tab.tabId);
      if (how === 'back') await browser.tabs.goBack(tab.tabId);
      else if (how === 'forward') await browser.tabs.goForward(tab.tabId);
      else if (how === 'reload') await browser.tabs.reload(tab.tabId);
      else await browser.tabs.update(tab.tabId, {url: normalizeUrl(params.url), ...focusProps()});
      await settle(tab.tabId, true);
      await waitForTabReady(tab.tabId);
      return {tabId: tab.tabId, snapshot: await buildPageSnapshot(tab.tabId, 60)};
    }
    case 'snapshot': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      return await buildPageSnapshot(tab.tabId, params.maxElements || 80, params.viewportOnly, params.query, params.frame);
    }
    case 'click': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      resetNav(tab.tabId);
      const targeted = params.uid || params.selector || params.text;
      const button = ['left', 'right', 'middle'].includes(params.button) ? params.button : 'left';
      const clicks = Math.min(Math.max(Number(params.clicks) || 1, 1), 3);
      const loc = await locateAndAnimate(tab.tabId, {
        uid: params.uid,
        selector: params.selector,
        text: params.text,
        x: targeted ? undefined : params.x,
        y: targeted ? undefined : params.y,
        label: params.hover ? `Hovering ${params.uid || params.text || ''}` : undefined,
        clickAnim: !params.hover,
        markAttr: 'data-claude-target',
      });
      if (loc.tag === 'select' && !params.hover && button === 'left') {
        // A native <select> popup can't be driven by page events; pick with pilot_fill.
        return {clickedLabel: loc.label, note: `options: ${loc.options.join(' | ')} (choose with pilot_fill)`, snapshot: null};
      }
      let newTab = null;
      if (params.hover) {
        if (isStealth) await stealthPath(tab.tabId, loc.frameId, loc.rect.cx, loc.rect.cy);
        const [sel, x, y] = aim(loc);
        await D(tab.tabId, loc.frameId, 'hover', sel, x, y);
        await sleep(isStealth ? randomInt(120, 240) : 60); // let hover menus open
      } else {
        const r = await clickAt(tab.tabId, loc, {button, clicks, modifiers: params.modifiers, stealth: isStealth});
        if (r?.newTab) {
          // Links to a new tab or window open as a new agent tab.
          const opened = await openTab(r.newTab, groupTitle, groupColor, params.session);
          newTab = opened.tabId;
          // The session stays on the tab it clicked in, as a person would.
          claimTab(tab.tabId, params.session);
        }
      }
      await settle(tab.tabId, Boolean(loc?.nav));
      const snap = params.withSnapshot === false || newTab ? null : await buildPageSnapshot(tab.tabId, 60).catch(() => null);
      return {clickedLabel: loc.label, snapshot: snap, newTab};
    }
    case 'fill': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      if (!(await ensureHelpers(tab.tabId))) throw new Error(RESTRICTED);
      const value = params.value == null ? '' : String(params.value);
      const targeted = Boolean(params.uid || params.selector || params.text);
      const clear = params.clear ?? targeted;
      let loc = null;
      let note = '';
      if (targeted) {
        loc = await locateAndAnimate(tab.tabId, {
          uid: params.uid,
          selector: params.selector,
          text: params.text,
          label: `Filling ${params.uid || params.text || 'field'}`,
          clickAnim: true,
          markAttr: 'data-claude-target',
          forInput: true,
        });
      }
      const fid = loc ? loc.frameId : await focusedFrame(tab.tabId);
      if (fid) await ensureHelpers(tab.tabId, fid);
      const kind = loc?.kind || 'focused';
      if (kind === 'select') {
        const r = await D(tab.tabId, fid, 'selectOption', value);
        if (!r.ok) throw new Error(`No option "${value}". Options: ${r.options.join(' | ')}`);
        note = ` -> "${r.text}"`;
      } else if (kind === 'check') {
        const want = /^(true|on|yes|1|checked|check)$/i.test(value);
        if (loc.checked !== want) await clickAt(tab.tabId, loc, {stealth: isStealth});
        note = want ? ' (checked)' : ' (unchecked)';
      } else if (kind === 'picker' || kind === 'range') {
        const r = await D(tab.tabId, fid, 'setPicker', value);
        if (!r.ok) {
          const format = {date: 'YYYY-MM-DD', time: 'HH:MM', 'datetime-local': 'YYYY-MM-DDTHH:MM', month: 'YYYY-MM', week: 'YYYY-Www', color: '#rrggbb', range: 'a number'}[loc.type] || 'the input format';
          throw new Error(`The ${loc.type} field did not accept "${value}". Use ${format}.`);
        }
      } else {
        // Text: click into the field like a person, select what's there if
        // replacing it, then type. Text goes in as trusted input events.
        if (loc) {
          await clickAt(tab.tabId, loc, {stealth: isStealth});
          await D(tab.tabId, fid, 'focusField', clear);
        } else if (clear) {
          await D(tab.tabId, fid, 'press', 'ctrl+a');
        }
        if (clear && !value) await D(tab.tabId, fid, 'deleteSelection');
        if (value) await typeText(tab.tabId, fid, value, Boolean(params.typing), isStealth);
        if (loc && clear) {
          const got = await D(tab.tabId, fid, 'fieldValue').catch(() => null);
          if (got !== null && String(got).replace(/\r/g, '').trim() !== value.replace(/\r/g, '').trim() && loc.kind === 'text') {
            // The page rewrote the value (masks, formatters): say what stuck.
            note = ` (field now shows ${JSON.stringify(String(got).slice(0, 60))})`;
          }
        }
        await D(tab.tabId, fid, 'change').catch(() => {});
      }
      if (params.submit) {
        resetNav(tab.tabId);
        await pressKeys(tab.tabId, 'Enter', 1, {frameId: fid});
        await settle(tab.tabId, true);
      }
      const fresh = await browser.tabs.get(tab.tabId);
      const snap = params.withSnapshot ? await buildPageSnapshot(tab.tabId, 60).catch(() => null) : null;
      return {label: loc?.label || 'focused element', note, url: fresh.url || '', snapshot: snap};
    }
    case 'search': {
      const q = encodeURIComponent(params.query);
      const url =
        params.engine === 'google'
          ? `https://www.google.com/search?q=${q}`
          : params.engine === 'bing'
            ? `https://www.bing.com/search?q=${q}`
            : `https://duckduckgo.com/?q=${q}`;
      return await dispatchCommand('openTab', {...params, url, newTab: params.newTab ?? false});
    }
    case 'upload': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      const loc = await locateAndAnimate(tab.tabId, {
        uid: params.uid,
        selector: params.selector || (params.uid ? null : 'input[type="file"]'),
        label: `Uploading ${params.files.map(f => f.name).join(', ')}`,
        clickAnim: false,
        markAttr: 'data-claude-upload',
      });
      const r = await D(tab.tabId, loc.frameId, 'upload', params.files, 'data-claude-upload');
      if (!r.ok) throw new Error('The upload target disappeared.');
      await ensureHelpers(tab.tabId, 0, 'Claude • File uploaded ✔');
      return {dropped: r.dropped};
    }
    case 'scroll': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const px = params.pixels || 600;
      const targeted = params.uid || params.selector || typeof params.x === 'number';
      const dir = params.direction || (targeted ? undefined : 'down');
      if (targeted && !dir) {
        const loc = await locateAndAnimate(tab.tabId, {uid: params.uid, selector: params.selector, label: 'Scrolling into view', clickAnim: false});
        return {direction: 'into view', label: loc.label};
      }
      const delta = {down: [0, px], up: [0, -px], right: [px, 0], left: [-px, 0], bottom: [0, 1e7], top: [0, -1e7]}[dir];
      let loc = null;
      if (targeted) {
        loc = await locateAndAnimate(tab.tabId, {uid: params.uid, selector: params.selector, x: params.x, y: params.y, label: `Scrolling ${dir}`, clickAnim: false, markAttr: 'data-claude-target'});
      } else if (!(await ensureHelpers(tab.tabId, 0, `Scrolling ${dir}...`))) throw new Error(RESTRICTED);
      // Scrolls the page, or (if the page itself can't move, as in Gmail/Slack
      // and many single-page apps) the panel under the target or the middle.
      const scrollFn = (dx, dy, targeted, px, py) => {
        const D = window.__claudeDom;
        const se = document.scrollingElement || document.documentElement;
        const tryScroll = el => {
          const before = [el.scrollLeft, el.scrollTop];
          el.scrollBy({left: dx, top: dy, behavior: 'instant'});
          return el.scrollLeft !== before[0] || el.scrollTop !== before[1];
        };
        let start = null;
        if (targeted) start = D.one('[data-claude-target="1"]') || (typeof px === 'number' ? D.atPoint(px, py) : null);
        if (!start && tryScroll(se)) return {y: Math.round(se.scrollTop), height: se.scrollHeight};
        if (!start) start = D.atPoint(innerWidth / 2, innerHeight / 2);
        for (const el of D.scrollChain(start)) {
          if (tryScroll(el)) {
            return el === se ? {y: Math.round(se.scrollTop), height: se.scrollHeight} : {inner: true, y: Math.round(el.scrollTop), height: el.scrollHeight};
          }
        }
        return {moved: false, y: Math.round(se.scrollTop), height: se.scrollHeight};
      };
      const fid = loc?.frameId || 0;
      let r;
      if (isStealth && Math.abs(delta[0]) < 1e6 && Math.abs(delta[1]) < 1e6) {
        let anyMoved = false;
        for (let i = 0; i < 3; i++) {
          r = await execIn(tab.tabId, scrollFn, [Math.round(delta[0] / 3), Math.round(delta[1] / 3), Boolean(targeted), params.x ?? null, params.y ?? null], fid);
          if (r && r.moved !== false) anyMoved = true;
          await sleep(randomInt(25, 45));
        }
        if (anyMoved && r && r.moved === false) delete r.moved;
      } else {
        r = await execIn(tab.tabId, scrollFn, [delta[0], delta[1], Boolean(targeted), loc?.byPoint ? loc.px : params.x ?? null, loc?.byPoint ? loc.py : params.y ?? null], fid);
      }
      await sleep(40);
      return {direction: dir, label: loc?.label, ...r};
    }
    case 'press': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      if (!(await ensureHelpers(tab.tabId))) throw new Error(RESTRICTED);
      resetNav(tab.tabId);
      const r = await pressKeys(tab.tabId, params.key, Math.min(Math.max(Number(params.repeat) || 1, 1), 100), {stealth: isStealth});
      await settle(tab.tabId, r.submitted || /enter/i.test(String(params.key)));
      return {key: params.key};
    }
    case 'read': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      if (!(await ensureHelpers(tab.tabId, 0, 'Reading page content...'))) throw new Error(RESTRICTED);
      return await execIn(
        tab.tabId,
        (limit, uid, sel, all) => {
          const D = window.__claudeDom;
          let root = uid ? D.byUid(uid) : sel ? D.one(sel) : null;
          let scope = root ? 'element' : 'page';
          if (!root && !all) {
            // Article first, like a reader view; all=true for the whole page.
            const main = document.querySelector('main, [role="main"], article');
            if (main && (main.innerText || '').trim().length > 300) {
              root = main;
              scope = 'main';
            }
          }
          const text = ((root || document.body)?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
          return {title: document.title, url: location.href, scope, text: text.slice(0, limit), truncated: text.length > limit};
        },
        [params.maxChars || 8000, params.uid || null, params.selector || null, Boolean(params.all)],
      );
    }
    case 'eval': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      if (!(await ensureHelpers(tab.tabId))) throw new Error(RESTRICTED);
      const r = await D(tab.tabId, 0, 'evaluate', params.source);
      if (r && typeof r === 'object') return {value: JSON.parse(r.value), sandbox: true};
      return {value: JSON.parse(r)};
    }
    case 'screenshot': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      return await takeScreenshot(tab.tabId, params);
    }
    case 'recordStart': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const res = await recordStart(tab.tabId, params);
      return {...res, url: tab.url, title: tab.title};
    }
    case 'recordStop':
      return await recordStop(params.recId);
    case 'drag': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      const where = async (spec, label) => {
        const m = /^\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(String(spec));
        if (m) return await locateAndAnimate(tab.tabId, {x: Number(m[1]), y: Number(m[2]), label, clickAnim: false});
        const isUid = /^(f\d+:)?e\d+$/.test(String(spec));
        return await locateAndAnimate(tab.tabId, {uid: isUid ? spec : undefined, selector: isUid ? undefined : spec, label, clickAnim: false});
      };
      let a = await where(params.from, 'Dragging');
      const b = await where(params.to, 'Dropping');
      if (b.scrolled) a = await where(params.from, 'Dragging');
      if (a.frameId !== b.frameId) throw new Error('Drag across different frames is not supported.');
      resetNav(tab.tabId);
      // Points in the frame's own coordinates (for the top page, the viewport).
      const pt = async loc => {
        if (loc.byPoint) return {x: loc.px, y: loc.py};
        if (!loc.frameId) return {x: loc.rect.cx, y: loc.rect.cy};
        const off = await frameOffset(tab.tabId, loc.frameId);
        return {x: loc.rect.cx - (off?.x || 0), y: loc.rect.cy - (off?.y || 0)};
      };
      const r = await D(tab.tabId, a.frameId, 'drag', await pt(a), await pt(b));
      if (!r?.ok) throw new Error('Nothing to drag at the start point.');
      await settle(tab.tabId);
      const snap = params.withSnapshot === false ? null : await buildPageSnapshot(tab.tabId, 60).catch(() => null);
      return {from: a.label, to: b.label, kind: r.kind, snapshot: snap};
    }
    case 'wait': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const start = Date.now();
      if (!params.text && !params.selector) {
        await sleep(Math.min(params.ms ?? 1000, 30000));
        return {ok: true, ms: Date.now() - start};
      }
      const timeout = Math.min(params.timeout ?? 10000, 60000);
      for (;;) {
        const present = await execIn(
          tab.tabId,
          (txt, sel) => {
            if (sel) {
              const D = window.__claudeDom;
              try {
                return Boolean(D ? D.one(sel) : document.querySelector(sel));
              } catch {
                return false;
              }
            }
            return (document.body?.innerText || '').toLowerCase().includes(txt.toLowerCase());
          },
          [params.text || '', params.selector || null],
        ).catch(() => false);
        if (present !== Boolean(params.gone)) {
          const snap = params.withSnapshot ? await buildPageSnapshot(tab.tabId, 60).catch(() => null) : null;
          return {ok: true, ms: Date.now() - start, snapshot: snap};
        }
        if (Date.now() - start > timeout) return {ok: false, ms: Date.now() - start};
        await sleep(150);
      }
    }
    case 'logs': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const limit = Math.min(params.limit || 50, 300);
      let re = null;
      if (params.pattern) {
        try {
          re = new RegExp(params.pattern, 'i');
        } catch {
          re = new RegExp(params.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
      }
      if (params.kind === 'network') {
        let rows = [...netOf(tab.tabId).values()];
        if (re) rows = rows.filter(r => re.test(r.url) || re.test(r.method) || re.test(String(r.status)));
        if (params.onlyErrors) rows = rows.filter(r => typeof r.status !== 'number' || r.status >= 400);
        const total = rows.length;
        const lines = rows.slice(-limit).map(r => {
          const kb = r.size ? ` ${Math.max(1, Math.round(r.size / 1024))}KB` : '';
          return `${r.status} ${r.method} ${r.type} ${r.url.slice(0, 160)}${kb}`;
        });
        if (params.clear) netOf(tab.tabId).clear();
        return {lines, total};
      }
      let rows = consoleLog.get(tab.tabId) || [];
      if (params.onlyErrors) rows = rows.filter(r => /^(error|exception|assert)$/.test(r.level));
      if (re) rows = rows.filter(r => re.test(r.text) || re.test(r.level));
      const total = rows.length;
      const lines = rows.slice(-limit).map(r => `${r.level}: ${r.text}`);
      if (params.clear) consoleLog.delete(tab.tabId);
      return {lines, total};
    }
    case 'downloads': {
      const recent = () => browser.downloads.search({orderBy: ['-startTime'], limit: params.limit || 5});
      if (params.wait) {
        // Wait for a download started in the last minute (or from now on) to finish.
        const since = Date.now() - 60000;
        const deadline = Date.now() + Math.min(params.timeout ?? 60000, 300000);
        for (;;) {
          const [d] = await recent();
          if (d && Date.parse(d.startTime) >= since && d.state !== 'in_progress') break;
          if (Date.now() > deadline) break;
          await sleep(300);
        }
      }
      return (await recent()).map(d => ({
        file: d.filename,
        url: d.finalUrl || d.url,
        state: d.state,
        error: d.error,
        bytes: d.totalBytes > 0 ? d.totalBytes : d.bytesReceived,
        started: d.startTime,
      }));
    }
    case 'closeTab': {
      const target = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await browser.tabs.remove(target.tabId);
      return {closedTabId: target.tabId};
    }
    case 'closeGroup':
      return await closeGroup(groupTitle, params.session);
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

registryReady.finally(() => connectWs());

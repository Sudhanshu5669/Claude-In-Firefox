#!/usr/bin/env node
// Installs Claude in Firefox for Claude Code (the CLI, the IDE extensions and
// the desktop app's Code tab all read the same user config).
//
//   npx claude-in-firefox install              from the npm package (no clone needed)
//   node scripts/install.mjs                   from a clone: register the MCP server + the browsing skill
//   node scripts/install.mjs --allow-tools     also pre-approve this server's tools (no prompt per browser step)
//   node scripts/install.mjs --claude-md       also add a short rules block to ~/.claude/CLAUDE.md
//   node scripts/install.mjs --check           diagnose the install (read-only)
//   node scripts/install.mjs --uninstall       remove everything the installer added
//
// What it touches, and nothing else (CLAUDE_CONFIG_DIR is honoured):
//   user MCP config (~/.claude.json)          the "claude-in-firefox" server, via `claude mcp add-json -s user`
//   ~/.claude/settings.json                   "mcp__claude-in-firefox" in permissions.allow (only with --allow-tools)
//   ~/.claude/skills/claude-in-firefox        a link to skills/claude-in-firefox
//   ~/.claude/claude-in-firefox/              npm-package mode only: a copy of the bundled server, extension and skill
//                                             (stable paths that survive npx cache cleanups)
//   ~/.claude/CLAUDE.md                       one marked block (only with --claude-md)
// Files are backed up once before the first change.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
// Where Claude Code keeps user-scope MCP servers: ~/.claude.json, or inside CLAUDE_CONFIG_DIR.
const USER_JSON = process.env.CLAUDE_CONFIG_DIR ? path.join(CONFIG_DIR, '.claude.json') : path.join(os.homedir(), '.claude.json');
const SETTINGS = path.join(CONFIG_DIR, 'settings.json');
const CLAUDE_MD = path.join(CONFIG_DIR, 'CLAUDE.md');
const SKILL_LINK = path.join(CONFIG_DIR, 'skills', 'claude-in-firefox');
const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : '');
const SERVER = 'claude-in-firefox';
const PERMISSION = `mcp__${SERVER}`;
// Two ways to run this file: from a git clone (server/ source present) or from the
// npm package (only the bundled dist/server.mjs). The package copy goes to a stable folder.
const FROM_REPO = fs.existsSync(path.join(ROOT, 'server', 'index.mjs'));
const PKG = JSON.parse(read(path.join(ROOT, 'package.json')) || '{}');
const INSTALL_DIR = path.join(CONFIG_DIR, SERVER);
const MANAGED_MARK = path.join(INSTALL_DIR, '.managed-by-claude-in-firefox');
const SERVER_ENTRY = FROM_REPO ? path.join(ROOT, 'server', 'index.mjs') : path.join(INSTALL_DIR, 'server', 'index.mjs');
const EXTENSION_PATH = FROM_REPO ? path.join(ROOT, 'extension') : path.join(INSTALL_DIR, 'extension');
const SIGNED_XPI = FROM_REPO ? path.join(ROOT, 'dist', `${SERVER}.xpi`) : path.join(INSTALL_DIR, `${SERVER}.xpi`);
const SKILL_SRC = FROM_REPO ? path.join(ROOT, 'skills', SERVER) : path.join(INSTALL_DIR, 'skills', SERVER);
const PORT = Number(process.env.FIREFOX_PILOT_PORT || 38965);
const args = new Set(process.argv.slice(2));
const isWin = process.platform === 'win32';
const npm = isWin ? 'npm.cmd' : 'npm';

const MD_BEGIN = '<!-- >>> claude-in-firefox (managed by scripts/install.mjs) >>> -->';
const MD_END = '<!-- <<< claude-in-firefox <<< -->';

const step = msg => console.log(`\n> ${msg}`);

function backupOnce(file) {
  const bak = `${file}.claude-in-firefox.bak`;
  if (fs.existsSync(file) && !fs.existsSync(bak)) fs.copyFileSync(file, bak);
}

function upsertBlock(text, begin, end, body) {
  const block = `${begin}\n${body.trimEnd()}\n${end}\n`;
  const i = text.indexOf(begin);
  const j = text.indexOf(end);
  if (i >= 0 && j > i) return text.slice(0, i) + block + text.slice(j + end.length).replace(/^\r?\n/, '');
  const sep = text.length === 0 ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return `${text}${sep}${block}`;
}

function removeBlock(text, begin, end) {
  const i = text.indexOf(begin);
  const j = text.indexOf(end);
  if (i < 0 || j < i) return {text, removed: false};
  const before = text.slice(0, i).replace(/\n+$/, '\n');
  const after = text.slice(j + end.length).replace(/^\r?\n/, '');
  return {text: (before + (after && before ? '\n' : '') + after) || '', removed: true};
}

// The `claude` CLI is the safe way to change ~/.claude.json (Claude Code
// rewrites that file while it runs). Without the CLI the file is edited directly.
function claude(...a) {
  return spawnSync(isWin ? 'claude.cmd' : 'claude', a, {encoding: 'utf8', shell: isWin, env: process.env});
}
const hasClaudeCli = () => claude('--version').status === 0;

function serverConfig() {
  const env = {FIREFOX_PILOT_GROUP: 'Claude', FIREFOX_PILOT_COLOR: 'orange'};
  if (PORT !== 38965) env.FIREFOX_PILOT_PORT = String(PORT);
  // The absolute path of this node, so Claude Code doesn't depend on PATH.
  return {type: 'stdio', command: process.execPath, args: [SERVER_ENTRY], env};
}

function readJson(file) {
  const t = read(file);
  if (!t.trim()) return {};
  try {
    return JSON.parse(t);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it (or restore a backup) and re-run.`);
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  backupOnce(file);
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);
}

function registeredServer() {
  return readJson(USER_JSON).mcpServers?.[SERVER] || null;
}

function registerServer() {
  if (hasClaudeCli()) {
    claude('mcp', 'remove', '-s', 'user', SERVER); // replace any older entry; fails harmlessly if none
    const r = claude('mcp', 'add-json', '-s', 'user', SERVER, JSON.stringify(serverConfig()));
    if (r.status !== 0) throw new Error(`claude mcp add-json failed: ${(r.stderr || r.stdout).trim()}`);
    return 'claude mcp add-json';
  }
  const cfg = readJson(USER_JSON);
  cfg.mcpServers = {...(cfg.mcpServers || {}), [SERVER]: serverConfig()};
  writeJson(USER_JSON, cfg);
  return `edited ${USER_JSON}`;
}

function unregisterServer() {
  if (!registeredServer()) return false;
  if (hasClaudeCli() && claude('mcp', 'remove', '-s', 'user', SERVER).status === 0) return true;
  const cfg = readJson(USER_JSON);
  delete cfg.mcpServers[SERVER];
  writeJson(USER_JSON, cfg);
  return true;
}

function setPermission(on) {
  const s = readJson(SETTINGS);
  const allow = s.permissions?.allow || [];
  const has = allow.includes(PERMISSION);
  if (on === has) return false;
  s.permissions = {...(s.permissions || {}), allow: on ? [...allow, PERMISSION] : allow.filter(x => x !== PERMISSION)};
  writeJson(SETTINGS, s);
  return true;
}
const hasPermission = () => (readJson(SETTINGS).permissions?.allow || []).includes(PERMISSION);

function claudeMdBlock() {
  return read(path.join(ROOT, 'rules', 'CLAUDE.md')).trim();
}

// npm-package mode: the files Claude Code runs and the browser loads must outlive the npx cache.
function installPayload() {
  const dist = path.join(ROOT, 'dist', 'server.mjs');
  if (!fs.existsSync(dist)) {
    console.error(`${dist} is missing. This package is incomplete; reinstall it (npx claude-in-firefox@latest install).`);
    process.exit(1);
  }
  // Only replace a folder this installer made: someone may have put files there.
  if (fs.existsSync(INSTALL_DIR) && !fs.existsSync(MANAGED_MARK) && fs.readdirSync(INSTALL_DIR).length) {
    console.error(`${INSTALL_DIR} already exists and was not created by this installer. Move or remove it and re-run.`);
    process.exit(1);
  }
  fs.rmSync(INSTALL_DIR, {recursive: true, force: true});
  fs.mkdirSync(path.join(INSTALL_DIR, 'server'), {recursive: true});
  // Marked first, so a copy that fails halfway can still be replaced by the next run.
  fs.writeFileSync(MANAGED_MARK, `${PKG.version || ''}\n`);
  fs.copyFileSync(dist, path.join(INSTALL_DIR, 'server', 'index.mjs'));
  for (const d of ['extension', 'skills']) fs.cpSync(path.join(ROOT, d), path.join(INSTALL_DIR, d), {recursive: true});
  const xpi = path.join(ROOT, 'dist', `${SERVER}.xpi`);
  if (fs.existsSync(xpi)) fs.copyFileSync(xpi, SIGNED_XPI);
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function linkSkill() {
  fs.mkdirSync(path.dirname(SKILL_LINK), {recursive: true});
  if (fs.existsSync(SKILL_LINK) || isLink(SKILL_LINK)) {
    if (isLink(SKILL_LINK)) fs.unlinkSync(SKILL_LINK);
    else {
      console.error(`${SKILL_LINK} already exists and is not a link. Remove it and re-run.`);
      process.exit(1);
    }
  }
  fs.symlinkSync(SKILL_SRC, SKILL_LINK, isWin ? 'junction' : 'dir');
}

async function bridgeStatus() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, {signal: AbortSignal.timeout(1500)});
    return await res.json();
  } catch {
    return null;
  }
}

function extensionSteps() {
  const manifest = path.join(EXTENSION_PATH, 'manifest.json');
  const lines = ['Add the extension to Firefox (or Zen, LibreWolf, Floorp, Waterfox, ...):'];
  if (fs.existsSync(SIGNED_XPI)) {
    lines.push(`  Open this file in the browser (drag it onto a window, or File > Open File) and click Add:`, `    ${SIGNED_XPI}`);
  } else {
    lines.push(
      '  Until a signed build is published, load it as a temporary add-on (it stays until the browser restarts):',
      '    1. Open about:debugging#/runtime/this-firefox',
      '    2. Click "Load Temporary Add-on..." and pick:',
      `       ${manifest}`,
    );
    if (process.platform === 'darwin') lines.push('       (In the file picker press Cmd+Shift+G and paste the path: macOS hides folders starting with a dot.)');
    lines.push(
      '  To keep it across restarts: Firefox Developer Edition, Nightly and most forks (LibreWolf, Zen, Floorp, Waterfox)',
      '  can set xpinstall.signatures.required = false in about:config, then install an .xpi built with',
      '  `npm run build:extension` from a clone. Release Firefox only installs signed add-ons.',
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
if (args.has('--check')) {
  let bad = 0;
  const line = (ok, label, hint = '') => {
    console.log(`${ok ? ' ok ' : 'FAIL'}  ${label}${!ok && hint ? `\n        -> ${hint}` : ''}`);
    if (!ok) bad++;
  };
  const major = Number(process.versions.node.split('.')[0]);
  line(major >= 18, `Node ${process.versions.node}`, 'Node 18 or newer is required');
  const v = claude('--version');
  line(v.status === 0, `claude CLI: ${(v.stdout || '').trim() || 'not found'}`, 'Install Claude Code (https://claude.com/claude-code). The IDE extensions and desktop app work without the CLI.');
  if (FROM_REPO) line(fs.existsSync(path.join(ROOT, 'server', 'node_modules', '@modelcontextprotocol')), 'server dependencies installed', 'run: node scripts/install.mjs');
  else line(fs.existsSync(SERVER_ENTRY), `bundled server installed at ${SERVER_ENTRY}`, 'run: npx claude-in-firefox@latest install');
  let reg = null;
  try {
    reg = registeredServer();
  } catch (err) {
    line(false, err.message);
  }
  line(Boolean(reg), `registered as a user MCP server in ${USER_JSON}`, 'run: node scripts/install.mjs');
  if (reg) {
    const p = reg.args?.[0];
    line(Boolean(p && fs.existsSync(p)), `registered server path exists (${p})`, 'the files moved: re-run the installer');
    line(Boolean(reg.command && fs.existsSync(reg.command)), `registered node exists (${reg.command})`, 'Node moved or was upgraded: re-run the installer');
  }
  console.log(`      tool approval: ${hasPermission() ? 'pre-approved (mcp__claude-in-firefox in permissions.allow)' : 'asks per tool (re-run with --allow-tools to pre-approve)'}`);
  line(fs.existsSync(path.join(SKILL_LINK, 'SKILL.md')), `skill linked at ${SKILL_LINK}`, 'run: node scripts/install.mjs');
  const health = await bridgeStatus();
  if (!health) console.log(`      bridge on :${PORT}: not running (normal while Claude Code is closed; it starts with Claude Code)`);
  else if (!health.connected) console.log(`      bridge on :${PORT}: up, extension NOT connected\n${extensionSteps().replace(/^/gm, '        ')}\n        Then click the extension's toolbar icon.`);
  else {
    const b = health.hello?.browser;
    const uuid = /moz-extension:\/\/(.+)$/.exec(health.origin || '')?.[1];
    console.log(`      bridge on :${PORT}: extension CONNECTED from ${b ? `${b.name} ${b.version}` : 'the browser'} (extension ${health.hello?.version || '?'}${uuid ? `, uuid ${uuid}` : ''})`);
    console.log(`      tab groups: ${health.hello?.tabGroups ? 'native' : 'tracked tabs (this browser has no working tab-group API)'}`);
  }
  const ff = spawnSync('ffmpeg', ['-hide_banner', '-version'], {stdio: 'ignore', shell: isWin});
  console.log(`      ffmpeg: ${ff.status === 0 ? 'found (mp4/gif recordings)' : 'not found (recordings fall back to .avi)'}`);
  console.log(bad ? `\n${bad} problem(s).` : '\nAll good.');
  process.exit(bad ? 1 : 0);
}

if (args.has('--uninstall')) {
  if (unregisterServer()) step(`Removed the ${SERVER} MCP server from the user config`);
  if (setPermission(false)) step(`Removed ${PERMISSION} from ${SETTINGS}`);
  const md = removeBlock(read(CLAUDE_MD), MD_BEGIN, MD_END);
  if (md.removed) {
    backupOnce(CLAUDE_MD);
    fs.writeFileSync(CLAUDE_MD, md.text);
    step(`Removed the claude-in-firefox block from ${CLAUDE_MD}`);
  }
  if (isLink(SKILL_LINK)) {
    fs.unlinkSync(SKILL_LINK); // a link only points at the files: never delete the repo
    step(`Removed ${SKILL_LINK}`);
  }
  if (fs.existsSync(MANAGED_MARK)) {
    fs.rmSync(INSTALL_DIR, {recursive: true, force: true}); // only the copy the installer made
    step(`Removed ${INSTALL_DIR}`);
  }
  console.log(`
Done. Also remove the extension in the browser (about:addons > Claude in Firefox > Remove), then restart Claude Code.
${FROM_REPO ? `This folder (${ROOT}) can now be deleted.` : ''}
`);
  process.exit(0);
}

// --- install ---------------------------------------------------------------
if (Number(process.versions.node.split('.')[0]) < 18) {
  console.error(`Node 18 or newer is required (found ${process.version}).`);
  process.exit(1);
}

if (FROM_REPO) {
  step('Installing server dependencies');
  const r = spawnSync(`${npm} install --omit=dev --no-audit --no-fund`, {cwd: path.join(ROOT, 'server'), stdio: 'inherit', shell: true});
  if (r.status !== 0) process.exit(r.status ?? 1);
} else {
  step(`Copying the bundled server, extension and skill to ${INSTALL_DIR}`);
  installPayload();
}

step('Registering the MCP server with Claude Code (user scope, all projects)');
try {
  console.log(`  ${registerServer()}`);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

if (args.has('--allow-tools')) {
  setPermission(true);
  console.log(`  tools pre-approved: "${PERMISSION}" is in permissions.allow of ${SETTINGS}`);
} else {
  console.log('  Claude Code will ask before browser steps (use --allow-tools to skip the prompts)');
}

step(`Linking the skill at ${SKILL_LINK}`);
linkSkill();

if (args.has('--claude-md')) {
  step(`Adding the rules block to ${CLAUDE_MD}`);
  backupOnce(CLAUDE_MD);
  fs.writeFileSync(CLAUDE_MD, upsertBlock(read(CLAUDE_MD), MD_BEGIN, MD_END, claudeMdBlock()));
}

const ff = spawnSync('ffmpeg', ['-hide_banner', '-version'], {stdio: 'ignore', shell: isWin});
console.log(`\nffmpeg: ${ff.status === 0 ? 'found (recordings saved as mp4)' : 'not found (recordings fall back to .avi; install ffmpeg for mp4)'}`);

console.log(`
Done. Two one-time steps:
  1. ${extensionSteps().replace(/\n/g, '\n  ')}
  2. Restart Claude Code (a new \`claude\` session, or reload the IDE window) so it loads the new MCP server.
The extension badge shows ON once Claude Code has connected. Check any time with: ${FROM_REPO ? 'node scripts/install.mjs --check' : 'npx claude-in-firefox check'}
`);

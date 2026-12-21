// End-to-end test with the real Claude Code CLI driving the real extension.
//
//   node tests/claude-e2e.mjs            (npm run test:claude)
//
// What it does:
//   1. Starts a throwaway browser profile (headless) with the extension loaded
//      and a bridge on a test port, exactly like tests/suite.mjs.
//   2. Serves a small form on 127.0.0.1.
//   3. Runs `claude -p` with only this MCP server (--mcp-config + --strict-mcp-config),
//      so your own MCP config is not read for it or changed, and only its tools allowed.
//   4. Asks Claude to fill and submit the form, then checks the server really
//      received the values and that Claude reported the confirmation text.
//
// It uses your Claude Code login and makes one short model run.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {SERVER_ENTRY, setup} from './harness.mjs';

const BRIDGE_PORT = 38899;
const WEB_PORT = 38880;
const MODEL = process.env.CLAUDE_E2E_MODEL; // optional, e.g. "haiku"
const TIMEOUT_MS = Number(process.env.CLAUDE_E2E_TIMEOUT || 300000);

const received = [];
const web = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/submit') {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      received.push(Object.fromEntries(new URLSearchParams(body)));
      res.writeHead(200, {'content-type': 'text/html'});
      res.end('<!doctype html><title>Done</title><h1 id="ok">Order #4217 confirmed</h1>');
    });
    return;
  }
  res.writeHead(200, {'content-type': 'text/html'});
  res.end(`<!doctype html><title>Order form</title>
<h1>Order form</h1>
<form method="post" action="/submit">
  <label>Full name <input name="name" type="text"></label>
  <label>Colour <select name="colour"><option>Red</option><option>Blue</option><option>Green</option></select></label>
  <label><input name="news" type="checkbox"> Subscribe to the newsletter</label>
  <button type="submit">Place order</button>
</form>`);
});
await new Promise(r => web.listen(WEB_PORT, '127.0.0.1', r));

const t = await setup({port: BRIDGE_PORT, name: 'claude-e2e'});
// Make sure the extension is up before Claude Code starts its own server session.
await t.tool('pilot_start', {}, {quiet: true});

const workDir = path.join(t.outDir, '..', 'cwd');
fs.mkdirSync(workDir, {recursive: true});
const mcpConfig = path.join(workDir, 'mcp.json');
fs.writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: {
      'claude-in-firefox': {
        type: 'stdio',
        command: process.execPath,
        args: [SERVER_ENTRY],
        env: {FIREFOX_PILOT_PORT: String(BRIDGE_PORT), FIREFOX_PILOT_OUTPUT_DIR: t.outDir},
      },
    },
  }),
);

const prompt =
  `Use only the claude-in-firefox browser tools (pilot_*). Open http://127.0.0.1:${WEB_PORT}/ , ` +
  'type "Ada Lovelace" into the full name field, choose the colour Blue, tick the newsletter checkbox, ' +
  'click "Place order", then reply with exactly the text of the confirmation heading and nothing else.';

// The prompt goes on stdin: on Windows `claude.cmd` runs through a shell that does not
// quote arguments, so a prompt with spaces and quotes would be cut at its first word.
const args = [
  '-p',
  '--mcp-config',
  mcpConfig,
  '--strict-mcp-config',
  '--allowedTools',
  'mcp__claude-in-firefox',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
];
if (MODEL) args.push('--model', MODEL);

console.log('> running claude -p ...');
const events = [];
let stderr = '';
const child = spawn(process.platform === 'win32' ? 'claude.cmd' : 'claude', args, {cwd: workDir, stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32'});
child.stdin.end(prompt);
let buf = '';
child.stdout.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    try {
      if (line) events.push(JSON.parse(line));
    } catch {
      /* non-JSON noise */
    }
  }
});
child.stderr.on('data', d => (stderr += d));
const timer = setTimeout(() => {
  console.log('claude -p timed out');
  child.kill('SIGKILL');
}, TIMEOUT_MS);
const code = await new Promise(r => child.on('close', r));
clearTimeout(timer);

const init = events.find(e => e.type === 'system' && e.subtype === 'init');
const mcpStatus = init?.mcp_servers?.find(s => s.name === 'claude-in-firefox')?.status;
const toolNames = [
  ...new Set(
    events
      .filter(e => e.type === 'assistant')
      .flatMap(e => e.message?.content || [])
      .filter(c => c.type === 'tool_use' && c.name.startsWith('mcp__claude-in-firefox__'))
      .map(c => c.name.replace('mcp__claude-in-firefox__', '')),
  ),
];
const result = events.findLast(e => e.type === 'result');
const finalMsg = String(result?.result || '');

console.log(`  exit code: ${code}`);
console.log(`  MCP server status: ${mcpStatus || '(not reported)'}`);
console.log(`  pilot tools used: ${toolNames.join(', ') || '(none)'}`);
console.log(`  final message: ${finalMsg.trim().slice(0, 200)}`);
if (result) console.log(`  turns: ${result.num_turns}, cost: $${Number(result.total_cost_usd || 0).toFixed(3)}`);
if (code !== 0 || !toolNames.length) console.log(`  stderr: ${stderr.trim().slice(-800)}`);

t.check('claude -p exited 0', code === 0);
t.check('Claude Code connected to the MCP server', mcpStatus === 'connected', mcpStatus);
t.check('Claude called claude-in-firefox tools', toolNames.length > 0, toolNames.join(','));
t.check('server received exactly one order', received.length === 1, JSON.stringify(received));
t.check('name typed correctly', received[0]?.name === 'Ada Lovelace', received[0]?.name);
t.check('select chose Blue', received[0]?.colour === 'Blue', received[0]?.colour);
t.check('checkbox ticked', received[0]?.news === 'on', String(received[0]?.news));
t.check('Claude reported the confirmation heading', /Order #4217 confirmed/.test(finalMsg), finalMsg.slice(0, 80));

web.close();
const ok = await t.finish();
fs.rmSync(path.join(t.outDir, '..'), {recursive: true, force: true});
process.exit(ok ? 0 : 1);

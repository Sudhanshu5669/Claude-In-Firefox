// Speed and token cost of common steps on a real site (needs internet).
// Run: node tests/bench.mjs [runs=3]
// Tokens = text chars / 4 + image (w*h/750). Times are medians over the runs.
import {REAL, setup} from './harness.mjs';

const RUNS = Number(process.argv[2] || 3);

function imageTokens(c) {
  const buf = Buffer.from(c.data, 'base64');
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xc3) return Math.round((buf.readUInt16BE(i + 7) * buf.readUInt16BE(i + 5)) / 750);
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return 0;
}

const STEPS = [
  ['open page (returns snapshot)', 'pilot_navigate', {url: 'https://news.ycombinator.com/newest'}],
  ['snapshot (default 60 elements)', 'pilot_snapshot', {}],
  ['snapshot, 200 elements', 'pilot_snapshot', {maxElements: 200}],
  ['find "login link"', 'pilot_snapshot', {query: 'login link'}],
  ['scroll', 'pilot_scroll', {direction: 'down', pixels: 500}],
  ['screenshot (path only)', 'pilot_screenshot', {name: 'bench'}],
  ['screenshot inline', 'pilot_screenshot', {inline: true, name: 'bench2'}],
  ['click link (navigates, diff)', 'pilot_click', {text: 'new'}],
  ['hover', 'pilot_click', {text: 'past', hover: true}],
  ['page text', 'pilot_read', {all: true}],
  ['page text, find=', 'pilot_read', {find: 'Show HN'}],
  ['network log', 'pilot_logs', {kind: 'network', pattern: 'ycombinator', limit: 10}],
  ['eval', 'pilot_eval', {expression: 'document.title'}],
];

const t = await setup({port: 38898, name: 'bench'});
const results = new Map(STEPS.map(([l]) => [l, {ms: [], tokens: 0, err: false}]));
let ok = false;
try {
  if (!REAL) await t.userPage.goto('about:blank');
  await t.tool('pilot_start', {initialUrl: 'https://news.ycombinator.com'}, {quiet: true});
  if (!REAL) await t.userPage.bringToFront();
  for (let run = 0; run < RUNS; run++) {
    for (const [label, name, args] of STEPS) {
      const t0 = Date.now();
      const res = await t.rpc('tools/call', {name, arguments: args});
      const ms = Date.now() - t0;
      const r = res.result || res.error;
      let tokens = 0;
      for (const c of r.content || []) {
        if (c.type === 'text') tokens += c.text.length / 4;
        if (c.type === 'image') tokens += imageTokens(c);
      }
      const row = results.get(label);
      row.ms.push(ms);
      row.tokens = Math.round(tokens);
      row.err ||= Boolean(r.isError);
    }
  }
  const tools = await t.rpc('tools/list', {});
  const schemaChars = JSON.stringify(tools.result.tools).length;
  const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  console.log(`\n| Step | Time (median of ${RUNS}) | Tokens returned |\n|---|---|---|`);
  for (const [label, row] of results) {
    console.log(`| ${label} | ${median(row.ms)} ms | ${row.tokens}${row.err ? ' (error)' : ''} |`);
  }
  console.log(`\nTool schema: ${tools.result.tools.length} tools, ${schemaChars} chars (~${Math.round(schemaChars / 4)} tokens)`);
  if (!REAL) {
    const vis = await t.userPage.evaluate(() => document.visibilityState);
    console.log(`Your tab stayed in front the whole time: ${vis === 'visible'}`);
  }
  ok = true;
} finally {
  await t.finish();
}
process.exit(ok ? 0 : 1);

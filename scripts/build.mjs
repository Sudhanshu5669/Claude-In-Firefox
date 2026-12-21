#!/usr/bin/env node
// Build outputs. Run from the repo root:
//   node scripts/build.mjs               bundle the server to dist/server.mjs, then assemble the
//                                        Claude Code plugin in plugins/claude-in-firefox/ (commit that folder)
//   node scripts/build.mjs --extension   pack the extension: dist/claude-in-firefox-<version>.zip
//                                        (upload this to addons.mozilla.org) and an unsigned
//                                        dist/claude-in-firefox-unsigned.xpi (for browsers with
//                                        xpinstall.signatures.required = false)
//   node scripts/build.mjs --sign        sign through addons.mozilla.org with web-ext (needs
//                                        AMO_JWT_ISSUER and AMO_JWT_SECRET; channel from
//                                        AMO_CHANNEL, default "unlisted") -> dist/claude-in-firefox.xpi
//
// The bundle has no runtime dependencies (ws, zod and the MCP SDK are inlined), so neither
// `npx claude-in-firefox` nor the Claude Code plugin needs an `npm install` step.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {build} from 'esbuild';
import {zipSync} from 'fflate';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const args = new Set(process.argv.slice(2));
const rel = p => path.relative(ROOT, p).replaceAll('\\', '/');
const DIST = path.join(ROOT, 'dist');
const NAME = 'claude-in-firefox';

function sync(file, label) {
  // The version lives in package.json; every shipped copy must match it.
  const text = fs.readFileSync(file, 'utf8');
  const bad = [...text.matchAll(/(?:"version":\s*"|VERSION = ')(\d+\.\d+\.\d+)/g)].filter(m => m[1] !== pkg.version);
  if (bad.length) throw new Error(`${label} (${rel(file)}) has version ${bad[0][1]}, expected ${pkg.version} from package.json`);
}

function checkVersions() {
  sync(path.join(ROOT, 'extension', 'manifest.json'), 'extension manifest');
  sync(path.join(ROOT, 'server', 'package.json'), 'server package');
  sync(path.join(ROOT, 'server', 'index.mjs'), 'server');
}

async function bundleServer() {
  const outfile = path.join(DIST, 'server.mjs');
  await build({
    entryPoints: [path.join(ROOT, 'server', 'index.mjs')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    external: ['bufferutil', 'utf-8-validate'],
    // Bundled CommonJS packages (ws) call require() on Node built-ins.
    banner: {js: "import {createRequire as __cifRequire} from 'node:module';\nconst require = __cifRequire(import.meta.url);"},
    legalComments: 'none',
    logLevel: 'warning',
  });
  console.log(`bundled ${rel(outfile)} (${Math.round(fs.statSync(outfile).size / 1024)} KB)`);
  return outfile;
}

function copyDir(from, to) {
  fs.mkdirSync(to, {recursive: true});
  for (const e of fs.readdirSync(from, {withFileTypes: true})) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

// Claude Code plugin: plugins/firefox-pilot/ plus the marketplace entry in
// .claude-plugin/marketplace.json, so users can
//   /plugin marketplace add Sudhanshu5669/Claude-In-Firefox
//   /plugin install firefox-pilot@firefox-pilot
// Plugin names starting with "claude-" are reserved for Anthropic's own plugins, so the
// plugin and marketplace are "firefox-pilot". The MCP server inside keeps the name
// "claude-in-firefox", so the tools are named the same however it was installed.
const PLUGIN = 'firefox-pilot';
function buildPlugin(bundle) {
  const dir = path.join(ROOT, 'plugins', PLUGIN);
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(path.join(dir, 'server'), {recursive: true});
  fs.mkdirSync(path.join(dir, '.claude-plugin'), {recursive: true});
  fs.copyFileSync(bundle, path.join(dir, 'server', 'index.mjs'));
  copyDir(path.join(ROOT, 'skills'), path.join(dir, 'skills'));
  copyDir(path.join(ROOT, 'extension'), path.join(dir, 'extension'));
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(dir, 'LICENSE'));
  fs.copyFileSync(path.join(ROOT, 'assets', 'logo.png'), path.join(dir, '.claude-plugin', 'icon.png'));
  fs.writeFileSync(path.join(dir, 'README.md'), pluginReadme());

  const json = (file, obj) => fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);
  json(path.join(dir, '.claude-plugin', 'plugin.json'), {
    name: PLUGIN,
    version: pkg.version,
    description: pkg.description,
    author: {name: 'Sudhanshu5669', url: 'https://github.com/Sudhanshu5669'},
    homepage: pkg.homepage,
    repository: pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, ''),
    license: 'MIT',
    keywords: pkg.keywords,
  });
  json(path.join(dir, '.mcp.json'), {
    mcpServers: {
      [NAME]: {
        type: 'stdio',
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/server/index.mjs'],
        env: {FIREFOX_PILOT_GROUP: 'Claude', FIREFOX_PILOT_COLOR: 'orange'},
      },
    },
  });
  fs.mkdirSync(path.join(ROOT, '.claude-plugin'), {recursive: true});
  json(path.join(ROOT, '.claude-plugin', 'marketplace.json'), {
    name: PLUGIN,
    owner: {name: 'Sudhanshu5669', url: 'https://github.com/Sudhanshu5669'},
    metadata: {description: 'Claude in Firefox: Claude Code in your own Firefox or Firefox fork.', version: pkg.version},
    plugins: [
      {
        name: PLUGIN,
        source: `./plugins/${PLUGIN}`,
        description: pkg.description,
        version: pkg.version,
        category: 'productivity',
        keywords: pkg.keywords,
      },
    ],
  });
  console.log(`assembled ${rel(dir)}/ (.claude-plugin/plugin.json, .mcp.json, README.md, server/, skills/, extension/) and .claude-plugin/marketplace.json`);
}

function pluginReadme() {
  return `# Firefox Pilot (Claude in Firefox) for Claude Code

Lets Claude Code work inside your own Firefox, or any Firefox-based browser (Zen, LibreWolf, Floorp, Waterfox), in a dedicated "Claude" tab group with your logins: search, click, type, upload files, read pages, debug console and network, take screenshots and record video. Your other tabs are never touched, and agent tabs stay in the background.

Install in Claude Code:

    /plugin install firefox-pilot --marketplace Sudhanshu5669/Claude-In-Firefox

This plugin adds the \`claude-in-firefox\` MCP server (24 \`pilot_*\` tools) and a browsing skill. It also needs the Claude in Firefox browser extension, from the same release: open the signed .xpi in your browser, or load \`extension/manifest.json\` from this plugin folder in about:debugging > This Firefox > Load Temporary Add-on.

Unofficial community project, not affiliated with Anthropic or Mozilla. Docs, privacy and source: ${pkg.homepage}
`;
}

function extensionFiles() {
  const src = path.join(ROOT, 'extension');
  const files = {};
  const walk = d => {
    for (const e of fs.readdirSync(d, {withFileTypes: true})) {
      const p = path.join(d, e.name);
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(p);
      else files[path.relative(src, p).replaceAll('\\', '/')] = new Uint8Array(fs.readFileSync(p));
    }
  };
  walk(src);
  return files;
}

function buildExtensionZip() {
  const files = extensionFiles();
  fs.mkdirSync(DIST, {recursive: true});
  const zip = zipSync(files, {level: 9});
  const out = path.join(DIST, `${NAME}-${pkg.version}.zip`);
  fs.writeFileSync(out, zip);
  const xpi = path.join(DIST, `${NAME}-unsigned.xpi`);
  fs.writeFileSync(xpi, zip);
  console.log(`packed ${rel(out)} and ${rel(xpi)} (${Object.keys(files).length} files, ${Math.round(zip.length / 1024)} KB)`);
}

function signExtension() {
  const {AMO_JWT_ISSUER, AMO_JWT_SECRET} = process.env;
  if (!AMO_JWT_ISSUER || !AMO_JWT_SECRET) {
    console.error(
      'Signing needs addons.mozilla.org API credentials: create them at https://addons.mozilla.org/developers/addon/api/key/\n' +
        'then run: AMO_JWT_ISSUER=... AMO_JWT_SECRET=... npm run sign',
    );
    process.exit(1);
  }
  const channel = process.env.AMO_CHANNEL || 'unlisted';
  const artifacts = path.join(ROOT, '.web-ext-artifacts');
  fs.rmSync(artifacts, {recursive: true, force: true});
  const r = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['--yes', 'web-ext@8', 'sign', '--source-dir', 'extension', '--artifacts-dir', artifacts, '--channel', channel, '--api-key', AMO_JWT_ISSUER, '--api-secret', AMO_JWT_SECRET, '--approval-timeout', '900000'],
    {cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32'},
  );
  if (r.status !== 0) process.exit(r.status ?? 1);
  const signed = fs.existsSync(artifacts) && fs.readdirSync(artifacts).find(f => f.endsWith('.xpi'));
  if (!signed) {
    console.log(channel === 'listed' ? 'Submitted for review on addons.mozilla.org; the signed file appears there once approved.' : 'No signed .xpi came back.');
    return;
  }
  fs.mkdirSync(DIST, {recursive: true});
  const out = path.join(DIST, `${NAME}.xpi`);
  fs.copyFileSync(path.join(artifacts, signed), out);
  console.log(`signed ${rel(out)} (attach it to the GitHub release; the npm package ships it too)`);
}

checkVersions();
if (args.has('--sign')) signExtension();
else if (args.has('--extension')) buildExtensionZip();
else buildPlugin(await bundleServer());

#!/usr/bin/env node
// claude-in-firefox CLI.
//   claude-in-firefox                      run the MCP server on stdio (what Claude Code launches)
//   claude-in-firefox install [flags]      register it with Claude Code (flags: --allow-tools --claude-md)
//   claude-in-firefox check                diagnose the install
//   claude-in-firefox uninstall            remove what install added
//   claude-in-firefox --version | help
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd, ...rest] = process.argv.slice(2);

const HELP = `Claude in Firefox: let Claude Code work in your own Firefox (or Zen, LibreWolf, Floorp, Waterfox...).
Unofficial community project, not affiliated with Anthropic or Mozilla.

  npx claude-in-firefox install --allow-tools   register with Claude Code (then add the browser extension)
  npx claude-in-firefox check                   diagnose the install
  npx claude-in-firefox uninstall               remove it again
  claude-in-firefox                             run the MCP server (Claude Code does this itself)

Docs: https://github.com/Sudhanshu5669/Claude-In-Firefox`;

const subcommands = {install: [], check: ['--check'], uninstall: ['--uninstall']};

if (cmd === '--version' || cmd === '-v') {
  console.log(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
} else if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log(HELP);
} else if (cmd && Object.hasOwn(subcommands, cmd)) {
  process.argv = [process.argv[0], path.join(ROOT, 'scripts', 'install.mjs'), ...subcommands[cmd], ...rest];
  await import(pathToFileURL(path.join(ROOT, 'scripts', 'install.mjs')).href);
} else if (cmd === undefined || cmd.startsWith('-')) {
  // Server mode. The bundled file ships in the npm package; a git clone runs the source.
  const bundled = path.join(ROOT, 'dist', 'server.mjs');
  const entry = fs.existsSync(bundled) ? bundled : path.join(ROOT, 'server', 'index.mjs');
  await import(pathToFileURL(entry).href);
} else {
  console.error(`Unknown command "${cmd}".\n\n${HELP}`);
  process.exit(1);
}

#!/usr/bin/env node
// Puts a throwaway Gecko browser for the test suite into
// ~/.cache/claude-in-firefox-tests/. The tests find it there; FIREFOX_PATH overrides.
// Your own browser and its profiles are never used by the tests.
//
//   node scripts/get-firefox.mjs                      download stable Firefox (npm run test:firefox)
//   node scripts/get-firefox.mjs --copy <Browser.app|folder>
//                                                     copy an installed Firefox or fork (Zen, LibreWolf...)
//
// Why copy: starting a Gecko browser applies any update it has already downloaded,
// even with a throwaway profile. A copy in another folder has no pending update, so
// tests never change the browser you use. (It also helps where endpoint-security
// tools block freshly downloaded binaries.)
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CACHE_DIR = path.join(os.homedir(), '.cache', 'claude-in-firefox-tests');

export async function getFirefox({quiet = false} = {}) {
  const require = createRequire(path.join(ROOT, 'server', 'package.json'));
  const {install, resolveBuildId, detectBrowserPlatform, Browser} = require('@puppeteer/browsers');
  const platform = detectBrowserPlatform();
  const buildId = await resolveBuildId(Browser.FIREFOX, platform, 'stable');
  const res = await install({browser: Browser.FIREFOX, buildId, cacheDir: CACHE_DIR, downloadProgressCallback: quiet ? undefined : 'default'});
  return res.executablePath;
}

// Copies an installed browser. On macOS give the .app; elsewhere its install folder.
export function copyBrowser(src) {
  src = path.resolve(src.replace(/\/+$/, ''));
  if (!fs.existsSync(src)) throw new Error(`Not found: ${src}`);
  const name = path.basename(src).replace(/\.app$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const destDir = path.join(CACHE_DIR, name);
  const dest = path.join(destDir, path.basename(src));
  fs.rmSync(destDir, {recursive: true, force: true});
  fs.mkdirSync(destDir, {recursive: true});
  if (process.platform === 'darwin') {
    // ditto keeps the bundle's symlinks, permissions and code signature intact.
    const r = spawnSync('ditto', [src, dest], {stdio: 'inherit'});
    if (r.status !== 0) throw new Error('ditto failed');
    const macos = path.join(dest, 'Contents', 'MacOS');
    const exe = fs.readdirSync(macos).find(f => /^(firefox|zen|librewolf|floorp|waterfox)/i.test(f) && !/-bin$/.test(f)) || fs.readdirSync(macos)[0];
    return path.join(macos, exe);
  }
  fs.cpSync(src, dest, {recursive: true, verbatimSymlinks: true});
  const exe = fs.readdirSync(dest).find(f => /^(firefox|zen|librewolf|floorp|waterfox)(\.exe)?$/i.test(f));
  if (!exe) throw new Error(`No browser executable found in ${dest}`);
  return path.join(dest, exe);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--copy');
  const exe = i > 0 ? copyBrowser(process.argv[i + 1] || '') : await getFirefox();
  console.log(`${exe}\nRun the tests with: FIREFOX_PATH="${exe}" npm test`);
}

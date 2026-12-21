// Renders assets/logo.svg to PNG icons with a local browser (the Gecko browser
// from FIREFOX_PATH if set, otherwise Chrome). Run after changing the logo:
//   node scripts/make-icons.mjs
// Outputs: extension/icons/icon-{16,32,48,128}.png and assets/logo.png (512 px).
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const puppeteer = createRequire(path.join(ROOT, 'server', 'package.json'))('puppeteer-core');
const chrome = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find(p => p && fs.existsSync(p));
const launch = process.env.FIREFOX_PATH || !chrome
  ? {browser: 'firefox', executablePath: process.env.FIREFOX_PATH, headless: true}
  : {executablePath: chrome, headless: true};
if (!launch.executablePath) throw new Error('No browser found: set CHROME_PATH or FIREFOX_PATH.');

const svg = fs.readFileSync(path.join(ROOT, 'assets', 'logo.svg'), 'utf8');
const outputs = [
  [16, path.join(ROOT, 'extension', 'icons', 'icon-16.png')],
  [32, path.join(ROOT, 'extension', 'icons', 'icon-32.png')],
  [48, path.join(ROOT, 'extension', 'icons', 'icon-48.png')],
  [128, path.join(ROOT, 'extension', 'icons', 'icon-128.png')],
  [512, path.join(ROOT, 'assets', 'logo.png')],
];
fs.mkdirSync(path.join(ROOT, 'extension', 'icons'), {recursive: true});
const browser = await puppeteer.launch(launch);
try {
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  for (const [size, file] of outputs) {
    // Draw the SVG on a canvas in the page: keeps the transparent corners in
    // every browser (screenshots can't omit the background over WebDriver BiDi).
    const dataUrl = await page.evaluate(
      async (src, n) => {
        const img = new Image();
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(src.replace('<svg ', `<svg width="${n}" height="${n}" `))}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = c.height = n;
        c.getContext('2d').drawImage(img, 0, 0, n, n);
        return c.toDataURL('image/png');
      },
      svg,
      size,
    );
    fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
    console.log(`wrote ${path.relative(ROOT, file)} (${size}px)`);
  }
} finally {
  await browser.close();
}

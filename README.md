<p align="center"><img src="assets/logo.png" width="96" alt=""></p>

# Claude in Firefox

Let **Claude Code** work in **your own Firefox**, or any Firefox-based browser (Zen, LibreWolf, Floorp, Waterfox...), with your logins, in its own tab group. You keep using your other tabs while it works.

Ask Claude to search, fill in a form, read a page, upload a file, debug a console error, take screenshots or record a video of a task. It works in background tabs and never touches your other tabs.

> **Unofficial.** A community project, not affiliated with, endorsed by or sponsored by Anthropic or Mozilla. "Claude" is a trademark of Anthropic; "Firefox" is a trademark of the Mozilla Foundation. For Chrome, use Anthropic's own Claude in Chrome extension.

```
Claude Code --stdio MCP--> server/index.mjs --WebSocket 127.0.0.1:38965--> extension (background page) --> agent tabs
```

## Install

You need two parts: the **Claude Code side** (an MCP server and a skill) and the **browser extension**. You also need Node 18 or newer and Claude Code (CLI, IDE extension or desktop app).

### 1. Claude Code side

Pick one:

```bash
# from npm
npx claude-in-firefox install --allow-tools

# or from a clone
git clone https://github.com/Sudhanshu5669/Claude-In-Firefox
cd claude-in-firefox
node scripts/install.mjs --allow-tools
```

```text
# or as a Claude Code plugin (inside Claude Code)
/plugin install firefox-pilot --marketplace Sudhanshu5669/Claude-In-Firefox
```

What `install` does:

- Registers the `claude-in-firefox` MCP server for all your projects (`claude mcp add-json -s user`).
- Links the browsing skill into `~/.claude/skills`.
- With `--allow-tools`, pre-approves its tools, so you aren't asked before every browser step. Leave that flag out if you want to approve each step.
- With `--claude-md`, adds a short rules block to `~/.claude/CLAUDE.md`.
- Honours `CLAUDE_CONFIG_DIR`.
- `check` diagnoses the install; `uninstall` removes everything it added.

The plugin is named `firefox-pilot` because plugin names starting with `claude-` are reserved for Anthropic's own plugins. It contains the same MCP server and skill. Its tools show up as `mcp__plugin_firefox-pilot_claude-in-firefox__pilot_*`. Use one route, not both.

### 2. Browser extension

Firefox only installs extensions signed by Mozilla, so there are three ways in:

| Way | Works in | Survives restart |
|---|---|---|
| **Signed `.xpi`** from the [releases page](https://github.com/Sudhanshu5669/Claude-In-Firefox/releases): open it in the browser and click **Add**. | Every Firefox and fork | Yes |
| **Temporary add-on**: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick `extension/manifest.json`. The installer prints the exact path. | Every Firefox and fork | No, it is removed when the browser closes |
| **Unsigned `.xpi`**: set `xpinstall.signatures.required` to `false` in `about:config`, then open `dist/claude-in-firefox-unsigned.xpi` (built by `npm run build:extension`). | Developer Edition, Nightly, ESR builds without signing, and forks that honour the pref. Verified on Zen. | Yes |

Release Firefox ignores `xpinstall.signatures.required`, so for it use the signed `.xpi` or the temporary add-on.

Then click the extension's toolbar icon once. The badge shows **ON** while Claude Code is connected.

### 3. Try it

Restart Claude Code, then ask:

> open example.com in my browser and tell me the heading

Run `npx claude-in-firefox check` (or `node scripts/install.mjs --check`) to diagnose problems. It prints which browser is connected and whether tab groups are native.

## What it can do

**24 tools**, all named `pilot_*`. Their descriptions are short on purpose, because every tool schema is sent to the model each turn.

| Tool | What it does |
|---|---|
| `pilot_start` | Connect, create the "Claude" tab group. `background:false` to watch, `stealth:true` for human pacing |
| `pilot_open`, `pilot_navigate`, `pilot_search` | Open URLs, back/forward/reload, web search; each returns the page snapshot |
| `pilot_snapshot` | Interactive elements as `[uid]` lines; sees closed shadow DOM and iframes. `query=` finds the best matches |
| `pilot_click` | Click, right/double click, hover or modifier-click by uid, text, selector or x,y |
| `pilot_fill` | Inputs, rich editors, selects, checkboxes, dates; `submit`, `typing` |
| `pilot_press`, `pilot_drag`, `pilot_scroll`, `pilot_upload` | Keys and combos, drag and drop (sliders, kanban, HTML5), scroll pages or inner panels, files to inputs or drop zones |
| `pilot_batch` | Several steps in one call, one diff at the end |
| `pilot_wait`, `pilot_read` | Wait for text or a selector; read the main content or `find=` lines |
| `pilot_eval`, `pilot_logs` | Run JavaScript (top-level await, last expression returned); console and network logs |
| `pilot_screenshot` | Background-tab screenshots to files: full page, element, zoomed region; `inline` to show the model |
| `pilot_record_start`, `pilot_record_stop` | Record the agent tab to mp4/webm/gif (ffmpeg) or avi, in the background |
| `pilot_downloads` | Saved paths of downloads; `wait=true` waits for the one just started |
| `pilot_tabs`, `pilot_select_tab`, `pilot_close_tab`, `pilot_close_group` | Manage agent tabs. Several Claude Code sessions can share one browser; each keeps its own tab |

Token-lean by design:

- Actions return a diff of what changed, not a new snapshot.
- uids stay valid across calls.
- Screenshots go to files unless you ask to see them.

## Firefox and its forks

It is a standard WebExtension (Manifest V2, persistent background page) using only APIs every Gecko browser has, so it doesn't depend on a particular fork. Tested so far on **Zen 1.26b (Firefox 162 engine)**, using both native tab groups and the tracked-tab fallback. Reports from other forks are welcome.

- **Tab groups.** Where `tabs.group()` works, agent tabs go into a native orange "Claude" group. Where it doesn't, the extension tracks its own tabs instead, with the same tools and isolation, and `pilot_start` says which mode it is in. Zen throws from `tabs.group()`, so it uses tracked tabs.
- **No DevTools protocol.** Firefox extensions can't use Chrome's `debugger` API, so input is dispatched as DOM events from content scripts:
  - Text arrives as trusted input events through the browser's own editing commands.
  - Clicks and keys are synthetic (`isTrusted` is false). Most sites don't care. A few payment and anti-bot widgets do, and the agent is told to hand those single steps to you.
  - CSS `:hover` menus are emulated, so they open.
- **Popups never appear.** `alert`/`confirm`/`prompt` are answered (accepted) and reported in the action result. `<select>` and file dialogs are filled without opening.
- **No viewport emulation tool.** Firefox has no per-tab device emulation for extensions.
- **CSP-strict sites.** `pilot_eval` falls back to the extension sandbox when a page's CSP forbids eval. The DOM still works; page globals are on `window.wrappedJSObject`.

## Security

The bridge listens on `127.0.0.1:38965` only:

| Endpoint | Who may use it |
|---|---|
| WebSocket | Accepts only Firefox extension origins (`moz-extension://…`). Web pages and Chrome extensions are refused. |
| `POST /rpc` | Used by other Claude Code sessions. Refuses any request that carries an `Origin`, so no web page or extension can drive your browser. |
| `GET /health` | Used by the extension to find the bridge. |

Firefox gives each extension install a random UUID, so the server can't pin one by default. To accept only your install, set `FIREFOX_PILOT_EXTENSION_UUIDS=<uuid>` in the MCP server's env; `check` prints the connected UUID. A reinstall changes the UUID.

The extension acts only on its own agent tabs. See [docs/PRIVACY.md](docs/PRIVACY.md).

## Configuration

Environment variables, set in the MCP server's `env`:

| Variable | Default | |
|---|---|---|
| `FIREFOX_PILOT_PORT` | `38965` | Bridge port. The extension's `BRIDGE_PORT` must match |
| `FIREFOX_PILOT_GROUP`, `FIREFOX_PILOT_COLOR` | `Claude`, `orange` | Tab group title and colour |
| `FIREFOX_PILOT_BACKGROUND` | on | `0` brings agent tabs to the front |
| `FIREFOX_PILOT_STEALTH` | off | `1` for human-like pacing by default |
| `FIREFOX_PILOT_OUTPUT_DIR` | `~/Pictures`, `~/Videos` | Where screenshots and recordings go |
| `FIREFOX_PILOT_EXTENSION_UUIDS` | (any) | Pin the extension install(s) allowed to connect |
| `FIREFOX_PILOT_FFMPEG` | `ffmpeg` on PATH | ffmpeg binary for recordings |
| `FIREFOX_PILOT_REC_WIDTH`, `_REC_QUALITY`, `_REC_BADGE`, `_KEEP_FRAMES` | `1280`, `70`, on, off | Recording tuning |

## Development

```bash
npm install && npm --prefix server install
npm test                    # 74 checks, throwaway headless browser profile, local pages only
NO_GROUPS=1 npm test        # the same, forcing the tracked-tab fallback
BUNDLE=1 npm test           # the same, against the shipped bundle (run npm run build first)
npm run test:claude         # the real Claude Code CLI fills a form end to end (one short model run)
npm run build               # dist/server.mjs + plugins/firefox-pilot/ + .claude-plugin/marketplace.json
npm run build:extension     # dist/claude-in-firefox-<version>.zip (AMO upload) + unsigned .xpi
```

The tests need a Gecko browser:

- They use `FIREFOX_PATH` if set, otherwise they look in `~/.cache/claude-in-firefox-tests`. Fill that cache with `node scripts/get-firefox.mjs` (downloads Firefox) or `node scripts/get-firefox.mjs --copy /Applications/Zen.app`.
- They never use your profile.
- They refuse to start a browser that has a downloaded update waiting, because starting it would install the update.

See [docs/HANDOFF.md](docs/HANDOFF.md) for maintainer notes and [docs/PUBLISHING.md](docs/PUBLISHING.md) for the release runbook.

## Credit

Ported from [codex-in-chrome](https://github.com/Sudhanshu5669/codex-in-chrome) (MIT). MIT licensed; see [LICENSE](LICENSE).

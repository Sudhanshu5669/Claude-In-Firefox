# Maintainer handoff

State of the project as of 2026-12-21 (version 0.1.0, unreleased). Read this first; [PUBLISHING.md](PUBLISHING.md) is the release runbook.

## What this is

A Firefox WebExtension plus an MCP server that lets Claude Code work in the user's own Firefox, or any Gecko fork, in a "Claude" tab group. It is a port of [codex-in-chrome](https://github.com/Sudhanshu5669/codex-in-chrome): same server design, tool surface, token-lean output and recorder.

The browser side was rewritten, because Firefox extensions have no `chrome.debugger` (CDP).

```
Claude Code --stdio MCP--> server/index.mjs --ws 127.0.0.1:38965--> extension/background.js --scripting.executeScript--> dom.js in agent tabs
```

It can be installed next to codex-in-chrome (38955) and agy-in-chrome (38945): they use different browsers and ports.

## Status

| Area | State |
|---|---|
| Source server + extension | 74/74 checks (`npm test`) on Zen 1.26b (Firefox 162 engine), headless |
| Tracked-tab fallback | 74/74 (`NO_GROUPS=1 npm test`) |
| Shipped bundle `dist/server.mjs` | 74/74 (`BUNDLE=1 npm test`) |
| Real Claude Code CLI end to end | 8/8 (`npm run test:claude`, Claude Code 2.1.353, haiku, about $0.01) |
| Installer, repo and npm-package modes | install / re-install / `--check` / `--uninstall` verified in a temporary `CLAUDE_CONFIG_DIR`; the real `~/.claude.json` was checksummed before and after and is unchanged |
| Claude Code plugin `firefox-pilot` | `claude plugin validate` passes (also with `--profile directory`). Installed from a local marketplace: server connected, 24 tools. **Not driven by a model** through the plugin route |
| Permanent unsigned install | Verified on Zen: with `xpinstall.signatures.required=false`, an unsigned `.xpi` in the profile loads and connects; with `true`, it is refused |
| `web-ext lint` | 0 errors. The 6 warnings are expected: tab-group APIs newer than `strict_min_version` 128 (feature-detected) and the sandbox `new Function` eval fallback |
| AMO signing | **Not done.** Needs the maintainer's AMO API keys (`npm run sign`) |
| npm | **Not published** |
| Release Firefox, LibreWolf, Floorp, Waterfox, Linux, Windows | **Untested.** So far everything was run on a copy of Zen only |

## Open items, in order

1. **Sign the extension** (unlisted is quickest): `AMO_JWT_ISSUER=… AMO_JWT_SECRET=… npm run sign`. Until then release-Firefox users only have the temporary add-on, which is gone after a restart. Decide the add-on name first (`docs/store/LISTING.md`).
2. **Test on release Firefox and a Linux box.** CI on Linux with `node scripts/get-firefox.mjs && npm test` would cover it; there is no CI yet.
3. **Publish npm**, push the repo (the plugin marketplace is the repo itself) and make a GitHub release with the signed `.xpi`.
4. Worth considering later:
   - **Native messaging** instead of the localhost bridge. It would remove the "any moz-extension origin" acceptance, but each user would need a native-host manifest per browser and per fork, and forks put it in different folders. Hence not now.
   - An `update_url` for self-hosted signed builds.
   - AMO store screenshots.

## Decisions worth knowing

- **No CDP, so input is DOM events from content scripts.** Everything runs through `scripting.executeScript` with `injectImmediately`. Probes on Zen established these, and the suite guards them:
  - `document.execCommand('insertText')` produces `isTrusted: true` input events, even in background tabs.
  - `openOrClosedShadowRoot` reaches closed shadow roots.
  - `wrappedJSObject`, `exportFunction` and `cloneInto` reach the page world (dialog overrides, console capture, page-world `File`/`DataTransfer` for uploads and drops).
  - `tabs.captureTab` with a `rect` works on hidden tabs, so screenshots and recording are background-safe.
- **Clicks and keys are `isTrusted: false`.** This can't be fixed without a privileged API. The skill tells the model to hand such steps to the user.
- **Tab groups are optional.** `tabs.group()` throws "An unexpected error occurred" in Zen, even with `browser.tabs.groups.enabled`. On the first failure `nativeGroups` flips to false, and the extension tracks its own tabs (`sessions.setTabValue` marks them, so a reload keeps the registry). Both modes run the full suite.
- **`onUpdated` race (fixed; don't regress it).** While `addToGroup` was creating a group, the group's title was still empty, so the `groupId` change handler treated the tab as moved out of the group and unregistered it. Hooks were then missing on first load (no console or network logs). Now the handler ignores tabs in the `grouping` set and groups without a title.
- **New-tab links:** clicking a `target=_blank` link opens the URL as a new agent tab and keeps the session on the tab it clicked in (`claimTab`).
- **Bridge security** (`server/index.mjs`):
  - The WS accepts only `moz-extension://<uuid>` origins.
  - The UUID is random per install, so it can't be pinned by default. `FIREFOX_PILOT_EXTENSION_UUIDS` pins it, and `check` prints the connected UUID.
  - `/rpc` refuses any request with an Origin header.
  - The suite checks web pages, Chrome extensions and the pin.
- **`pilot_viewport` was dropped.** Extensions can't emulate devices per tab, and resizing a window steals focus. Also, on Zen a 500 px window gave a 262 px `innerWidth`, because of the sidebar.
- **`pilot_eval` is REPL-style.** The server works out the function body with V8 (compile only) and the page runs it with `wrappedJSObject.eval`. On CSP-strict pages it falls back to a sandbox `new Function`, and the result says so.
- **Plugin naming.** Claude Code reserves plugin names starting with `claude-`, so the plugin and marketplace are `firefox-pilot`. The MCP server stays `claude-in-firefox`. AMO and npm have similar trademark exposure; `docs/store/LISTING.md` has the safer name.
- **The tests never start a browser that has an update waiting** (`pendingUpdate` in `tests/harness.mjs`). Starting one installs the update into the app.

## Release hygiene (things that will bite)

- **The version lives in four places:** `package.json`, `extension/manifest.json`, `server/package.json` and `VERSION` in `server/index.mjs`. `npm run build` fails if they disagree.
- **`plugins/firefox-pilot/` and `.claude-plugin/marketplace.json` are build output, but committed on purpose.** After any change to the server, skill or extension, run `npm run build` and commit the result, or plugin users get stale code. `dist/` is git-ignored.
- **Run all three suites before a release:** plain, `NO_GROUPS=1` and `BUNDLE=1`. A bundling problem only shows in the last.
- **The tests patch `const BRIDGE_PORT = 38965;`** in a copy of `background.js`, and `NO_GROUPS` patches the `let nativeGroups = …` line. Keep those lines textually intact, or the harness silently tests the wrong thing.
- **AMO never re-signs a version.** Bump before every signing attempt.

## Environment notes

- Some machines block freshly downloaded browser builds. Copy an installed browser instead: `node scripts/get-firefox.mjs --copy /path/to/Browser.app` puts it in `~/.cache/claude-in-firefox-tests/`, and the harness finds it.
- Never point the tests at the browser you use while it has a downloaded update waiting: starting it installs the update. The harness refuses such a browser.
- Claude Code 2.1.353. `claude mcp add-json` honours `CLAUDE_CONFIG_DIR` (writes `$CLAUDE_CONFIG_DIR/.claude.json`), which is how the installer is tested without touching the real config.
- ffmpeg is optional; without it recordings fall back to `.avi`.

## Where things are

```
extension/   manifest (MV2, gecko id), background.js (bridge, registry, commands), dom.js (in-page engine), overlay.js (cursor/HUD)
server/      index.mjs (24 tools, bridge, origin policy), recorder.mjs
bin/cli.mjs  what `npx claude-in-firefox` runs (server, install, check, uninstall)
scripts/     install.mjs, build.mjs (bundle, plugin, xpi, sign), make-icons.mjs, get-firefox.mjs
plugins/     committed Claude Code plugin (generated)
.claude-plugin/marketplace.json
skills/, rules/CLAUDE.md
docs/        PRIVACY.md, PUBLISHING.md, HANDOFF.md, store/LISTING.md
tests/       harness.mjs, suite.mjs, claude-e2e.mjs, bench.mjs
```

## Credit

`LICENSE` is Sudhanshu's, plus the codex-in-chrome notice (SinghAbhinav04 and Sudhanshu5669, MIT) for the code derived from it; keep both lines.

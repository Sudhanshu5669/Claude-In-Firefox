# Publishing runbook

How to ship a release. Everything up to the publish steps is automated and checked locally; the publish steps need your accounts.

## What gets published where

| Channel | What users get | What they run | Needs |
|---|---|---|---|
| **npm** `claude-in-firefox` | Self-contained server bundle, extension, skill, installer (and the signed `.xpi` once you have one) | `npx claude-in-firefox install --allow-tools` | npm account with 2FA |
| **Claude Code plugin** (this GitHub repo) | `plugins/firefox-pilot/` via `.claude-plugin/marketplace.json` | `/plugin install firefox-pilot --marketplace Sudhanshu5669/Claude-In-Firefox` | Nothing beyond the pushed repo |
| **addons.mozilla.org (AMO)** | A signed extension that installs permanently in release Firefox and every fork | Open the `.xpi`, or install from AMO if listed | AMO developer account and API keys |

A user needs two things:

- the **extension**: the signed `.xpi`, or a temporary add-on until there is one
- the **Claude Code side**: npm or the plugin

## 0. Before every release

```bash
npm install && npm --prefix server install
npm run build                     # dist/server.mjs + plugins/firefox-pilot/ + .claude-plugin/marketplace.json
npm test                          # 74 checks against the source server
NO_GROUPS=1 npm test              # the same with the tracked-tab fallback (what Zen uses)
BUNDLE=1 npm test                 # the same against the bundle that ships
npm run test:claude               # real Claude Code CLI end to end (CLAUDE_E2E_MODEL=haiku is cheapest)
claude plugin validate .          # marketplace manifest
claude plugin validate plugins/firefox-pilot --profile directory
```

The tests need a Gecko browser:

- Set `FIREFOX_PATH`, or fill the cache with `node scripts/get-firefox.mjs [--copy /Applications/<Browser>.app]`.
- Never point `FIREFOX_PATH` at the browser you use while it has a downloaded update waiting. The harness refuses to start it, because starting it would install the update.

Bump the version in **all four** places:

- `package.json`
- `extension/manifest.json`
- `server/package.json`
- `VERSION` in `server/index.mjs`

`npm run build` refuses to build if they disagree. Rebuild so `plugins/firefox-pilot/` carries the new version, and commit it: Claude Code installs the committed folder.

## 1. Sign the extension (AMO)

Release Firefox only installs signed extensions, so this is what makes a permanent install possible for most users.

1. Create an account at <https://addons.mozilla.org/developers/> and turn on two-factor authentication.
2. Make API credentials at <https://addons.mozilla.org/developers/addon/api/key/> (a JWT issuer and secret). Keep them out of the repo and the shell history, for example in a password manager.
3. Choose a channel:
   - **unlisted** (default): Mozilla signs it automatically, usually within minutes. You host the `.xpi` yourself, for example on GitHub releases. Users get no automatic updates unless you add an `update_url`.
   - **listed**: a public AMO page with automatic updates, but human review, and the listing must meet AMO policy. Read the naming note in [store/LISTING.md](store/LISTING.md) first.
4. Sign:

   ```bash
   AMO_JWT_ISSUER=... AMO_JWT_SECRET=... npm run sign                       # unlisted
   AMO_CHANNEL=listed AMO_JWT_ISSUER=... AMO_JWT_SECRET=... npm run sign    # listed
   ```

   This runs `web-ext sign` (fetched with npx). For unlisted, it writes `dist/claude-in-firefox.xpi`.
5. Attach `dist/claude-in-firefox.xpi` to the GitHub release. `npm publish` also ships it, and the installer then tells users to open that file instead of the temporary add-on steps.

AMO requires every version number to be new: you can't sign 0.1.0 twice. The add-on ID is fixed in the manifest (`claude-in-firefox@sudhanshu5669`), so a signed install keeps working across versions. AMO may reject IDs or names it considers misleading; if so, change the ID only before the first signed release.

For a listed submission, AMO reviewers ask for the source if code is minified. The extension isn't minified or bundled, so the upload is the source.

## 2. npm

```bash
npm pack                          # inspect first: tar -tzf claude-in-firefox-*.tgz
npm login
npm publish
```

`prepack` rebuilds the bundle. The package has no runtime dependencies.

A new version can take a few minutes to appear. Then check from a clean directory:

```bash
npx claude-in-firefox@latest --version
npx claude-in-firefox@latest install --allow-tools
npx claude-in-firefox@latest check
```

To update later, users re-run `npx claude-in-firefox@latest install --allow-tools`. It replaces the copy in `~/.claude/claude-in-firefox/`.

Note that `claude-in-firefox` on npm uses Anthropic's mark. npm has no name reservation like the plugin directory's, but Anthropic could ask for a rename. The fallback is `firefox-pilot`, matching the plugin.

## 3. Claude Code plugin

Nothing to publish: pushing the repo is enough. Users run, inside Claude Code:

```text
/plugin install firefox-pilot --marketplace Sudhanshu5669/Claude-In-Firefox
```

Notes:

- The plugin's server is `node ${CLAUDE_PLUGIN_ROOT}/server/index.mjs`, so users need Node 18+ on their PATH.
- The plugin is named `firefox-pilot` because Claude Code reserves plugin names starting with `claude-` for Anthropic.
- Its MCP server is still called `claude-in-firefox`, but Claude Code prefixes plugin servers, so the tools are `mcp__plugin_firefox-pilot_claude-in-firefox__pilot_*`. A permission rule for the plugin route is therefore `mcp__plugin_firefox-pilot_claude-in-firefox`, not `mcp__claude-in-firefox`. The skill refers to tools by their `pilot_*` names, so it works with both.
- Don't install both routes at once: Claude Code would start two servers, and the model would see 48 tools.
- Checked with Claude Code 2.1.353: `/plugin marketplace add` of this repo plus `/plugin install firefox-pilot@firefox-pilot` gives `plugin:firefox-pilot:claude-in-firefox` connected, with 24 tools.
- Submitting to Anthropic's public plugin directory is a separate review. Run `claude plugin validate plugins/firefox-pilot --profile directory` first.

## 4. GitHub release

Tag `v<version>` and attach:

- `dist/claude-in-firefox.xpi` (signed)
- `dist/claude-in-firefox-<version>.zip` (the source the AMO upload was made from)

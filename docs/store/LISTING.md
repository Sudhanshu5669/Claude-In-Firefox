# addons.mozilla.org listing: ready to paste

Everything the AMO submission form asks for. Check field limits against the form when you submit, because they change.

Only needed for a **listed** submission. An unlisted (self-distributed) signature only needs the upload: `npm run sign`.

## Name

The manifest's `name` is what AMO shows. Two options:

- **Claude in Firefox** (current). Matches the project. AMO's policies forbid names that imply an official affiliation or use someone else's trademark at the start of the name. "Claude" is Anthropic's mark, so a reviewer may reject it.
- **Browser Bridge for Claude Code** (safer). "X for Y" is the form trademark owners and stores generally accept for compatible tools. To use it, change `name` and `browser_action.default_title` in `extension/manifest.json` before signing.

Recommendation: submit a listed version under the safer name, and keep "claude-in-firefox" as the repo and package name. Unlisted signing doesn't go through listing review, but the name still shows in the user's browser, so the safer name is worth it there too. Add "Not affiliated with Anthropic" to the description either way; it is already in the text below.

## Summary (max 250 characters)

```
Lets Claude Code, the AI coding agent you run on your own computer, work in your own Firefox in its own tab group. Talks only to a local companion program; sends nothing to any server. Unofficial; not affiliated with Anthropic.
```

## Description

```
Browser Bridge for Claude Code lets the Claude Code agent you run on your own computer work inside your own Firefox, or Firefox-based browser, with your existing logins, in a dedicated "Claude" tab group.

Ask Claude to search, fill in a form, read a page, upload a file, debug a console error, take screenshots or record a video of a task. It works in background tabs, so you can keep browsing while it works, and it never touches your other tabs.

HOW IT WORKS
- The extension talks only to a small companion program on your own computer (127.0.0.1). There is no cloud service, no account and no telemetry.
- Install the companion once: run  npx claude-in-firefox install  in a terminal. Full steps: https://github.com/Sudhanshu5669/Claude-In-Firefox
- Then ask Claude Code something like "open example.com in my browser and tell me the heading".

WHAT YOU SEE
- An orange "Claude" tab group holds every tab the agent uses (in browsers without tab groups, the extension keeps track of its own tabs).
- A visible cursor, highlight and status banner show what the agent is doing.

PRIVACY
The extension reads a page only when your agent asks it to, only in its own agent tabs, and passes it to the companion on your computer, which hands it to your agent. The developer receives nothing. Source code (MIT): https://github.com/Sudhanshu5669/Claude-In-Firefox

Not affiliated with, endorsed by or sponsored by Anthropic. "Claude" is a trademark of Anthropic, PBC.
```

## Categories

Developer Tools; Productivity.

## Tags

automation, ai, agent, developer tools, mcp

## Support

- Website and support: https://github.com/Sudhanshu5669/Claude-In-Firefox
- Issues: https://github.com/Sudhanshu5669/Claude-In-Firefox/issues
- Privacy policy: paste [docs/PRIVACY.md](../PRIVACY.md), or link to it on GitHub.

## Data collection (manifest `data_collection_permissions`)

The manifest declares `websiteContent` as required. The extension reads page content and passes it to the user's local agent, which AMO counts as transmitting it off the extension. Nothing is collected by the developer.

## Notes to reviewer

```
This extension is the browser half of an MCP server for Claude Code (an AI coding agent the user runs locally). It connects only to ws://127.0.0.1:38965, served by the companion program (source in the same repository, server/index.mjs). It acts only on tabs it opened itself and never reads other tabs.

To test:
1. Install Node 18+, then run: npx claude-in-firefox install
   (or from the repository: node scripts/install.mjs)
2. Install this extension and click its toolbar icon (badge shows ON when the companion runs).
3. Without Claude Code, you can drive it with the test suite from the repository: npm install && npm --prefix server install && FIREFOX_PATH=<path to firefox> npm test

The code is not minified or bundled. Why each permission is needed:
- <all_urls> + scripting: read and act on the page in agent tabs, on whatever site the user's agent opens.
- tabs, tabGroups: open/close agent tabs and group them in the "Claude" tab group.
- sessions: remember which tabs are agent tabs across an extension reload (setTabValue).
- webNavigation: know when an agent tab and its frames have loaded.
- webRequest: read-only network log for agent tabs (debugging); nothing is blocked or modified.
- downloads: report the saved path of a file the agent downloaded.

Page JavaScript evaluation (a debugging feature) runs code that the local companion sends at the user's agent's request; no code is fetched from the internet.
```

## Screenshots

Not made yet. 1280x800 PNGs work well: the agent filling a form with the cursor visible; the tab group next to the user's own tabs; a terminal running Claude Code beside the browser.

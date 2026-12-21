# Privacy policy: Claude in Firefox

_Last updated: 2026-12-21_

Claude in Firefox is a browser extension plus a local companion program. Together they let an AI coding agent that **you run yourself** (Anthropic's Claude Code) work in your Firefox or Firefox-based browser. This policy explains what the extension does with data. It is an unofficial community project, not made by Anthropic or Mozilla.

## Summary

- The extension has **no server, no account, no analytics and no telemetry**. The developer receives no data from it.
- It talks **only to a program on your own computer** (`127.0.0.1`, port 38965). It makes no other network requests.
- It acts **only on tabs it opened for the agent** (its "Claude" tab group), and only when you ask your agent to do something in the browser.
- It does not sell, share or transfer user data to anyone.

## What the extension reads

When your agent works on a page in an agent tab, the extension can read that page:

- its text, links, form fields and structure
- console messages and network request metadata (method, URL, status and type; not request or response bodies)
- screenshots and screen recordings of that tab
- the list of files downloaded from it

It does this only to answer the agent's requests.

It does not read, list or touch your other tabs. It does not read your browsing history, bookmarks or saved passwords.

## Where that data goes

The data above is sent to the companion program running on your own computer. The companion passes it to **the agent you run** (Claude Code), so that the agent can do what you asked.

From that point, how the data is handled is governed by Anthropic's terms and privacy policy and your settings with them (see [Anthropic's privacy policy](https://www.anthropic.com/legal/privacy)). Do not point the agent at pages with data you are not willing to share with your agent's provider.

Screenshots and recordings are saved to folders on your computer (by default `~/Pictures/claude-in-firefox` and `~/Videos/claude-in-firefox`). This software does not upload them.

## What the extension stores

The extension keeps a marker on the tabs it opened (through the browser's `sessions` API), so it still recognises its own tabs after the extension reloads. Nothing else is stored beyond the browser session. The extension uses no cookies, no `storage` API and no remote storage.

## Permissions

The extension requests broad permissions because it must work on whatever site you ask your agent to open. Each is used only for that purpose:

| Permission | Why |
|---|---|
| Access to all sites, `scripting` | Reading the page, acting on it and drawing the visible agent cursor in agent tabs, on any site you send the agent to |
| `tabs`, `tabGroups` | Opening, navigating and closing agent tabs, and grouping them in a "Claude" tab group |
| `sessions` | Remembering which tabs are agent tabs if the extension reloads |
| `webNavigation` | Knowing when an agent tab's page and its frames have loaded |
| `webRequest` | Showing the agent the network requests of agent tabs (read-only; nothing is blocked or changed) |
| `downloads` | Reporting where a file downloaded by the agent was saved |

## Remote code

The extension does not download or run remote code. All of its code ships inside the extension package.

When your agent asks it to evaluate a snippet of JavaScript in a page (a debugging feature), that snippet comes from the companion program on your own computer, at your agent's request.

## Children

The extension is not directed at children.

## Changes

If this policy changes, the new version is published at this address with a new date. The source code is public, so you can check the statements above: https://github.com/Sudhanshu5669/Claude-In-Firefox

## Contact

Open an issue at https://github.com/Sudhanshu5669/Claude-In-Firefox/issues

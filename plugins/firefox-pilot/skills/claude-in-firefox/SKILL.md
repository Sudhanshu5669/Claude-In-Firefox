---
name: claude-in-firefox
description: Use when the user asks Claude to browse the web in their own Firefox or Firefox-based browser (Zen, LibreWolf, Floorp, Waterfox...), search, fill forms, upload files, run multi-tab web tasks, debug a page's console or network, record a tab to video or take screenshots. Drives the user's real browser (with their logins) in a dedicated "Claude" tab group via the claude-in-firefox MCP tools (pilot_*). Not for Chrome (that is claude-in-chrome) or native desktop apps.
---

# Claude in Firefox

Drives the user's own Firefox, or any Firefox fork, in a dedicated `"Claude"` tab group through the `claude-in-firefox` MCP server (tools are named `pilot_*`). No second browser, no remote-debugging flags, and the user's other tabs are never touched. Where a fork has no working tab-group API (Zen, for one), the agent's tabs are tracked instead: same tools, same isolation.

## Setup check

If a tool says the extension is not connected, ask the user to add the Claude in Firefox extension once (open the signed `.xpi`, or about:debugging > This Firefox > Load Temporary Add-on > the `extension/manifest.json` file), click its toolbar icon, and retry `pilot_start`. `npx claude-in-firefox check` diagnoses the rest. A temporary add-on is removed when the browser restarts.

## Loop

1. `pilot_start` (agent tabs stay behind the user's tabs; `background: false` to watch, `stealth: true` for human pacing).
2. `pilot_open` / `pilot_search` reuse the current agent tab; the result includes the page snapshot.
3. Find: `pilot_snapshot query="..."` for a few best matches (also searches cross-origin iframes), or one full snapshot per page. An `[f2] iframe` line is a cross-origin frame: `pilot_snapshot frame=f2` lists its controls as `f2:e3` uids. A "Not found" error lists the closest controls; use one of those.
4. Act with `pilot_click` (also x,y, right/double click, hover), `pilot_fill` (inputs, editors, selects, checkboxes, dates), `pilot_press` (combos), `pilot_drag`, `pilot_scroll`, `pilot_upload`, or several at once with `pilot_batch`. Each returns a diff of what changed. A link that opens a new tab opens it as another agent tab; the result names its id.
5. Check with `pilot_wait text=...`, `pilot_read find=...` or `pilot_screenshot`. Debug with `pilot_logs` and `pilot_eval`.
6. Downloads: click the link, then `pilot_downloads wait=true` for the saved path.
7. Clean up with `pilot_close_tab` / `pilot_close_group`. Several Claude Code sessions can share one browser; each keeps its own tab and never closes another's.

## Firefox differences worth knowing

- Input is synthetic DOM events, not OS input. Text arrives as trusted input events, but clicks and keys have `isTrusted=false`. A site that insists on trusted clicks (rare: some payment and anti-bot widgets) may ignore them; say so and ask the user to do that one step.
- CSS `:hover` menus are emulated, so they open; native browser menus, `<select>` popups and file dialogs are never shown (fill and upload set values directly).
- alert/confirm/prompt are answered automatically (accept) and reported in the action result.
- `pilot_eval` runs in the page. On sites whose CSP forbids eval it falls back to the extension sandbox: the DOM still works; page globals are on `window.wrappedJSObject`.

## Recording and screenshots

- `pilot_record_start` records only the agent tab, even while it is behind others. A REC badge shows in the page.
- `pilot_record_stop` encodes the video (mp4 with ffmpeg, `format: "gif"` for a shareable GIF, otherwise .avi) and returns its path.
- `pilot_screenshot` works on background tabs: `fullPage`, `uid` (one element), `region` (zoom into [x0,y0,x1,y1]), `clean` (hide the cursor), `png`. Files go to `~/Pictures/claude-in-firefox`; videos to `~/Videos/claude-in-firefox`.

## Token rules

- One snapshot per page; uids stay stable, so reuse them.
- Prefer `viewportOnly`, `snapshot: "none"`, `pilot_batch`, `pilot_read find=`.
- Ask for `inline` screenshots only when you must look at the page.

## Claude in Firefox

When the user asks you to browse, search, fill forms, upload files, debug a web page, or record or screenshot websites in their browser, use the `claude-in-firefox` MCP tools (`pilot_*`):

1. Work only in the agent's `"Claude"` tabs of the user's own Firefox (or fork). Start with `pilot_start`; never touch the user's other tabs. Agent tabs stay in the background so the user can keep working. Use `stealth: true` on anti-bot sites for human pacing.
2. Find elements cheaply: one `pilot_snapshot` per page, or `pilot_snapshot query="login button"` for the best matches. uids stay valid. A cross-origin iframe is one `[f2] iframe` line: list it with `pilot_snapshot frame=f2` and use its `f2:e3` uids. A "Not found" error lists the closest controls: use one of those.
3. Act with `pilot_click`, `pilot_fill`, `pilot_press`, `pilot_drag`, `pilot_scroll`, `pilot_upload`. Use `pilot_wait text=...` instead of sleeps. After clicking a download, `pilot_downloads wait=true` returns the saved path.
4. Save tokens: actions return only what changed; pass `snapshot: "none"` when you don't need it; chain known steps with `pilot_batch`; use `pilot_read find=...`; screenshots go to files, so use `inline: true` only to look.
5. Debug with `pilot_logs` (console, or `kind: "network"`) and `pilot_eval` (top-level await works).
6. To record, call `pilot_record_start` before the steps and `pilot_record_stop` after, then give the user the file path.

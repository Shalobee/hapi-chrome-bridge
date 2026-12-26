# Review — Hapi Chrome Bridge v0.9.62 (commit 1985e12)

Reviewer: Claude (read-only). Line numbers refer to the tree at 1985e12.

## Bugs

- **[HIGH] extension/background.js:1047-1052, 1097-1099 — there is no `chrome.debugger.onDetach` listener, and holds now make stale attach state permanent.**
  When the user clicks **Cancel** on the yellow "started debugging" bar, Chrome detaches the session with reason `canceled_by_user`. Netlog now keeps that bar up indefinitely, so users will see it and will cancel it. The same happens when the renderer crashes (`target_closed`). In every one of these cases `cdpAttached` still holds the tabId and `cdpHoldCount` stays above 0. From then on:
  - `cdpEnsure` returns early because the tab is in `cdpAttached`.
  - `cdpDrop` returns early because a hold is active.
  - Every later op on the tab (`get_text`, `click`, …) fails with "Debugger is not attached to the tab". Nothing clears this until `netlog --disarm`, a tab detach, or an SW restart. After a restart, `boot()` re-arms the tab and the bar comes straight back, overriding the user's Cancel.
  - Netlog keeps reporting `armed:true` while capturing nothing.

  Before v0.9.62 this state healed itself, because every op's `cdpDrop` removed the tab from `cdpAttached`. This is the main way the change can regress hard constraint (1).
  **Fix:** add `chrome.debugger.onDetach.addListener((src, reason) => { cdpAttached.delete(src.tabId); … })`. On that event:
  - clear the netlog hold for the tab;
  - if `reason === "canceled_by_user"`, delete `netArmed[tabId]` from storage so the user's Cancel is respected;
  - mark any running async evals on the tab as `error: "debugger detached (<reason>)"`.

- **[HIGH] extension/background.js:1068-1073 — `netDisarm` decrements the hold count even when the tab was never armed.**
  `netlog --disarm` calls `cdpHoldDec` with no check. If the tab isn't armed but an async eval is running, the disarm takes the eval's hold. The count drops to 0, `cdpDrop` detaches, and the pending `Runtime.evaluate` dies with "Debugger is not attached".
  Repro: `eval --async --js "new Promise(r=>setTimeout(r,20000))"` then `netlog --tab N --disarm`. The eval ends as `error`.
  Running `--disarm` twice after a real arm does the same thing.
  **Fix:** track netlog arming as its own idempotent flag (`netArmedTabs: Set`). Only decrement when the flag was set, and clear the flag in the same step. A better fix is in Improvements #1.

- **[HIGH] extension/background.js:1937-1938 — `wasArmed = cdpHeldActive(tabId)` treats *any* hold as "netlog armed".**
  If you read `netlog` while an async eval is running on the tab:
  - The read never arms. It returns `armed:true, auto_armed:false` and writes nothing to storage.
  - When the eval settles, its `finally` releases the only hold and detaches.
  - Capture stops without any signal, even though the agent was told the tab is armed.

  **Fix:** check `netArmedTabs.has(tabId)` (or the persisted `netArmed[tabId]`), not the generic hold count.

- **[MED] extension/background.js:1061-1066 — `netArm` leaks a hold when the attach fails.**
  `cdpHoldInc` runs before `cdpEnsure`. When `cdpEnsure` throws (10s attach timeout, the zombie session after an SW restart, a `chrome://` page), the hold stays at 1 and `cdpAttached` stays empty. After that:
  - Every netlog read sees `wasArmed === true` and reports `armed:true` with nothing captured.
  - The next per-op `cdp()` attaches, but its `cdpDrop` sees the hold and never detaches. The tab ends up attached for good, and storage doesn't record it.

  The same leak happens through the `boot()` re-arm loop at :2095, whose `catch` swallows the error.
  **Fix:** `cdpHoldInc` → `try { await cdpEnsure } catch (e) { cdpHoldDec(tabId); throw e; }`.

- **[MED] extension/background.js:1199-1204 and 1223-1227 — async-eval cleanup detaches while another op is mid-flight on the same tab.**
  Per-op `cdp()` sessions are not counted anywhere. When an async eval settles, its `finally` calls `cdpDrop` at an arbitrary moment. If a `click`, `type_in` or `form_fill` is running on that tab right then, the count is 0 and the detach kills that op partway through. `cancelAsyncEval`'s forced `chrome.debugger.detach` has the same effect.
  Before this change, detach only happened at the end of the op that owned the session. Async evals are the first source of detaches that are asynchronous relative to other ops.
  **Fix:** make `cdp()` itself take a hold: `cdpHoldInc` before `fn`, `cdpHoldDec` in `finally`, then detach only when the count reaches 0. Teach the force-detach in `cancelAsyncEval` to respect the count as well.

- **[MED] extension/background.js:1178, 1185 — the documented cooperative cancel can't work.**
  The handle is `ev_<name>_<6 random chars>`, and the user's script is evaluated unchanged at :1186. The script has no way to learn its own handle, so it can't poll `window.__hapi_cancel[handle]` as the CLI help and the returned `note` tell it to. Passing `--name` doesn't help because the random suffix is added anyway.
  **Fix (either):**
  - also set `window.__hapi_cancel[<name>]` when a name is given, and document polling by name; or
  - inject the handle before the expression, e.g. evaluate `globalThis.__hapi_handle = "<handle>";` first, or wrap the script as `((__hapi_handle) => (<js>))("<handle>")`.

- **[MED] extension/background.js:1952 (new `focus` op; same pre-existing pattern at 1513/1636/1649/1695/1738) — the selector is pasted raw into a JS string literal.**
  The code builds `throw new Error("selector not found: ${sel}")`. Any selector containing `"`, such as `input[name="q"]`, produces a page-side SyntaxError, so the op fails with a meaningless `eval exception: Uncaught`. Attribute selectors are exactly the kind of selector people use for focus diagnostics.
  **Fix:** `throw new Error(${JSON.stringify("selector not found: " + sel)})`. Apply the same fix at every site with this pattern.

- **[MED] extension/background.js:1721-1732 — the `click_and_verify --probe` fallback can click twice, and can throw away the result.**
  - **Double click.** The probe runs only `waitMs` (default 250ms) after the CDP click. On a slow SPA the first click often worked but its effect hasn't rendered yet. The fallback then fires a second, synthetic click. For toggles (checkbox, like/unlike, "Deactivate" vs "Activate", opening a modal that the second click closes), this undoes or repeats the action. The user approved one click and gets two.
  - **Lost result.** If the first click removed the element or navigated away, `syntheticClickExpr` throws "element not found". The whole op rejects and the CDP result already collected in `out` is lost.

  **Fix:**
  - Before falling back, poll the probe for a longer window (e.g. up to 1.5s).
  - Skip the fallback if `url_changed` is true or the element no longer exists, and report `via:"cdp"`.
  - Wrap the synthetic call in try/catch and record `synthetic_error`.
  - Consider an explicit `--fallback` opt-in for non-idempotent targets.

- **[MED] extension/background.js:2095 — `boot()` awaits each re-arm one after another *before* `swConnect()`.**
  `cdpAttachBounded` times out after 10s and `cdpEnsure` retries once, so a wedged or zombie tab can delay the bridge WebSocket by about 20s per armed tab on every SW wake. The bridge reports the extension as disconnected during that time, and CLI calls fail. This is the "silent bridge unresponsive" class of bug from 2026-10-19.
  **Fix:** call `swConnect()` first. Then re-arm in parallel without awaiting: `Promise.allSettled(armed.map(netArm))`.

- **[MED] extension/background.js:1061-1066 — `netArm` can attach to a tab the user has just detached.**
  `netArm` checks `assertAttached` and then awaits `cdpEnsure`, which can take up to about 20s. If the user detaches the tab during that wait, `swDetach` runs first and clears holds and storage. `netArm` then finishes the attach and writes `netArmed[tabId]=true` for a tab that is no longer attached. The debugger stays on a revoked tab, captures its traffic, and is re-armed on the next boot only if the tab gets re-attached, but `cdpAttached`/hold already leak in the meantime.
  **Fix:** after the awaits, re-check `sw.attached[tabId]`. If the tab is gone, roll back: drop the hold, detach, and skip the storage write.

- **[LOW] extension/background.js:1213-1222 — two concurrent `eval-cancel` calls on the same handle both decrement.**
  The `rec.status !== "running"` check happens before `await cdpEvalRaw(...)`, and `status`/`cancelled` are not set until after it. Two cancels arriving close together both get past the check, and the second decrement takes the netlog hold.
  **Fix:** at the top, `if (rec.cancelled) return …`, then set `rec.cancelled = true; rec.status = "cancelled"` synchronously before any await.

- **[LOW] bridge/hapi_cli.py:327 — the warning prints the wrong key.**
  The warning reads `payload.get('probe_value', …)`, but `evalProbe` returns `value`. An unverified click therefore always prints `value=None` instead of the probe's actual falsy value.
  **Fix:** use `payload.get('value', payload.get('probe_error'))`.

- **[LOW] bridge/hapi_cli.py:321-322 — `hapi open` stdout is no longer valid JSON.**
  stdout is now `tab_id=N\n{...}`. Any existing caller doing `json.loads(stdout)` or `| jq` on `open` breaks. No in-repo caller does this, but external agents and scripts written against v0.9.13–0.9.61 may.
  **Fix:** print the `tab_id=` line to stderr, or put it behind `--print-tab-id`. Either keeps stdout as pure JSON.

- **[LOW] extension/background.js:1125-1130 — redirects leave an orphan entry stuck at `status:null`.**
  On a redirect, Chrome fires a second `Network.requestWillBeSent` with the *same* requestId and a `redirectResponse`. The code pushes a new entry and replaces the pending one. The pre-redirect entry never finishes: it shows "…" forever in the panel and adds noise to `netlog`.
  **Fix:** if `params.redirectResponse` is set, finalize the previous pending entry first: `status = redirectResponse.status`, `redirected: true`, `dur_ms`.

- **[LOW] extension/background.js:1600 — the synthetic sequence sends `buttons: 1` on `pointerup`, `mouseup` and `click`.**
  Real events carry `buttons: 0` on those. Some libraries treat `buttons !== 0` on pointerup as a drag that is still in progress (dnd-kit, some Radix and Headless UI handlers), and `click` with no `detail` looks like keyboard activation.
  **Fix:** set `buttons: 0` for the up and click events, and `detail: 1`. The same pattern appears at :2584.

## Edge cases

- **[MED] extension/background.js:1034 (`Runtime.enable` + `Network.enable` kept on by the persistent session) — memory grows on a long-armed chatty tab.**
  With `Network.enable` and default buffer sizes, Chrome keeps response bodies for the session (tens of MB). With `Runtime.enable`, the inspector keeps references to every object passed to `console.log`, so the page can't garbage-collect them. Per-op sessions used to release both within seconds. An armed tab now keeps them for hours.
  **Fix:** on arm, re-issue `Network.enable({maxTotalBufferSize: 0, maxResourceBufferSize: 0})` (nothing reads response bodies), and periodically call `Runtime.discardConsoleEntries`.

- **[MED] Requests that never complete.**
  On un-armed tabs, a request still in flight when an op's `cdpDrop` runs never receives `loadingFinished`. Its entry stays at `status:null` / no `dur_ms` forever, and its `swNetPending` slot is only freed when the cap of 200 evicts it. Long polls, SSE and `EventSource` requests sit in the pending map and are evicted first, before they finish.
  **Fix:** when detaching (in `cdpDrop`, `swDetach` and `onDetach`), mark that tab's pending entries `incomplete: true` and clear its pending map.

- **[MED] SW killed during an async eval.**
  `swAsyncEvals` is in memory only, so the handle disappears. `eval-status` then returns "unknown or expired", and the agent can't tell an SW restart apart from pruning. The debugger session may survive as a zombie; the next op's `cdpEnsure` takes the "already attached" path and the following `cdpDrop` cleans it up, which is fine. The page-side script keeps running with nobody watching it.
  **Fix:** persist `{handle, tabId, startedAt}` in `chrome.storage.session`. On boot, mark the persisted handles `status:"lost"` with `error: "service worker restarted"`.

- **[MED] Async evals that never settle.**
  `cdpSend` has no timeout, so a script returning a promise that never resolves holds the debugger for the life of the SW: the yellow bar stays up and the eval occupies one of the 16 running slots. Sixteen of these and `eval --async` stops working until a cancel.
  **Fix:** add a default `max_ms` (e.g. 10 min, overridable with `--timeout`) that auto-cancels the eval.

- **[MED] extension/background.js:1580-1590 — a probe that hangs keeps the session open indefinitely.**
  A probe like `await fetch(slow)` or `new Promise(()=>{})` blocks the whole `cdp()` session after the CLI has already given up at 45s, and the debugger stays attached until it resolves.
  **Fix:** race the probe in-page against a timeout of about 5s and return `{probe_error: "probe timeout"}`.

- **[LOW] extension/background.js:1061-1073, 456-467 — read-modify-write races on the whole `hapi` storage object.**
  `netArm`, `netDisarm` and `swDetach` each read and then rewrite the entire `hapi` object, concurrently with `hapiGroupAdd` (not awaited in `boot`) and `swAttach`. Two `netlog` reads on different tabs at the same moment can lose one `netArmed` entry. In the worse ordering, `netArm`'s write puts back an `attached[tabId]` entry that a concurrent `swDetach` had just removed. The tab then looks attached again after the next SW restart, even though the user detached it.
  **Fix:** add a single serialized `hapiStoreUpdate(mutator)` (a promise-chain mutex), or store `netArmed` under its own top-level key.

- **[LOW] Tab closed while armed or running an async eval.**
  The cleanup itself is correct: `onRemoved` → `swDetach` clears the holds, the `netArmed` key and the debugger. What it skips is `swNet`, `swNetPending` and `dbgEvents`, so each tab ever attached keeps up to 500 entries (~200 KB) for the life of the SW. Auto-follow churns through tabs, so this adds up. If the SW was dead when the tab closed, `boot()` prunes `attached` but leaves stale keys in `netArmed`.
  **Fix:** delete all three maps for the tab in `swDetach`, and prune `netArmed` alongside `attached` in `boot()`.

- **[LOW] extension/background.js:456-467 — `swDetach` doesn't coerce `tabId` to a number.**
  `Map` and `Set` lookups are type-sensitive. If `detachTab` ever passes a string tabId (`msg.args` from the popup or panel), `cdpHoldCount.delete("5")` and `cdpAttached.has("5")` both miss, and the debugger plus holds survive the detach.
  **Fix:** set `const tid = Number(tabId)` at the top of the function.

- **[LOW] bridge/server.py:848 — `eval_status` and `eval_cancel` skip agent isolation and the tab lease.**
  They are `EXT_LEVEL_OPS` with `tabId: null`. In isolated mode, agent B can read agent A's eval result, or cancel it (which force-detaches A's tab), just by knowing the handle. Handles are hard to guess, so the risk is low, but this is the only path past the isolation check.
  **Fix:** store the owning agent or task on the eval record and compare it with `msg.owner` (stamp it in `args`, as is already done for `open_tab`).

- **[LOW] extension/background.js:504 + extension/panel.js:738 — the panel's XHR feed filters too late.**
  The SW sends the last 15 entries of *any* type, and only then does the panel filter for XHR/Fetch. On an image- or script-heavy page those 15 entries hold no XHRs, so the "Recent XHR / fetch" feed stays empty while XHRs are actually happening.
  **Fix:** filter in `swStatus`: take the last 15 XHR/Fetch entries.

- **[LOW] extension/background.js:1670 — `click_xy --synthetic` doesn't click at x,y.**
  It calls `scrollIntoView` and then dispatches at the *element's center*, not at the requested point. For large hit targets (canvas, map, a big row) the coordinates the handler sees differ from the request, and the scroll can move the page.
  **Fix:** in the xy variant, skip the scroll and use the given x,y as clientX/clientY.

- **[LOW] extension/background.js:1228 — `eval-cancel` says "pending CDP call killed" when it wasn't.**
  The note is returned even when other holders (netlog) kept the session alive, in which case the call was *not* killed.
  **Fix:** return `killed: true|false`.

## Improvements

1. **[HIGH] Replace the hold counter with named holds — effort S.**
   Use `cdpHolds: Map<tabId, Set<string>>` with reasons such as `"net"`, `"ev_<handle>"` and `"op_<id>"`. Adding or removing a reason is idempotent, so double disarm, double cancel and stale `finally` calls can't take someone else's hold. Netlog can check `has("net")`. Per-op sessions become holds too, which fixes the mid-op detach race. This one change fixes the disarm, `wasArmed`, leak, cancel-race and mid-op-detach bugs above.
2. **[HIGH] Add a `chrome.debugger.onDetach` handler — effort S.**
   Clear the stale state, respect `canceled_by_user` by disarming and persisting that, and fail the tab's running evals with a clear reason.
3. **[MED] Move the boot re-arm after `swConnect()` and run it in parallel — effort S.**
   Also roll back the hold when an arm fails.
4. **[MED] Make cooperative cancel usable — effort S.**
   Inject `__hapi_handle` or key the flag by `--name`, and add a default async-eval timeout.
5. **[MED] Make the `click_and_verify` fallback safe for non-idempotent clicks — effort S/M.**
   Poll the probe longer before falling back, skip the fallback when the URL changed or the element is gone, and catch synthetic errors.
6. **[MED] Bound the memory of armed sessions — effort S.**
   Use `Network.enable` with zero body buffers, periodically call `Runtime.discardConsoleEntries`, and clear `swNet`, `swNetPending` and `dbgEvents` on detach.
7. **[MED] Set an arm TTL or auto-disarm — effort M.**
   One read currently arms continuous capture forever, and the arm persists across SW restarts with the debugger bar up permanently. Add `armed_until` (e.g. 30 min, renewed on each `netlog` read) and show the armed state with a disarm button in the panel.
8. **[MED] Serialize writes to the `hapi` storage object — effort M.**
   A single `hapiStoreUpdate` mutex for every read-modify-write site.
9. **[LOW] Put tests on the hold and lifecycle logic — effort M.**
   Extract `cdpHold*`/`netArm`/`netDisarm`/`startAsyncEval`/`cancelAsyncEval` behind a stubbed `chrome.debugger` (as `tests_gate.js` already does for `gate.js`). Cover arm→async eval→disarm, a double disarm, an attach failure, and an `onDetach` during arm. None of these paths is covered today.
10. **[LOW] Small fixes — effort S.**
    - Escape selectors with `JSON.stringify` everywhere.
    - CLI `probe_value` → `value`.
    - `tab_id=` line → stderr.
    - Synthetic `buttons: 0` and `detail: 1`.
    - Redirect handling in the netlog journal.
    - Filter the panel feed in the SW.
    - Persist async-eval handles in `storage.session`.

## Summary

- **Fix CDP hold accounting before wider release.** Use named idempotent holds, have per-op sessions take holds, and add a `chrome.debugger.onDetach` handler. As shipped, `netlog --disarm` can kill a running async eval; netlog misreports its armed state while an eval runs; and one click on Chrome's "Cancel" debugging bar leaves an armed tab where every op fails until it is disarmed. That last one breaks the per-op lifecycle that hard constraint (1) protects.
- **Keep `boot()` off the connect path.** Call `swConnect()` first and re-arm in parallel with failure rollback. Otherwise one wedged armed tab delays the bridge connection by about 20s on every SW wake.
- **Guard `click_and_verify --probe` against double execution.** Poll longer, skip the fallback on navigation or a vanished element, and catch synthetic errors. Its silent second click is the one new behaviour that can repeat a user-visible, non-idempotent action (toggle, deactivate) under a single approval.

I've finished checking. Writing up the report.

# Code review: Hapi Chrome Bridge v0.9.64 (`git diff 34e6679..HEAD`, HEAD `e914e29`)

Overall: of the 10 earlier findings, 7 are fixed, 2 only partly (R2, R9) and 1 not at all (R7). The diff also adds one HIGH and two MED new problems, all in the async-eval and click-verify code. All five hard constraints held. I changed nothing in the repo.

Test runs at HEAD:
- `node tests_holds.js`: 16/16 pass.
- `node tests_gate.js`: 12/12 pass.
- `node --check extension/*.js`: no errors.
- `python3 tests_chat_relay.py`: 43/43 pass, including T43.

None of these tests touch the wrapper, verdict or redirect code paths where the new findings are.

## 1. Constraint verdicts

| # | Constraint | Verdict | Evidence |
|---|---|---|---|
| 1 | SW-socket attach path and the Oct 27 stale-registry fix untouched | **PASS** | No diff hunk touches `swConnect` (`background.js:225`), the heartbeat (`:425-434`) or the reconnect logic. The attach-related changes are limited to `resolveAttach`/`resolveDetach` (`:537`, `:546`) and `cdpEnsure`/`cdpDrop` (`:1046-1088`). **Note:** `swDetach` (`:457-484`) was also edited (coercion and `dbgEvents` cleanup). It isn't on the sanctioned list, but it's the R9 fix target and not part of the socket lifecycle. |
| 2 | Per-op attach→cmd→detach, immediate detach at true 1→0 | **PASS** | `:1251` `const reason = "op_" + (++opSeq); holdAdd(tabId, reason);`. The `finally` at `:1257-1258` runs `holdDel(tabId, reason)` and then `if (last) await cdpDrop(tabId)`. `holdDel` returns true only when the set empties (`holds.js:42`). |
| 3 | `boot()` prune unchanged | **PASS** | No hunk falls inside `boot()` (`:2308`). The only mention of `boot()` is a comment at `:1040`. |
| 4 | T43 passthrough | **PASS** | `bridge/` has no diff. Neither `runExtOp` nor the ext-level dispatch has a diff hunk. T43 passes live. |
| 5 | `cdpAttachBounded` internals unchanged | **PASS** | `:1032-1039` has no hunk. Dedupe is a wrapper: `cdpEnsure` → `cdpEnsureInner` (`:1045-1053`). |

## 2. Status of the 10 round-2 findings

| # | Status | Evidence |
|---|---|---|
| R1 | **Fixed** | `:1249` `let opSeq = 0`. `:1251` gives each call its own token. `:1257` releases exactly that token. `holdAdd` is pure and can't throw, so a token can't leak before the `try`. If `cdpEnsure` throws, `finally` releases the token, and `cdpDrop` returns early because `cdpAttached` isn't set. `opSeq` resets on a service-worker restart, but the hold map is also in memory and resets with it, so reused numbers don't matter. A double release is a no-op (`holds.js:40`). |
| R2 | **Partially fixed** | **Fixed:** the tabId is now in the handle (`:1297`), the hold is taken before attach and rolled back on failure (`:1303-1308`), the seed survives restarts (`:1278`), and `onDetach` checks the tabId (`:1216`). **Not fixed:** the shared `window.__hapi_self` global. Only the lexical binding at `:1320` is per-eval, but the CLI help (`hapi_cli.py:34-35,198-199`) and the note returned to the user (`:1349`) still tell scripts to poll `window.__hapi_cancel[window.__hapi_self]`. Following the docs still reads the shared, clobberable global. The fix also introduced new problems: N1, N2, N3. |
| R3 | **Fixed** | `:1067-1072`: the `/another\|already/i` branch is gone, and a refusal now goes through zombie recovery or throws. `netArm`'s rollback (`:1098-1101`) now runs. |
| R4 | **Fixed** (for the reported case) | `:546` `return await swDetach(tabId)`. `detachAll` (`:2748`) awaits each call in sequence. Two separate callers (for example `onRemoved` and the popup's detach) can still overlap their `hapi.attached` read-modify-write. That race existed before and wasn't part of R4. |
| R5 | **Fixed as specified** (premise unverified; see §5) | `:1084` marks the tab before the detach IPC, `:1087` clears it in `finally`, and `:1203` makes it the first check in `onDetach`. The mark is still deleted before the IPC (`:1083`), but a new attach is queued behind the detach IPC. `cancelAsyncEval` (`:1373-1374`) and `swDetach` (`:474`) still detach without setting the mark (N6). |
| R6 | **Fixed** (as specified), but the fix overcorrects; see N2 | `:1941`, `:1949` set `out.verified = true` after copying in the earlier probe result. The CLI no longer exits 1 on those branches. |
| R7 | **Not fixed** | The CLI sends **top-level** `x`/`y`, not an `xy` field: `hapi_cli.py:289` `xy_args = {"x": x, "y": y, ...}`. The gate passes `msg.args` through unchanged (`background.js:154`), and the extension reads `args.x`/`args.y` (`:2884`). `popup.js:224` checks `if (op === "click_xy" && args.xy != null)`, which is never true. The function falls through every branch and returns `""`, so the card still shows **no coordinates**. `panel.js:768` `const xy = a.xy` is also unchanged (the diff didn't touch `panel.js`) and renders `JSON.stringify(undefined)`, which is nothing. |
| R9 | **Partially fixed** | **Fixed:** coercion and the `dbgEvents`/`swTabOwners` deletes (`:458-470`). **Still uncoerced:** `:474` `cdpAttached.has(tabId)` / `delete(tabId)`. Current callers all pass numbers, so this is latent. **Redirect part not fixed:** superseded hops still keep `status:null`. See N4. |
| R8 | **Fixed** | `:1363` sets the status before the await. `:1367` bounds the flag write with `Promise.race` and a 500 ms timer. |
| R10 | **Fixed** | `HANDOFF.md:76` now says the compromise "WAS taken", which matches `hapi_cli.py:326`. |

## 3. New findings

| Sev | Finding | Where | Why it's real | Suggested fix |
|---|---|---|---|---|
| **HIGH** | The async-eval wrapper puts the user script inside an expression, so any script with statements is now a SyntaxError | `background.js:1318-1326` (`return await (\n${strippedJs}\n);`) | Before this diff, `Runtime.evaluate` ran the raw text as a script, so statements were fine. I fed real script shapes through the same wrapper in Node: `while (true) { if (window.__hapi_cancel[window.__hapi_self]) break; }` gives "Unexpected token 'while'", and `const a = 1; a + 1` gives "Unexpected token 'const'". That `while` loop is the cancel pattern the code's own comment documents (`:1269-1270`). Plain expressions and async IIFEs still work. | Detect the shape: if `new Function("return (" + s + ")")` parses, wrap it as now; otherwise run it unwrapped and inject the binding separately. Or document "expression or IIFE only" and reject statement scripts with a clear error. |
| MED | Reusing `--name` after a cancel lets the old eval release the new eval's hold, and un-cancels the old loop | `:1300` (only a *running* record blocks reuse), `:1315` (`window.__hapi_cancel[handle] = false`), `:1345` (old `.finally`: `holdDel(tabId, "ev_" + handle)`) | Sequence: netlog is armed (a netlog read arms it automatically), you run `eval --async --name loop`, then `eval-cancel`. The status becomes `cancelled` and the hold is released, but the `net` hold keeps the session, so the old `Runtime.evaluate` keeps running (`:1371`). A new `--name loop` passes the guard and gets the same handle and hold string. Line 1315 resets the shared cancel flag to `false`, so the old loop, if it hasn't polled yet, never stops. When the old eval later settles, its `.finally` deletes the **new** eval's hold. A later `netDisarm` or op release then sees the tab as idle and detaches under the live new eval. | Block reuse while an old record's CDP call is still pending (track a `settledCdp` flag set in `.finally`). Or put a unique per-run suffix into the hold reason only (for example `"ev_" + handle + "#" + seq`) so a stale `.finally` releases only its own hold. |
| MED | `skipped_retry` claims `verified:true` even though the user's own probe returned false | `:1936-1950` | The probe is the user's definition of success, and the CLI exits 1 on `!verified` (`hapi_cli.py:329-330`). The code copies in the earlier probe result (`value:false, value_type`) and then overrides only `verified`, so the output contradicts itself. **URL changed:** an expired session that bounces to /login, a router that rewrites the hash, or an error page all count as success. **Element gone:** a React re-render that remounts the node, or a validation error that replaces the form, also count as success. Any of these gives exit 0 when the action did not happen. | After the guard, re-run the probe once (the page has settled by then) and report its result. If it's still false, keep `skipped_retry` but set `verified:false` (or `null`) plus `inferred_success: "url_changed"`, so the CLI's exit code still follows the probe. |
| LOW | Redirect fix doesn't record a status for superseded hops (R9 not fixed) | `:1173` (comment: "status stays as the recorded response status"), `:1150` (comment: "keeps its own status") | CDP sends **no** `responseReceived` for a redirect hop. That hop's status only arrives in `params.redirectResponse` on the next `requestWillBeSent`, and neither path copies it. The hop keeps `status:null`, and `panel.js:744` still shows "…" for it. Both comments are wrong. | `prev.status = params.redirectResponse?.status` (same for `prevRow`). |
| LOW | Debug ring buffer mislabels chains with three or more hops | `:1151` `b.net.find(...)` finds the **first** row | With hops A→B→C: when C arrives, `find` returns A (already marked), so B is never marked redirected. `responseReceived` then matches B (`:1157`, the first row that isn't marked redirected) and C keeps `null`. The journal path (`:1171`, Map keyed by the latest hop) doesn't have this bug, and neither path grows past `MAX_NET`/`NET_CAP` (cap at `:1154`/`pushCap`). | Use `findLast` (or a reverse scan) at `:1151` and `:1157`. |
| LOW | Duplicate-name check races with an in-flight attach | `:1299-1312` | The check runs before `await cdpEnsure` and the record is only set after it. Two concurrent `eval --async --name x` calls on the same tab both pass, the two identical hold strings collapse into one Set entry, the second record overwrites the first, and the first eval's `.finally` releases the shared hold while the second is still running. You'd need two concurrent CLI calls with the same name, so this is rare. | Reserve the record (status `"starting"`) synchronously before the await. |
| LOW | Two detach paths skip the new detaching mark | `:474` (`swDetach`), `:1373-1374` (`cancelAsyncEval`) | If self-detach events really fire (R5's premise), these paths can still have a newer op's holds wiped. If they don't fire, nothing is lost. This depends on §5. | Route both through a helper that sets the mark. |
| LOW | Stale help text | `hapi_cli.py:199` "name the async handle (ev_<name>)" | The handle is now `ev_<tabId>_<name>` (`:1297`). A user who guesses the handle from the help gets "unknown handle". | Update the help string (`bridge/` is outside this batch's scope). |

**The HIGH finding:** before v0.9.64, `eval --async` accepted any script the console would accept. Now it accepts only expressions, and fails with an exception for anything containing `const`/`let`, `for`/`while`, `if`, or `;` between statements. The failure arrives asynchronously in `eval-status` as `error: eval exception: SyntaxError…`, not at submit time. Ironically, the cooperative-cancel loop the batch was trying to make reliable is a `while` statement. The HANDOFF live smoke (item 8) passed only because the script it used was an async IIFE. Nothing tests the wrapper with statement-form scripts, so the suite can't catch this.

## 4. Areas checked and found clean

- **Hold token lifecycle in `cdp()`:** no leak if `cdpEnsure` throws, `finally` never runs on a token that wasn't added, double release is safe, and `opSeq` resetting on restart doesn't matter (§2 R1).
- **`cdpAttachInFlight`:** a rejected promise is removed by `.finally` (`:1050`), so it can't block later attaches. Only one entry per tab can exist at a time, so `finally` can't delete a newer entry. Every caller takes a hold before `cdpEnsure`, so `cdpDrop` can't run while an attach is in flight.
- **`cdpDrop` when the detach call rejects:** `catch` swallows the error, and `finally` clears the mark either way (`:1085-1087`). There's no stale mark.
- **Masking a real external detach during the mark window:** `cdpDrop` marks only when the hold set is empty, and the window ends when the detach IPC resolves, before any queued re-attach completes. The only event it could hide is one for the session that is being detached anyway.
- **`asyncEvalPrune` vs the duplicate guard:** prune removes only settled records, so it can't remove a running record the guard depends on.
- **`asyncEvalSeq` seed:** `Date.now() % 1e9` wraps about every 11.6 days. A collision also needs the same tab and a settled record, which is harmless.
- **Probe settle:** the 75 ms delay applies only to `click`/`click_xy` with a probe (`:1860`, `:1881`). `click_and_verify` still uses only its own `wait_ms` (`:1911-1912`), so its semantics are unchanged.
- **The synthetic-retry `try/catch` (`:1953-1963`):** correct. It reports `synthetic_error` and keeps the earlier `verified:false`.
- **`cancelAsyncEval` ordering and the bounded flag write:** correct.
- **`popup.js` `gateTarget`:** never throws. It's just looking at the wrong field (R7).

## 5. Unverified / couldn't establish

- **Does `chrome.debugger.onDetach` fire for our own `chrome.debugger.detach()` call?** From my reading of Chromium's `debugger_api.cc`, the event is sent only when the host closes (tab closed, DevTools opened, Cancel clicked), not on extension-initiated detach. If that's right, the R5 guard is a harmless no-op and N6 doesn't apply. To settle it, live-check: attach, detach from the extension, and watch whether the `swLog("onDetach ignored …")` line ever appears.
- **R3 with DevTools actually open:** HANDOFF says Chrome 155 lets DevTools and the extension share a tab, so the refusal path couldn't be exercised live. The code path is correct as read.
- **R4 overlap between `onRemoved` and a concurrent popup detach:** not tested. That race existed before this batch.

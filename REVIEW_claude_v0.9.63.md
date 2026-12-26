# Review — Hapi Chrome Bridge v0.9.63 fix batch (`cb27a90..f3db738`)

Reviewer: Claude (read-only). Line numbers refer to the tree at `f3db738`. My earlier findings are in `REVIEW_claude_v0.9.62.md` and are called "R62-…" below.

**Hard constraints:**
- **(1) Preserved.** When no hold exists, `cdp()` runs `holdAdd("op")`, which returns true, and then `cdpEnsure`. In `finally`, `holdDel("op")` returns true and `cdpDrop` detaches immediately (`background.js:1202-1210`). If `cdpEnsure` throws, the `finally` is still safe.
- **(2) Intact.** The `chrome.tabs.get` prune in `boot()` (`:2224-2233`) is unchanged.
- `node tests_holds.js` was re-run: 10/10.

### Fix verification against R62

| R62 finding | Verdict | Notes |
|---|---|---|
| HIGH no `onDetach` | **Fixed** (`:1160-1186`) | One cross-tab lookup bug in the eval-settle loop, see Bugs #3. |
| HIGH `netDisarm` steals holds | **Fixed** (`:1083-1085`) | Per-reason `holdDel`; double disarm is now a no-op. |
| HIGH `wasArmed` = any hold | **Fixed** (`:2085`) | Uses `holdHas(tab,"net")`. |
| MED `netArm` leaks on attach failure | **Fixed** (`:1072-1078`) | Covers the boot path too, because boot calls `netArm`. |
| MED async-eval settle detaches mid-op | **Partially fixed** | Fixed for eval vs. op. **Not fixed for op vs. op**: `"op"` is a single shared reason, see Bugs #1. The comment at `:1198` claims more than the code does. |
| MED cooperative cancel unusable | **Partially fixed, and introduces new bugs** | `window.__hapi_self` is one global per page, so concurrent evals on a tab overwrite it (Bugs #2). Removing the random suffix makes handles collide (Bugs #3, #4). The suffix was never the problem; the script simply couldn't learn its handle. |
| MED selector quoting | **Fixed** | `notFound()` (`:1576`) is used at all six sites. |
| MED `click_and_verify` double-click | **Partially fixed** | Navigation and element-gone are guarded. The case I reported, a slow toggle where the element stays and the URL doesn't change, still fires a second click (Bugs #6). The synthetic call is not wrapped in try/catch (`:1861`). |
| MED boot re-arm before connect | **Fixed** (`:2254-2258`) | Introduces a new interleaving, see Edge cases #1. |
| MED `netArm` attaches to a tab just detached | **Not fixed, and now worse for ops** | See Bugs #5. |
| LOW double `eval-cancel` | **Hold theft fixed.** | New status-overwrite race, see Edge cases #3. |
| LOW CLI `probe_value` → `value` | **Fixed** (`hapi_cli.py:331`) | |
| LOW `hapi open` stdout not JSON | **Not fixed, and HANDOFF is wrong about it** | See Bugs #8. |
| LOW redirect orphans | Not addressed | Still open, see Improvements. |
| LOW synthetic `buttons`/`detail` | **Fixed** | `syntheticClickExpr` at `:1697-1720`; `makeCommand` at `:2745`. `makeCommand`'s `pt()` still has no `detail:1`; minor. |
| Edge: panel XHR feed filters too late | **Fixed** (`:515`) | |
| Edge: detach leaks `swNet`/pending/evals | **Mostly fixed** (`:466-470`) | `dbgEvents` is still not deleted. `tabId` is still not coerced in `swDetach` (only `holds.js` normalizes it). No live caller passes strings today (popup passes `tab.id`), so this is latent. |
| Edge: `click_xy --synthetic` ignores coordinates | **Fixed** (`:1785-1787`) | |
| Edge: `eval-cancel` false "killed" note | **Fixed** (`:1290-1292`) | |
| Edge: memory, incomplete requests, SW-restart evals, never-settling evals, probe hang, storage RMW races, `eval_status` isolation | Not addressed | Isolation is now more serious, see Bugs #4. |

## Bugs

1. **[HIGH] `extension/background.js:1203-1209` — the `"op"` hold is one shared reason per tab, so concurrent ops on a tab still detach each other.**
   `holdAdd(tab,"op")` is idempotent. The second concurrent op's add is a no-op, and the first op's `finally` then removes the hold that both ops rely on. If no net/eval hold exists, `holdDel` returns true and `cdpDrop` detaches while op 2 is still running ("Debugger is not attached").

   Concurrent ops on one tab are reachable:
   - the bridge lease is per *owner*, not per op (`server.py:369`), so the same agent can issue parallel CLI calls;
   - panel `exec` ops run alongside bridge ops;
   - boot re-arms now run alongside incoming ops.

   The same flaw causes a worse case after `onDetach`:
   - op A is in flight and the user clicks Cancel, so `holdClear` runs;
   - op B starts and adds a fresh `"op"`;
   - op A's `finally` deletes **B's** `"op"`, gets `true`, and detaches mid-B.

   The code comment ("concurrent ops on one tab can no longer detach each other") is false.

   **Fix:** give each call a unique reason, e.g. `const rsn = "op_" + (++opSeq); holdAdd(tabId, rsn); … holdDel(tabId, rsn)`. `holdAny` and all other callers keep working unchanged. Add a `tests_holds.js` case: two `"op_N"` reasons, releasing one returns false. Effort S.

2. **[MED] `extension/background.js:1248` + CLI help — `window.__hapi_self` is a page global, so a second async eval on the same tab steals the first eval's cancel key.**
   The documented idiom is `while(true){ if (window.__hapi_cancel[window.__hapi_self]) break; … }`, and it re-reads the global on every iteration.
   - Start eval A, then eval B on the same tab. `__hapi_self` is now B's handle.
   - `eval-cancel A` sets `__hapi_cancel[A]`, but A polls `__hapi_cancel[B]`, so A never stops.
   - `eval-cancel B` stops both A and B.

   **Fix:**
   - Document capture-at-start instead: `const me = window.__hapi_self;` as the first statement.
   - Better: bind the handle lexically so no global race exists. Run the set and the evaluate in the same `Runtime.evaluate`, for example `expression: "window.__hapi_self=" + JSON.stringify(handle) + ";\n" + js`. The completion value of the last statement is still the result. This also closes the small window between the separate set call (`:1248`) and the evaluate (`:1249`), where a concurrent `startAsyncEval` can interleave.

   Effort S.

3. **[MED] `extension/background.js:1240, 1244, 1173` — deterministic named handles collide, and `onDetach` settles evals on the wrong tab.**
   `--name poll` always produces `ev_poll`, on any tab and for any agent.
   - **Same tab, same name.** `swAsyncEvals.set` overwrites the first record, which is orphaned but keeps running and is no longer counted against the cap of 16. `holdAdd` is a no-op because the reason already exists. The *first* eval's `finally` then deletes the shared `ev_ev_poll` reason; with no other hold, it detaches and kills the second eval.
   - **Different tabs, same name.** `onDetach` on tab 5 maps reason `ev_ev_poll` to `swAsyncEvals.get("ev_poll")`, which is now tab 7's record. That record is marked `error: "detached: canceled_by_user"` while it is still running fine on tab 7. Only `swDetach` checks `rec.tabId` (`:469`); `onDetach` does not.

   **Fix:**
   - Reject a name whose record is still running (`throw "async eval handle ev_poll already running"`), or suffix it on collision.
   - In `onDetach`, require `rec.tabId === tabId`.
   - Since `__hapi_self` now tells the script its handle, a short boot-nonce suffix can come back safely (see #4).

   Effort S.

4. **[MED] `extension/background.js:1240` + `bridge/server.py:54` — sequential handles reset on every SW restart, and they make the `eval_status`/`eval_cancel` isolation bypass practical.**
   - **Reuse after restart.** `asyncEvalSeq` starts at 0 in each SW incarnation, so `ev_5_1` is reissued after a restart. An agent still polling the pre-restart `ev_5_1` silently receives the *new* eval's status and result instead of "unknown handle". Before this change, the random suffix made that impossible.
   - **Isolation.** I rated the `EXT_LEVEL_OPS` isolation bypass LOW in R62 because handles were hard to guess. They are now trivially guessable (`ev_<tabId>_<n>`, or common names like `ev_poll`). In isolated mode, agent B can `eval-cancel` agent A's eval, which force-detaches A's tab when no other hold exists.

   **Fix:**
   - Mint `ev_<name|tab_seq>_<bootNonce>`, where `bootNonce = Date.now().toString(36)` is taken once at SW start. The page still learns the handle from `__hapi_self`.
   - Stamp `owner` on the record and check it in `eval_status`/`eval_cancel`, for example by passing `msg.owner` in `args` as `open_tab` already does.

   Effort S.

5. **[MED] `extension/background.js:1208-1209, 1265-1268, 1085` + `swDetach :461` — a tab can be left debugger-attached forever with zero holds; the old per-op path healed this.**
   `cdp()`, the eval `finally`, and `netDisarm` now call `cdpDrop` only `if (last)`.
   - **Op path.** If `swDetach` (user detach, or auto-follow replacing the tab at `:2328`) runs while an op is inside `cdpEnsure`'s attach await (up to about 20s on a zombie), `holdClear` wipes `"op"`. `cdpAttached` is not yet set, so `swDetach` doesn't detach. The attach then completes and calls `cdpAttached.add`. The op's `holdDel` returns **false**, so `cdpDrop` is never called. The debugger stays on a revoked tab, the yellow bar stays up, and nothing ever retries. In v0.9.61 the unconditional `cdpDrop` in `finally` cleaned this up.
   - **`netArm`.** This is R62's unfixed race. `netArm` additionally persists `netArmed=true` for the revoked tab (`:1079`). The boot prune removes it later.

   **Fix:**
   - In all three sites, use `holdDel(...)` followed by `if (!holdAny(tabId)) await cdpDrop(tabId)`. `cdpDrop` already guards itself.
   - In `netArm` and `cdp()`, re-check `sw.attached[tabId]` after `cdpEnsure`. If the tab is gone, roll back and throw "tab detached during attach".

   Effort S.

6. **[MED] `extension/background.js:1843-1861` — the `click_and_verify` fallback still double-clicks toggles.**
   The guard only skips the retry on navigation or a vanished element. The scenario I reported, and that the code's own comment names ("checkbox flips back off, save double-submits"), keeps the element and the URL. The probe still sees a stale falsy value 250ms in, and the synthetic click fires a second time under one approval.

   **Fix:**
   - Poll the probe for about 1.5s, every 150ms, before deciding to fall back.
   - Or make the fallback opt-in (`--fallback`) and return `verified:false, via:"cdp"` by default.
   - Wrap the `:1861` synthetic call in try/catch and set `synthetic_error`, so a node that is removed between the guard and the retry doesn't discard `out`.

   Effort S.

7. **[MED] `extension/panel.js:768` — the `click_xy` approval card now renders, but with no coordinates.**
   The CLI sends `click_xy` as top-level `{x, y, synthetic?, probe?}` (`hapi_cli.py:288-294`, and `xy` is explicitly excluded at `:320`). `a.xy` is always `undefined`, so every branch misses and the function returns `JSON.stringify(undefined)`, which is `undefined`. The `aptarget` div is then omitted. The user is asked to approve "click_xy — awaiting approval" without being shown *where* the click lands. Before, the card crashed; now the approval is blind. The resolution map's premise that "the CLI sends xy as an object {x,y}" is wrong.

   **Fix:** handle `a.x != null && a.y != null` first, returning `` `(${a.x}, ${a.y})` `` and appending `" synthetic"` when `a.synthetic` is set. Keep the `xy` shapes as fallbacks, and always return a string. Effort S.

8. **[LOW] `bridge/hapi_cli.py:325-326` vs HANDOFF.md "Deliberately NOT changed" — the code and the doc disagree, and stdout is still not JSON.**
   HANDOFF says "the optional tab_id-inside-JSON compromise was NOT taken". The diff adds `payload["tab_id"] = payload["tabId"]`. `tab_id=N` is still printed on **stdout** before the JSON, so `hapi open | jq` and `json.loads(stdout)` still fail.

   **Fix:** move the `tab_id=` line to stderr; the JSON already carries `tab_id`. Then correct HANDOFF. Effort S.

## Edge cases

1. **[MED] `extension/background.js:2258` with `cdpEnsure :1036-1056` — un-awaited boot re-arms now race live ops on the same tab.**
   This is the new failure mode from moving the re-arms after connect.
   - `cdpEnsure` has no in-flight dedupe. A boot `netArm` and an incoming op both call `chrome.debugger.attach`.
   - Normally the loser gets "already attached" and the existing regex handles it.
   - But if the boot attach hits the 10s timeout (the zombie case this ordering was meant to keep off the connect path), its error isn't matched. It then calls `chrome.debugger.detach`, which kills the op's live session, and retries.

   **Fix:** memoize the in-flight attach per tab (`const attaching = new Map(); if (attaching.has(t)) return attaching.get(t);`). This also removes the duplicate `Runtime/Network/Log.enable`. Effort S.

2. **[MED] `extension/background.js:1241-1242` — `startAsyncEval` attaches before taking its hold.**
   During the `cdpEnsure` await, a concurrent op on the tab can finish. Its `holdDel` returns true and `cdpDrop` detaches the session the eval just attached. The `__hapi_self` set and the `Runtime.evaluate` then fail with "not attached"; the first is swallowed by its `catch`.

   **Fix:** use the `netArm` pattern: `holdAdd` first, then `cdpEnsure` in try/catch, and roll back with `holdDel` if it throws. Effort S.

3. **[LOW] `extension/background.js:1281-1286` — a cancel racing a settle can produce `status:"cancelled"` together with a `result`.**
   The settle guards changed from `rec.cancelled` to `rec.status !== "running"`, but `cancelAsyncEval` sets `status` only after `await cdpEvalRaw(...)`. If the eval resolves during that await, `.then` writes `done` and the result, and cancel then overwrites the status with `cancelled`. A second concurrent cancel also gets past the check and returns a misleading "session stays attached" note.

   **Fix:** at the top, `if (rec.status !== "running") return …; rec.status = "cancelled"; rec.cancelled = true;` synchronously, before any await. Effort S.

4. **[LOW] `extension/background.js:2085-2086` — a `netlog` read right after the user clicks Cancel re-arms immediately.**
   `onDetach` correctly clears `netArmed` on `canceled_by_user`. The next `netlog` read sees `holdHas("net") === false` and auto-arms, so the bar comes back on the agent's next read, overriding the user's explicit rejection in practice.

   **Fix:** record `userCancelled[tab]` in session storage and require an explicit `--arm` to arm again, reporting `armed:false, reason:"user_cancelled"`. Effort S.

5. **[LOW] `extension/background.js:1176-1181` — `onDetach` adds a fourth unserialized read-modify-write of the whole `hapi` object.**
   The writers are now `netArm`, `netDisarm`, `swDetach`, `onDetach`, and the boot prune. The boot prune at `:2245` also writes `cfg`, which was read at the start of `boot()` after several awaits, so it can clobber a concurrent attach or detach write from early in the SW's life. This is R62's storage race; its surface grew. Effort M; see Improvements #3.

6. **[LOW] `extension/background.js:2088` — `--type` strict filtering hides untyped entries.**
   CDP omits `type` on some requests (preflights, some service-worker fetches), so `--type xhr,fetch` now hides them with no indication. This was intended, but the hidden count should be surfaced: add `filtered_untyped: n`. Effort S.

## Improvements

1. **[HIGH] Unique per-call op reasons, plus `holdAny`-based detach in every release path — effort S.**
   This covers Bugs #1 and #5 and Edge case #2 together. Add four `tests_holds.js` cases:
   - two concurrent op reasons;
   - `holdClear` mid-op, followed by a late `holdDel`;
   - a duplicate `ev_` reason;
   - a second add while an attach is in flight.

   Also stub `chrome.debugger` to test `cdp()`/`netArm`/`startAsyncEval` end to end. R62 Improvements #9 is still open.
2. **[MED] Async-eval handle hygiene — effort S.**
   - Add a boot-nonce suffix.
   - Reject running-name collisions.
   - Check `rec.tabId` in `onDetach`.
   - Bind `__hapi_self` in the same evaluate.
   - Check the owner on `eval_status`/`eval_cancel`.

   This covers Bugs #2, #3 and #4.
3. **[MED] One serialized `hapiStoreUpdate(mutator)` for every `hapi` read-modify-write — effort M.**
   This now spans five writers.
4. **[MED] Dedupe in-flight attaches in `cdpEnsure` — effort S.**
   This is Edge case #1, and it makes the zombie-retry `detach` safe.
5. **[MED] Make the `click_and_verify` fallback toggle-safe — effort S.**
   Use a polling probe window, or an opt-in `--fallback`, and wrap the synthetic call in try/catch.
6. **[MED] Bound async evals and probes — effort S.**
   Add a default `max_ms` auto-cancel for async evals, and a 5s in-page race for probes. Both are still unbounded (R62 Edge cases).
7. **[MED] Arm TTL and a visible armed state with a Disarm button in the panel — effort M.**
   This is unchanged from R62. With `onDetach` in place, it is the remaining guard against the persistent bar.
8. **[LOW] Leftovers — effort S each.**
   - Bound session memory with `Network.enable({maxTotalBufferSize:0,maxResourceBufferSize:0})`.
   - Finalize redirect entries.
   - Mark pending entries `incomplete` on detach.
   - Delete `dbgEvents` in `swDetach`.
   - Use `Number(tabId)` in `swDetach`.
   - Persist eval handles in `storage.session`.
   - Fix the `click_xy` card (Bugs #7).
   - Fix `open` stdout and HANDOFF (Bugs #8).

## Summary

- **Make every `cdp()` call own a unique hold reason (`op_<seq>`), and detach on `!holdAny()` rather than on `holdDel()===true`.** The shared `"op"` reason still lets one op, or a stale op after an `onDetach`, detach another op mid-flight. The `if (last)` guard can strand a debugger session on a revoked tab, which the v0.9.61 path always cleaned up. This is the remaining threat to hard constraint (1).
- **Fix async-eval handle identity before advertising cooperative cancel.** `window.__hapi_self` is overwritten by concurrent evals. Same-name handles collide across tabs: `onDetach` errors the wrong tab's eval, and the earlier eval's `finally` frees the later one's hold. Sequential handles are reused after an SW restart and make cross-agent `eval-cancel` trivial. Add a boot nonce, reject collisions, check `rec.tabId`, and check the owner.
- **Close the two user-facing gaps the batch reported as fixed.** The `click_xy` approval card reads `a.xy`, which the CLI never sends, so it asks for approval without showing coordinates. `click_and_verify` still double-fires toggles that keep their element and URL. Fix both before more users rely on the approve/verify flow.

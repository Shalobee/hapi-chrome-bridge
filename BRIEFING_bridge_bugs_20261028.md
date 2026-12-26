# Hapi Chrome Bridge — Bug Report + Feature Requests (2026-10-28, Etsy takedown session)

**STATUS 2026-10-29: ALL ITEMS SHIPPED IN v0.9.62 AND LIVE-VERIFIED by the POD chat.**
Verified on a live Etsy Shop Manager tab: `netlog` captured XHR+Fetch with method/url/status/mime/dur_ms (auto-arm works); async eval handles launch→status(elapsed_ms)→cancel all correct; `focus` op reproduced the dead-input bug in one call (`activeElement=body`, actionable error message pointing at `click --synthetic`); `click --synthetic --probe` toggled a real checkbox both ways with `verified:true`; `open` prints `tab_id=<id>` on its own line. Gated ops (navigate/click/focus/open) confirmed correctly blocked under "Ask first" mode — gate behavior itself verified working.

**From:** POD hero-unification/takedown chat · **For:** extension-maintenance chat
**Extension version at repro:** v0.9.60 (SW-socket mode, Chrome <116 build on Windows)
**Context:** ~4-hour session driving Printify + Etsy Shop Manager across 5 tabs (dozens of `eval` calls, multi-tab). One tab (Etsy listings page) developed a dead-input state mid-session; everything else was healthy.

## Bug 1 — CDP input silently no-ops: `click --xy` reports success while the page ignores it (HIGH)

- Symptom: on Etsy Shop Manager `/your/shops/HapiForge/tools/listings`, after an earlier broken Deactivate modal ("Loading → There was a problem") on an individual listing page, **every CDP click via `hapi click --xy` landed on the correct element but did nothing** — checkboxes never toggled, links never navigated. Verified with `document.elementFromPoint(x,y)` returning exactly the target label at those coordinates.
- `.focus()` failed on ALL page-managed controls (`activeElement` stayed BODY) while working fine on a search input and on freshly-created DOM elements appended to `document.body`. No `inert` attributes, no pointer-events blockers, hard reload did not fix it. `click_and_verify --selector` (CDP-based) also failed on the same targets — Etsy's checkboxes are `opacity:0` inputs with visible label spans, so selector resolution was correct; only the input delivery died.
- **Decisive evidence:** JS-dispatched synthetic events worked perfectly throughout — `el.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true}))` toggled checkboxes (`.checked` flipped), raised the bulk-action bar ("12" badge appeared), opened and confirmed the Deactivate dialog, and actually deactivated 12 live listings. Read ops via CDP eval were unaffected the entire time — **only trusted input was dead**.
- Impact: ~45 min of diagnosis before finding the synthetic-event path. `click --xy` returned success on every attempt — zero signal that nothing happened; the agent had to manually probe state after each click to discover the failure class at all.
- Root cause hypothesis: page-level SPA corruption (stuck modal / focus trap from the broken dialog) swallowing trusted input events, or a wedged CDP input pipeline for that target. At protocol level `Input.dispatchMouseEvent` succeeds either way, so the bridge cannot distinguish "delivered" from "had effect".
- **Suggested fixes:**
  1. **Post-click state probe:** `click --xy X,Y --probe "<jsExpr>"` (or generic `--verify`) — after the click, evaluate the expression and include `{verified: true|false}` in the result; on false → nonzero exit or explicit warning field so agents fail fast instead of assuming success.
  2. **First-class synthetic click:** `click --selector <css> [--synthetic]` dispatching a JS MouseEvent (untrusted) instead of CDP input. This is exactly what saved today's task and should be a documented, tested path rather than raw `eval`.
  3. **Auto-fallback in `click_and_verify`:** CDP click → probe → if no change, retry with synthetic dispatch; report which path worked (`via: cdp|synthetic`) so the agent learns the page is input-wedged and can keep using the fallback for subsequent ops.
- **Workaround (current):** raw `eval` with `dispatchEvent`; manually verify state after every op.

## Bug 2 — `open --url` buries the new tabId in multi-line JSON (MED)

- Symptom: result is a pretty-printed JSON blob whose tail shows `"gid": …}`; the new tab's id requires parsing the whole payload or a second `status` call to retrieve. In automation loops every open costs two calls.
- **Suggested fix:** print `tab_id=<id>` on its own line (or as the first field) in `open`'s output; keep the full JSON for humans.

## Feature 1 — Persistent network journal + `netlog` command (HIGH value)

- Today's need: discover what XHR the Etsy UI sends when deactivating a listing. `logs --tab` held only one beacon entry (buffer cleared by navigation), no methods or bodies; in-page `performance.getEntriesByType('resource')` was unreliable too (Etsy appears to clear it — even my own fetches stopped appearing). Fallback was scanning 77 loaded JS chunks for endpoint strings, which worked but took ~10 min.
- **Proposal:** extension captures XHR/fetch (`method`, `url`, `status`, start/end) into the SW ring buffer (the v0.7.9 op-journal / `hapi_event` infrastructure already exists), persisting across page reloads; new CLI `netlog --tab <id> --limit N [--since <sec>]`. Would have surfaced `/api/v3/ajax/shop/68384832/listings/v3/search` + the shop id in seconds.
- Bonus: surface recent XHRs per tab in the side-panel op feed (read-only, same journal).

## Feature 2 — Async eval handles with status/cancel (MED)

- Today I launched a long-running async loop in page context and had to poll `window.__hapi_*` variables by hand; the only "kill switch" was reloading the page (losing all state). A misbehaving script cannot be stopped short of reload.
- **Proposal:** `eval --async <js>` → returns handle id; `eval-status <handle>` → running/done + result; `eval-cancel <handle>` → abort flag / AbortController signal passed into the script. Minimum viable: document a standard long-script pattern (the `window.__hapi_*` convention) so future sessions don't reinvent it.

## Feature 3 — `focus --selector` with success reporting (LOW)

- Diagnosing Bug 1 required testing focusability of page controls via raw eval. A first-class command that attempts `.focus()` and reports whether `activeElement` actually moved would diagnose this whole bug class in one call, and doubles as the probe primitive for Bug 1 fix #1.

## What worked this session (keep)
- SW-socket attach was rock-stable all day: zero reconnects across ~4 h of heavy use on 5 tabs; v0.9.60 held up with no registry staleness (contrast with the 2026-10-27 stale-attachment bug — that fix is holding).
- `eval` was fast and reliable throughout, including large async scripts and multi-MB JS chunk fetches from page context.
- Read ops via CDP were completely unaffected by Bug 1's dead input — confirms the failure is scoped to trusted input delivery, not the attach/CDP session itself.

# Hapi Chrome Bridge — Feature Spec: `drag` op (trusted mouse drag)
Written 2026-11-20 by the POD upload lane after a failed Etsy photo-reorder session. Source of truth for implementation notes: `extension/background.js` (v0.9.6x), ops `press`/`click`/`click_xy`, helpers `cdpKeySeq`/`cdpChord`/`cdpClickSeq`.

## 1. Why
Etsy's listing-editor photo grid is a dnd-kit "sortable". Making an uploaded photo the PRIMARY (slot 1) requires a drag. Every no-drag path available today fails:

- **Keyboard sensor (Space/arrows via `press`):** the Space lift registers (live region announces "moved over droppable area"), but subsequent `press ArrowLeft` calls move the item zero slots. Root cause: every `press` op does its own `cdp()` attach→dispatch→**detach**; the debugger infobar flash (attach churn) kills the in-progress dnd-kit drag between keypresses. Confirmed via window-level keydown capture: the ArrowLeft keydown DOES arrive on the focused item (target = the sortable item id) while the drag is supposedly live — dnd-kit just no longer treats the drag as active.
- **Synthetic `PointerEvent` dispatch via `eval`:** rejected. dnd-kit's PointerSensor ignores untrusted events (activation never starts; DOM index unchanged after full down/move×12/up sequence).
- **API replay:** the editor's save is `PATCH /api/v3/ajax/bespoke/shop/<id>/listing-editor-data/<listingId>` — GET on the same URL is 404, and the netlog journal records no request bodies, so there's nothing to replay blind.

Trusted CDP mouse events DO generate trusted PointerEvents in the renderer, which is why `click` works — a full drag gesture is the missing piece.

## 2. Required op
```
hapi drag --tab <id> \
  --from "<selector>" | --from-xy "x,y" \
  --to   "<selector>" | --to-xy "x,y" \
  [--steps 12] [--step-delay 60] [--hold-ms 300] [--probe "<truthy JS>"]
```
Semantics: pick up element A, move it to element B's slot, release; report the verified result.

## 3. Implementation (single attach for the whole gesture — THE critical rule)
Wrap everything in ONE `cdp(tabId, async () => {...})` block, exactly like `cdpChord` keeps modifiers held within one session. Do NOT let any other op (including `eval`) interleave between the press and the release, and do not detach mid-gesture.

1. **Resolve endpoints in-page** (`cdpEvalRaw` inside the same attach): scroll both into view, return `getBoundingClientRect()` centers for `--from`/`--to`. (Same pattern `click` already uses at lines ~2380.)
2. **Gesture via `Input.dispatchMouseEvent`:**
   - `mouseMoved` to source center (hover first — dnd-kit wants a real hover state), `buttons: 0`
   - `mousePressed` at source center: `button:"left", clickCount:1, buttons:1`
   - **`mouseMoved` × N to target, ~10–15 px per step, ~60 ms delay per step.** dnd-kit's default PointerSensor activation constraint is an 8 px movement — a single jump to the target will NOT activate the drag. Small steps also let sortable siblings shift realistically as the pointer crosses slots.
   - When over the target, `mouseMoved` 2–3 micro-jitters (±3 px) + `sleep(--hold-ms)` so dnd-kit's collision detection lands on the target droppable.
   - `mouseReleased` at final point: `button:"left", clickCount:1, buttons:0`
3. **Verify (same attach, after ~500 ms sleep):** read DOM index of the moved item before/after (e.g. `[...document.querySelectorAll('[aria-roledescription=sortable]')].indexOf(el)`), return `{from_idx, to_idx, verified, via:"cdp-drag"}`; exit non-zero unless `verified`.

## 4. Grid-target nuance
For sortable grids, moving from slot 14 to slot 1 is safest when the move path **hovers each intermediate slot** (or at least several) on the way — dnd-kit reorders siblings by pointer position, and a single long straight-line move across row boundaries can land in the wrong row. Recommend: if `--to` is a selector inside the same container, auto-route through the in-between item centers; plain `--to-xy` just moves straight.

## 5. Pitfalls to carry over (verified today)
- Interleaved `eval`/`netlog` reads between press and release kill the drag (debugger churn / focus steal). The whole gesture must be one session.
- `press --key Space` on a focused dnd-kit item also fires the button's default click in some builds — prefer mouse drag for these grids.
- Don't reuse the `click` op's press+release — activation needs movement BETWEEN down and up.
- The cookie/GDPR overlay ("Privacy Settings" → "Done") and the "Regions Etsy does business in" overlay ("Got it") pop up on etsy.com sessions and swallow clicks; dismiss both before any drag.
- Unfocused Chrome window breaks `type_in` (`focus_failed_unfocused_window`) but CDP mouse events still work — drag does NOT need window focus.

## 6. Acceptance test (exact, reproducible)
1. Tab on `https://www.etsy.com/your/shops/me/listing-editor/edit/4622205608`, dismiss overlays.
2. Photo grid: 18 `#field-listingImages [aria-roledescription=sortable]` items; hero item id `8946429171` currently at idx ~14.
3. `hapi drag --tab T --from "button[aria-label*='image 15']" --to "#field-listingImages [aria-roledescription=sortable]"` (or `--from "#8946429171 button"`).
4. PASS = first sortable item id is `8946429171`, its img alt reads "Primary listing image", then `#shop-manager--listing-publish-edit` click persists it (PATCH 200).

## 7. Nice-to-haves
- `--cursor` support (visual cursor path) like `click` has.
- Log the gesture as one journal row (start/end idx) in the side panel feed.
- Optional follow-up: record PATCH/POST **request bodies** in netlog (`Network.getRequestPostData(requestId)` on `Network.requestWillBeSent` for XHR/Fetch) — would have made today's API-replay fallback possible; body capture is currently absent from the journal.

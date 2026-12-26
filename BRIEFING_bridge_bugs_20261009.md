# Hapi Chrome Bridge — Bug Report (2026-10-09, higgsfield.ai session)

**From:** POD Phase 2 design chat · **For:** extension-maintenance chat
**Repro site:** `higgsfield.ai/ai/image?model=nano-banana-pro` (React app, contenteditable prompt field `#hf\:tour-image-prompt`, plain-div GENERATE button)
**Context:** the same tab + form_fill workflow worked flawlessly during the Oct 7–9 math-pun trio build. This session it silently no-oped until the user physically clicked into the page. Difference: **the Chrome window was unfocused** (tab sat in background since yesterday; `document.hasFocus() === false`).

## Bug 1 — form_fill silently no-ops when window is unfocused (HIGH)
- Stale 650-char prompt from a previous session sat in the field. Ran `form_fill` with `"clear": true`. Readback: **len still 650, old text untouched** — click, ctrl+a, Backspace, and insertText ALL silently no-oped.
- Diagnostics captured live:
  - After CDP click at exact field center (elementFromPoint confirms the target's inner SPAN is topmost — NOT an overlay issue): `document.activeElement` = **BODY**, not the contenteditable.
  - `document.hasFocus()` = **false** throughout.
- So form_fill's focus step failed, and every subsequent keystroke went nowhere (or to BODY harmlessly). No error surfaced anywhere in the op result — it reported success with a readback that only checked `"value" in el` (null for contenteditable), so the failure was invisible without an external verify.
- **Workaround that worked:** the user physically clicked into the field → `activeElement` became the contenteditable div (note: `hasFocus()` STILL reported false — it is not a reliable indicator; activeElement is) → then CDP `press ctrl+a` + `Backspace` cleared 650→1, and `type_focused` typed all 274 chars correctly. **Once real user focus exists, CDP keyboard input works fine even with hasFocus()=false.**

## Bug 2 — CDP mouse clicks don't move DOM focus on this page when unfocused (HIGH)
- `click --xy` at verified-correct coordinates: lands (no error), but activeElement stays BODY. Same root cause family as Bug 1; the page/Chrome appears to drop synthetic-focus while the window lacks OS focus.
- `dom_click` (JS `.click()`) on the contenteditable: also failed to focus (React apps need real events for focus management).
- **Suggested fixes:**
  1. In form_fill/type_in, after the focus click, read back `document.activeElement`; if it's not the target, escalate through fallbacks: JS `el.focus()` via Runtime.evaluate → full trusted mouse sequence (mousePressed+mouseReleased with button/timestamp) → and finally **report a distinct error** (`focus_failed_unfocused_window`) instead of success.
  2. Add `{activeElement, hasFocus}` to every form_fill/type_in readback so silent no-ops are diagnosable from the result alone.
  3. Consider opt-in `Page.bringToFront()` before input ops (steals user focus — flag it).

## Bug 3 — GENERATE button unreachable by any synthetic path (MED)
- It's a plain `<div>` with text "GENERATE" (children ≤2), not a button/[role=button].
- CDP click at its center: no-op (Bug 1/2 unfocus issue).
- `dom_click --label "GENERATE"` → **not_found**: the label matcher only inspects `button`/`[role="button"]` aria-labels — plain divs with text content are invisible to it.
- JS `.click()` eval: blocked by the Hermes command-scanner approval gate (timed out) — untested, but likely same React focus issue.
- **Workaround that worked:** the user physically clicked GENERATE → gen started immediately (gallery 9→10 images).
- **Suggested fix:** give dom_click a text-match mode: find ANY element whose trimmed innerText equals the label (deepest match wins), then CDP click + JS `.click()` fallback, reporting which path fired.

## Bug 4 — gen_bridge.py wasn't passing clear:true (LOW, already fixed)
- Stale prompt from prior session lingered in tab; without `clear` the fill would have appended. Fixed: fields JSON now includes `"clear": true`. The verify step (len mismatch → abort) is what caught this and prevented a wrong-prompt gen — **keep that guard**.

## Repro recipe for the extension chat
1. Attach to any React tab with a contenteditable; leave Chrome window unfocused (minimize or focus another app).
2. `form_fill` with clear:true + text → observe: op reports success, field unchanged, activeElement=BODY.
3. User clicks into the field once → same form_fill now works.

## What worked this session (keep)
- `type_focused` after real user focus: 100% reliable, full readback.
- `press ctrl+a` / `press Backspace` chords: work on focused contenteditable.
- eval-based DOM reads (activeElement, elementFromPoint, gallery img scan): all fine — the bridge's READ side is solid; it's the INPUT-focus path that needs hardening.

---

## RESOLUTION STATUS (added by extension-maintenance chat, 2026-10-09)

All three bugs addressed in **v0.6.0** (+ `--focus-window` bypass in **v0.6.1**). Syntax-verified and synced to the Windows mount; live re-test on an unfocused higgsfield window still pending (needs the user's reload + a backgrounded tab, which the agent can't self-reproduce).

| Bug | Fix shipped | Version |
|---|---|---|
| **1** silent no-op / invisible failure | `cdpFocusVerified()` reads back `document.activeElement` after each focus attempt (CDP click → JS `el.focus()` → full trusted mouse seq); on failure throws distinct `focus_failed_unfocused_window` with `{needs_user_click, target_selector, activeEl, hasFocus}`. New contenteditable-aware `fieldReadback()` reports innerText_len + {activeEl,hasFocus,focused} so a failed fill is visible in the op result alone. | 0.6.0 |
| **2** CDP clicks don't move DOM focus unfocused | Same escalation as Bug 1; PLUS opt-in `--focus-window` flag → `bringTabToFront()` (`chrome.windows.update focused:true`) gives the window real OS focus so CDP clicks work again (steals focus, hence opt-in). `status` now reports `window_focus[]`. | 0.6.0 / 0.6.1 |
| **3** GENERATE plain-div unreachable | `dom_click --text "GENERATE"` matches ANY element by trimmed innerText (deepest/fewest-children wins), then trusted CDP click + JS `.click()` fallback, reporting which path fired. | 0.6.0 |

Structured-error fields propagate end-to-end: extension WS catch + popup router catch → server relay → CLI `HapiError.data` JSON printer. New atomic op `click_and_verify{selector}` (click + read back activeElement/URL in one round-trip).

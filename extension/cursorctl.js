// cursorctl.js — v0.9.111 (VISUAL_PLAN R1): the ONE decision point for the visual-cursor
// default. Doctrine (visual-cursor lore): show_cursor MISSING = ANIMATE; only an explicit
// false disables. Click/click_xy/click_and_verify/dom_click used a truthy test (missing =
// OFF) while drag used !== false — and the MCP door never sends the flag, so every MCP-driven
// agent silently lost the cursor (field report 2026-12-27). Pure; node-testable (tests_cursorctl.js).
function cursorEnabled(args) { return !args || args.show_cursor !== false; }
try { module.exports = { cursorEnabled }; } catch (e) { /* SW: global */ }

// tests_cursorctl.js — v0.9.111 VISUAL_PLAN R1: ONE decision point for the visual-cursor
// default. Doctrine: show_cursor MISSING = animate; only explicit false disables.
// The click/click_xy/click_and_verify/dom_click sites used a truthy test (missing = OFF)
// while drag used !== false — and the MCP door never sends the flag, so MCP-driven
// agents (panel chat) lost the cursor entirely (field report 2026-12-27).
// Red-at-base: extension/cursorctl.js does not exist pre-fix -> require throws.
const { cursorEnabled } = require("../extension/cursorctl.js");
let fails = 0;
function check(name, cond) {
  if (!cond) { fails++; console.log("FAIL " + name); } else { console.log("ok   " + name); }
}
check("missing show_cursor => animate (the MCP-door case)", cursorEnabled({}) === true);
check("no args object at all => animate", cursorEnabled(undefined) === true);
check("null args => animate", cursorEnabled(null) === true);
check("explicit false => OFF (the only off switch)", cursorEnabled({ show_cursor: false }) === false);
check("explicit true => on", cursorEnabled({ show_cursor: true }) === true);
check("truthy junk stays on (never silently off)", cursorEnabled({ show_cursor: 1 }) === true);
console.log(fails ? `FAILS: ${fails}` : "all pass");
process.exit(fails ? 1 : 0);

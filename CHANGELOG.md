# Hapi Chrome Bridge — Changelog

Newest at top. This file also lives next to the release tarballs in the shared
Drive folder. Each tarball is a complete standalone package — just install the
highest version you see (see `INSTALL.md` inside).

Versions marked with 📦 have a tarball in the releases folder.

## v0.9.117 📦 — panel life-support: every browser sees its sessions, every panel owns its own
The side panel's three systemic defects, root-caused and closed (plus the fleet-update gap they exposed):
**(1) fan-out:** every display frame (thinking animation, kaomoji, tool rows, deltas, done) used to reach only the PRIMARY browser's extension — a panel in any other browser was completely blind. Chat-domain frames now fan out to every connected browser; each extension relays to its own panels. **(2) coexistence:** there was ONE global panel slot, and the panel reconnects every second — two open panels evicted each other in an endless 4000-close war. All panel sockets are now kept (latest still owns the legacy slot; survivor promotion on disconnect; revoke closes all owned panels). **(3) session model:** a fresh panel now starts its OWN session (draft) instead of silently adopting the last task, and every panel renders only frames for ITS current session — draft state accepts a new task's frames so it names itself into the panel that started it. **(4) fleet updates finish:** an attached-but-idle browser used to defer self-update forever (the fleet only updated when tabs were manually detached); attached tabs now block a reload only while they show activity in the last 5 minutes — live sessions are still never yanked, but idle machines self-update on schedule. New suites: tests_panel_fanout.py (8), tests_panel_sessions.js (8); all red at base first.

## v0.9.116 📦 — review-hardened: nothing an agent clicks can hide or double-fire the work
Two external reviewers (different models) audited everything since v0.9.110 with regression awareness; this release closes everything actionable they found that isn't side-panel work (that's next, v0.9.117). Five fixes: **(1) self-reload trust:** the keepalive alarm that drives zero-click updates was only registered on non-offscreen Chrome builds — it's now unconditional, so every install truly self-updates; and the self-check now waits for the SW's boot hydration and also defers while an agent chat turn or a gate approval is pending (it can never yank a session that's mid-thought or mid-approval). **(2) double-submit class closed:** the cursor "pulse" after a click could throw if the page detached between click and pulse — and that exception retried the WHOLE click, i.e. a real double-submit on shopping/checkout pages; the pulse is now decorative and failure-proof, same doctrine as v0.9.114. **(3) cursor policy enforced everywhere:** MCP `click`/`drag`/`dom_click` (and batch steps) used to pass `show_cursor:false` through raw, letting an agent hide the animated cursor despite the v0.9.112 rule — the policy filter is now applied in all paths; the operator escape hatch `HAPI_ALLOW_NO_CURSOR=1` still works. **(4) Mac updater hardened:** picks the tarball by name (not asset order), writes `manifest.json` LAST so a self-reload can never land on a half-synced extension, and the updater now atomically replaces ITSELF from each release (`mv`) so future script fixes ship over the air too. **(5) honest test:** the S14 e2e "reload tore the extension down" check was vacuous (true before polling even); it now requires the bridge to actually see the socket close. Battery: 43 unit suites + 181 e2e checks, 0 fail 0 xfail — and during the battery the extension self-updated underneath its OWN test run (a browser reloaded itself mid-suite exactly as designed). **Zero manual steps: your browsers pick this up by themselves once idle** (Windows load paths synced, Mac pulls within 30 min).

## v0.9.115 📦 — synced updates now APPLY THEMSELVES (self-reload) — plus Mac fleet joins
With six browsers across three machines, "↻ click Update in every Chrome after every release" was the last manual step of shipping. Now the SW fetches **its own `manifest.json` from disk** (cache-busted, served live from the unpacked dir) on each keepalive tick and compares against the running version; on drift it **reloads itself — but only when fully idle**: zero attached tabs AND zero debugger sessions (`chrome.debugger.getEntries()` covers transient in-flight op attaches), so a live agent session is never yanked mid-op; the reload defers to a later tick otherwise. Any file sync (the 5090 mount push, the 5080 ssh push, or the NEW `scripts/mac_autoupdate.sh` which pulls the latest GitHub release into the Mac's load path via a LaunchAgent every 30 min) now lands with **zero clicks**. Pinned by `tests/tests_selfreload.js` (runs the REAL function text against mocks: drift+idle→reload, attached→defer, debugger→defer, fetch-fail→never reload, throttle; fails at base — function absent) and e2e **S14** (real Chromium: disk manifest bumped to 9999.0.0 while a tab is ATTACHED → must NOT reload and must log the defer; detach → must self-reload within two keepalive ticks and reconnect reporting the new version; restores the manifest after). Browser labels now follow the fleet convention: 5090-hapi/5090-brad, 5080-hapi/5080-brad, mac-hapi/mac-brad (HAPI_MAX_BROWSERS=6).

## v0.9.114 📦 — presence survives Trusted Types pages (and can never break an op)
the user 2026-12-30: "using the bridge and it's still not showing any of the work — the blue border shows but the pill never showed nor the cursor." On YouTube Creator Studio (CSP `require-trusted-types-for 'script'`) the pill spinner and cursor arrow were injected with **`innerHTML`, which Trusted Types rejects** — the pill silently vanished, the cursor never appeared, and worst of all the throw escaped `visualCursorMove` and **failed `click`/`click_and_verify` ops outright** (op log: `ok:false … requires 'TrustedHTML'`). Fix: both SVGs are now built with `createElementNS` (DOM construction is never filtered by Trusted Types); `visualCursorMove` is wrapped so a presence failure degrades to an invisible cursor + a journal log and **can never fail the op it decorates**; and per the "pill shows no matter what" doctrine, **`eval` / `eval_status` / `capture` now arm the pill** — an eval-heavy agent (exactly what was driving the YouTube upload) no longer works invisibly. The blue border was always fine because it's chrome-level, not page injection. Pinned by `tests/tests_tt_presence.py` (runs the REAL page-side injections against a fake DOM whose innerHTML setter throws like Trusted Types — 5 of 6 checks fail pre-fix) and e2e **S13** (a page served with the same CSP header YouTube uses: click must exit 0, cursor SVG + pill must appear, idle-hide then eval must re-arm the pill). **Needs the ↻ reload** — when it's convenient (not mid-agent-run).

## v0.9.113 📦 — turbo: batch mode that's fast but FULLY visible
The old `--no-cursor` / `--no-banner` flags conflated *fast* with *invisible* — which is how you lost sight of a working agent (fixed in v0.9.112). This release gives you the speed honestly: **`--turbo`** (and the `batch` command by default) keeps EVERY presence signal on — pill, blue frame, animated cursor, log booleans — and just does them fast: the cursor does a quick flick you can still follow (0.25× animation, 65–162 ms glide) and typing becomes **real keystrokes with zero inter-key pauses** (measured on a live browser: 40 chars 4.1 s → 0.4 s — same as the old `--fast` insertText trick but keeping keydown-driven UI like search suggestions alive). A full field+click cycle drops from ~4.7 s to ~0.6 s — **~7× — with nothing hidden.** Because turbo suppresses nothing, agents may use it freely: `hapi batch` steps are turbo by default (opt a step back to human pacing with `"turbo": false`), single ops take `--turbo` / `--no-turbo`, and the MCP doors take a `turbo` param. Operator-wide default: set `HAPI_TURBO=1` in the bridge's environment (e.g. a POD lane) and every call is fast-but-visible. Pinned by e2e S12 (self-calibrating wall-time ratios + the log still saying `cursor=true, typed_via=real-keys`) and 6 new unit pins. **Extension unchanged** — this is CLI/MCP only, so no ↻ reload needed; the doors apply it per call.

## v0.9.112 📦 — the pill and cursor can no longer be hidden by agents (presence enforcement)
Field report: a POD-work chat on 0.9.111 showed **no cursor and no work pill** while driving its browser. Diagnosis: not a version skew (that extension hello'd 0.9.111) — the agent passed the old opt-out flags (`--no-cursor` / `--no-banner`), which its skill doctrine explicitly permitted for volume batches. the user's rule is now law in code: **the pill shows no matter what, just like the blue group border**. `banner:false` on a run frame is a NO-OP at every extension decision point — only YOUR options-page toggle (Connection settings) can hide the pill. The agent doors (`hapi_cli` + MCP) ignore `--no-cursor` / `show_cursor:false` unless the machine's operator sets `HAPI_ALLOW_NO_CURSOR=1` in the environment (your own headless runs + the test suite). Hand-rolled raw websocket frames stay byte-honest; the flags still parse everywhere so old scripts don't break. Also fixed: the op-log booleans from v0.9.111 (`cursor=1/0`, `fast=`, `typed_via=`) now ride the **direct (gate-off) dispatch path** too — 111 only wired them into the gated-queue journal, so the common gate-off traffic still logged nothing. Pinned by e2e S11 (six checks, all red before the fix): the pill appears live against a `banner:false` frame, a `--no-cursor` CLI click still glides the cursor, the env escape hatch still works, and the log grep answers "why no cursor?" on every path. **Reload the extension (↻) on every profile** — no bridge restart required for the extension changes, but 0.9.112's CLI/MCP doors apply per call from the update on.

## v0.9.111 📦 — the visual cursor is ON by default for every agent door (field report fix)
Driving from the panel chat and seeing **no animated cursor at all**: the trusted click ops (`click`, `click_xy`, `click_and_verify`) gated the cursor on a truthy test of the `show_cursor` flag, while the documented doctrine has always been *missing = animate* (only an explicit `false` disables). The bridge CLI always fills the flag `true` — so terminal-tool-driven agents kept showing the cursor — but the **MCP door never sends it**, so every MCP-driven agent silently lost the cursor. One decision point now (`cursorctl.js`): `show_cursor !== false` at all twelve sites. A click frame with NO flag at all is pinned live (e2e S10: op succeeds AND the `__hapi_cursor` overlay appears).
Also: the op-completion lines in bridge-events.log now carry the decided booleans (`cursor=1/0`, `fast=0/1`, `typed_via=real-keys|fast`) — so "why was there no cursor?" is one grep instead of a forensic session. (`dom_click`'s MCP description also said "no cursor" — it has always animated one; docs corrected.) Note: `eval`-driven page changes stay visually silent by nature — that part of a "nothing shows" report is inherent to JS-driven work, not a regression.

## v0.9.110 📦 — your model pick is now provably applied (or the panel says so)
The panel picker showed one model, the turn header stamped it — but the gateway session kept answering on whatever model it was CREATED with (in one case a model no longer loaded on the box). Two silent causes, both proven with red-at-base tests:
- **Dead-session hijack:** deleting a task renames its row to "<name> (deleted)" but the row stays in the store — the bridge's task→session map kept steering EVERY turn (and every model lock) to that dead session while the panel showed a fresh same-name one. Now an archived session can never keep a task: the map self-heals to the live session. Title collisions prefer the live row (non-ended first, then most recently active).
- **Invisible lock failures:** the model lock is still best-effort (a reply must never be blocked by it), but a failure now retries once without the provider hint, and if it still fails the worklog paints **"⚠ model pick NOT applied — running the session's default model"**. And when the lock lands but the session reports a DIFFERENT model than you picked, you see "→ session model: …". Both outcomes are logged (`chat_model_lock_failed` / `chat_model_applied`) so the model a turn ran on is provable in bridge-events.log, not vibes.
- Tests: T54–T57 in `tests_chat_relay.py` (fake hermes-gateway records the lock POST and the messages POST so sid agreement is provable end-to-end); relay 57/57, m0 14/14, m1 28/28, full e2e green.
- **Deploy: bridge service restart + ONE ↻** (panel.js/background.js changed).

## v0.9.109 📦 — the panel can never lie about "processing" again
If you reloaded the extension while the side panel was open, the panel could spin "processing" forever: your message ran, the reply landed in history, but the display path (bridge→service worker→panel) had been silently severed by the reload while the panel's control socket kept working — the bridge believed it delivered, so no replay ever fired, and the 120s watchdog (freezeable by Chrome, and suppressed by approval cards) was the only fallback — and it showed an error, never your reply. Now:
- **Bridge-truth `turn_state`:** the panel asks the BRIDGE directly (its own control socket) "is this turn actually running?" — on reconnect, whenever the display goes silent mid-turn, and on watchdog fire. Dead display → the panel settles itself and paints the real reply from history.
- **Stop semantics:** stop-clicks while nothing is running no longer mark the session "stopped" (they used to poison your NEXT reply with "⏹ stopped by user" and swallow queued messages), and every stop now gets a `chat_stop_ack` the panel acts on.
- **Watchdog honesty:** when the watchdog finally fires, it pulls history too — you get the actual reply, not just an error line.
- **Log honesty:** `frame_lag` now separates network/path lag from constant host clock skew (that ~700ms figure that looked like a stall is just your Windows box and the Pi disagreeing about time).
- Tests: T50–T53 red-at-base pins in `tests_chat_relay.py` (53 checks); siblings green; full e2e green.
- **Deploy: bridge service restart + ONE ↻** (panel.js changed).

## v0.9.108 📦 — the 'Detached' pill is gone
Three versions of group folklore were built on a phantom: the code called `chrome.tabs.ungroupTab()` — an API that has **never existed in any Chrome** — and when it failed (always), fell back to parking detached tabs in a 'Detached' group pill. The real API, `chrome.tabs.ungroup(tabIds)`, has existed since Chrome 88 (this manifest already requires 110). Now:
- **Detach properly ungroups**: the tab leaves the Hermes group cleanly and ends group-less (gid −1). No 'Detached' pill is ever created on supported Chrome builds. Old/stripped builds still take the untouched fallback chain.
- Reconcile's stray-tab cleanup likewise ungroups instead of pill-shuffling.
- New e2e pin S9.d: after detach the live group is −1, proven against real headless Chromium. `ext_diag` now logs the `ungroup` field — the bridge log line `ungroup=function` is the ship-proof.
- Legacy leftovers: any old 'Detached' group is provably inert (all seven guards verified) — if you have tabs sitting in one from before, just close the pill once.
- Stale comments corrected (the "update.tabIds works on standard Chrome" claim was false; Chrome correctly rejected a never-valid property). Tests: R13/R15 red-at-base both modes, R14 fallback pin, churn 42/42; full e2e green. Process note: plan + adversarial verifier caught 3 plan defects pre-build (S9.d mandatory, ext_diag whitelist scope fix, telemetry preservation).
- **Deploy: ONE ↻** (extension) + bridge service restart (one logging line).

## v0.9.107 📦 — D3 closed: rapid detach→re-attach no longer un-attaches your tab

The last documented open defect from the review rounds (D3, group-churn race) is fixed.
Symptom it killed: quickly detaching and re-attaching a tab from the popup could leave the tab
silently un-attached seconds later — a late Chrome group event misread your re-attach as a
drag-out. Worse variants found while fixing it (same race, other directions): a late event could
re-ATTACH a tab you had just detached (consent bug), and the title-refresh mirror could
resurrect detached tabs on pages that change their title constantly (Slack/Gmail). Now: every
attach/detach and its group move is ONE transaction per tab, group events wait their turn and
re-read where the tab ACTUALLY is instead of trusting the event's snapshot, and events that echo
our own move are ignored — with no timers or grace windows, so a real drag-out still revokes
access instantly, even milliseconds after an attach. 'Detached' can never be adopted as ours;
reconcile/boot-heals can't yank a fresh attach. New behavioral suite `tests_group_churn.js`
(36 cases incl. 24 red-proven-at-base, run in BOTH sw-socket and offscreen modes); e2e gains S9
(3× rapid churn with zero recovery retries + real drag in/out consent controls) and the two
suite workarounds that used to mask D3 are DELETED so it can never hide again. Fix designed by
two independent model plans (Claude + Antigravity), cross-verified against code, merged.
Extension-only — one ↻ reload; no bridge restart.

## v0.9.106 📦 — dual-model review batch: cancel correctness, offscreen integrity, bridge hardening

Second adversarial review round (Claude + Antigravity, scoped to the 104/105 delta) → 14 unique
defects, all code-verified before fixing, all closed with **behavioral pins proven red on pre-fix
source** (kanban cards `t_5126df41`/`t_f52da2a0`/`t_b1677ac2`, 21 commits).
**Extension (needs ↻):** approved (ask-mode replay) ops are now cancellable and queued cards die
with their client; cancellation is rid-exact (a concurrent `get_text` can no longer blind a long
type's cancel, and a cancel can't cut an unrelated op short); the Take-over pill now STAYS live
for the whole long op — and re-arms showing "Resume" if you had paused (a re-arm regression found
by the live e2e mid-batch and fixed the same day); `form_fill` reports honest partials (`chars`
= what actually landed, `cancelled`/`paused_midway` always correct, full `remaining`, CLI
`typed_so_far` works); heal no longer replays typing loops after a debugger-bar Cancel;
offscreen-mode installs: UI-command hijack fixed (Attach/Pair/gate were dying there), `op_cancel`
reaches them, `navigate` now gated on destination origin + http(s)-only like sw mode, cold-wake
boot race closed, detach/setConfig/storage-sync lifecycle trio closed.
**Bridge (restart applied at ship):** socket blip now CANCELS the in-flight typing browser-side
before failing the CLI and `hapi_retry` refuses to re-fire typing verbs (kills the zombie typist +
double-typing class for good); `rid_op` leak closed; one browser's reconnect no longer disables
cancel-on-disconnect for another's ops; **async-eval status/cancel work at N≥2 browsers (bare and
prefixed handles — the `NoneType.last_seen` route-crash that was failing live smoke)**; `hapi_retry`
subprocess budget scales with the CLI deadline instead of a hard 150s kill; deadline math now
accounts for sentence-pause surcharge and per-key floor; pairing: rename syncs the pairing store,
`pair_result` returns the stored label exactly, revoke matches client_id too and REFUSES ambiguous
multi-client labels instead of revoking all; MCP stdio stays responsive during long ops
(`notifications/cancelled` routed to `op_cancel`). D3 (group-churn race) remains the documented
open follow-up.

## v0.9.105 📦 — banner shows WHO is driving (hotfix)

- The in-page banner no longer says "an agent is working here" when the driver frame
  carries no owner label (bare CLI without `HAPI_TASK`, unlabeled MCP client): it falls
  back to the agent that **actually owns the tab** in the extension — the same name your
  popup rows and tab-group labels show (`hermes`, `gemini`, …). Explicit owners (a named
  CLI task, a panel session) still win. Resume re-render uses the same fallback.
  Pure `bannerWhoLabel()` + `swTabAgent()`, pinned by tests_banner T34 (8 checks).
  **Extension-only — no bridge restart needed; one ↻.**

## v0.9.104 📦 — offscreen parity, long-typing fix, live-e2e regressions closed

Third release in a row hardened by review — this one by a NEW **live end-to-end suite**
(`tests_release_e2e.py`, 138 checks on real headless Chromium + real bridge + CLI). It
closed the v0.9.71→103 blind spot (node suites never touch CDP) and immediately caught
five production defects, four of which ship fixed in this version. Reload once — 103 and
104 land together.

Fixed (found by the live suite):
- **D1 (P0):** named keys (`Backspace`, `Enter`, `Delete`, `ArrowLeft`…) were sent as
  "printable" with multi-char `text` → Chromium rejected them. Since v0.9.103 that broke
  the DEFAULT path of every `type_in`/`form_fill` (field clear), every named-key `press`,
  and newline entry in real-keys mode. Now `text` is sent only for single-code-point keys
  (Playwright's contract); `Enter` carries `'\r'`.
- **D2 (P0):** re-arming the paused pill after a takeover passed the tabId as a STRING →
  hold-map split, debugger attach type-error, and a rotated nonce the page never received
  — a human's Resume click was refused forever ("I took over, now I can't give the tab
  back"). Coerced at the call site AND inside `bannerArm`/`holdAdd`.
- **D4 (P1):** the v0.9.103 approval-replay guard compared a navigate card's DESTINATION
  origin against the tab's CURRENT origin — never equal at approval time, so approving a
  gated navigation could never execute. Guard now compares the origin at CARD TIME.
- **D5 (P2):** `hapi revoke` by the label shown in `hapi browsers` was a silent no-op
  (store label vs hello label). The pairing label now persists as the extension's
  clientLabel.

New:
- **Offscreen-mode parity** (third-party Chrome installs): setConfig read-modify-write,
  client_id hello, attach args-unwrap + agent stamp, SW↔offscreen registry mirror, boot
  identity/hydration/pause restore, bridgeSend relay, exec who/banner parity.
- **Long-typing no longer dies:** `type`/`type_in`/`type_focused` timeouts now scale with
  payload (~110 ms/char human cadence); a client timeout CANCELS the op extension-side
  (no more zombie typist finishing after you gave up) and returns a structured
  `op_timeout` with typed-so-far + a no-auto-retry contract; `hapi_retry` refuses to
  re-run timed-out ops. 1000-char `type_in` verified live: pre-fix died at 46 s, post-fix
  succeeds in 124 s. MCP `type_focused` now passes fast/speed/cadence through.
- New suites: `tests_release_e2e.py` (138 live checks), `tests_offscreen.js`,
  `tests_offparity_bg.js`, `tests_typecap.py`, `tests_typecancel.js`;
  dist now ships all of them.

Known: D3 (P3, rapid detach→re-attach group-churn race) stays open — documented,
self-healed by the suite, next lane. Extension-side cancel is active after this reload.

## v0.9.103 🛡 — dual-model security review fixes (Claude + Antigravity, 18 defects)

First adversarial review pass by TWO independent models against the publish candidate;
every finding was code-verified before fixing. Bridge restart + extension reload.

Security (both models flagged, CRITICAL):
- Take-over binding is now NONCE-AUTHENTICATED: every banner render mints a per-render
  secret; the Resume/Take over button sends it, and the SW rejects payloads without the
  CURRENT one. Plus an isTrusted guard on the button. Page JS (hostile site, or an eval
  an agent planted before a Take over) can no longer release a human pause. The
  "only a human can resume" promise is now actually enforced.
- Pause survives navigation and external debugger detach (DevTools/Cancel used to
  silently hand the tab back); the paused pill RE-ARMS on every re-attach, so Resume is
  never stranded. Same-origin auto-follow never detaches a paused tab — `hapi open`
  on the same site was a pause escape hatch.
- Panel sockets carry their owning credential; revoke now closes a revoked browser's
  panel too (it kept a live `chat` path into a host agent after revoke).
- Ask-mode gate decides `navigate` on the DESTINATION origin (allowlisted site A could
  jump anywhere ungated), refuses non-http(s) schemes, and approval replay re-checks the
  origin the card quoted (60s-stale cards can't execute on a different site).
- Pause map moved to its own storage key (whole-`hapi`-blob write races could drop a
  human's pause at the next SW wake).
- Chat prompt marks page title/URL as UNTRUSTED metadata (sanitized, capped) — page
  authors no longer inject apparent user text into a shell-capable agent's prompt.
- Pairing rate limit keys on the IP, not ip:port ("8 attempts/2min per source" was
  fictional; 3 junk frames could globally lock pairing).
- Event log: attach URLs logged WITHOUT query/fragment (OAuth codes were landing in
  bridge-events.log); revoke refs masked.

Bugs:
- `Page.enable` was never sent — the whole navigation-cleanup path was dead code (banner
  hold leaked after navigate, `hapi logs` nav always empty).
- Take over stops IN-FLIGHT typing/fill: the key loop and form_fill check the pause
  between keys/fields and report `paused_midway` + exactly what landed.
- `hapi type` no longer wipes existing field text (its documented no-clear default;
  `type_in` still replaces; `type --clear` opts in).
- Real-key typing keeps emoji (code-point printable) and turns newlines into real Enter.
- One browser reconnecting no longer orphans ANOTHER browser's in-flight ops
  (rid_client ownership filter — three sites).
- `--speed` is a SPEED factor: 2 = twice as fast (it was 2× slower — docs inverted).
- `status` paused_tabs: detach drops it; extension re-announces pauses after every
  connect/announce burst (bridge restart used to show nothing paused while ops were refused).
- form_fill `fast` metadata honest for op-level --fast; a click landing on our own
  Take over pill self-reports (`covered_by.hapi_own_ui`) instead of reporting success
  while the page never got the click.

Tests: tests_banner 27→33 (T28-T33 = v0.9.103 contracts, all fail pre-fix),
tests_inputvis T9 re-anchored to corrected speed, T11 flipped to self-report contract.
Known deferred (kanban): offscreen-mode parity for third-party Chrome installs,
live e2e regression suite rebuild, long-typing timeout handling.

## v0.9.102 🎨 — exact-Claude shape: whole-WINDOW frame + pill flush to the top (extension reload)

the user's correction of v0.9.100: Claude borders the WHOLE WINDOW while it works — not the
exact element. So: a blue FRAME at the viewport edge (3px, slight inner glow) shows for the
whole time the agent is active, and the pill sits FLUSH against the top of the page
(open top border, bottom-rounded, centered). The per-element ring and the follow-the-action
pill movement are REMOVED. Pause = frame disappears, pill says "You have control" (the
agent stopped working — the human is). tests_banner re-anchored 28→27 (T25 frame contract,
T26 flush-top + retirement of ring/follow, T27 pause removes frame / hide fades both).

## v0.9.101 🩹 — pill no longer dodges an agent's "Take over" click (extension reload)

Live demo found it: when an AGENT clicks the pill's Take over button, the follow-me
re-anchor fired first and moved the pill out from under the click. Now the ring pass runs
FIRST and classifies the click point — if it's our own pill, the pill stays put (pinned by
tests_banner T28). Human clicks were never affected. Demo also confirmed end-to-end:
Take over → tab_paused refusals → human Resume click, all in the audit log.

## v0.9.100 🎨 — Claude-style presence: floating pill + blue target ring (extension reload)

the user saw Claude's indicator and asked for that shape, keeping OUR blue:
- The work indicator is now a small rounded PILL ("«agent name» is working here" + a subtle
  Take over link) that FLOATS NEAR THE ACTION — it re-anchors above whatever element the
  agent is touching (falls back to top-center for coordinate-less ops). No more full-width
  strip over the page.
- New: a blue RING highlights the exact element being controlled (sized from its rect at
  the cursor point, fades ~1.8s, never rings our own overlays, never eats clicks). Wired
  into the cursor glide, so every click/type with the cursor on also rings its target —
  and `--no-banner` / config-off turn both off together.
- Pause render: pill says "You have control — agent paused" with Resume. Take over, holds,
  persistence, filtering unchanged (tests re-anchored for the new copy/shape + 3 new: pill
  anchor math, ring contract, wiring gate).

## v0.9.99 🩹 — click hotfix (extension reload needed; supersedes the 0.9.98 tarball)

Found in the first live demo minutes after 0.9.98 shipped: the new full mouse sequence
sent `buttons: "left"` — CDP wants an int32 bitmask (1=left) — so every click through it
failed deserialization on real pages. Typing/banner were unaffected (focus used the old
short sequence). Now `buttons: 1/0` with seconds-based timestamps as CDP specifies, pinned
by a new test (tests_inputvis T22). If you already loaded 0.9.98, reload once more.

## v0.9.98 ✨ — You can SEE the agent working (extension reload needed on every profile)

The two things Claude/Gemini browser agents show and we didn't: a banner on the tab while
an agent works, and visible typing. Both landed, plus a click-reliability fix.

- **Work banner + Take over.** While an agent drives a tab, a slim bar appears at the top:
  "⏳ <agent name> is working in this tab" — the name is your HAPI_TASK (agent/profile
  name; MCP sessions self-name "MCP agent"). It rides the debugger session (named hold),
  shows a small **Take over** button; clicking it PAUSES the agent — every further op on
  that tab is refused (`tab_paused`) until you click **Resume**. Pause state survives
  service-worker restarts (chrome.storage, netArmed pattern) and clears on detach/tab close.
  The banner is filtered from hapi get_text/html/query/find/forms/autocomplete_check and
  from dom_click text matching — agents never see or click their own banner. Idle 6s →
  auto-hides (page-side timer). Toggle: options page Connection tab, or `--no-banner`.
- **Visible typing.** type/type_in/type_focused/form_fill now send REAL key events by
  default with human cadence (35–90ms/char, pauses at words/sentences) — you can watch the
  caret type. `--fast` = instant insertText (POD bulk fills), `--speed 0` = real keys with
  no pauses, `--speed 4` = fast typing. `type` now uses the verified-focus path (cursor
  glide, focus check, `needs_user_click` if the page won't take focus — behavior change).
- **Click reliability.** click/click_xy/click_and_verify/dom_click use the complete mouse
  sequence (buttons/timestamps — pages that ignored the short one now register), plus a
  `covered_by` diagnosis: if a cookie modal or sticky header sits on the click point, the
  result says exactly what it hit instead of failing silently.
- New test suites: tests_banner.js (24), tests_inputvis.js (21), tests_typevis.py (18),
  tests_takeover.py (17). No existing suite was re-pointed.

## v0.9.97 🩹 — Two browsers at once behave (bridge-side only; no extension reload needed)

The first real two-browser deployment (a second PC running Chrome next to the main one,
to free the inference box) exercised the v0.9.94 multi-browser feature for real and
exposed three bugs. All fixed, with a new pinned test suite.

- **The legacy view no longer gets hijacked.** When a second browser connected, `hapi list`,
  `status` and every older single-browser view followed the NEWEST browser — even one with
  zero tabs — and went blind to the browser you were actually working in (the "my tabs
  disappeared when the second machine paired" effect). The legacy view now stays with the
  first browser and only moves when that browser disconnects; a reconnecting browser can
  never steal it back while another one is live.
- **`hapi list` now shows BOTH browsers.** With 2+ connected it merges every browser's
  attached tabs, sorted, each stamped with which browser it lives in (`client: {slug, ...}`) —
  that slug is exactly what you pass as `--client <slug>` or `--tab <slug>/<tabId>`.
  With one browser the output is byte-identical to before.
- **Eval polls reach the right browser.** A running async eval's `eval_status`/`eval_cancel`
  could land on the OTHER browser's extension when two were connected. The handle's recorded
  owner is now always respected.

New suite `tests_m2_primary.py` (16 checks — 5 of them pinned failures against the previous
build). Full bridge suite: 15 suites green.

## v0.9.96 📦 — SECURITY UPDATE (please pull this one)
- **Pairing locked down:** a pairing request without an invite code or the
  setup token is now refused outright. Previously such a request could mint a
  valid credential — fixed, with rate-limit/lockout applied to failed attempts.
- **Browser credentials can no longer act as the CLI/operator:** a paired
  browser's credential is scoped to its own browser. Attempts to open an
  operator socket are rejected and logged.
- **`eval` now needs approval in Ask-first mode:** arbitrary JavaScript could
  previously bypass the approval card; it is gated like clicks and typing now.
  (Default Auto mode is unchanged.)
- `dom_click --label` fixed (label matching was broken by quote escaping).
- MCP server now starts on Windows (it crashed at startup there), and config
  files load correctly regardless of system locale.

## v0.9.95 🩹 — Extension self-heal: wedged tabs recover on their own, and the SW now reports its own errors

Extension-side (this one DOES need the ↻ reload on the extensions page). The bridge is unchanged.

- **Wedge cascade fixed.** After a tab's JS context wedged (CDP 20s deadline, renderer crash,
  a detach racing our bookkeeping), EVERY later op on that tab failed with
  `Debugger is not attached` until you re-attached the tab by hand — 22 such failures in the
  last four days' logs. Now the extension re-attaches once and retries silently in exactly that
  case. Safety: commands that may have already landed (`Detached while handling command`) are
  deliberately never retried — no double-click risk. `hapi groups` log shows `cdp retry-once`
  when it kicks in.
- **You'll never be the error channel again.** The red Errors badge on the extensions page
  (service-worker crashes) was invisible to the bridge. The extension now mirrors every uncaught
  error and unhandled rejection into its own log AND into the bridge's event log
  (`sw_error` rows, repeat-dampened) — next time something goes wrong, the bridge already knows.
- New node suite `tests_swheal.js` (12 checks; failed pre-fix by construction).

## v0.9.94 🔗 — Multiple browsers at once (opt-in): address any browser by name (multi-browser M2)

Bridge + CLI + MCP. The extension is UNCHANGED (bump is bookkeeping — no reload needed).
Several Chrome installs (work + personal, Chrome + Edge, desktop + laptop) can now drive ONE
bridge at the same time. **Opt-in for now:** set `HAPI_MAX_BROWSERS=2` (or more) in the bridge's
Environment= line; the default stays 1 until the real two-physical-Chrome proof lands (M4).

- **Name every browser.** `hapi browsers` lists what is connected (slug, label, tabs, gate,
  id). Pick it three ways: `--client work-laptop` (or `HAPI_CLIENT=` in the environment),
  a composite tab ref `--tab work-laptop/42`, or MCP's new optional `client` parameter.
  Batch steps each take their own `client` — one batch can drive several browsers at once.
- **No guessing when two browsers are connected.** A bare `--tab 42` at two-plus browsers is
  refused (`ambiguous_client`) with the live client list in the error — even when only one
  browser actually has tab 42 — so an agent can never click in the wrong signed-in profile.
  The error text is copy-pasteable: re-run with the ref it showed. (`HAPI_TAB_ADDRESSING=lenient`
  restores guessing if you really want it; not recommended.)
- **Async eval handles stay on the right browser:** `hapi eval-status`/`eval-cancel` route by
  the browser that started the handle, or say `needs_client` with the list.
- Refused a fourth browser over the cap? The close reason names the connected browsers so you
  know what to revoke (`hapi clients` / `hapi revoke <client_id>`).
- New suites: `tests_m2_refs.py` (57), `tests_m2_cli.py` (34), `tests_m2_eval_mcp.py` (130),
  plus an 8-check live proof (real bridge process, real websockets, real CLI).

## v0.9.93 🧭 — Invisible groundwork: every browser now has its own record (multi-browser M1)

Bridge-only. The extension is UNCHANGED (the version bump is bookkeeping — no reload needed).
No behavior change you can see while one browser is connected; this is the refactor that makes
several browsers at once possible, built to the merged two-architect design
(`ARCHITECTURE_MULTIBROWSER.md`, milestones M1a/b/c).

- **Per-browser state records.** Tab registries, leases, isolation mode, approval-gate trust,
  panel channel, liveness and reconcile state now live in one record per browser install that
  OUTLIVES its socket — instead of sitting on the bridge as globals. Single-browser behavior is
  byte-identical (every existing test suite passes unmodified — that is the acceptance bar).
- **A revoked browser is cut off NOW.** `hapi revoke` used to edit the credential store while the
  revoked browser kept driving until its next reconnect. It now closes that browser's live sockets
  (code 4401) in the same breath.
- **An old Chrome can no longer kick a modern one.** A pre-0.9.89 extension (no browser identity)
  connects into its own shared "legacy" slot and coexists; it never evicts a named browser again —
  that eviction war is over.
- **A paired browser that reconnects without sending its id** is adopted into its enrolled identity
  automatically, keeping its tabs/leases/addressability.
- **Forged cross-browser results are dropped** (logged as `result_wrong_client`): an operation's
  answer is only accepted from the browser that ran it.
- **`status` grows** (additive, old fields untouched): `connected_count`, `ext_clients[]`
  (per-browser tabs/gate/idle), and a ring of the last 5 refused connections.

Three new test suites (22 + 34 + 28 assertions, each proven failing against pre-M1 code first),
shipped as three reviewed kanban cards (`a1f6fa3`, `8950fd4`, `3f6f647`). Multi-browser addressing
for agents (CLI `--client`, MCP `client`, cap 4) lands next in M2.

## v0.9.92 🩹 — Ops survive a browser blink; 12 MCP tools come back (M0 of multi-browser)

Bugfix release — the first milestone of the multi-browser plan (`ARCHITECTURE_MULTIBROWSER.md`), and
worth upgrading for on its own. Found by two independent architect reviews (Antigravity + Claude Code),
verified in the code before touching anything.

- **Late results went to the WRONG caller.** While the extension's socket was down, Chrome's service
  worker queues op results and flushes them the moment it reconnects. The bridge used to erase its
  request-routing table on every reconnect — so those late results were delivered to *whichever CLI
  connected most recently*, not the one that ran the op. In practice: agent A's `click` result
  landing in agent B's output. Fixed: requests stay routable across a reconnect, and a late result
  finds its way back to the CLI that asked.
- **A dead mid-op now says so.** If the browser connection drops mid-operation and the op never
  recovers, you get an explicit `browser_disconnected` error ("the op may or may not have run; check
  state before retrying") after `HAPI_OP_GRACE_S` (default 15s) — instead of the CLI silently waiting
  out its full timeout.
- **12 MCP tools were invisible to strict clients.** `hapi_get_text`, `hapi_click`, `hapi_title_url`
  and 9 more shipped a schema with `required: ["tab","tab"]` — strict MCP harnesses (Codex CLI and
  friends) reject a tool outright on a duplicate entry, so they silently had no Hapi tab tools.
  Fixed; `tools/list` is now duplicate-free.
- **Close-reason byte cap everywhere.** RFC 6455 caps a close reason at 123 bytes; one site truncated
  (learned the hard way in 0.9.89), all 18 now go through one helper.

New suite `tests_m0_inflight.py` (14 assertions; T1 demonstrates the misroute against pre-0.9.92
code, and the pre-fix schema count is 12 poisoned tools). Extension: version bump only, no behavior
change — reload when convenient.

## v0.9.91 🔐 — What an outsider can and cannot do (pairing hardening)

**Bridge-only change; no extension code was touched** (the manifest bump is bookkeeping so the release version matches the
tarball — reload Chrome only if you want the numbers to agree).

You can enrol a browser from anywhere that reaches the port, so the bridge's security does **not** come
from knowing *which* browser is connecting — no WebSocket server can prove that (an `Origin` header is
trivially forged). It comes from what the enrollee has to possess. This release closes the gaps that
framing exposes:

- **The client store no longer holds credentials.** `.hapi_clients.json` keeps
  `HMAC-SHA256(key=<bridge setup secret>, credential)` — a keyed verifier. A copied, synced or backed-up
  store file grants nothing on its own (replay also needs the setup secret). Legacy plaintext entries
  still authenticate and are **upgraded in place** on first connect — nobody re-pairs. `hapi clients`
  shows a verifier fingerprint instead of a slice of the key.
- **Pairing is closed when nothing is outstanding.** If nobody minted a code, the `pair` path answers the
  same generic error as a wrong code — there is no oracle to probe and no rate-limit budget to burn.
- **Guessing a code is now expensive.** Three failed pairing attempts inside 10 minutes lock the enrol
  path for **everyone** for 10 minutes and burn the outstanding codes — so the per-peer limit can't be
  multiplied with a few source IPs against one live code.
- **A credential is bound to the install that was enrolled for it.** Copy the key into another browser
  (or export storage) and the hello is refused `4405` naming the mismatch in the audit log.
- **No secrets in logs.** Invite codes are logged as an opaque fingerprint, never in clear.
- **Kill switch:** `HAPI_PAIRING=off` closes enrolment entirely (recommended once all your browsers are
  paired). **Startup nag:** a hand-chosen setup credential (not 32–64 hex) logs a warning — guessing it
  online *and* cracking a leaked store offline both get easy with a weak one.
- `tests_live_smoke.py --expect-version` now defaults to the repo manifest version instead of a frozen
  literal, so the live gate stops crying wolf each release.

`tests_pairing.py` is now **31 assertions** (new: no-plaintext-in-store, legacy upgrade, 4405 install
binding, global lockout burns codes, kill switch, weak-secret warning); live proof **17 checks** against
a real bridge + real `hapi` CLI, all green.

## v0.9.90 📦 — Onboarding a new browser no longer means copying a secret

Adding a second Chrome profile used to mean pasting the bridge's shared 32-hex token, which everybody
using that bridge had to share, and nothing could be revoked without rotating it for everyone.

- **Pair with a bridge** (options → Connection): on the bridge host run
  `hapi invite --label "Work profile"` — it prints a **single-use 6-digit code** (10 min). Type the
  URL, the code and a label into the extension, press **Pair & connect**. The browser receives its
  **own credential** and the shared token never enters the browser.
- Operator controls: `hapi clients` (who is connected, credentials shown masked) and
  `hapi revoke --client "Work profile"` (that browser is off the bridge on its next reconnect). In the
  browser, **Forget this bridge** clears its credential.
- Already using the token? The **Bridge connection** card still works unchanged, and
  **Register this token as this browser's own** upgrades the shared secret to a per-browser
  credential.
- Security details: the code is single-use and expires, attempts are rate-limited per machine
  (`4403`), credential comparison is constant-time, a *paired* browser's credential can never enrol
  another browser, and if you generate your own key it must be 16-64 hex characters or the bridge
  mints a proper one for you.
- Nothing about existing installs changes: the setup credential from `.hapi_token` keeps working, so
  older extensions connect exactly as before.

## v0.9.89 📦 — Your browser now has a name (and a second one can't steal it)

**Connecting a second Chrome profile used to knock the first one off the bridge.** The bridge has one
extension slot, and a new connection silently closed the older one. Because both sides
auto-reconnect, two profiles (work + personal, or two machines) fought for the slot indefinitely —
and every reconnect also dropped the other side's attached tabs. Nothing identified the culprit: the
extension only reported its own product name.

- Every browser now has a **stable per-install id** plus a **label you can edit** (options page →
  **Connection → This browser**, e.g. "Work profile"). `hapi status` shows which browser is
  connected.
- A second browser is now **refused with a clear message** naming who has control — it no longer
  disconnects the first, and the refused side retries slowly instead of thrashing.
- The Connection settings page shows the live state: *Connected*, *Not connected*, or
  *Refused: another browser is already connected (Work profile)*.
- Unchanged on purpose: the token is still one secret per bridge install (copy it with
  `cat .hapi_token`), and a per-browser token/pairing flow in the settings page is queued for v1.0.
  To drive two browsers at once today, run a second bridge on another port (README →
  *One bridge, several browsers*).
- Older extensions (no client id) keep working exactly as before — they are never locked out.

## v0.9.88 📦 — No more ghost tabs
- After an extension reload (or Chrome restart), the tab list no longer shows tabs that were
  closed while the extension was restarting. Those stale entries used to make commands fail with
  "tab N is not attached" — and they were listed FIRST, so an agent picking the first tab it saw
  wasted a step on a tab that no longer existed.
- The bridge now reconciles its tab list against what the extension re-announces on every
  connection, and releases the per-tab checkout lock of anything it drops. Extensions 0.9.88+
  tell the bridge exactly when their announce is complete, so the cleanup is exact; older
  extensions fall back to a generous timer.

## v0.9.87 📦 — Batch mode
- Do many browser actions in ONE call instead of one call per action —
  noticeably faster for multi-step tasks (fills, navigation + clicks, checklists).
- Works from both the command line and the MCP server.

## v0.9.86 📦 — MCP server at full parity
- The MCP server now covers everything the CLI can do: 12 more tools
  (page HTML, click-and-verify, focused typing, form diagnostics, logs,
  tab-group state, async-eval cancel, and more).
- Screenshots can also be saved straight to a file.
- New `HAPI_MCP_TOOLSET=basic` tier: a smaller tool list for small-context models.

## v0.9.85 📦 — Talk to ANY AI agent (MCP server)
- New MCP server: any MCP-capable agent — ChatGPT Codex CLI, Claude Code,
  Gemini CLI, Cline, Goose, Cursor, GitHub Copilot CLI — can drive your Chrome
  with a **one-line config change**. Registration recipes in README.md.
- Screenshots come back as real images the agent can see inline.
- Same security as before: token auth, approval gate, one driver per tab.

## v0.9.84 📦 · v0.9.83 📦 · v0.9.82 📦 — Watchable cursor polish
- The little animated cursor now glides at a constant speed (long moves take
  longer, short hops are quick) instead of teleporting or blurring.
- It lingers ~1.5s after each click, then fades out — easier to follow.

## v0.9.81 📦 — No more wedged tabs
- Fixed a freeze where a tab could stop responding right after the agent
  interacted with it during a page reload. Now bounded and self-healing.

## v0.9.80 📦 — Drag and drop
- New `drag` operation: the agent can genuinely drag — reorder image grids
  (Etsy listing editor), move sortable items — with a real held mouse gesture
  you can watch happen.

## v0.9.79 📦 — Voice
- Push-to-talk microphone in the side panel (transcript goes into the input —
  never auto-sent). Optional spoken replies for the final answer.

## v0.9.77 – v0.9.78 📦 — Thinking control for Claude
- "Effort" picker for Claude-backed turns: how much the model thinks before answering.

## v0.9.76 — Model picker for cloud agents
- Pick which model Claude/Gemini turns use, straight from the panel.

## v0.9.74 – v0.9.75 — Agent lockout
- When you pick an agent, the panel context follows that agent — no more
  accidental cross-agent tab driving.

## v0.9.72 – v0.9.73 — Model picker fixes
- Online model selector reliability (catalog freshness, boot race).

## v0.9.71 📦 — OpenCode continuation fixes + polish
- Fixed multi-turn hangs with OpenCode v2; notification bell visibility; assorted polish.

## v0.9.70 📦 — File uploads
- The agent can upload files to any website's file input (no file dialog) —
  e.g. product photos to Etsy/Printify. Plus options-page keep-alive cleanup.

## v0.9.69 — Keep-alive guidance
- Options page now points you at Chrome's Memory Saver settings so long agent
  sessions don't get their tabs frozen.

## v0.9.68 — Keep-alive reconciliation
- Background keeps tabs alive more reliably; per-connection CLI routing.

## v0.9.67 📦 — Works on locked-down (strict-CSP) sites
- All script evaluation goes through the debugger channel — verified working
  on sites that block injected JavaScript.

## v0.9.65 – v0.9.66 — Script engine reliability
- Agent JavaScript runs more reliably (statements and expressions, no
  double-run, clean detach behavior).

## v0.9.63 – v0.9.64 — Attach/detach + click fidelity
- Debugger attach lifecycle hardened (no double-attach, clean releases),
  clicks land exactly where shown, live network feed in the panel.

## v0.9.62 — Click verification + network journal
- Clicks can verify they actually landed (with a synthetic fallback),
  per-tab network journal, long-running async scripts, focus diagnostics.

## v0.9.61 📦 — Friend install-report fixes
- 10 fixes from an external install report (fresh Linux install path).

## v0.9.60 📦 — Tab-group attribution fix
- Driven tabs get grouped/colored by the right agent again.

## v0.9.59 📦 — Fourth agent backend
- Antigravity CLI (Gemini) backend alongside Hermes, OpenCode, and Claude.

---
Older history (v0.9.1 – v0.9.58) covers the initial build-out: trusted
debugger clicks/typing, the approval gate, per-tab checkout, side-panel chat,
the agent picker, and the install tooling. Full details: git history in the repo.

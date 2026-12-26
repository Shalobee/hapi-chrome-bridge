# Hapi Chrome Bridge — Bug Report (2026-10-27, Etsy Stats session)

**From:** POD upload/publish chat · **For:** extension-maintenance chat
**Extension version at repro:** v0.9.60 (SW-socket mode, Chrome <116)
**Context:** three tabs attached (Printify, Etsy Shop Manager "Stats", Higgsfield). Between sessions the browser/tab state churned (likely a Chrome restart or tab close/reopen — exact trigger not observed). On next use, **every op on every tab failed** while `status`/`list` looked healthy.

## Bug 5 — Stale attachment registry: ops fail "No tab with given id" while list/status look fine (HIGH)

- Symptom: `get_text`, `title_url`, etc. all fail with
  `error: cdp attach failed after retry: No tab with given id <id>. — refresh the tab or reattach from popup`
  for **all** attached tabs, while simultaneously:
  - `status` → `ext_connected: true`, `ext_idle_s ≈ 0.2` (fresh heartbeat), correct `tab_count`.
  - `list` → all 3 tabs with correct titles/URLs and plausible ids.
- Diagnostics captured live:
  1. `reannounce` (no args) "succeeds" — returns the **same stale tabIds** with updated `attachedAt`. It re-broadcasts the extension's own persisted records instead of reconciling against Chrome's live targets, so it cannot fix this state and actively masks it (fresh timestamps on dead ids).
  2. The only op that surfaced ground truth was `release --tab <stale-id>`: its error message listed the **actually-attached set** = a single tab under a NEW id (`1559415464`, Printify). So after the churn event, the persisted registry held dead ids for two tabs and one tab had been re-granted under a new id — invisible to `list`/`status`.
  3. After the user manually re-attached all three from the popup: fresh ids (`1559415464` / `1559415518` / `1559415521`) and ops worked immediately — confirming the registry, not CDP itself, was stale.
- Root cause hypothesis: in SW-socket mode, on service-worker (or browser) restart the extension restores its attachment registry from persistent storage; chrome.tabs/CDP target ids are NOT stable across browser sessions or tab close/reopen, so restored entries point at dead ids. `reannounce` re-broadcasts stored state rather than doing a live reconciliation.
- **Suggested fixes:**
  1. On SW startup AND on every `reannounce`: reconcile the persisted registry against live `chrome.tabs.query({})` — drop entries whose tabId no longer exists (optionally try URL+title re-resolution), then broadcast only the reconciled set.
  2. When CDP attach fails with "No tab with given id": include the **actually-attached set** in the error payload (exactly what `release`'s error already does) so agents can self-diagnose without trial-and-error across ops.
  3. Optional: on SW startup, auto-drop stale entries and surface a popup badge ("N attachments expired — re-grant") instead of silently serving dead ids.
- **Workaround (current):** `release --tab <stale-id>` reveals the live attached set in its error; or user re-attaches from the extension popup (one click per tab).

## Repro recipe for the extension chat
1. Attach 2–3 tabs, note their ids.
2. Restart Chrome (or close+reopen the tabs so target ids change), letting the SW restore state.
3. `list` → shows old ids with correct titles; any op on them → "No tab with given id".
4. `reannounce` → same stale ids, still broken.
5. `release --tab <stale-id>` → error reveals true attached set (empty or new ids).

## What worked this session (keep)
- Popup re-grant is instant and reliable — the attach path itself is healthy; only registry persistence/reconciliation is at fault.
- `release`'s "not attached — attached: [...]" error format is the best diagnostic in the CLI today; generalize it to all attach failures.

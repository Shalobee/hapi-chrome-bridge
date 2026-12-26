// swheal.js — v0.9.95: service-worker self-heal + self-report primitives.
// Pure and node-testable (tests_swheal.js), mirroring the holds.js/cdpdeadline.js pattern.
//
// Why: the bridge events log shows a repeating 4-day pattern — a wedged tab's CDP session dies
// (deadline detach, renderer crash, external detach that races our bookkeeping) and then EVERY
// later op on that tab fails with "Debugger is not attached" until the user re-attaches by hand.
// Chrome's extension-page Errors badge (SW uncaught errors / unhandled rejections) is meanwhile
// invisible to the bridge. This slice classifies transport deaths conservatively and gives the
// SW a one-shot heal; the beacon wiring in background.js uses swErrorText() for reporting.

// Retryable ONLY when the command provably never executed: the session was already gone when
// sendCommand ran. "Detached while handling command" is deliberately NOT retryable — the input
// may have been dispatched before the detach, and a blind retry could double-click a real button.
function isTransportDeath(e) {
  const m = String((e && e.message) || e || "");
  return /Debugger is not attached/i.test(m);
}

// Run fn(); on a retryable transport death, call heal() once (re-attach), then retry fn() ONCE.
// Any other error — or a second death — propagates unchanged. note(msg), if given, sees the
// death message so the caller can swLog it.
async function runWithHeal(fn, heal, isRetryable, note) {
  try {
    return await fn();
  } catch (e) {
    if (!isRetryable(e)) throw e;
    try { if (typeof note === "function") note(String((e && e.message) || e).slice(0, 200)); } catch (_) {}
    await heal();          // if heal itself throws, that error propagates — no second retry
    return await fn();     // second failure surfaces as-is (exactly one heal, ever)
  }
}

// Normalize whatever the SW's error/unhandledrejection listeners received into one compact,
// bridge-safe line. Never throws.
function swErrorText(e) {
  try {
    if (e instanceof Error) return String(e.message || e).slice(0, 280);
    if (typeof e === "string") return e.slice(0, 280);
    if (e && typeof e === "object") {
      const msg = (e.message !== undefined) ? String(e.message)
        : (e.reason !== undefined) ? String((e.reason && e.reason.message) || e.reason)
        : "unknown error";
      const where = (e.filename ? String(e.filename) : "") +
        (e.lineno ? ":" + e.lineno : "") + (e.colno ? ":" + e.colno : "");
      return (where ? msg.slice(0, 200) + " @" + where.slice(-80) : msg).slice(0, 280);
    }
    return "unknown error";
  } catch (_) {
    return "unknown error";
  }
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { isTransportDeath, runWithHeal, swErrorText };
}

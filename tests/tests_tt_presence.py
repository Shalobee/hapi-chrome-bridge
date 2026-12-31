#!/usr/bin/env python3
"""tests_tt_presence.py — v0.9.114: presence injections must be Trusted-Types safe.

Field report 2026-12-30: on YouTube Creator Studio (CSP: require-trusted-types-for
'script') the pill NEVER showed, the cursor NEVER showed, and click/click_and_verify
FAILED outright: "Failed to set the 'innerHTML' property on 'Element': This document
requires 'TrustedHTML' assignment." The pill spinner and the cursor arrow were both
built with innerHTML — Trusted Types rejects raw HTML strings.

Behavioral test (not source-regex): EVAL the real page-side injections against a
strict fake DOM whose innerHTML setter throws exactly like a Trusted Types document.
Red at base: both injections throw.
"""
import re, sys

BG = open("extension/background.js").read()
BAN = open("extension/banner.js").read()

fails = 0
def check(name, cond, extra=""):
    global fails
    if not cond: fails += 1; print("FAIL", name, extra)
    else: print("ok  ", name)

JS_STRICT_HARNESS = r"""
// Fake Trusted Types document: innerHTML setter throws; everything else works.
function makeHarness() {
  const createdNS = [];
  function el(tag, ns) {
    const node = {
      tag, children: [], style: { setProperty(){}, cssText: '' },
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      appendChild(c) { this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); },
      addEventListener() {}, removeEventListener() {},
      focus() {}, click() {}, blur() {},
    };
    Object.defineProperty(node, 'innerHTML', {
      get() { return ''; },
      set(v) { throw new TypeError("Failed to set the 'innerHTML' property on 'Element': This document requires 'TrustedHTML' assignment."); },
    });
    Object.defineProperty(node, 'outerHTML', {
      get() { return ''; },
      set(v) { throw new TypeError("This document requires 'TrustedHTML' assignment."); },
    });
    if (ns) createdNS.push({ tag, ns });
    return node;
  }
  const nodes = [];
  function mk(t, ns) { const n = el(t, ns); nodes.push(n); return n; }
  const doc = {
    createElement: (t) => mk(t, null),
    createElementNS: (ns, t) => mk(t, ns),
    getElementById: (id) => nodes.find((n) => n.id === id) || null,
    querySelector: () => null,
    body: mk('body', null),
    documentElement: mk('html', null),
    head: mk('head', null),
  };
  const win = {
    clearTimeout: () => {}, setTimeout: (fn, ms) => { if (ms <= 50) { try { fn(); } catch (_) {} } return 1; },
    addEventListener: () => {}, removeEventListener: () => {},
    location: { href: "https://studio.youtube.com/x" },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };
  return { doc, win, createdNS };
}
"""

def run_js(src):
    import subprocess, tempfile, os
    # quick node harness: define harness, run the injected script with strict globals
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
        f.write(JS_STRICT_HARNESS)
        f.write(src)
        f.write("\n")
        path = f.name
    r = subprocess.run(["node", path], capture_output=True, text=True, timeout=30)
    os.unlink(path)
    return r

# ---- cursor: extract the visualCursorMove page script -----------------------
m = re.search(r"async function visualCursorMove\(tabId, x, y, speed\)[\s\S]*?cdpEvalRaw\(tabId, (`(?:[^`\\]|\\[\s\S])*`)\)", BG)
check("cursor inject extracted", bool(m))
if m:
    tmpl = m.group(1)
    # substitute the SW-side interpolations exactly as the call site would
    page = tmpl[1:-1].replace("${x}", "100").replace("${y}", "200").replace("${s}", "1")
    # no unresolved interpolations may survive into the eval harness
    assert "${" not in page, "unexpected interpolation in cursor template"
    r = run_js(f"""
const {{ doc, win, createdNS }} = makeHarness();
const expr = {page!r};
try {{
  const fn = new Function('document', 'window', 'setTimeout', 'clearTimeout', 'return ' + expr);
  const p = fn(doc, win, win.setTimeout, win.clearTimeout);
  console.log("RAN");
  const svgs = createdNS.filter(c => c.ns === 'http://www.w3.org/2000/svg' && c.tag === 'svg');
  console.log("SVGS:" + svgs.length);
}} catch (e) {{
  console.log("THREW:" + e.message);
}}
""")
    out = (r.stdout + r.stderr).strip()
    check("cursor inject survives a Trusted Types document (no throw, exit 0)",
          "THREW:" not in out and "assignment." not in out and r.returncode == 0, out[-160:] if out else "no output")
    check("cursor arrow is built via createElementNS(svg)", "SVGS:1" in out or "SVGS:2" in out, out[-160:] if out else "no output")

# ---- banner pill: banner.js exports bannerInjectExpr -------------------------
r = run_js(f"""
const ban = require({os_join_import()!r});
""" if False else f"""
const ban = require("PATH");
const {{ doc, win, createdNS }} = makeHarness();
try {{
  const expr = ban.bannerInjectExpr({{ who: "pod-publish", paused: false, nonce: "n1" }});
  const fn = new Function('document', 'window', 'setTimeout', 'clearTimeout', 'location', 'return ' + expr);
  fn(doc, win, win.setTimeout, win.clearTimeout, win.location);
  console.log("RAN");
  const svgs = createdNS.filter(c => c.ns === 'http://www.w3.org/2000/svg' && c.tag === 'svg');
  console.log("SVGS:" + svgs.length);
}} catch (e) {{
  console.log("THREW:" + e.message);
}}
""".replace("PATH", __import__("os").path.abspath("extension/banner.js")))
out = (r.stdout + r.stderr).strip()
check("banner pill inject survives a Trusted Types document (no throw, exit 0)",
      "THREW:" not in out and "assignment." not in out and r.returncode == 0, out[-160:] if out else "no output")
check("pill spinner is built via createElementNS(svg)", "SVGS:1" in out or "SVGS:2" in out, out[-160:] if out else "no output")

# ---- op safety: presence failure must never fail the op ---------------------
check("visualCursorMove body is exception-safe (presence never breaks ops)",
      re.search(r"async function visualCursorMove[\s\S]{0,400}?try\s*\{", BG) is not None or
      "v0.9.114" in BG and "cursor move failed" in BG,
      "needs try/catch + swLog")

# v0.9.116 (external review, HIGH): the SAME doctrine was missing on
# visualCursorPulse — 6 call sites awaited it WITHOUT try/catch. When the
# transient re-attach raced (CDP detach between click and pulse), the throw
# escaped into runWithHeal, which RETRIED THE WHOLE OP — a landed click
# executed twice (double-submit). Behavioral: force cdpEvalRaw to throw and
# assert the pulse promise still resolves. Red at base: it rejects.
mp = re.search(r"async function visualCursorPulse\(tabId, x, y, speed\)[\s\S]*?\n\}", BG)
check("visualCursorPulse fn extracted", bool(mp))
if mp:
    js = mp.group(0) + """
    globalThis.cdpEvalRaw = async () => { throw new Error("Debugger is not attached"); };
    globalThis.swLog = () => {};
    visualCursorPulse(1, 5, 5, 1).then(
      () => console.log("PULSE_SWALLOWED"),
      (e) => console.log("PULSE_THREW: " + e.message));
    """
    r = run_js(js)
    check("cdpEvalRaw failure swallowed by visualCursorPulse (no op retry / double click)",
          "PULSE_SWALLOWED" in r.stdout, (r.stdout + r.stderr)[-200:])

print("FAILS:", fails)
sys.exit(1 if fails else 0)

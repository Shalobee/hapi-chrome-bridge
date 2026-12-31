#!/usr/bin/env python3
"""Build the public dist package: curated copy + portability transforms + verification.

Lives in packaging/ (moved out of ephemeral scratch 2026-10-25 — scratch prunes after 24h idle).
Run from anywhere: `python3 packaging/build_dist.py`. Paths derive from this file's location;
the dist tree is a tempdir. The tarball step happens separately (see HANDOFF/ROADMAP):
    tar -czf <out>/hapi-chrome-bridge-vX.Y.Z.tar.gz -C <dist> hapi-chrome-bridge
"""
import re, shutil, subprocess, sys, tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
DIST_ROOT = Path(tempfile.mkdtemp(prefix="hapi-dist-"))
DIST = DIST_ROOT / "hapi-chrome-bridge"   # tarball root carries the project name

# --- curated file list -----------------------------------------------------
FILES = [
    "README.md", "INSTALL.md", "LICENSE", ".gitignore", ".env.example", "requirements.txt", "CHANGELOG.md",
    "AGENTS.md",
    "docs/AI_INSTALL_PROMPT.md",
    "packaging/hapi-bridge.service", "scripts/install_bridge.sh",
    "scripts/mac_autoupdate.sh", "scripts/com.hapi.bridge.autoupdate.plist", "scripts/sync_extension_5080.sh",
    "tests/tests_chat_relay.py", "fake_hermes.py", "fake_claude.py", "fake_agy.py", "fake_opencode.py", "selftest.py", "tests/tests_gate.js",
    "bridge/server.py", "bridge/turns.py", "bridge/gateway_turn_runner.py",
    "bridge/opencode_turn_runner.py", "bridge/claude_turn_runner.py", "bridge/antigravity_turn_runner.py", "bridge/hermes_interrupt.py", "bridge/hapi_cli.py",
    "bridge/hapi_mcp.py", "tests/tests_hapi_mcp.py",
    "bridge/hapi_batch.py", "tests/tests_batch.py",    "tests/tests_stale_tabs.py",
    "tests/tests_multi_ext.py",
    # inventory sweep 2026-12-28: suites that accumulated but silently never shipped (the known pitfall)
    "tests/tests_badge.js", "tests/tests_catalog_guard.py", "tests/tests_cdp_deadline.js",
    "tests/tests_cursorctl.js", "tests/tests_live_smoke.py", "tests/tests_multicli.py", "tests/tests_options_keepalive.js",
    "tests/tests_panel_picker.js", "tests/tests_panel_effort.js", "tests/tests_panel_sessions.js", "tests/tests_reconcile.js", "tests/tests_swheal.js", "tests/tests_wrap.js",
    "tests/tests_pairing.py", "tests/tests_panel_fanout.py",
    "tests/tests_m0_inflight.py",
    "tests/tests_m1_records.py",
    "tests/tests_m1_legacy_revoke.py",
    "tests/tests_m1_perrecord.py",
    "tests/tests_m2_refs.py", "tests/tests_m2_cli.py", "tests/tests_m2_eval_mcp.py", "tests/tests_m2_primary.py",
    "tests/tests_inputvis.js", "tests/tests_banner.js", "tests/tests_typevis.py", "tests/tests_takeover.py",
    "tests/tests_sechardening.py",
    "tests/tests_holds.js", "tests/tests_offscreen.js", "tests/tests_offparity_bg.js",
    "tests/tests_typecap.py", "tests/tests_typecancel.js", "tests/tests_release_e2e.py",
    "tests/tests_retry_timeout.py", "tests/tests_mcp_stdio.py", "tests/tests_group_churn.js",
    "tests/tests_selfreload.js", "tests/tests_tt_presence.py", "tests/tests_cloud_models.py",
    "bridge/backends/hermes.yaml", "bridge/backends/opencode.yaml", "bridge/backends/claude.yaml", "bridge/backends/gemini.yaml", "bridge/backends/README.md",
]

missing = [f for f in FILES if not (REPO / f).is_file()]
if missing:
    sys.exit(f"MISSING from repo: {missing}")

for f in FILES:
    dst = DIST / f
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(REPO / f, dst)

# extension/ wholesale (bump manifest version BEFORE building — the dist carries it verbatim)
shutil.copytree(REPO / "extension", DIST / "extension")

# --- public transforms: LM Studio LAN IPs -> placeholders -------------------
for y in ("bridge/backends/hermes.yaml", "bridge/backends/opencode.yaml"):
    p = DIST / y
    t = p.read_text()
    t = t.replace('INFERNIX-HOST', 'YOUR-LM-STUDIO-IP')
    t = t.replace('YOUR-LM-STUDIO-IP-3', 'YOUR-LM-STUDIO-IP-2')
    t = t.replace('"LM Studio (.102)"', '"LM Studio (box 1)"')
    t = t.replace('"LM Studio 2 (MacBook)"', '"LM Studio (box 2)"')
    p.write_text(t)

# --- public transforms: model picker reads from the AGENT'S OWN config ------
# The repo keeps explicit per-machine sources (LM Studio live + auto-load); a fresh install has no
# such boxes, so the shipped package switches both backends to `auto`: hermes enumerates every
# provider in its own cache_file, opencode parses ~/.config/opencode/opencode.json. Text surgery
# (not yaml round-trip) so all other comments survive; verified by re-parsing below.
for y, auto_line, extra in (
    ("bridge/backends/hermes.yaml",
     '    - {provider: auto, from_cache: true}   # v0.9.56: every provider the agent has set up (its own cache_file)',
     None),
    ("bridge/backends/opencode.yaml",
     "    - {provider: auto}   # v0.9.56: providers from the agent's own config file",
     '  auto_config: "~/.config/opencode/opencode.json"   # v0.9.56: opencode.json shape — provider map + model lists'),
):
    p = DIST / y
    out, in_block, done = [], False, False
    for ln in p.read_text().splitlines(keepends=True):
        if not done and re.match(r"^  sources:\s*(#.*)?$", ln):
            if extra:
                out.append(extra + "\n")
            out.append(ln)
            out.append(auto_line + "\n")
            in_block = True
            done = True
            continue
        if in_block:
            # v0.9.78: drop the WHOLE per-machine sources block — entries AND the comments that
            # separate them (the v0.9.76 field-fix notes sit between entries) — plus blank lines,
            # until a sibling key at indent < 4 (or EOF). The old loop only dropped contiguous
            # `- {provider:` lines, so a comment between entries left every later entry behind.
            body = ln.rstrip("\n")
            ind = len(body) - len(body.lstrip(" "))
            if body.strip() == "" or ind >= 4:
                continue
            in_block = False
        out.append(ln)
    p.write_text("".join(out))

import yaml as _yaml
for y, want in (("bridge/backends/hermes.yaml", {"provider": "auto", "from_cache": True}),
                ("bridge/backends/opencode.yaml", {"provider": "auto"})):
    cfg = _yaml.safe_load((DIST / y).read_text())
    srcs = (cfg.get("models") or {}).get("sources") or []
    assert len(srcs) == 1 and all(srcs[0].get(k) == v for k, v in want.items()), f"{y}: {srcs!r}"
print("✓ dist model pickers read from the agent's own config (auto sources verified)")

# --- public transforms: gemini.yaml agy path -> $HOME (portable) ------------
# The repo pins the ABSOLUTE binary path (the bridge service PATH is bare — a bare `agy` dies 127).
# The dist can't carry <HOME>; fetch_list_cmd runs via create_subprocess_shell, so
# `$HOME/.local/bin/agy` expands to an absolute path at run time — portable AND PATH-independent.
gp = DIST / "bridge/backends/gemini.yaml"
gt = gp.read_text()
if "<HOME>/.local/bin/agy" in gt:
    gp.write_text(gt.replace("<HOME>/.local/bin/agy", "$HOME/.local/bin/agy"))
print("✓ gemini.yaml agy path made portable ($HOME)")

# --- verification: no secrets / personal paths anywhere in dist -------------
bad_patterns = {
    "LAN IP": re.compile(r"192\.168\.\d+\.\d+"),
    "home path": re.compile(r"<HOME>"),
}
tok_file = REPO / ".hapi_token"
if tok_file.is_file():   # fresh clones have no token yet — skip that pattern then
    bad_patterns["live token"] = re.compile(re.escape(tok_file.read_text().strip()))
hits = []
for p in sorted(DIST.rglob("*")):
    if not p.is_file():
        continue
    try:
        t = p.read_text()
    except UnicodeDecodeError:
        continue  # binary (icons) — fine
    for label, rx in bad_patterns.items():
        for m in rx.finditer(t):
            hits.append(f"{label}: {p.relative_to(DIST)} :: {m.group(0)!r}")
if hits:
    print("SECURITY HITS:")
    print("\n".join(hits))
    sys.exit(1)
print("✓ no LAN IPs, home paths, or live token anywhere in dist")

# --- verification: suite passes INSIDE the dist (self-contained proof) ------
r = subprocess.run([sys.executable, "tests/tests_chat_relay.py"], cwd=DIST, capture_output=True, text=True, timeout=300)
tail = r.stdout.strip().splitlines()[-2:] if r.stdout else []
print("dist suite:", " | ".join(tail), "| rc=", r.returncode)
if r.returncode != 0:
    print(r.stdout[-2000:])
    sys.exit(1)

# --- hygiene: drop bytecode generated by the in-package test run ------------
for p in list(DIST.rglob("__pycache__")):
    shutil.rmtree(p)

n = sum(1 for p in DIST.rglob("*") if p.is_file())
print(f"✓ dist built: {DIST} ({n} files)")
print(f"tarball: tar -czf <out>/hapi-chrome-bridge-vX.Y.Z.tar.gz -C {DIST_ROOT} hapi-chrome-bridge")

#!/usr/bin/env python3
"""
tests_cloud_models.py — v0.9.76: model selector for cloud agents (claude/gemini).

Covers the new catalog source types in turns.model_catalog and the --model argv
passthrough in both cloud runners. Acceptance rule (matches this repo's style):
tests must exercise the changed thing with value-returning assertions, and the
argv/catalog tests FAIL against pre-0.9.76 code (no models section, no build_argv).

Run:  python3 tests/tests_cloud_models.py
"""
import asyncio
import importlib.util
import json
import os
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / "bridge"))

_turns = importlib.util.spec_from_file_location("turns", HERE / "bridge" / "turns.py")
turns = importlib.util.module_from_spec(_turns)
sys.modules["turns"] = turns
_turns.loader.exec_module(turns)


def _load_runner(name):
    spec = importlib.util.spec_from_file_location(name, HERE / "bridge" / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


claude_runner = _load_runner("claude_turn_runner")
agy_runner = _load_runner("antigravity_turn_runner")

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {detail}")


def test_static_catalog_real_yaml():
    """claude.yaml's `static` source → catalog with the two probe-verified slugs, no I/O."""
    be = turns.ConfigTurnBackend(HERE / "bridge" / "backends" / "claude.yaml")
    cat = asyncio.run(be.model_catalog())
    check("static: catalog not None", cat is not None, f"got {cat!r}")
    if cat is None:
        return
    provs = [p for p in cat["providers"] if p["provider"] == "claude"]
    check("static: provider entry present", len(provs) == 1, f"provs={provs!r}")
    if provs:
        check("static: models = probe-verified slugs",
              provs[0]["models"] == ["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"],
              f"models={provs[0]['models']!r}")
        check("static: entry not 'live' (no fetch flag)", provs[0].get("live") in (None, False),
              f"live={provs[0].get('live')!r}")
    check("static: default null → '(default)' row = no flag", cat.get("default") is None,
          f"default={cat.get('default')!r}")


def test_list_cmd_parses_tsv_and_drops_prose():
    """agy-models-shaped output → slugs only; the 'Fetching...' prose line must NOT leak in."""
    ids, fb, err = asyncio.run(turns.fetch_list_cmd(
        "printf 'gemini-test-high\\tTest (High)\\ngemini-test-low\\tTest (Low)\\n"
        "Fetching available models...\\n\\nclaude-opus-5-5\\tClaude Opus 5.5\\n'",
        5, 0))  # ttl_s=0 → always re-run, no cache interference
    check("list_cmd: ids parsed + sorted",
          ids == ["claude-opus-5-5", "gemini-test-high", "gemini-test-low"],
          f"ids={ids!r} err={err!r}")
    check("list_cmd: prose line excluded",
          not any("Fetching" in i for i in ids), f"ids={ids!r}")
    check("list_cmd: no error on success", err is None, f"err={err!r}")
    check("list_cmd: no fallback ids", fb == [], f"fb={fb!r}")


def test_list_cmd_failure_degrades():
    """failing command → empty ids + error string, NEVER an exception (fail-open contract)."""
    ids, fb, err = asyncio.run(turns.fetch_list_cmd("exit 3", 5, 0))
    check("list_cmd: nonzero exit → empty ids", ids == [], f"ids={ids!r}")
    check("list_cmd: nonzero exit → error reported", err == "list cmd exit 3", f"err={err!r}")
    ids2, fb2, err2 = asyncio.run(turns.fetch_list_cmd("sleep 10", 0.3, 0))
    check("list_cmd: timeout → error, no hang", err2 is not None and "timeout" in err2, f"err={err2!r}")
    ids3, _, err3 = asyncio.run(turns.fetch_list_cmd("printf 'noise only\\nmore noise\\n'", 5, 0))
    check("list_cmd: empty result → error", err3 is not None and "no models" in err3, f"err={err3!r}")


def test_list_cmd_ttl_cache():
    """within TTL the command runs ONCE; after TTL it re-runs."""
    with tempfile.TemporaryDirectory() as td:
        counter = os.path.join(td, "runs")
        cmd = f"sh -c 'echo x >> {counter}; printf \"cache-test-1\\tL\\n\"'"
        ids1, _, err1 = asyncio.run(turns.fetch_list_cmd(cmd, 5, 3600))
        ids2, _, err2 = asyncio.run(turns.fetch_list_cmd(cmd, 5, 3600))
        n = len(Path(counter).read_text().splitlines())
        check("ttl: both calls return the slug", ids1 == ["cache-test-1"] and ids2 == ["cache-test-1"],
              f"ids1={ids1!r} ids2={ids2!r} err={err1!r}/{err2!r}")
        check("ttl: command ran exactly once", n == 1, f"runs={n}")
        # force expiry by corrupting the cached timestamp
        turns._LIST_CMD_CACHE[cmd] = (time.monotonic() - 7200, ["cache-test-1"])
        asyncio.run(turns.fetch_list_cmd(cmd, 5, 3600))
        n2 = len(Path(counter).read_text().splitlines())
        check("ttl: re-runs after expiry", n2 == 2, f"runs={n2}")


def test_claude_argv():
    """build_argv: no model → byte-exact legacy argv; model → flag rides before the prompt."""
    base = claude_runner.build_argv("claude", "mytask", "hello prompt")
    check("claude argv: unpicked + no session → byte-exact base shape",
          base == ["claude", "-p", "--verbose", "--output-format", "stream-json",
                   "--dangerously-skip-permissions", "-n", "mytask", "hello prompt"],
          f"argv={base!r}")
    fresh = claude_runner.build_argv("claude", "mytask", "hello prompt", new_sid="uuid-1")
    check("claude argv: new session id rides before prompt",
          fresh == ["claude", "-p", "--verbose", "--output-format", "stream-json",
                    "--dangerously-skip-permissions", "-n", "mytask",
                    "--session-id", "uuid-1", "hello prompt"],
          f"argv={fresh!r}")
    check("claude argv: no --model when unpicked", "--model" not in base, f"argv={base!r}")
    check("claude argv: prompt is LAST positional", base[-1] == "hello prompt", f"argv={base!r}")
    with_model = claude_runner.build_argv("claude", "mytask", "hello", model="claude-sonnet-5-5")
    i = with_model.index("--model")
    check("claude argv: model flag present when picked", i != -1 and with_model[i + 1] == "claude-sonnet-5-5",
          f"argv={with_model!r}")
    check("claude argv: model flag BEFORE prompt", i < len(with_model) - 1 and with_model[-1] == "hello",
          f"argv={with_model!r}")
    resumed = claude_runner.build_argv("claude", "mytask", "hello", model="sonnet", resume_sid="abc123")
    check("claude argv: resume + model compose", "--resume" in resumed and "abc123" in resumed
          and "--model" in resumed and "sonnet" in resumed and resumed[-1] == "hello",
          f"argv={resumed!r}")
    check("claude argv: resume and session-id mutually exclusive",
          "--session-id" not in resumed, f"argv={resumed!r}")


def test_claude_effort_argv():
    """v0.9.77: build_argv effort flag — INDEPENDENT of model; unpicked = byte-exact (no --effort)."""
    base = claude_runner.build_argv("claude", "mytask", "hello prompt")
    check("effort argv: unpicked → no --effort (byte-exact)", "--effort" not in base, f"argv={base!r}")
    check("effort argv: unpicked base shape unchanged",
          base == ["claude", "-p", "--verbose", "--output-format", "stream-json",
                   "--dangerously-skip-permissions", "-n", "mytask", "hello prompt"],
          f"argv={base!r}")
    eff = claude_runner.build_argv("claude", "mytask", "hello", effort="high")
    i = eff.index("--effort") if "--effort" in eff else -1
    check("effort argv: --effort high rides when picked", i != -1 and eff[i + 1] == "high", f"argv={eff!r}")
    check("effort argv: effort flag BEFORE the prompt (prompt stays last positional)",
          i != -1 and eff[-1] == "hello", f"argv={eff!r}")
    both = claude_runner.build_argv("claude", "mytask", "hello", model="claude-opus-5-5", effort="xhigh")
    im, ie = both.index("--model"), both.index("--effort")
    check("effort argv: model + effort compose, model flag first", im != -1 and ie != -1 and im < ie, f"argv={both!r}")
    check("effort argv: xhigh value rides the flag", both[ie + 1] == "xhigh", f"argv={both!r}")
    comp = claude_runner.build_argv("claude", "mytask", "hello", model="sonnet", effort="max", resume_sid="abc")
    check("effort argv: model + effort + resume all compose",
          "--model" in comp and "--effort" in comp and "--resume" in comp and "max" in comp and comp[-1] == "hello",
          f"argv={comp!r}")


def test_build_command_effort():
    """v0.9.77: backend build_command whitelists effort against the YAML — no pick / unknown level
    / a backend without an effort section all append NOTHING (byte-exact)."""
    be = turns.ConfigTurnBackend(HERE / "bridge" / "backends" / "claude.yaml")
    c0 = be.build_command("t", "p", model=None)
    check("build_cmd: no pick → no --model and no --effort", "--effort" not in c0 and "--model" not in c0, f"cmd={c0!r}")
    c1 = be.build_command("t", "p", model={"provider": "claude", "id": "claude-opus-5-5", "effort": ""})
    check("build_cmd: model pick, empty effort → --model only", "--model" in c1 and "--effort" not in c1, f"cmd={c1!r}")
    c2 = be.build_command("t", "p", model={"provider": "claude", "id": "claude-opus-5-5", "effort": "high"})
    check("build_cmd: model + valid effort → --effort rides", "--effort" in c2 and "high" in c2 and "--model" in c2, f"cmd={c2!r}")
    c3 = be.build_command("t", "p", model={"provider": "claude", "id": "claude-opus-5-5", "effort": "bogus"})
    check("build_cmd: unknown effort whitelisted OUT (no --effort)", "--effort" not in c3 and "--model" in c3, f"cmd={c3!r}")
    c4 = be.build_command("t", "p", model={"provider": "", "id": "", "effort": "xhigh"})
    check("build_cmd: effort-only (id empty) → --effort rides, no --model",
          "--effort" in c4 and "xhigh" in c4 and "--model" not in c4, f"cmd={c4!r}")
    gem = turns.ConfigTurnBackend(HERE / "bridge" / "backends" / "gemini.yaml")
    c5 = gem.build_command("t", "p", model={"provider": "x", "id": "gemini-3.8-flash-high", "effort": "high"})
    check("build_cmd: backend WITHOUT an effort section never appends --effort", "--effort" not in c5, f"cmd={c5!r}")
    check("effort_levels: claude lists all five (CLI values)", be.effort_levels() == ["low", "medium", "high", "xhigh", "max"],
          f"levels={be.effort_levels()!r}")
    check("effort_levels: gemini has none", gem.effort_levels() == [], f"levels={gem.effort_levels()!r}")


def test_catalog_exposes_effort():
    """v0.9.77: model_catalog exposes the effort levels for claude; a backend without an effort
    section omits the key entirely (no Effort group renders for it)."""
    be = turns.ConfigTurnBackend(HERE / "bridge" / "backends" / "claude.yaml")
    cat = asyncio.run(be.model_catalog())
    check("catalog: claude exposes an effort key", isinstance(cat, dict) and "effort" in cat, f"cat={cat!r}")
    if isinstance(cat, dict) and "effort" in cat:
        levels = [lv["value"] for lv in cat["effort"]["levels"]]
        check("catalog: effort values are the CLI set", levels == ["low", "medium", "high", "xhigh", "max"],
              f"levels={levels!r}")
        labels = {lv["value"]: lv["label"] for lv in cat["effort"]["levels"]}
        check("catalog: 'Extra' label maps to the xhigh value", labels.get("xhigh") == "Extra", f"labels={labels!r}")
        check("catalog: effort flag is --effort", cat["effort"]["flag"] == "--effort", f"flag={cat['effort'].get('flag')!r}")
    # negative: a backend with models but NO effort section → catalog has no effort key (instant: static source)
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "noeffort.yaml"
        p.write_text(
            "name: noeffort\nkind: cli\nbinary: echo\ncommand: ['echo', '{prompt}']\n"
            "models:\n  model_flag: '--model'\n  sources:\n"
            "    - {provider: x, label: X, static: ['m-1']}\n")
        nb = turns.ConfigTurnBackend(p)
        ncat = asyncio.run(nb.model_catalog())
        check("catalog: no effort section → no effort key",
              isinstance(ncat, dict) and "effort" not in ncat, f"ncat={ncat!r}")


def test_agy_argv():
    """build_argv: -p prompt stays ATTACHED to the flag (the 2026-10-25 greedy-consume bug);
    --model + --conversation ride after it, in probe order."""
    base = agy_runner.build_argv("agy", "hello prompt")
    check("agy argv: legacy shape byte-exact (no model)",
          base == ["agy", "-p", "hello prompt", "--output-format", "stream-json",
                   "--dangerously-skip-permissions"],
          f"argv={base!r}")
    check("agy argv: prompt attached to -p (index 2)", base[1] == "-p" and base[2] == "hello prompt",
          f"argv={base!r}")
    with_model = agy_runner.build_argv("agy", "hello", model="gemini-3.8-flash-low")
    i = with_model.index("--model")
    check("agy argv: model flag present when picked", i != -1 and with_model[i + 1] == "gemini-3.8-flash-low",
          f"argv={with_model!r}")
    check("agy argv: prompt STILL attached to -p with model", with_model[2] == "hello",
          f"argv={with_model!r}")
    full = agy_runner.build_argv("agy", "hello", model="gemini-4", cid="conv-1")
    check("agy argv: model + conversation compose in probe order",
          full == ["agy", "-p", "hello", "--output-format", "stream-json",
                   "--dangerously-skip-permissions", "--model", "gemini-4", "--conversation", "conv-1"],
          f"argv={full!r}")


def test_gemini_list_cmd_under_service_path():
    """FIELD BUG 2026-11-16 (exit 127): the bridge service runs with a bare systemd PATH —
    gemini.yaml's real list_cmd must work under IT, not under an interactive shell's PATH.
    Pre-fix (bare `agy models`) this fails with 127 while passing in a dev shell."""
    import yaml
    cfg = yaml.safe_load((HERE / "bridge" / "backends" / "gemini.yaml").read_text())
    list_cmd = cfg["models"]["sources"][0]["list_cmd"]
    old_path = os.environ.get("PATH")
    os.environ["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin"   # the service's exact PATH
    try:
        ids, fb, err = asyncio.run(turns.fetch_list_cmd(list_cmd, 20, 0))  # ttl 0 → always re-runs
    finally:
        if old_path is not None:
            os.environ["PATH"] = old_path
    check("gemini live: list_cmd works under bare service PATH", err is None, f"err={err!r} cmd={list_cmd!r}")
    # Do NOT pin exact catalog slugs — the user's gemini CLI catalog drifts (3.8 -> 4.x
    # generation broke the old hardcoded pin 2026-12-29). Assert STRUCTURE only:
    # a real gemini-family slug set, decent size.
    check("gemini live: real slugs come back",
          len(ids) >= 10 and any(i.startswith("gemini") for i in ids)
          and all("-" in i for i in ids), f"ids={ids!r}")


def test_openai_tsv_helper():
    """bridge/scripts/openai_models_tsv.py — keyed /v1/models → TSV; wrong key → nonzero.
    Hermetic: fake auth server on a random port + tmp dotenv (no live box, no real .env)."""
    import http.server
    import subprocess
    import threading

    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get("Authorization") != "Bearer fake-key-123":
                self.send_response(401); self.end_headers(); self.wfile.write(b'{"error":"bad key"}')
                return
            self.send_response(200); self.end_headers()
            self.wfile.write(json.dumps({"data": [
                {"id": "test-model-a", "display_name": "Test Model A"},
                {"id": "test-model.b", "description": "desc only"},
                {"id": ""},
            ]}).encode())
        def log_message(self, format, *args):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_address[1]}/v1/models"
    try:
        with tempfile.TemporaryDirectory() as td:
            dotenv = os.path.join(td, ".env")
            with open(dotenv, "w") as f:
                f.write("OTHER_VAR=ignore\nFAKE_KEY=fake-key-123\n")
            script = str(HERE / "bridge" / "scripts" / "openai_models_tsv.py")
            ok = subprocess.run(["/usr/bin/python3", script, url, "FAKE_KEY", dotenv],
                                capture_output=True, text=True, timeout=30)
            check("helper: TSV out on valid key",
                  ok.returncode == 0 and ok.stdout.strip() == "test-model-a\tTest Model A\ntest-model.b\tdesc only",
                  f"rc={ok.returncode} out={ok.stdout!r} err={ok.stderr!r}")
            bad = subprocess.run(["/usr/bin/python3", script, url, "FAKE_KEY",
                                  os.path.join(td, "missing.env")],
                                 capture_output=True, text=True, timeout=30)
            check("helper: missing dotenv → nonzero, no stdout", bad.returncode != 0 and bad.stdout == "",
                  f"rc={bad.returncode} out={bad.stdout!r}")
            # wrong key: point at the same server via a dotenv with a bad value
            with open(dotenv, "w") as f:
                f.write("FAKE_KEY=wrong\n")
            wrong = subprocess.run(["/usr/bin/python3", script, url, "FAKE_KEY", dotenv],
                                   capture_output=True, text=True, timeout=30)
            check("helper: 401 → nonzero, error on stderr", wrong.returncode != 0
                  and wrong.stdout == "" and "401" in wrong.stderr,
                  f"rc={wrong.returncode} out={wrong.stdout!r} err={wrong.stderr!r}")
    finally:
        srv.shutdown()


def test_yaml_wiring():
    """The picker rows must MIRROR each agent's real provider routing (the field bug: YAMLs
    had drifted to a 2026-10 topology while the agent configs moved to Infernix on .102)."""
    import yaml
    h = yaml.safe_load((HERE / "bridge" / "backends" / "hermes.yaml").read_text())
    src = {s["provider"]: s for s in h["models"]["sources"]}
    check("hermes yaml: infernix is a keyed list_cmd now (not from_cache)",
          src["infernix"].get("list_cmd", "").rstrip().endswith(".env") and "INFERNIX_API_KEY " in src["infernix"]["list_cmd"]   # path-agnostic assertion: the YAML carries the LOCAL install path; the contract is "keyed fetch that sources .env"
          and "openai_models_tsv.py" in src["infernix"]["list_cmd"]
          and ":1234/v1/models" in src["infernix"]["list_cmd"]   # port+endpoint contract; no shipped LAN topology
          and not src["infernix"].get("from_cache"),
          f"src={src['infernix']!r}")
    check("hermes yaml: infernix has no auto_load (no load API on infernix)",
          not src["infernix"].get("auto_load") and not src["infernix"].get("load_url"),
          f"src={src['infernix']!r}")
    check("hermes yaml: lmstudio2 points at the real 5080 box (.2.102), not the dead MacBook",
          src["lmstudio2"].get("live_url", "").endswith(":1234/api/v1/models"),
          f"src={src['lmstudio2']!r}")
    o = yaml.safe_load((HERE / "bridge" / "backends" / "opencode.yaml").read_text())
    osrc = {s["provider"]: s for s in o["models"]["sources"]}
    check("opencode yaml: lmstudio key kept (that's what --provider must send) but keyed fetch",
          osrc["lmstudio"].get("list_cmd", "").rstrip().endswith(".env") and "INFERNIX_API_KEY " in osrc["lmstudio"]["list_cmd"]   # path-agnostic (see above)
          and "openai_models_tsv.py" in osrc["lmstudio"]["list_cmd"]
          and osrc["lmstudio"].get("label") == "Infernix (.102)",
          f"src={osrc['lmstudio']!r}")
    check("opencode yaml: no auto_load on the infernix row",
          not osrc["lmstudio"].get("auto_load") and not osrc["lmstudio"].get("load_url"),
          f"src={osrc['lmstudio']!r}")


def main():
    print("tests_cloud_models.py — v0.9.76 cloud model selector")
    test_static_catalog_real_yaml()
    test_list_cmd_parses_tsv_and_drops_prose()
    test_list_cmd_failure_degrades()
    test_list_cmd_ttl_cache()
    test_gemini_list_cmd_under_service_path()
    test_openai_tsv_helper()
    test_yaml_wiring()
    test_claude_argv()
    test_claude_effort_argv()
    test_build_command_effort()
    test_catalog_exposes_effort()
    test_agy_argv()
    print(f"\n{PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()

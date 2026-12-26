#!/usr/bin/env python3
"""Hapi Chrome Bridge — turn backends (Phase 6: agent-agnostic core).

The bridge's chat layer sits behind a small contract so the relay itself never
knows which agent answers panel chat. Backends live in bridge/backends/:

    <name>.yaml   declarative backend — command template + stream rules + session SQL.
                  The common case: adding an agent = one file, zero Python.
    <name>.py     escape hatch for genuinely weird agents — a module defining a
                  TurnBackend subclass (class `Backend`, or the only subclass present).

Select with env TURN_BACKEND=hermes (default). Unknown value fails fast at boot.

Hermes itself runs through backends/hermes.yaml (Phase 6 Slice C dogfood): the YAML
encodes the exact Phase 2 behavior that used to live in server.py, then in a Python
class — zero behavior change either time. Format reference: backends/README.md.

Normalized emit kinds (the ONLY vocabulary between backend and relay):
    ("status", phase="thinking"|"tool", tool=name|None)
    ("tool_start", tool=..., brief=...)
    ("tool_done", tool=..., duration_ms=..., is_error=bool, output=str)
    ("text", delta=...)          # empty deltas are dropped at the seam (invariant)
A `done` emit is terminal: pump_stream returns (final_text | None, session_id | None).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import sqlite3
import sys
import time
from abc import ABC, abstractmethod
from pathlib import Path

log = logging.getLogger("hapi-bridge")

# v0.9.76: in-process TTL cache for list_cmd catalog sources (e.g. `agy models` — a live
# network fetch that must not run on every catalog request). cmd → (monotonic_ts, ids).
_LIST_CMD_CACHE: dict[str, tuple[float, list[str]]] = {}

BACKENDS_DIR = Path(__file__).resolve().parent / "backends"


class TurnBackend(ABC):
    """Contract between the bridge relay and whatever agent answers panel chat."""

    name: str = "abstract"
    frames: list[str] = []          # indicator kaomoji/frames for chat_status
    frame_tick_ms: int = 2500       # tick interval for those frames
    source_tag: str = ""            # tag marking bridge-owned sessions in the store

    @abstractmethod
    def build_command(self, session: str, prompt: str, model: dict | None = None) -> list[str]:
        """argv for one turn. v0.9.32: optional ``model`` = {"provider", "id"} picked in the
        panel's model selector; backends without a models section ignore it (byte-exact argv)."""

    def gateway_lock_path(self) -> Path | None:
        """Optional capability (v0.9.43): path to this backend's agent-daemon lock file, so stop/steer
        can signal the daemon itself — not just the CLI client. Needed when the CLI is only a WS
        client of a long-lived multiplexed gateway (hermes -p profiles): killing the client alone
        leaves in-flight turns running orphaned inside it. None = nothing extra to stop."""
        return None

    def find_session_id(self, session_name: str) -> "str | None":
        """Optional capability (v0.9.44): resolve a task name to the agent's stored session id, so
        stop/steer can target the in-flight turn precisely inside the runtime. None = no such store."""
        return None

    def interrupt_turn(self, session_id: str) -> bool:
        """Optional capability (v0.9.44): ask the agent runtime to cancel an in-flight turn IMMEDIATELY
        (hermes: gateway session.interrupt RPC — what its own Stop button uses). True iff confirmed.
        Blocking — callers run it off the event loop. False = caller falls back to daemon-kill."""
        return False

    def model_catalog(self):
        """Optional capability (v0.9.32) — what the panel's model picker offers.

        None = this backend has no model selection (the panel hides the picker entirely —
        core stays dumb). Backends that support it return {"providers": [{"provider",
        "label", "models": [ids], "live"?}, ...], "default": {"provider", "model"} | None}.
        May be a coroutine (live fetches); the relay awaits when needed."""
        return None

    def prepare_turn(self, model: dict | None, session: str = "") -> "str | None":
        """Optional capability (v0.9.34 M3) — pre-spawn hook for the picked model, e.g. LM Studio
        auto-loading an unloaded model before the turn starts. Return an error string to abort the
        turn, or None to proceed. May be a coroutine; the relay awaits when needed. On success may
        rewrite model["id"] to the box's canonical loadable id (stale client picks self-heal)."""
        return None

    @abstractmethod
    def spawn_env(self, name: str) -> dict: ...

    @abstractmethod
    async def pump_stream(self, proc, emit) -> tuple[str | None, str | None]: ...

    # ---- durable session store (agent-specific; hermes = ~/.hermes/state.db) ----
    @abstractmethod
    def list_sessions(self) -> list[tuple[str, str]]: ...

    @abstractmethod
    def find_session_by_title(self, name: str) -> str | None: ...

    @abstractmethod
    def get_history(self, sid: str, limit: int = 40) -> list[dict]: ...

    @abstractmethod
    def rename_session(self, sid: str, new_title: str) -> tuple[bool, str]: ...

    @abstractmethod
    def archive_and_hide(self, name: str, sid: str) -> tuple[bool, str]: ...


# ---------------------------------------------------------------------------
# Declarative (YAML) backend — Phase 6 Slice C
# ---------------------------------------------------------------------------

def _extract(ev: dict, expr):
    """Evaluate one map expression against a parsed event.

    Grammar: non-empty string = field reference with optional transforms
        "name"             -> ev.get("name")
        "output[:200]"     -> str of the field truncated to 200 (missing/None -> "")
        "input|json[:160]" -> json.dumps(...)[:160] when the field is a dict, else ""
        "$tool"            -> explicit string literal ("tool") — for constants that
                              would otherwise be read as field names
    bool/int/float/list/dict values are literals (passed through as-is);
    empty string = empty literal.
    """
    if not isinstance(expr, str):
        return expr                        # literal (bool/int/float/list/dict)
    if expr == "":
        return ""                          # empty literal
    if expr.startswith("$"):
        return expr[1:]                    # explicit string literal

    field, pipe, transform = expr.partition("|")

    def _slice(s):
        """Strip a trailing [N] / [:N] from s -> (rest, limit|None)."""
        if s.endswith("]") and "[" in s:
            open_idx = s.rfind("[")
            inner = s[open_idx + 1:-1].lstrip(":")
            if inner.isdigit():
                return s[:open_idx], int(inner)
        return s, None

    field, limit = _slice(field)
    val = ev.get(field)

    if not pipe:
        if limit is None:
            return val                     # plain field reference (raw value)
        out = str(val) if val is not None else ""   # sliced -> string form
        return out[:limit]

    do_json = transform.startswith("json")
    t, tlimit = _slice(transform[4:] if do_json else transform)
    lim = tlimit if tlimit is not None else limit
    if do_json:
        # hermes quirk preserved exactly: only dicts get dumped; anything else -> ""
        out = json.dumps(val, ensure_ascii=False) if isinstance(val, dict) else ""
    else:
        out = str(val) if val is not None else ""
    return out[:lim] if lim is not None else out


class _StreamRule:
    """One `when`/`emits` entry from the YAML stream.rules list."""

    def __init__(self, spec: dict):
        self.when = {k: v for k, v in (spec.get("when") or {}).items()}
        self.emits = [e if isinstance(e, dict) else {"kind": e} for e in spec.get("emits", [])]

    def matches(self, ev: dict) -> bool:
        return all(v == "*" or ev.get(k) == v for k, v in self.when.items())


def _parse_models(data) -> tuple[list[str], set[str]]:
    """v0.9.34 M3: parse a models listing into (ids, loaded_ids).

    Handles both shapes LM Studio serves: the native v1 API ({models:[{key, loaded_instances,
    type}]}) where load state is explicit, and the OpenAI-compat /v1/models ({data:[{id}]})
    where everything listed is loaded by definition. Non-chat types (embeddings/rerankers)
    are excluded — the picker is for models that can answer."""
    if not isinstance(data, dict):
        return [], set()
    ids: list[str] = []
    loaded: set[str] = set()
    for m in data.get("models") or []:
        if not isinstance(m, dict):
            continue
        mid = str(m.get("key") or m.get("id") or "").strip()   # v0.9.35: bare key for load+/-m; variants are LM Studio's internal quant selection
        if not mid:
            continue
        t = str(m.get("type") or "llm").lower()
        if t in ("embeddings", "embedding", "reranker"):
            continue
        ids.append(mid)
        if m.get("loaded_instances"):
            loaded.add(mid)
    if not ids:   # OpenAI-compat shape — every listed model is currently loaded
        for m in data.get("data") or []:
            if isinstance(m, dict):
                mid = str(m.get("id") or "").strip()
                if mid:
                    ids.append(mid)
                    loaded.add(mid)
    return sorted(ids), loaded


def _load_auto_config(path_str: str) -> list[tuple[str, str, list[str]]]:
    """v0.9.56: parse an agent's OWN provider config for the picker — no per-machine source lists.

    Two known shapes (auto-detected):
      opencode.json  → {"provider": {name: {name?, models: {id: …}}}, "model": "prov/id"}
                       (V1 uses singular 'provider'; newer builds may use 'providers')
      hermes cache   → {prov: {models: […], at, fp}} — same file as from_cache
    Returns [(provider, label_or_empty, sorted_model_ids)]; unreadable/unknown shape -> []."""
    try:
        p = Path(os.path.expanduser(str(path_str)))
        if not p.exists():
            return []
        d = json.loads(p.read_text(encoding="utf-8"))
    except Exception as e:
        log.warning("auto_config unreadable (%s): %s", path_str, e)
        return []
    if not isinstance(d, dict):
        return []
    out: list[tuple[str, str, list[str]]] = []
    prov_map = d.get("provider") or d.get("providers")
    if isinstance(prov_map, dict):   # opencode shape
        for pk, pv in prov_map.items():
            if not isinstance(pv, dict):
                continue
            models = pv.get("models")
            ids = sorted(str(k) for k in (models.keys() if isinstance(models, dict) else (models or [])))
            out.append((str(pk), str(pv.get("name") or ""), ids))
        return out
    # hermes-cache shape fallback: {prov: {models: [...]}}
    for pk, pv in d.items():
        if not isinstance(pv, dict):
            continue
        ids = sorted(str(x) for x in (pv.get("models") or []) if isinstance(x, str))
        out.append((str(pk), "", ids))
    return out


async def fetch_list_cmd(cmd: str, timeout_s: float, ttl_s: int) -> tuple[list[str], list[str], str | None]:
    """v0.9.76: run a model-list command (e.g. `agy models`) → (ids, [], error|None).

    Lines parse as `slug<TAB|space>label`; a slug must be bare [A-Za-z0-9._-]+ WITH at least
    one `-` or `.` — real slugs always have them (gemini-3.8-flash-low, claude-opus-5-5,
    gpt-oss-120b-medium), so prose lines ("Fetching available models...") never sneak in.
    TTL-cached in-process (_LIST_CMD_CACHE); failure/timeout/empty degrades to
    ([], None) with an error string — same fail-open contract as a dead live_url box.
    """
    now = time.monotonic()
    hit = _LIST_CMD_CACHE.get(cmd)
    if hit is not None and now - hit[0] < ttl_s:
        return sorted(hit[1]), [], None
    try:
        proc = await asyncio.create_subprocess_shell(
            cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    except Exception as e:
        return [], [], str(e)[:120]
    try:
        # the timeout must bound the WHOLE run — wrapping only spawn() leaves communicate()
        # unbounded (a `sleep 10` would run to completion past the limit).
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        return [], [], f"list cmd timeout ({timeout_s:g}s)"
    if proc.returncode != 0:
        return [], [], f"list cmd exit {proc.returncode}"
    ids: list[str] = []
    for line in out.decode("utf-8", "replace").splitlines():
        cols = line.strip().split(None, 1)
        if len(cols) < 2:
            continue
        slug = cols[0]
        if slug.replace(".", "").replace("-", "").replace("_", "").isalnum() and ("-" in slug or "." in slug):
            ids.append(slug)
    if not ids:
        return [], [], "list cmd returned no models"
    _LIST_CMD_CACHE[cmd] = (now, ids)
    return sorted(ids), [], None


class ConfigTurnBackend(TurnBackend):
    """YAML-driven backend — executes a bridge/backends/<name>.yaml definition.

    kind: cli (v1). The relay spawns the process with start_new_session; HAPI_TASK is
    always stamped into its env so tab-lease attribution keeps working for any agent."""

    def __init__(self, cfg_path: Path, on_event=None) -> None:
        import yaml   # PyYAML — present on the Pi (checked 2026-10-20)
        self.cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
        if not isinstance(self.cfg, dict):
            raise SystemExit(f"{cfg_path}: backend file must be a mapping")
        self.name = str(self.cfg.get("name", cfg_path.stem))
        # v0.9.45 multi-agent: `picker: false` keeps a backend LOADED (routable by registry stamp /
        # TURN_BACKEND) but out of the panel's agent picker — e.g. parked transports while an upstream
        # issue is open (the hermes-gateway one folded into name:hermes at lock-down, 2026-10-24). Default true = visible.
        self.picker_visible = bool(self.cfg.get("picker", True))
        # v0.9.58: `cloud: true` marks an ONLINE agent (Anthropic cloud etc.) so the panel picker +
        # popup attach menu can show a ☁ next to it; local agents (hermes/opencode on LM Studio) stay unmarked.
        self.cloud = bool(self.cfg.get("cloud", False))

        kind = str(self.cfg.get("kind", "cli"))
        if kind != "cli":
            raise SystemExit(f"TURN_BACKEND={self.name!r}: kind {kind!r} not implemented (v1 is cli-only)")
        self.kind = kind

        # identity for the thinking indicator
        self.frames = [str(f) for f in self.cfg.get("frames", [])]
        self.frame_tick_ms = int(self.cfg.get("frame_tick_ms", 2500))
        self.source_tag = str(self.cfg.get("source_tag", ""))

        # spawn
        bin_name = str(self.cfg["binary"])
        fallback = self.cfg.get("binary_fallback")
        self.bin_path = shutil.which(bin_name) or (str(fallback) if fallback else None)
        if not self.bin_path:
            raise SystemExit(f"TURN_BACKEND={self.name!r}: binary {bin_name!r} not found on PATH and no binary_fallback set")
        self.command_template = [str(a) for a in self.cfg.get("command", [])]
        # Portability: a relative runner path in the YAML resolves against the repo root (backends/ → bridge/ → repo),
        # so one file works from any CWD. Absolute paths and unresolvable relatives pass through untouched.
        if self.command_template and not os.path.isabs(self.command_template[0]):
            cand = cfg_path.resolve().parents[2] / self.command_template[0]
            if cand.is_file():
                self.command_template[0] = str(cand)

        # v0.9.32: optional model-selection capability (panel picker). Declared in YAML, so a
        # backend without it never shows the button; core stays dumb.
        self.models_cfg = self.cfg.get("models") or {}
        # v0.9.34 M3: optional async callback (kind, **kw) — the relay uses it for panel feedback
        # while an auto-load is in flight ("model_loading"). None = silent backends stay silent.
        self.on_event = on_event

        # stream parsing
        stream = self.cfg.get("stream") or {}
        self.line_format = str(stream.get("line_format", "json"))
        self.rules = [_StreamRule(r) for r in stream.get("rules", [])]

        # session store
        sess = self.cfg.get("sessions") or {}
        skind = str(sess.get("kind", "none"))
        if skind not in ("sqlite", "none"):
            raise SystemExit(f"TURN_BACKEND={self.name!r}: sessions.kind {skind!r} unsupported (v1: sqlite|none)")
        self.sess_kind = skind
        if skind == "sqlite":
            self.state_db = Path(os.path.expanduser(str(sess["path"])))
            self.queries = dict(sess.get("queries") or {})
            for q in ("list", "find_by_title", "history", "rename", "archive_hide"):
                if q not in self.queries:
                    raise SystemExit(f"TURN_BACKEND={self.name!r}: sessions.queries.{q} missing")
            self.archive_table = str(sess.get("table", "sessions"))
            self.archive_title_tpl = str(sess.get("archive_hide_title", "{name} (deleted)"))

    def gateway_lock_path(self) -> Path | None:
        """v0.9.43: path to this backend's hermes GATEWAY daemon lock (pid + boot start time).

        Since -p profile routing (v0.9.42), the CLI is only a CLIENT of a per-home multiplexed
        gateway — SIGTERM'ing the client leaves in-flight turns running inside the daemon
        (orphaned work: keeps consuming LM Studio and blocks new messages on that session;
        2026-10-22 T6 incident = stopped turn ran orphaned for 9 min / 41 API calls). Stop must
        signal the daemon too. None = backend has no such daemon (other agents unaffected).

        v0.9.44: now the FALLBACK path — primary stop is interrupt_turn() (session.interrupt RPC),
        because SIGTERM triggers a graceful DRAIN that waits for the in-flight turn to finish
        naturally (3 min observed) before new messages can attach."""
        p = self.cfg.get("gateway_lock")
        return Path(os.path.expanduser(str(p))) if p else None

    def find_session_id(self, session_name: str) -> "str | None":
        """v0.9.44: task name -> stored session id via the backend's own sessions store (read-only)."""
        if self.sess_kind != "sqlite" or not self.queries.get("find_by_title"):
            return None
        try:
            con = sqlite3.connect(f"file:{self.state_db}?mode=ro", uri=True, timeout=2)
            row = con.execute(self.queries["find_by_title"], (session_name,)).fetchone()
            con.close()
            return str(row[0]) if row else None
        except Exception:
            return None

    def interrupt_turn(self, session_id: str) -> bool:
        """v0.9.44: cancel the in-flight turn inside hermes via its gateway's session.interrupt RPC —
        what hermes' own Stop button uses. Immediate (no drain), leaves the daemon warm so the next
        message starts instantly. Runs bridge/hermes_interrupt.py with HERMES_HOME pointed at this
        backend's profile home; True iff it confirms status=interrupted."""
        helper = self.cfg.get("interrupt_helper")
        home = self.cfg.get("hermes_home")
        if not helper or not home:
            return False   # no interrupt path declared (base default) — caller falls back to daemon-kill
        import subprocess
        helper_path = Path(str(helper)).expanduser()
        if not helper_path.is_absolute():
            helper_path = Path(__file__).resolve().parent / helper_path   # bridge/ — the script sits next to this module
        env = dict(os.environ, HERMES_HOME=os.path.expanduser(str(home)))
        try:
            r = subprocess.run([sys.executable, str(helper_path), session_id],
                               capture_output=True, text=True, timeout=10, env=env)
        except Exception as e:
            print(f"[bridge] interrupt helper error for {session_id}: {e}")
            return False
        if r.returncode != 0:
            print(f"[bridge] interrupt helper rc={r.returncode} for {session_id}: {(r.stderr or r.stdout).strip()[:200]}")
        return r.returncode == 0

    # ---- turn lifecycle ----
    def effort_levels(self) -> list[str]:
        """v0.9.77: the backend's whitelisted effort levels (YAML ``models.effort`` values), or [].
        A backend without one (hermes/opencode/gemini) returns [] → no `--effort` flag ever rides,
        even if a stale pick carried effort (only a known level reaches the argv — defense in depth)."""
        effort = (self.models_cfg or {}).get("effort") if isinstance(self.models_cfg, dict) else None
        if not isinstance(effort, list):
            return []
        return [str(e.get("value") or "").strip() for e in effort
                if isinstance(e, dict) and str(e.get("value") or "").strip()]

    def build_command(self, session: str, prompt: str, model: dict | None = None) -> list[str]:
        cmd = [self.bin_path] + [a.format(session=session, prompt=prompt) for a in self.command_template]
        # v0.9.32: panel's model pick → conditional argv flags (no pick = byte-exact legacy command).
        mc = self.models_cfg
        if isinstance(model, dict) and str(model.get("id") or "").strip() and str(mc.get("model_flag") or ""):
            cmd.append(str(mc["model_flag"]))
            cmd.append(str(model["id"]).strip())
            prov = str(model.get("provider") or "").strip()
            if prov and str(mc.get("provider_flag") or ""):
                cmd.append(str(mc["provider_flag"]))
                cmd.append(prov)
        # v0.9.77: effort rides INDEPENDENTLY of the model pick (Claude's "Effort" group). Whitelisted
        # against the backend's YAML levels so only a known level reaches the argv — no pick or an
        # unknown level appends nothing, keeping a no-effort turn byte-exact.
        if isinstance(model, dict):
            effort = str(model.get("effort") or "").strip()
            if effort and str(mc.get("effort_flag") or "") and effort in self.effort_levels():
                cmd.append(str(mc["effort_flag"]))
                cmd.append(effort)
        return cmd

    # ---- v0.9.34 M3: model auto-load (LM Studio native API) ----
    async def _get_json(self, url: str, timeout: float):
        import urllib.request
        def _get():
            req = urllib.request.Request(str(url), headers={"User-Agent": "hapi-chrome-bridge/0.9"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode())
        try:
            return await asyncio.to_thread(_get)
        except Exception:
            return None

    async def _post_load(self, url: str, mid: str, timeout_s: float = 15) -> bool:
        import urllib.request
        def _post():
            body = json.dumps({"model": mid}).encode()
            req = urllib.request.Request(str(url), data=body, method="POST",
                                         headers={"Content-Type": "application/json",
                                                  "User-Agent": "hapi-chrome-bridge/0.9"})
            with urllib.request.urlopen(req, timeout=timeout_s) as r:
                return 200 <= int(getattr(r, "status", 200)) < 300
        try:
            return await asyncio.to_thread(_post)
        except Exception:
            return False

    async def _fetch_models(self, url: str, fallback_url: str = "") -> tuple[list | None, set]:
        """(ids, loaded_ids); ids=None → box unreachable (a turn must not be blocked on catalog flakiness)."""
        for u in filter(None, [url, fallback_url]):
            data = await self._get_json(u, 2.5)
            if data is None:
                continue
            return _parse_models(data)
        return None, set()

    async def _default_model(self) -> dict | None:
        """v0.9.41 M3b: the profile default from models.config_file → {"provider", "model"} or None."""
        cfgf = self.models_cfg.get("config_file")
        if not cfgf:
            return None
        try:
            import yaml as _yaml
            p = Path(os.path.expanduser(str(cfgf)))
            if not p.exists():
                return None
            c = _yaml.safe_load(p.read_text(encoding="utf-8")) or {}
            m = (c or {}).get("model") or {}
            if isinstance(m, dict) and str(m.get("default") or "").strip():
                return {"provider": str(m.get("provider") or ""), "model": str(m["default"]).strip()}
        except Exception as e:
            log.warning("prepare_turn: config file unreadable (%s)", e)
        return None

    async def prepare_turn(self, model: dict | None, session: str = "") -> "str | None":
        """v0.9.35: pre-spawn hook — auto-load an unloaded LM Studio model before the turn starts.
        The model id used for load + -m is the BARE KEY (e.g. google/gemma-4-e4b) — LM Studio resolves
        its default quant variant internally. Single-quant models work either way; multi-quant models
        (with variants) are only loadable by bare key."""
        is_default = False
        if not isinstance(model, dict) or not str(model.get("id") or "").strip():
            # v0.9.41 M3b: no explicit pick → resolve the profile default and give it the SAME auto-load
            # protection. Without this a turn whose default model isn't in VRAM hangs silently on LM Studio's
            # on-demand load (no loading frames, no timeout) — observed 2026-10-22 13:02–13:24 (three SIGTERMs).
            d = await self._default_model()
            if not d or not str(d.get("model") or "").strip():
                return None   # no resolvable default → legacy behavior; the agent surfaces its own error
            model = {"id": d["model"], "provider": d.get("provider", "")}
            is_default = True
        prov = str(model.get("provider") or "").strip()
        mid = str(model["id"]).strip()
        src = next((s for s in (self.models_cfg.get("sources") or [])
                    if isinstance(s, dict) and str(s.get("provider") or "") == prov), None)
        if not src or not src.get("auto_load") or not src.get("load_url"):
            return None   # no auto-load capability → let the agent surface its own error
        url = str(src.get("live_url") or "")
        fb = str(src.get("fallback_url") or "")
        _ids, loaded = await self._fetch_models(url, fb)
        if _ids is None:
            return None   # can't reach the box right now — don't block a turn on catalog flakiness
        # v0.9.35 transition guard: a stale client pick may carry a variant id from the hotfix-1 era
        # catalog (e.g. google/gemma-4-e4b@q4_k_m); /load only accepts the bare base key — strip it.
        if mid not in _ids and mid.split("@")[0] in _ids:
            model["id"] = mid.split("@")[0]   # self-heal stale variant pick → bare key (build_command picks it up)
            mid = model["id"]
        if is_default and _ids is not None and mid not in _ids:
            return None   # v0.9.41 M3b: config points at a model no longer on the box — don't block up to load_timeout_s on a load that can never succeed; let hermes surface the real error fast
        if mid in loaded:
            return None   # already loaded → nothing to do (fast path, no load request at all)
        timeout_s = float(self.models_cfg.get("load_timeout_s", 300))
        if self.on_event:
            await self.on_event("model_loading", model=f"{prov}/{mid}", session=session)
        # LM Studio's /load BLOCKS until the model is ready (response carries load_time_seconds).
        # We run it in a background task so we can emit heartbeats every 10s while it's in flight
        # — without them the panel shows "loading" for minutes with no visible activity.
        load_task = asyncio.create_task(self._post_load(str(src["load_url"]), mid, timeout_s=max(60.0, timeout_s)))
        deadline = time.monotonic() + timeout_s
        ok = False
        while time.monotonic() < deadline:
            done, _ = await asyncio.wait([load_task], timeout=10)
            if load_task in done:
                try:
                    ok = load_task.result() is True
                except Exception:
                    ok = False   # task raised (thread failure, etc.) — treat as load failure
                break
            if self.on_event:   # heartbeat every 10s while POST is still blocking
                await self.on_event("model_loading", model=f"{prov}/{mid}", session=session)
        if ok:
            return None   # POST returned → model is loaded ✓
        # our side timed out — the box may still be finishing; poll with heartbeats
        while time.monotonic() < deadline:
            await asyncio.sleep(2)
            _ids, loaded = await self._fetch_models(url, fb)
            if _ids is not None and mid in loaded:
                return None   # loaded ✓ — spawn proceeds
            if self.on_event:
                await self.on_event("model_loading", model=f"{prov}/{mid}", session=session)
        return f"model {mid} did not finish loading on {prov} within {int(timeout_s)}s"

    async def model_catalog(self):
        """v0.9.32: assemble the picker catalog from YAML-declared sources.

        live_url   → GET an OpenAI-compat /v1/models (LM Studio boxes — only loaded models
                     appear, which is exactly what can run).
        from_cache → read hermes' own provider_models_cache.json — the SAME file Hermes
                     Desktop's picker reads, so lists always match.
        static     → hardcoded model list (v0.9.76; cloud agents whose CLI has no list cmd).
        list_cmd   → run the agent's own list command, e.g. `agy models` (v0.9.76); TSV
                     slug+label lines, first column = model id; TTL-cached; fail-open.
        """
        mc = self.models_cfg
        if not isinstance(mc, dict) or not mc.get("sources"):
            return None
        cache: dict = {}
        cf = mc.get("cache_file")
        if cf:
            try:
                p = Path(os.path.expanduser(str(cf)))
                if p.exists():
                    loaded = json.loads(p.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        cache = loaded
            except Exception as e:
                log.warning("model catalog: cache file unreadable (%s)", e)

        async def fetch_live(url: str, fallback_url: str = ""):
            # v0.9.34 M3: primary URL first (LM Studio native /api/v1/models — full catalog WITH load
            # state), then the OpenAI-compat /v1/models (loaded only) for older builds.
            for u in filter(None, [url, fallback_url]):
                data = await self._get_json(u, 2.5)   # 2.5s: a dead box (asleep MacBook) must not drag the whole catalog past the panel's wait window
                if data is None:
                    continue
                ids, loaded = _parse_models(data)
                return ids, sorted(loaded), None
            return [], [], "unreachable"

        providers: list[dict] = []
        pending: list[tuple[dict, object]] = []
        seen_provs: set[str] = set()
        for src in mc["sources"]:
            if not isinstance(src, dict):
                continue
            prov = str(src.get("provider") or "").strip()
            if not prov:
                continue
            if prov == "auto":
                # v0.9.56: enumerate the agent's OWN provider config — the picker shows whatever
                # that agent has set up, no per-machine source list in the YAML. from_cache expands
                # every key of cache_file; auto_config parses an agent config file (opencode.json /
                # hermes-cache shape). Explicit sources listed alongside still win over duplicates.
                if src.get("from_cache"):
                    for pk, pv in sorted(cache.items()):
                        if pk in seen_provs:
                            continue
                        c = pv if isinstance(pv, dict) else {}
                        providers.append({"provider": pk, "label": str(c.get("label") or pk),
                                          "models": sorted(str(x) for x in (c.get("models") or []) if isinstance(x, str)),
                                          "live": False})
                        seen_provs.add(pk)
                elif mc.get("auto_config"):
                    for pk, label, ids in _load_auto_config(mc["auto_config"]):
                        if pk in seen_provs:
                            continue
                        providers.append({"provider": pk, "label": label or pk, "models": ids, "live": False})
                        seen_provs.add(pk)
                continue
            entry = {"provider": prov, "label": str(src.get("label") or prov), "models": [], "live": False}
            url = src.get("live_url")
            if url:
                pending.append((entry, fetch_live(str(url), str(src.get("fallback_url") or ""))))
            elif src.get("from_cache"):
                c = cache.get(prov) or {}
                entry["models"] = sorted(str(x) for x in (c.get("models") or []) if isinstance(x, str))
            elif src.get("static"):
                # v0.9.76: hardcoded model list — cloud agents whose CLI has no list command
                # (claude). Entries must be exact CLI slugs; a bad one fails LOUDLY in the
                # CLI ("Model 'x' not found"), never silently. No I/O, instant.
                entry["models"] = sorted(str(x) for x in (src.get("static") or []) if isinstance(x, str))
            elif src.get("list_cmd"):
                # v0.9.76: live model list from the agent's own CLI (gemini → `agy models`, TSV
                # slug+label). TTL-cached in-process; a failing/empty/timeouted command degrades
                # to an empty entry with an error — same fail-open contract as live_url.
                pending.append((entry, fetch_list_cmd(str(src["list_cmd"]),
                                                      float(src.get("list_timeout_s") or 20),
                                                      int(src.get("list_cache_ttl_s") or 3600))))
            providers.append(entry)
            seen_provs.add(prov)
        results = await asyncio.gather(*(co for _, co in pending), return_exceptions=True)
        for (entry, _co), res in zip(pending, results):
            if isinstance(res, Exception):
                entry["error"] = str(res)[:120]
            else:
                ids, loaded_ids, err = res
                entry["models"] = ids
                entry["loaded"] = loaded_ids   # v0.9.34 M3: panel marks these ready-to-run (green dot)
                entry["live"] = True
                if err:
                    entry["error"] = err
        default = await self._default_model()   # v0.9.41 M3b: shared with prepare_turn's no-pick path (was inline here)
        catalog = {"providers": providers, "default": default}
        # v0.9.77: effort levels (claude-only) → the panel's 3rd picker group. A backend without an
        # `effort` section omits the key → no Effort group renders for it.
        if self.effort_levels():
            catalog["effort"] = {
                "flag": str(mc.get("effort_flag") or ""),
                "levels": [
                    {"value": str(e.get("value") or "").strip(),
                     "label": str(e.get("label") or e.get("value") or ""),
                     "note": str(e.get("note") or "")}
                    for e in (mc.get("effort") or [])
                    if isinstance(e, dict) and str(e.get("value") or "").strip()
                ],
            }
        return catalog

    def spawn_env(self, name: str) -> dict:
        env = {**os.environ, "HAPI_TASK": name}   # bridge invariant: tab-lease attribution
        # v0.9.61 (Kirk I6): the agent's shell gets the SAME interpreter that runs the bridge — on PEP 668
        # distros the system python lacks websockets/PyYAML, so a bare `python3 bridge/hapi_cli.py` in the
        # workspace docs died mid-turn. Runners name $HAPI_PY (falling back to their own sys.executable).
        env["HAPI_PY"] = sys.executable or "python3"
        extra = self.cfg.get("env") or {}
        for k, v in extra.items():
            env[str(k)] = str(v).format(task=name) if isinstance(v, str) else str(v)
        return env

    async def pump_stream(self, proc, emit) -> tuple[str | None, str | None]:
        """Read the agent's stdout; translate through stream.rules into normalized events.

        Returns (authoritative final text or None — caller falls back to joined
        deltas — and the session_id from the terminal `done` event)."""
        result_text: str | None = None
        sid: str | None = None
        async for raw in proc.stdout:
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            ev = None
            if self.line_format == "json":
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue   # non-JSON noise (banners, warnings) — ignore
                if not isinstance(ev, dict):
                    continue
            else:  # text: the whole line is a delta
                await emit("text", delta=line)
                continue
            for rule in self.rules:
                if not rule.matches(ev):
                    continue
                for e in rule.emits:
                    kind = str(e.get("kind"))
                    m = {k: _extract(ev, v) for k, v in (e.get("map") or {}).items()}
                    if kind == "text":
                        d = m.get("delta", "")
                        if d:
                            await emit("text", delta=d)   # empty deltas never cross the seam
                    elif kind == "done":
                        result_text = m.get("final_text") or None
                        sid = m.get("session_id")
                        return result_text, sid           # terminal — stop reading immediately
                    else:
                        await emit(kind, **m)             # status / tool_start / tool_done
                break   # first matching rule wins (all of its emits fire); unmatched lines ignored
        return result_text, sid

    # ---- durable session store ----
    def _connect(self, mode: str = "ro"):
        return sqlite3.connect(f"file:{self.state_db}?mode={mode}", uri=True, timeout=2)

    def list_sessions(self) -> list[tuple[str, str]]:
        if self.sess_kind != "sqlite":
            return []
        try:
            db = self._connect("ro")
            rows = db.execute(self.queries["list"], (self.source_tag,)).fetchall()
            db.close()
            return [(sid, title) for sid, title in rows]
        except sqlite3.Error as e:
            log.warning("%s list_sessions failed: %s", self.name, e)
            return []

    def find_session_by_title(self, name: str) -> str | None:
        if self.sess_kind != "sqlite":
            return None
        try:
            db = self._connect("ro")
            row = db.execute(self.queries["find_by_title"], (name,)).fetchone()
            db.close()
            return row[0] if row else None
        except sqlite3.Error:
            return None

    def get_history(self, sid: str, limit: int = 40) -> list[dict]:
        if self.sess_kind != "sqlite":
            return []
        try:
            db = self._connect("ro")
            rows = db.execute(self.queries["history"], (sid, limit)).fetchall()
            db.close()
        except sqlite3.Error as e:
            log.warning("%s get_history failed for %s: %s", self.name, sid, e)
            return []
        # normalized shape (invariant): role/content/timestamp columns, newest-first -> oldest-first
        return [{"role": r[0], "text": r[1], "ts": round(r[2], 3) if r[2] else None}
                for r in reversed(rows)]

    def rename_session(self, sid: str, new_title: str) -> tuple[bool, str]:
        if self.sess_kind != "sqlite":
            return False, "backend has no session store"
        try:
            db = self._connect("rw")
            cur = db.execute(self.queries["rename"], (new_title, sid))
            db.commit()
            db.close()
            if cur.rowcount == 0:
                raise sqlite3.OperationalError("session row not found")
            return True, ""
        except sqlite3.Error as e:
            return False, str(e)

    def archive_and_hide(self, name: str, sid: str) -> tuple[bool, str]:
        """Soft-delete: archive + title-hide (re-typing the same message must not
        resurrect a deleted conversation). The auto_archived column is probed once —
        older store schemas fall back to sessions.queries.archive_hide_fallback."""
        if self.sess_kind != "sqlite":
            return False, "backend has no session store"
        try:
            db = self._connect("rw")
            sql = self.queries["archive_hide"]
            fb = self.queries.get("archive_hide_fallback")
            if fb:
                cols = {r[1] for r in db.execute(f"PRAGMA table_info({self.archive_table})").fetchall()}
                if "auto_archived" not in cols:
                    sql = fb
            cur = db.execute(sql, (self.archive_title_tpl.format(name=name), sid))
            db.commit()
            db.close()
            if cur.rowcount > 0:
                return True, "archived + hidden from resume"
            return True, "removed from panel"
        except sqlite3.Error as e:
            return False, str(e)


def _load_py_backend(py: Path) -> TurnBackend:
    """Escape-hatch loader for backends/<name>.py (must define class Backend)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location(f"hapi_turn_backend_{py.stem}", py)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    cls = getattr(mod, "Backend", None)
    if cls is None:
        subs = [c for n, c in vars(mod).items()
                if not n.startswith("_") and isinstance(c, type)
                and issubclass(c, TurnBackend) and c is not TurnBackend]
        if len(subs) != 1:
            raise SystemExit(f"backends/{py.stem}.py must define class Backend (found {len(subs)} TurnBackend subclasses)")
        cls = subs[0]
    return cls()


def make_backend(on_event=None) -> TurnBackend:
    """Factory — the ONLY place that knows which backends exist.

    Resolution order for TURN_BACKEND=<name>: bridge/backends/<name>.yaml, then
    <name>.py (escape hatch). Unknown name fails fast at boot. v0.9.34 M3: optional
    on_event callback is passed through so the relay can surface backend progress
    (model auto-loads) to the panel."""
    kind = os.environ.get("TURN_BACKEND", "hermes").strip().lower()
    yml = BACKENDS_DIR / f"{kind}.yaml"
    if yml.exists():
        return ConfigTurnBackend(yml, on_event=on_event)
    py = BACKENDS_DIR / f"{kind}.py"
    if py.exists():
        return _load_py_backend(py)
    raise SystemExit(f"unknown TURN_BACKEND={kind!r} — no backends/{kind}.yaml or .py in bridge/backends/")


def make_backends(on_event=None) -> dict[str, TurnBackend]:
    """v0.9.45 multi-agent factory: load EVERY backend in bridge/backends/ so the relay can route
    per-task (each panel task's registry entry names its agent; see server.py Bridge._be).

    TURN_BACKEND still names the DEFAULT agent — new tasks + fallback routing for legacy entries
    without an agent field. It must exist among the loaded set, else boot fails fast. A YAML that
    fails to load also fails boot: a broken definition hiding behind another agent would surface
    as confusing per-turn errors instead of a clear startup message."""
    out: dict[str, TurnBackend] = {}
    for yml in sorted(BACKENDS_DIR.glob("*.yaml")):
        try:
            out[yml.stem] = ConfigTurnBackend(yml, on_event=on_event)
        except Exception as e:
            raise SystemExit(f"backend {yml.name} failed to load: {e}")
    for py in sorted(BACKENDS_DIR.glob("*.py")):
        if py.stem == "__init__" or py.stem in out:   # YAML wins over same-named .py
            continue
        try:
            out[py.stem] = _load_py_backend(py)
        except Exception as e:
            raise SystemExit(f"backend {py.name} failed to load: {e}")
    default = os.environ.get("TURN_BACKEND", "hermes").strip().lower()
    if default not in out:
        raise SystemExit(f"unknown TURN_BACKEND={default!r} — no backends/{default}.yaml or .py in bridge/backends/")
    return out


def model_pick_valid(catalog, provider, mid) -> bool:
    """v0.9.71 hotfix: is the panel's model pick {provider, mid} present in the assembled
    picker catalog? catalog=None → True (catalog unreachable → unverifiable → pass through; a
    flaky catalog fetch must never brick a chat — the model server raises a real error).
    Provider absent from the catalog, or id absent from its models → False: a stale pick from a
    rebranded / engine-migrated box (old unsloth name after the Infernix switch) that the caller
    must drop back to the agent default instead of forwarding verbatim.

    Variant-aware: picks may arrive in LM Studio's variant display form (m-x@q4_k_m); the catalog
    lists BARE keys (v0.9.35: variants are display-only — load and -m ride the bare key), so a
    pick matches when its id OR its bare base key is listed (same @-split as the auto-load path)."""
    if catalog is None:
        return True
    mid = str(mid or "").strip()
    base = mid.split("@")[0]
    for p in catalog.get("providers") or []:
        if not isinstance(p, dict):
            continue
        if str(p.get("provider") or "") != str(provider or ""):
            continue
        models = [str(x).strip() for x in (p.get("models") or [])]
        return mid in models or base in models
    return False

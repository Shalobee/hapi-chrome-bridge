# Turn backends — adding an agent to Hapi Chrome Bridge

The bridge's chat layer is agent-agnostic. Whatever answers panel chat plugs in here.
`TURN_BACKEND=<name>` (env, default `hermes`) selects the backend; resolution order:

1. **`backends/<name>.yaml`** — declarative. The common case: one file, zero Python.
2. **`backends/<name>.py`** — escape hatch for genuinely weird agents. A module defining
   a `TurnBackend` subclass (class named `Backend`, or the only subclass in the file).

After adding a file: restart the service (`systemctl --user restart hapi-bridge.service`)
and set the env var in the unit if it isn't `hermes`. Unknown names fail fast at boot —
the bridge never silently falls back.

## YAML format (kind: cli)

```yaml
name: myagent                 # shown in logs; defaults to the file name
kind: cli                     # v1 supports cli only (http is a follow-on)
binary: myagent               # resolved via which()
binary_fallback: /opt/myagent/bin/myagent   # optional, used when not on PATH
source_tag: hapi              # tag for bridge-owned sessions in the store query

frames: ["⠋", "⠙"]            # thinking-indicator frames (ride chat_status)
frame_tick_ms: 80             # tick interval for those frames

command:                      # argv template; {session} and {prompt} are filled per turn
  - chat
  - --session
  - "{session}"
  - "-q"
  - "{prompt}"

env:                          # optional extra env vars for the process ({task} = task name)
  MYAGENT_TASK: "{task}"      # HAPI_TASK is ALWAYS stamped by the bridge (tab leases)

stream:
  line_format: json           # one JSON event per stdout line | text = whole line is a delta
  rules:                      # first match wins, top to bottom; unmatched lines ignored
    - when: {type: tool_use}  # exact field matches; "*" = any value
      emits:                  # one input event may fire several normalized events
        - {kind: status, map: {phase: "tool", tool: name}}
        - {kind: tool_start, map: {tool: name, brief: "input|json[:160]"}}
    - when: {type: text}
      emits:
        - {kind: text, map: {delta: text}}     # empty deltas are dropped at the seam
    - when: {type: result}
      emits:
        - {kind: done, map: {final_text: text, session_id: id}}   # terminal → stop reading

sessions:                     # durable store; kind: none = registry-only mode (no history)
  kind: sqlite
  path: "~/.myagent/sessions.db"
  table: sessions             # probed for the auto_archived column (archive fallback)
  queries:                    # ? placeholders, in this param order:
    list: "SELECT id, title FROM sessions WHERE archived=0 ORDER BY rowid DESC LIMIT 30"      # [source_tag] if used
    find_by_title: "SELECT id FROM sessions WHERE title=? AND archived=0 LIMIT 1"             # [name]
    history: "SELECT role, content, timestamp FROM messages WHERE session_id=? ORDER BY rowid DESC LIMIT ?"   # [sid, limit]
    rename: "UPDATE sessions SET title=? WHERE id=? AND archived=0"                           # [new_title, sid]; ok iff a row changed
    archive_hide: "UPDATE sessions SET archived = 1, auto_archived = 0, title = ? WHERE id=? AND archived=0"   # [title, sid]
    archive_hide_fallback: "UPDATE sessions SET archived = 1, title = ? WHERE id=? AND archived=0"             # used when `table` lacks auto_archived
  archive_hide_title: "{name} (deleted)"
```

### Map expressions
| Expression | Meaning |
|---|---|
| `"name"` | field reference → `ev.get("name")` |
| `"output[:200]"` | string of the field, truncated; missing → `""` |
| `"input\|json[:160]"` | JSON-dump when the field is a dict (else `""`), truncated |
| `"$tool"` | explicit string literal — for constants that would otherwise be read as field names |
| `true` / `42` / `[...]` | literal value (bools/ints are NOT field refs) |
| `""` | empty-string literal |

### Normalized event kinds (the only vocabulary that crosses the seam)
- `status` — map: `phase` ("thinking"|"tool"), `tool`
- `tool_start` — map: `tool`, `brief`
- `tool_done` — map: `tool`, `duration_ms`, `is_error`, `output` (keep success output empty; the panel renders it in the work log)
- `text` — map: `delta`
- `done` — terminal. map: `final_text` (authoritative reply; empty → bridge falls back to joined deltas), `session_id`

## The .py escape hatch
```python
# backends/weirdagent.py
from turns import TurnBackend   # same dir as server.py at runtime

class Backend(TurnBackend):     # name it `Backend`, or be the only subclass in the file
    name = "weirdagent"
    frames, frame_tick_ms, source_tag = ["…"], 2500, "hapi"
    def build_command(self, session, prompt): ...
    def spawn_env(self, name): return {**__import__("os").environ, "HAPI_TASK": name}
    async def pump_stream(self, proc, emit): ...   # return (final_text|None, sid|None)
    def list_sessions(self): ...                   # or: raise/return [] for registry-only mode
    # + find_session_by_title / get_history / rename_session / archive_and_hide
```

## Optional: model picker capability (`models:`)

A backend MAY declare a `models:` section; without it the panel never shows a model
picker (core stays dumb). When present, the bridge serves a catalog to the panel and
appends argv flags when — and only when — the user picks a model.

```yaml
models:
  model_flag: "-m"            # appended with the picked model id…
  provider_flag: "--provider" # …and its provider (omitted if the pick has none)
  cache_file: "~/.hermes/provider_models_cache.json"   # optional: hermes-maintained per-provider lists ({models:[...], at:<ts>})
  config_file: "~/.hermes/config.yaml"                 # optional: profile default for the "(default)" row (model.default / model.provider)
  auto_config: "~/.config/opencode/opencode.json"      # optional (v0.9.56): agent's own provider config, parsed for `auto` sources
  sources:                    # order here = order in the picker
    - {provider: lmstudio, label: "LM Studio (.102)", live_url: "http://host:port/v1/models"}   # live OpenAI-compat fetch — only LOADED models show
    - {provider: openrouter, label: "OpenRouter", from_cache: true}                            # read from cache_file
    - {provider: auto, from_cache: true}                                                       # v0.9.56: EVERY provider in cache_file
```

- `live_url` sources are fetched on catalog request; a dead URL degrades to an error entry
  (the rest of the picker still works). `from_cache` sources read their provider's entry.
- **`auto` sources (v0.9.56)** — the picker shows whatever THAT AGENT has set up, no per-machine
  list: `{provider: auto, from_cache: true}` expands every key of `cache_file`; bare
  `{provider: auto}` + `auto_config:` parses that file (opencode.json shape — a `provider` map with
  model lists — or hermes-cache shape). Explicit sources listed alongside win over duplicates. The
  shipped public package uses `auto` for both backends; the repo keeps explicit LM Studio entries
  because they carry `live_url` + `auto_load` (pre-turn VRAM load), which auto can't express.
- No pick = byte-exact legacy argv — zero change to the default path.
- The panel's "Refresh Models" re-reads cache + live-fetches; it never shells out to an
  agent CLI (hermes' own refresh is TTY-gated).

## Verification checklist (do this before trusting a new backend)
1. `python3 -m py_compile bridge/server.py bridge/turns.py`
2. Unit: `make_backend()` returns your class; `build_command("t","p")` is the exact argv you expect.
3. Store methods against the agent's REAL store (read-only first).
4. Restart service → send one message from the panel → watch `out/bridge-events.log` for
   `chat_turn_start` … `chat_turn_done rc=0`.

# Hapi Chrome Bridge environment

You are running a chat turn inside **Hapi Chrome Bridge**: the user attaches browser tabs in their real signed-in Chrome, and you can drive them through this bridge. Your working directory contains the bridge CLI (`bridge/`) and these docs.

## Driving attached tabs

Use the bridge CLI:

```bash
python3 bridge/hapi_cli.py status          # bridge + extension connected? gate mode?
python3 bridge/hapi_cli.py list            # attached tabs: tabIds, titles, agents
python3 bridge/hapi_cli.py get_text --tab <id> --max 8000
python3 bridge/hapi_cli.py find --tab <id> --text "Export"     # locate a control by visible text
python3 bridge/hapi_cli.py click --tab <id> --selector "<sel>"   # or --xy x,y for unstyled controls
python3 bridge/hapi_cli.py type  --tab <id> --selector "<sel>" --text "..."
python3 bridge/hapi_cli.py navigate --tab <id> --url https://...
```

`find` returns candidate selectors (shortest text match first) — use those with `click`/`type`. For React/controlled inputs, `type` fires the proper events. More ops (forms, press, eval, wait_for, …) are documented in README.md §Agent CLI reference.

## Rules

- Drive **only** tabs that appear in `list` (attached). A `[Panel context]` line at the end of your prompt names the tab the user is viewing; if it says NOT attached or belongs to another agent, say so instead of guessing a tabId.
- Read-only ops are always fine. State-changing ops may be gated behind an Approve/Reject card — a rejection means the user said no; do not retry the same op.
- If `status` shows `ext_connected: false`, tell the user the extension isn't connected (Hapi options page → bridge URL + token).

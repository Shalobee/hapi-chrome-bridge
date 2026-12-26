#!/usr/bin/env python3
"""v0.9.76: TSV (id<TAB>label) from an OpenAI-compatible /v1/models endpoint.

Used as a `list_cmd` catalog source in backend YAML for boxes whose /v1/models requires
an API key (e.g. Infernix on .102 — a keyless fetch 401s, which is why the picker row
read "unreachable" while the box was online). The key is read from a dotenv file BY
ENV VAR NAME — it is never inlined in the YAML, catalog, or event log.

Usage:  openai_models_tsv.py <url> <env_var_name> [dotenv_path]
Exit:   0 + TSV on stdout; any failure → stderr + nonzero (fetch_list_cmd fails open).
"""
import json
import sys
import urllib.request


def main() -> int:
    if len(sys.argv) < 3:
        print("usage: openai_models_tsv.py <url> <env_var> [dotenv_path]", file=sys.stderr)
        return 2
    url, env_var = sys.argv[1], sys.argv[2]
    dotenv = sys.argv[3] if len(sys.argv) > 3 else None

    key = None
    if dotenv:
        try:
            with open(dotenv, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith(env_var + "="):
                        key = line.split("=", 1)[1].strip()
        except OSError as e:
            print(f"dotenv read failed: {e}", file=sys.stderr)
            return 1
    if not key:
        print(f"{env_var} not found in dotenv", file=sys.stderr)
        return 1

    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.load(r)
    except Exception as e:
        print(f"fetch failed: {e}", file=sys.stderr)
        return 1

    rows = []
    for m in data.get("data", []):
        mid = str(m.get("id") or "").strip()
        if not mid:
            continue
        label = str(m.get("display_name") or m.get("description") or mid).strip()
        rows.append(f"{mid}\t{label}")
    if not rows:
        print("no models in response", file=sys.stderr)
        return 1
    print("\n".join(rows))
    return 0


if __name__ == "__main__":
    sys.exit(main())

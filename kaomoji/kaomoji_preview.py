#!/usr/bin/env python3
"""
Kaomoji state machine — live terminal preview.

Plays a scripted agent session as an ANIMATED kaomoji (one face that
morphs in place on a single line), then drops into interactive mode
where you can trigger any state with a keypress.

Usage:
  python3 kaomoji_preview.py          # normal speed
  python3 kaomoji_preview.py 2        # 2x speed (snappier)

NOTE: run this directly in an interactive terminal — not piped or
redirected — or the in-place animation won't render.
"""
import json, time, sys, os

HERE = os.path.dirname(os.path.abspath(__file__))

# ── ANSI colors per state ────────────────────────────────────────
COLORS = {
    'thinking':   '\033[93m',     # yellow
    'reading':    '\033[96m',     # cyan
    'tool_use':   '\033[94m',     # blue
    'generating': '\033[92m',     # green
    'success':    '\033[1;92m',   # bright green
    'error':      '\033[91m',     # red
    'idle':       '\033[90m',     # dim gray
    'confused':   '\033[95m',     # magenta
}
RESET = '\033[0m'
BOLD  = '\033[1m'

# ── Low-level output: NO trailing newlines on frames ─────────────
def _w(s):
    sys.stdout.write(s)
    sys.stdout.flush()

def render(label, text):
    """Overwrite the CURRENT line in place. Emits clear-line + col-0,
    then the content — and crucially NO trailing newline, so the next
    call overwrites this same line instead of moving down."""
    color = COLORS.get(label, '')
    _w(f'\033[2K\033[G  {color}{BOLD}{label:<12}{RESET}  {text}')

def newline():
    """Drop to a fresh line (used before block text like scene headers)."""
    _w('\n')

def header(text):
    """Print a block of text on its own line(s), starting from col 0."""
    newline()
    print(text)

def load():
    with open(os.path.join(HERE, 'kaomoji_states.json')) as f:
        return json.load(f)

def play_state(data, key, speed=1.0, max_frames=None):
    s = data['states'][key]
    frames = s['frames']
    n = len(frames) if max_frames is None else min(len(frames), max_frames)

    if s.get('one_shot'):
        for i in range(n):
            render(key, frames[i])
            time.sleep(s['speed_ms'] * speed / 1000)
        # Hold last frame with periodic blink micro-anim (Group C)
        hold = s.get('hold_last_ms', 1500) * speed / 1000
        last = frames[-1]
        blink = data['transitions'].get('blink_micro', {}).get(last)
        t = 0.0
        while t < hold:
            step = min(400 * speed / 1000, hold - t)
            render(key, last)
            time.sleep(step)
            t += step
            if blink and int(t / max(hold / 3, 0.001)) % 2 == 1:
                render(key, blink)
                time.sleep(150 * speed / 1000)
    else:
        for i in range(n):
            render(key, frames[i])
            time.sleep(s['speed_ms'] * speed / 1000)

def play_transition(data, frm, to, speed=1.0):
    """Group A (match cut) + Group B (entry pose), ~250ms per frame."""
    tr = data['transitions']
    frames = []
    for t in tr.get('match_cuts', []):
        if t['from'] == frm and t['to'] == to:
            frames += t['frames']
            break
    frames += tr.get('entry_poses', {}).get(to, [])
    for f in frames:
        render(f'{frm}→{to}', f)
        time.sleep(250 * speed / 1000)

# ── Demo script: a full agent session in three scenes ────────────
DEMO = [
    ('scene', 'Scene 1 — Normal Workflow'),
    ('state', 'thinking',   None),        # user sends message → wake up & think
    ('state', 'reading',    'thinking'),  # need context → read files
    ('state', 'tool_use',   'reading'),   # found what to do → call tool
    ('state', 'generating', 'tool_use'),  # got result → write response
    ('state', 'success',    'generating'),# done!
    ('state', 'idle',       'success'),   # back to waiting

    ('scene', 'Scene 2 — Error Recovery'),
    ('state', 'thinking',   'idle'),      # new task arrives
    ('state', 'tool_use',   'thinking'),  # try a tool call
    ('state', 'error',      'tool_use'),  # it fails!
    ('state', 'confused',   'error'),     # why did that fail?
    ('state', 'thinking',   'confused'),  # figured it out, retrying
    ('state', 'generating', 'thinking'),  # write the fix
    ('state', 'success',    'generating'),# worked this time!
    ('state', 'idle',       'success'),   # done, back to idle

    ('scene', 'Scene 3 — Quick Tool Loop (fast states)'),
    ('state', 'thinking',   'idle'),
    ('state', 'tool_use',   'thinking'),
    ('state', 'reading',    'tool_use'),  # read the output
    ('state', 'tool_use',   'reading'),   # follow-up call
    ('state', 'success',    'tool_use'),  # all good
]

# Slow states get capped in demo so it stays watchable (~2 min total)
DEMO_MAX_FRAMES = {'idle': 3, 'reading': 3}

def run_demo(data, speed):
    for item in DEMO:
        if item[0] == 'scene':
            header(f'  {BOLD}{item[1]}{RESET}')
            time.sleep(0.6 * speed)
        else:
            _, state, prev = item
            if prev:
                play_transition(data, prev, state, speed)
            play_state(data, state, speed,
                       max_frames=DEMO_MAX_FRAMES.get(state))
            time.sleep(0.25 * speed)

def interactive(data, speed):
    keys = {
        't': 'thinking', 'r': 'reading', 'u': 'tool_use',
        'g': 'generating', 's': 'success', 'e': 'error',
        'i': 'idle', 'c': 'confused',
    }
    header(f'  {BOLD}── Interactive Mode ──{RESET}')
    print('  t=hinking   r=eading   u=tool_use   g=enerating')
    print('  s=uccess    e=rror     i=idle       c=onfused')
    print('  q = quit\n')
    current = None
    while True:
        try:
            k = input(f'  [{current or "idle"}] > ').strip().lower()
        except EOFError:
            break
        if k in ('q', 'quit'):
            break
        if k not in keys:
            continue
        target = keys[k]
        newline()  # move below the prompt line before animating
        if current and current != target:
            play_transition(data, current, target, speed)
        play_state(data, target, speed)
        current = target

def main():
    data = load()
    speed = float(sys.argv[1]) if len(sys.argv) > 1 else 1.0

    if not sys.stdout.isatty():
        print('WARNING: stdout is not a TTY — in-place animation won\'t render.')
        print('Run this directly in an interactive terminal (not piped/redirected).')
        print('Continuing; you will see sequential frames instead of a morph.\n')

    _w('\033[2J\033[H')  # clear screen, home
    header(f'  {BOLD}Kaomoji State Machine — Live Preview{RESET}')
    print(f'  speed: {speed:g}x   (pass an arg to change, e.g. `python3 kaomoji_preview.py 2`)')
    time.sleep(1.2)

    run_demo(data, speed)
    interactive(data, speed)
    header(f'  {BOLD}Bye!{RESET}')

if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        newline()
        print(f'\n  Stopped.{RESET}')

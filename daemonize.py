#!/usr/bin/env python3
"""daemonize.py — launch the Hapi bridge fully detached from any terminal/session.

Double-fork + setsid so the process is owned by init, invisible to terminal
session reapers. Writes out/bridge.pid. The watchdog mode (-w) restarts the
server forever if it crashes.
"""
import os, sys, time, signal

ROOT = os.path.dirname(os.path.abspath(__file__))
PIDFILE = os.path.join(ROOT, "out", "bridge.pid")
OUTLOG = os.path.join(ROOT, "out", "bridge.stdout.log")
EVENTLOG = os.path.join(ROOT, "out", "bridge-events.log")


def is_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except (ProcessLookupError, PermissionError):
        return False
    except OSError:
        return False


def read_pid():
    try:
        with open(PIDFILE) as f:
            return int(f.read().strip())
    except Exception:
        return None


def start_once():
    """Double-fork launch of the server; return child pid or None if running."""
    pid = read_pid()
    if pid and is_alive(pid):
        return pid  # already running
    # kill stale
    if pid:
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass
        time.sleep(0.2)

    os.makedirs(os.path.dirname(OUTLOG), exist_ok=True)
    token = ""
    try:
        with open(os.path.join(ROOT, ".hapi_token")) as f:
            token = f.read().strip()
    except Exception:
        pass

    # first fork
    if os.fork() > 0:
        os.waitpid(os.getpid() - 1, 0) if False else None
        # parent waits briefly for pidfile
        for _ in range(20):
            p = read_pid()
            if p and is_alive(p):
                return p
            time.sleep(0.1)
        return read_pid()

    # child: new session
    os.setsid()
    # second fork (so it can't re-acquire a controlling terminal)
    if os.fork() > 0:
        os._exit(0)
    # grandchild: the daemon
    sys.stdout.flush()
    log = open(OUTLOG, "ab", buffering=0)
    os.dup2(log.fileno(), sys.stdout.fileno())
    os.dup2(log.fileno(), sys.stderr.fileno())
    os.devnull = os.open(os.devnull, os.O_RDONLY)
    os.dup2(os.devnull, 0)
    os.chdir(ROOT)
    env = dict(os.environ, HAPI_TOKEN=token)
    with open(PIDFILE, "w") as f:
        f.write(str(os.getpid()))
    os.execve(sys.executable, [
        sys.executable, "bridge/server.py",
        "--bind", "0.0.0.0", "--port", "16319",
        "--log-file", EVENTLOG,
    ], env)


def watchdog():
    """Run forever: keep the bridge alive."""
    while True:
        pid = start_once()
        if not pid:
            time.sleep(2)
            continue
        # poll
        while is_alive(pid):
            time.sleep(2)
        # died — log and loop (start_once kills stale + restarts)
        with open(OUTLOG, "ab") as f:
            f.write(f"[watchdog] bridge pid {pid} died at {time.ctime()}; restarting\n")


if __name__ == "__main__":
    if "--status" in sys.argv:
        pid = read_pid()
        print(f"pid={pid} alive={bool(pid and is_alive(pid))}")
        sys.exit(0 if pid and is_alive(pid) else 1)
    if "--stop" in sys.argv:
        pid = read_pid()
        if pid and is_alive(pid):
            os.kill(pid, signal.SIGTERM)
            time.sleep(0.5)
        print("stopped" if not (pid and is_alive(pid)) else "still running?")
        sys.exit(0)
    if "-w" in sys.argv or "--watchdog" in sys.argv:
        # double-fork the WATCHDOG itself so it's owned by init and can't be
        # killed by any terminal session reaper
        if os.fork() > 0:
            os._exit(0)
        os.setsid()
        if os.fork() > 0:
            os._exit(0)
        sys.stdout.flush()
        log = open(OUTLOG, "ab", buffering=0)
        os.dup2(log.fileno(), sys.stdout.fileno())
        os.dup2(log.fileno(), sys.stderr.fileno())
        os.devnull = os.open(os.devnull, os.O_RDONLY)
        os.dup2(os.devnull, 0)
        os.chdir(ROOT)
        with open(PIDFILE, "w") as f:
            f.write(str(os.getpid()))
        watchdog()
        sys.exit(0)
    else:
        pid = start_once()
        print(f"started pid={pid}" if pid else "FAILED to start")
        sys.exit(0 if pid else 1)

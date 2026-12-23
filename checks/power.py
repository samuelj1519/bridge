"""Corroborate a manual Mac sleep with two Darwin clocks and pmset counters."""
import json
import re
import subprocess
import sys
import time

SECOND = 1_000_000_000
MONOTONIC_RAW, UPTIME_RAW = 4, 8


def parse_counts(text):
    counts = {}
    for field, label in (("sleep", "Sleep"), ("userWake", "User Wake"), ("darkWake", "Dark Wake")):
        values = re.findall(rf"(?m)^[ \t]*{label} Count[ \t]*:[ \t]*([0-9]+)[ \t]*$", text)
        if len(values) != 1:
            raise ValueError("missing or ambiguous power counter")
        counts[field] = int(values[0])
    return counts


def read_counts():
    return parse_counts(subprocess.check_output(
        ["/usr/bin/pmset", "-g", "stats"], text=True, stderr=subprocess.DEVNULL, timeout=3))


def stamp(clock=time.clock_gettime_ns):
    return dict(upLoNs=clock(UPTIME_RAW), continuousNs=clock(MONOTONIC_RAW), upHiNs=clock(UPTIME_RAW))


def monitor(mode, now=stamp, counts=read_counts, wait=time.sleep):
    initial = counts()
    before = {**initial, **now()}
    print(json.dumps(dict(kind="armed", mode=mode, before=before)), flush=True)
    deadline = 400 * SECOND
    elapsed = 0
    while True:
        wait(6 if mode == "idle" else min(1, (deadline - elapsed) / SECOND))
        after = now()
        elapsed = after["continuousNs"] - before["continuousNs"]
        # The widest possible uptime interval gives the least possible time asleep.
        lower = elapsed - (after["upHiNs"] - before["upLoNs"])
        upper = elapsed - (after["upLoNs"] - before["upHiNs"])
        if mode == "wake" and lower < 5 * SECOND and elapsed < deadline:
            continue
        current = counts()
        after.update(current)
        slept = (lower >= 5 * SECOND and current["sleep"] > initial["sleep"]
                 and current["userWake"] > initial["userWake"])
        if mode == "idle":
            verified = elapsed >= 6 * SECOND and upper < SECOND and current == initial
            break
        if slept or elapsed >= deadline:
            verified = slept and elapsed <= deadline
            break
    print(json.dumps(dict(kind="power", mode=mode, verified=verified, slept=slept,
                          before=before, after=after, lowerNs=lower, upperNs=upper)), flush=True)
    return 0 if verified else 2


if __name__ == "__main__":
    if sys.argv[1:] not in (["wake"], ["idle"]):
        sys.exit("expected wake or idle")
    try:
        sys.exit(monitor(sys.argv[1]))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"power observation failed ({type(error).__name__})")

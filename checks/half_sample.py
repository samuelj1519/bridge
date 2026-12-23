"""Sample the isolated run directory and the observer's explicit PID list."""

import json
import os
from pathlib import Path
import stat
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from power import read_counts, stamp


def sample(pids):
    if sys.platform != "darwin":
        raise ValueError("requires macOS")
    if not pids or len(set(pids)) != len(pids) or not all(
            pid.isascii() and pid.isdecimal() and not pid.startswith("0") and int(pid) > 1 for pid in pids):
        raise ValueError("expected distinct process IDs")
    for directory in (Path.cwd(), Path("run")):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError("expected private lab and run directories")

    counts = read_counts()
    clocks = stamp()
    output = subprocess.check_output(
        ["/bin/ps", "-p", ",".join(pids), "-o", "pid=,rss=,%cpu=,lstart="],
        env={"LC_ALL": "C"}, text=True, timeout=3)
    rows = {}
    for line in output.splitlines():
        pid, rss, cpu, started = line.strip().split(None, 3)
        if pid in rows or pid not in pids:
            raise ValueError("unexpected process")
        rows[pid] = dict(pid=int(pid), rssKiB=int(rss), cpu=float(cpu), started=started)
    if len(rows) != len(pids):
        raise ValueError("missing process")
    disk = subprocess.check_output(["/usr/bin/du", "-sk", "./run"], text=True, timeout=3)
    return {**clocks, **counts, "diskKiB": int(disk.split()[0]), "processes": [rows[pid] for pid in pids]}


if __name__ == "__main__":
    try:
        print(json.dumps(sample(sys.argv[1:]), allow_nan=False))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"half sample failed ({error})")

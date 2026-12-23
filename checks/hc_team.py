"""Launch a fixed group of controlled order reviewers on one isolated hc."""

import os
from pathlib import Path
import stat
import sys

# Python -I omits the script directory. Load the adjacent helper, never the lab.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from hc import observe, require


def member_roots(root, count, limit):
    require(count in ("2", "5"), "expected two or five members")
    require(limit.isdecimal() and 1 <= int(limit) <= 100 and str(int(limit)) == limit,
            "expected a fixed limit from 1 to 100")
    require(root.is_absolute() and root.resolve(strict=True) == root and Path.cwd() in root.parents,
            "expected a private root in this lab")
    roots = [root / f"{i:02d}" for i in range(1, int(count) + 1)]
    for directory in [Path.cwd(), root, *roots]:
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
                and stat.S_IMODE(info.st_mode) == 0o700, "invalid private directory")
    require(all(not any(directory.iterdir()) for directory in roots), "member root already in use")
    return roots


if __name__ == "__main__":
    hc, bridge, root, count, limit, *mode = sys.argv[1:]
    require(not mode or mode == ["half"], "invalid observation mode")
    observe(hc, bridge, member_roots(Path(root), count, limit), [limit], half=bool(mode))

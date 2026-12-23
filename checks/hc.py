"""Own one isolated hc and exit with its observer, including on stdin EOF."""

import json
import os
from pathlib import Path
import secrets
import select
import socket
import stat
import subprocess
import sys
import time


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def until(condition):
    for _ in range(250):
        if condition():
            return
        time.sleep(0.04)
    raise TimeoutError("hc observation timeout")


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def identity(sock, stop=None):
    info = sock.lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid(), "unsafe hc socket")
    with socket.socket(socket.AF_UNIX) as peer:
        peer.settimeout(3)
        peer.connect(str(sock))

        def send(seq, method):
            message = dict(jsonrpc="2.0", id=seq, method=method, params={})
            peer.sendall((json.dumps(message) + "\n").encode())

        send(1, "server.status")
        message = json.loads(peer.makefile("rb").readline(65536))
        require(message.get("id") == 1 and not message.get("error"), "hc RPC failed")
        status = message["result"]
        # Darwin SOL_LOCAL, LOCAL_PEERPID.
        require(status["pid"] == peer.getsockopt(0, 2), "wrong hc peer")
        require(status["version"] == "0.1.23", "wrong hc server version")
        key = (info.st_ino, status["pid"], status["core"]["id"])
        if stop is not None:
            require(stop == key, "will not stop a different hc")
            send(2, "server.stop")
            try:
                peer.recv(4096)
            except (socket.timeout, ConnectionResetError):
                pass
        return key


def observe(hc, bridge, roots, extra, *, half=False):
    require(not half or (len(roots) == 5 and extra == ["100"]), "invalid half-hour group")
    os.umask(0o077)
    sock = Path.cwd() / "hc.sock"
    require(not os.path.lexists(sock), "hc socket already exists")
    env = dict(PATH="/usr/bin:/bin:/usr/sbin:/sbin", LANG="en_US.UTF-8", SHELL="/bin/sh",
               HC_SESSION="check" + secrets.token_hex(5), HC_SOCKET=str(sock))
    for name in ("HOME", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
                 "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        directory = Path.cwd() / name
        directory.mkdir()
        env[name] = str(directory)

    def run(*args):
        return subprocess.run([hc, *args], check=True, env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, timeout=10).stdout

    def terminal(address):
        current = json.loads(run("get", address, "--json"))
        require(current["address"] == address and current["state"] == "live", "wrong terminal")
        require(current["pid"] > 1 and current["created_ms"] > 0, "missing terminal identity")
        return current["pid"], current["created_ms"]

    require(run("--version").strip() == b"hc 0.1.23", "wrong hc CLI version")
    run("server", "start", "--json")
    until(sock.is_socket)
    original = identity(sock)
    members = []
    try:
        for root in roots:
            require(identity(sock) == original, "hc identity changed")
            job = json.loads(run("run", "--bg", "--no-notify", "--no-parent", "--cwd", root,
                                 "--json", "--", bridge, "member", root, *extra))
            address = job["address"]
            pid, created = terminal(address)
            members.append(dict(pid=pid, created=created, address=address))
            until((root / "member.sock").is_socket)
        for field in ("pid", "address"):
            require(len({m[field] for m in members}) == len(roots), "duplicate terminal")
        require(identity(sock) == original, "hc identity changed")
        if len(roots) == 1:
            result = dict(socket=str(sock), **members[0])
        else:
            for member, root in zip(members, roots):
                member["id"] = root.name
            result = dict(socket=str(sock), managerPID=original[1], members=members)
        print(json.dumps(result), flush=True)
        timeout = 35 * 60 if half else (565 if extra else 120)
        require(select.select([sys.stdin], [], [], timeout)[0], "observer timeout")
        require(identity(sock) == original, "hc identity changed")
        for member in members:
            require(terminal(member["address"]) == (member["pid"], member["created"]),
                    "member identity changed")
    finally:
        identity(sock, stop=original)
        until(lambda: not alive(original[1]) and all(not alive(m["pid"]) for m in members))


if __name__ == "__main__":
    hc, bridge, root, *extra = sys.argv[1:]
    observe(hc, bridge, [Path(root)], extra)

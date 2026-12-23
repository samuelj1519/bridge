"""Exercise interrupted host calls against a new Bridge service and a real hc member."""
import json
import os
from pathlib import Path
import secrets
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def until(fn, seconds=5):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if value := fn():
            return value
        time.sleep(0.02)
    raise TimeoutError(fn.__name__)


def request(op, **fields):
    return dict(op=op, id=str(uuid.uuid4()), **fields)


def cli(*args):
    data = subprocess.check_output([bridge, args[0], root, *args[1:]], cwd=lab, env=env, timeout=6)
    return json.loads(data) if data else None


def view():
    return cli("status")["view"]


def connect():
    channel = socket.socket(socket.AF_UNIX)
    channel.settimeout(4)
    channel.connect(str(root / "bridge.sock"))
    return channel


def exchange(channel, body, drop=False):
    channel.sendall(json.dumps(body).encode() + b"\n")
    if not drop:
        with channel.makefile("rb") as reader:
            return json.loads(reader.readline(8192))


def rpc(fields, drop=False):
    with connect() as s:
        return exchange(s, {**pair, "binding": binding, **fields}, drop)


def during_wait(label, action):
    with connect() as channel:
        exchange(channel, {**pair, "binding": binding, "op": "view", "afterSeq": view()["seq"]}, True)
        check(not select.select([channel], [], [], 0.05)[0], "view did not wait")
        before = time.monotonic_ns()
        action()
        with channel.makefile("rb") as reader:
            response = json.loads(reader.readline(8192))
        waits[label] = (time.monotonic_ns() - before) / 1e6
        check(waits[label] < 500, "action queued behind a waiting view")
        return response


def bind(channel):
    response = exchange(channel, {**pair, "op": "bind"})
    check(response["view"]["paused"], "reconnected with dispatch permission")
    return response["binding"]


def evidence():
    lines = (root / "member.jsonl").read_text().splitlines(keepends=True)
    return [json.loads(line) for line in lines if line.endswith("\n")]


def start():
    def ready():
        check(child.poll() is None, "service exited")
        try:
            with connect():
                return True
        except (FileNotFoundError, ConnectionRefusedError):
            return False

    child = subprocess.Popen([bridge, "serve", root], cwd=lab, env=env)
    try:
        until(ready)
        return child
    except BaseException:
        stop(child)
        raise


def stop(child):
    if child.poll() is None:
        child.terminate()
        child.wait(timeout=6)
    check(child.returncode == 0, f"service {child.pid} exited with {child.returncode}")


def shutdown_probe():
    global binding
    service = start()
    try:
        with connect() as host:
            binding = bind(host)
            epoch = rpc(request("resume", epoch=view()["epoch"]))["view"]["epoch"]
            task = request("task", epoch=epoch)
            rpc(task)
            until(lambda: view()["task"]["received"])
    finally:
        stop(service)
    receipts = evidence()
    check(len(receipts) == 1 and receipts[0]["id"] == task["id"] and
          receipts[0]["pid"] == original["pid"], "unexpected receipt")
    print(json.dumps(dict(kind="original", pid=service.pid, exit=service.returncode, receipts=receipts)), flush=True)
    for trial in range(12):
        service = start()
        try:
            state = view()
            check(state["paused"] and state["task"] == dict(id=task["id"], received=True), "lost original")
            time.sleep(0.250)
        finally:
            stop(service)
        check(evidence() == receipts, "restart repeated the task")
        print(json.dumps(dict(kind="stop", trial=trial, pid=service.pid, exit=service.returncode,
                              task=state["task"], paused=state["paused"])), flush=True)


os.umask(0o077)
check(len(sys.argv) == 2 or (len(sys.argv) == 3 and sys.argv[2] in ("series", "shutdown")),
      "interrupt.py BRIDGE [series|shutdown]")
series = len(sys.argv) == 3
waits = {}
bridge = Path(sys.argv[1]).resolve(strict=True)
lab = Path(tempfile.mkdtemp(dir="/private/tmp", prefix="bridge-cut-"))
root = lab / "run"
root.mkdir()
env = dict(PATH="/usr/bin:/bin:/usr/sbin:/sbin", HOME=str(lab), TMPDIR=str(lab),
           SHELL="/bin/sh", LANG="en_US.UTF-8")
manager = subprocess.Popen(["/usr/bin/python3", "-IB", Path(__file__).with_name("hc.py"),
                            shutil.which("hc"), bridge, root, *(["2"] if series else [])], env=env, cwd=lab,
                           stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    check(select.select([manager.stdout], [], [], 20)[0], "timeout starting hc")
    original = json.loads(manager.stdout.readline())
    cli("init", str(uuid.uuid4()), original["socket"], original["address"],
        *(["2", "fixed"] if series else []))
    pair = json.loads((root / "pair.json").read_text())
    if series and sys.argv[2] == "shutdown":
        shutdown_probe()
        sys.exit(0)
    service = start()
    try:
        with connect() as host:
            binding = bind(host)
            epoch = rpc(request("resume", epoch=view()["epoch"]))["view"]["epoch"]
            task = request("task", epoch=epoch)
            check("error" in rpc({**task, "session": "neighbor"}), "neighbor accepted")
            check("error" in rpc({**task, "key": "wrong"}), "wrong pairing accepted")
            rpc(task, drop=True)
            until(lambda: len(evidence()) >= 1)
            check(until(lambda: view().get("task", {}).get("received")), "task missing")
            check(rpc(task)["view"]["task"]["id"] == task["id"], "wrong original")
            lost = during_wait("disconnect", host.close)
            check(lost.get("error") == "Host disconnected" and "view" not in lost, "old view escaped disconnect")
        until(lambda: view()["paused"])
        check("error" in rpc(task), "old binding can read")
        code = "A" + str(1000 + secrets.randbelow(9000))
        source = root / "sample.json"
        pending = root / "sample.part"
        pending.write_text(json.dumps(dict(code=code, web=1271, store=899)))
        pending.rename(source)
        question = until(lambda: view().get("question"))
        check(question["code"] == code, "missing offline question")
        with connect() as host:
            binding = bind(host)
            epoch = view()["epoch"]
            answer = request("answer", task=task["id"], question=question["id"],
                             version=question["version"], choice="sources", epoch=epoch)
            check("error" in rpc(answer), "answered before resume")
            epoch = rpc(request("resume", epoch=epoch))["view"]["epoch"]
            check("error" in rpc(answer), "stale answer accepted")
            answer.update(epoch=epoch, id=str(uuid.uuid4()))
            check("error" in rpc({**answer, "version": 2}), "stale question accepted")
            check("error" in rpc({**answer, "choice": "publish"}), "unapproved choice accepted")
            check(len(evidence()) == 2, "unexpected delivery")
            rpc(answer, drop=True)
            until(lambda: len(evidence()) >= 4)
            expected = dict(code=code, web=1271, store=899, difference=372)
            check(until(lambda: view().get("result")) == expected, "wrong processed result")
            check(rpc(answer)["view"]["result"] == expected, "duplicate lost result")
            check("error" in rpc({**answer, "choice": "code"}), "conflicting request")
            check("error" in rpc({**answer, "id": str(uuid.uuid4())}), "second reply accepted")
            pause = request("pause", epoch=epoch)
            stopped = during_wait("pause", lambda: rpc(pause, drop=True))
            check(stopped["view"]["paused"], "wait missed host pause")
            until(lambda: view()["paused"])
            receipt = cli("lookup", pause["id"])["control"]
            check(receipt["op"] == "pause" and receipt["epoch"] == epoch, "stop lost")
            check(rpc(dict(op="view", id=pause["id"]))["control"] == receipt,
                  "host could not look up its original control")
        # Leave stale listeners and the WAL on disk, without a graceful detach.
        service.kill()
        check(service.wait(timeout=6) < 0, "service did not exit abruptly")
        service = start()
        with connect() as host:
            binding = bind(host)
            check(view()["paused"], "service resumed after restart")
            for item in [task, answer]:
                check(cli("lookup", item["id"])["view"]["result"] == expected, "lost result")
                check(rpc(item)["view"]["result"] == expected, "replay differs")
            if series:
                check("error" in rpc(request("task", epoch=view()["epoch"], task=task["id"])),
                      "restart accepted new work")
                epoch = rpc(request("resume", epoch=view()["epoch"]))["view"]["epoch"]
                check("error" in rpc(request("task", epoch=epoch)), "stale click advanced series")
                second = request("task", epoch=epoch, task=task["id"])
                rpc(second, drop=True)
                until(lambda: view()["round"] == 2 and view()["task"]["received"])
                check(not view().get("question"), "reused first sample")
                for item in [task, answer]:
                    archived = rpc(item)["view"]
                    check(archived["history"] and archived["round"] == 1 and archived["result"] == expected,
                          "wrong archived state")
                check("error" in rpc(request("task", epoch=epoch, task=task["id"])), "second delivery")
                pending.write_text(json.dumps(dict(code=code, web=200, store=899)))
                pending.rename(root / "sample-2.json")
                new = until(lambda: view().get("question"))
                check(new["id"] != question["id"] and new["code"] == code, "wrong second question")
                reply = request("answer", task=second["id"], question=new["id"], version=1,
                                choice="code", epoch=epoch)
                check("error" in rpc({**reply, "question": question["id"]}), "old question accepted")
                rpc(reply, drop=True)
                check(until(lambda: view().get("result")) == dict(code=code, web=0, store=0, difference=0),
                      "mixed results")
                check("error" in rpc(request("task", epoch=epoch, task=second["id"])), "quota exceeded")
                check(cli("lookup", answer["id"])["view"]["result"] == expected, "lost history")
                stopped = during_wait("local", lambda: cli("pause", str(epoch), str(uuid.uuid4())))
                check(stopped["view"]["paused"] and view()["paused"], "local stop failed")
    finally:
        stop(service)
    rows = evidence()
    check([r["kind"] for r in rows] == ["task", "question", "answer", "result"] * (2 if series else 1),
          "delivery count")
    check(all(r["pid"] == original["pid"] for r in rows), "wrong process")
    check(rows[0]["id"] == task["id"] and rows[2]["id"] == answer["id"], "wrong receipt")
    check(rows[1]["question"] == rows[2]["question"] == question["id"], "wrong question")
    check(all(rows[3][k] == v for k, v in expected.items()), "wrong member result")
    if series:
        check(rows[4]["id"] == second["id"] and rows[6]["id"] == reply["id"], "wrong second receipt")
        check(rows[5]["question"] == rows[6]["question"] == new["id"], "stale question")
        check(rows[7]["choice"] == "code" and rows[7]["code"] == code and
              rows[7]["web"] == rows[7]["store"] == rows[7]["difference"] == 0, "wrong second result")
finally:
    manager.stdin.close()
    check(manager.wait(timeout=20) == 0, "hc shutdown failed")
print(json.dumps(dict(lab=str(lab), pid=original["pid"], result=expected, wakeMs=waits,
                      received=[r["kind"] for r in rows], dropped=["task", "answer", "pause"] +
                      (["task-2", "answer-2"] if series else []))))

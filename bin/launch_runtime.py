"""worker の起動・停止と担当の立て直しが共用する Orca の呼び出しと起動確認。"""

import importlib.util
import json
import os
import subprocess
import sys
import time
from importlib.machinery import SourceFileLoader


def load_tool(name):
    loader = SourceFileLoader(name.replace("-", "_"), os.path.join(os.path.dirname(os.path.realpath(__file__)), name))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


def orca(*args):
    r = subprocess.run([os.environ.get("ORCA_CLI_COMMAND") or "orca", *args, "--json"], capture_output=True, text=True)
    try:
        d = json.loads(r.stdout)
    except ValueError:
        d = {}
    if not d.get("ok"):
        sys.stderr.write(r.stdout + r.stderr)
    return d


def repo_main(path=None):
    """path（省くと今のディレクトリ）のリポジトリの本線（ルート）のパス。読めなければ None。"""
    r = subprocess.run(["git", *(["-C", path] if path else []), "rev-parse", "--path-format=absolute", "--git-common-dir"],
                       capture_output=True, text=True)
    return os.path.dirname(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip() else None


SETTLED = ("succeeded", "failed", "stopped", "abandoned")
# worker-start の turnStart のうち、ターンが始まったと Orca が見たもの（permission はターンの中で出る確認、queued は Orca が預かって後で渡す）
TURN_SEEN = ("observed", "permission", "queued")
TURN_WAIT = int(os.environ.get("ORCA_LAUNCH_TURN_WAIT_S", "30"))
# worker-show の activity（claude・codex・agy の Orca の hook が送った状態）のうち、ターンの中でしか送られないもの。
# UserPromptSubmit・PostToolUse が working、許可を待つ PreToolUse・PermissionRequest が waiting。done は起動（SessionStart）とターンの終わり（Stop）。
# agy も起動の直後は done で、ターンの中で working になる（2026-12-12 に端末で確かめた）。
TURN_ACTIVITY = ("working", "waiting")


def turn_started(dispatch, wait=TURN_WAIT, done=SETTLED):
    """worker のターンが始まったか。claude の hook が Orca に送った状態が、worker-show の activity に出る。
    liveness だけでは決めない。起動した claude は SessionStart で状態 done を送り、Orca はそれを 30 分のあいだ新しい状態と見て
    liveness を live にする。"""
    end = time.time() + wait
    while True:
        r = orca("orchestration", "worker-show", "--dispatch", dispatch).get("result") or {}
        if (r.get("liveness") == "live" and r.get("activity") in TURN_ACTIVITY) or r.get("state") in done:
            return True
        if time.time() >= end:
            return False
        time.sleep(2)

"""Orca の --json は ok・result・error・_meta を含む辞書のまま渡す。

失敗時にも result や error.data に実行済みの操作が載る。起動・停止の判断に使うので捨てない。
"""

import json
import os
import subprocess
import sys


def run(args, *, executable=None, timeout=None):
    """終了コードと生の出力で判定する呼び出しも、コマンドの組み立ては共通。"""
    if executable is None:
        executable = os.environ.get("ORCA_CLI_COMMAND") or "orca"
    return subprocess.run([executable, *args], capture_output=True, text=True, timeout=timeout)


def orca(*args, executable=None, timeout=None, report=True):
    """起動側は失敗をその場で表示する。hook と見回りは report=False で失敗を受け取り、処理を続ける。"""
    try:
        done = run([*args, "--json"], executable=executable, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        if report:
            raise
        return {"ok": False, "error": str(e) or type(e).__name__, "exception": True}
    try:
        reply = json.loads(done.stdout)
    except ValueError as e:
        if not report:
            # 見回りは読めなかった出力の先頭を、hook は JSON のエラーを知らせる。
            return {"ok": False, "error": str(e), "unparsed": " ".join((done.stderr or done.stdout or "出力なし").split())[:160]}
        reply = {}
    if report:
        if not reply.get("ok"):
            sys.stderr.write(done.stdout + done.stderr)
        return reply
    if not isinstance(reply, dict):
        reply = {}
    if not reply.get("ok") and not isinstance(reply.get("error"), (str, dict)):
        reply["stderr"] = done.stderr
    return reply


def result(reply):
    """成功時の辞書。失敗・空・読めない形なら空の辞書。"""
    return reply["result"] if reply.get("ok") and isinstance(reply.get("result"), dict) else {}


def error(reply):
    """窓口で知らせる失敗の理由。起動できなかったときと時間切れは例外の文をそのまま使う。"""
    if reply.get("ok"):
        return None
    err = reply.get("error")
    if reply.get("exception"):
        return err
    if isinstance(err, dict):
        why = err.get("message") or err.get("code")
    else:
        why = err if isinstance(err, str) else reply.get("stderr")
    return " ".join(str(why or "").split())[:300] or "orca が失敗した"

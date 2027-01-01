"""操縦席の帳簿を読み、仕事の担当・タスクと Orca の Task・Dispatch を結び付ける。"""

import json
import os
import re

from orca_cli import orca


# agy のチャットに届く文は、本文に前後が空白の組み込みコマンドがあると、同じ名前が末尾に空白なしで 1 つ足される（agy 1.6.1 で足された名前だけ。/usage・/clear・skill の名前では足されない）
ECHOED_COMMAND = re.compile(r"(?<=\S)/(?:boost|browser|compact|goal|grill-me|learn|plan|schedule|teamwork)\Z")


def strip_echo(body, source):
    echoed = ECHOED_COMMAND.search(body.rstrip())
    if echoed and re.search(r"(?<!\S)%s(?!\S)" % echoed[0], source):
        return body[:echoed.start()]
    return body


CONTEXT_END = re.compile(r"\n\[End of prior conversation context\. Respond to the user[’']s message below\.\][ \t]*(?:\r?\n|$)")


def unwrap_prompt(prompt):
    """Orca が先頭に付けた履歴とアプリの文を順に除く。通常の発言は空白も含めて残す。"""
    prompt = prompt or ""
    body = prompt
    while True:
        p = body.lstrip()
        if p.startswith("The saved chat history below provides context for the new user message that follows it."):
            end = re.search(r"\nUse the current user message for instructions\.[ \t]*(?:\r?\n|$)", p)
        elif p.startswith("[Conversation context carried over from an earlier agent in this chat."):
            end = CONTEXT_END.search(p)
        elif re.match(r"<mcp-app-context(?:\s[^>]*)?>", p):
            end = re.search(r"</mcp-app-context>[ \t]*(?:\r?\n|$)", p)
        else:
            if body != prompt:
                # agy は取り除いた履歴にしかないコマンド名も末尾に足す。
                return strip_echo(body, prompt[:len(prompt) - len(body)])
            return body
        if not end:
            return body
        body = p[end.end():].lstrip("\r\n")


def cockpit_path(root):
    return os.path.join(root, ".orca", "cockpit.json")


def cockpit_root_at(start, *, stop_at_git=True):
    """hook はリポジトリの境界まで、起動時の窓口の判定はそれを越えて親まで探す。"""
    d = os.path.abspath(start) if start else ""
    while d and (not stop_at_git or d != "/"):
        if os.path.isfile(cockpit_path(d)):
            return d
        parent = os.path.dirname(d)
        if parent == d or (stop_at_git and os.path.exists(os.path.join(d, ".git"))):
            break
        d = parent
    return None


def cockpit(root, *, strict=False):
    """hook・見回りは読めなければ空として続ける。起動時は読めない帳簿で担当を立てない。"""
    try:
        with open(cockpit_path(root), encoding="utf-8") as fh:
            c = json.load(fh)
        return c if strict or isinstance(c, dict) else {}
    except (OSError, ValueError):
        if strict:
            raise
        return {}


def tasks(c, *, pending=False):
    return [t for t in c.get("tasks") or [] if isinstance(t, dict) and (not pending or t.get("state") != "ok")]


def issue_links(task, stream):
    """タスク、仕事の順で sources の課題 URL を拾う。コメントや検索条件が違っても同じ課題は一度だけ渡す。"""
    links = {}
    for row in (task, stream):
        for source in row.get("sources") or []:
            if not isinstance(source, str):
                continue
            url = re.split(r"[?#]", source.strip(), 1)[0].removesuffix("/")
            if m := re.fullmatch(r"(?i:https?://[a-z0-9-]+\.backlog\.(?:com|jp))/view/([A-Z0-9_]+-[1-9][0-9]*)", url, re.ASCII):
                links[url] = {"provider": "backlog", "key": m[1], "url": url}
            elif m := re.fullmatch(r"(?i:https?://github\.com/([a-z0-9-]+/[a-z0-9_.-]+))/issues/([1-9][0-9]*)", url, re.ASCII):
                links[url] = {"provider": "github", "key": f"{m[1]}#{m[2]}", "url": url}
    return list(links.values())


def owners(c, *, active=False):
    return [o for o in c.get("owners") or [] if isinstance(o, dict) and (not active or o.get("state") != "done")]


def open_owner(c, stream):
    return next((o for o in owners(c, active=True) if o.get("stream") == stream), None)


def worker(row):
    w = row.get("worker") if isinstance(row, dict) else None
    return w if isinstance(w, dict) else {}


def worker_id(t):
    """タスクに結んだ担当・worker の、変わらない id（最初の Orca の Task の id）。

    版 3 の worker は { run_id, task_id } で、今の Dispatch は Orca からたどる。task_id の無い古い行だけ dispatch_id で指す。"""
    w = worker(t)
    return w.get("task_id") or w.get("dispatch_id") or None


def live_workers(c):
    """続ける worker・担当。済んでいないタスクの worker_id と、開いた担当の受け取り（owners[].worker。t159）と、答えで受ける別名（古い行の dispatch_id）。"""
    out = {}
    for t in tasks(c, pending=True):
        w = worker_id(t)
        if w:
            out[w] = {w, t["worker"].get("dispatch_id")} - {None}
    for o in owners(c, active=True):
        w = worker_id(o)
        if w:
            out[w] = {w}
    return out


CHAT_HANDLE = "orca_session_id:"


def chat_session(handle):
    if isinstance(handle, str) and handle.startswith(CHAT_HANDLE):
        return handle[len(CHAT_HANDLE):]
    return None


def as_written(o):
    """担当の行を書く道具が受ける形にする。orca agent launch --surface chat の handle（orca_session_id:<id>）を terminal に書いた前の行は、
    窓の読み込み（model.ts の parseCockpit）と同じく session に読み替える（書く道具はこの terminal を断るため。t183）。"""
    session = chat_session(o.get("terminal"))
    if session is not None and not o.get("session"):
        return {**{k: v for k, v in o.items() if k != "terminal"}, "session": session}
    return o


def current_dispatch(row):
    """担当の記録（run_id と最初の Task）から今の Dispatch を引く。窓（orca-state.ts の currentDispatches）と同じく、Run の Task の Dispatch を
    続き（follow_up_of）とやり直し（retry_of）で逆向きにつなぎ、最初の Task から最後の続きまでたどる。引けなければ None。
    問い合わせが 1 つでも失敗したら None にする（続きを読み落とすと、済んだ前の Dispatch を今のものと取り違える）。"""
    w = worker(row)
    run, task = w.get("run_id"), w.get("task_id")
    if not run or not task:
        return w.get("dispatch_id")
    listed = orca("orchestration", "task-list", "--run", run)
    if not listed.get("ok"):
        return None
    of_task, nxt = {}, {}
    for t in (listed.get("result") or {}).get("tasks") or []:
        shown = orca("orchestration", "dispatch-show", "--task", t.get("id"))
        if not shown.get("ok"):
            return None
        d = (shown.get("result") or {}).get("dispatch") or {}
        if not d.get("id"):
            continue
        of_task[t.get("id")] = d["id"]
        up = d.get("follow_up_of_dispatch_id") or d.get("retry_of_dispatch_id")
        if up:
            nxt[up] = d["id"]
    d, seen = of_task.get(task), set()
    while d in nxt and d not in seen:
        seen.add(d)
        d = nxt[d]
    return d

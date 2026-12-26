"""orca-launch --lead --replace で旧担当を片付ける。新しい担当の起動を確かめるまで旧担当は残す。"""

import json
import os
import re
import shlex
import sys

from launch_runtime import load_tool, orca, repo_main, turn_started

sweep = load_tool("worktree-sweep")
# 担当は新しい worktree に立つので、setup の分だけ長く待つ。待ちきれなければ旧担当を残すだけで、壊れはしない
LEAD_TURN_WAIT = int(os.environ.get("ORCA_LAUNCH_LEAD_TURN_WAIT_S", "120"))


def check_owner(owners, stream, replace):
    """交代する担当の行。新規なら None。開いた担当を取り違えていれば起動前に断る。"""
    have = next((o for o in owners if o.get("stream") == stream and o.get("state") != "done"), None)
    if have and have.get("id") != replace:
        sys.exit("orca-launch: 仕事 %s には担当 %s がいる。続きは orca orchestration send --to dispatch:<担当の今の Dispatch> で渡す"
                 "（立て直すなら --replace %s を付け、出た 2 行を同じ書き込みで書く）" % (stream, have.get("id"), have.get("id")))
    if replace and not have:
        sys.exit("orca-launch: 仕事 %s に開いた担当 %s がいない（--replace は今の担当を立て直すときだけ）" % (stream, replace))
    return have


def finish(old, wt, root, started):
    # queued はまだ Orca が預かっただけで、failed は起動に失敗した可能性がある。
    dispatch = started.get("dispatchId")
    began = started.get("turnStart") in ("observed", "permission") or (
        dispatch and turn_started(dispatch, LEAD_TURN_WAIT, done=("succeeded",)))
    return retire(old, wt, root, began)


def current_dispatch(run, task):
    """担当の記録（run_id と最初の Task）から今の Dispatch を引く。窓（orca-state.ts の currentDispatches）と同じく、Run の Task の Dispatch を
    続き（follow_up_of）とやり直し（retry_of）で逆向きにつなぎ、最初の Task から最後の続きまでたどる。引けなければ None。
    問い合わせが 1 つでも失敗したら None にする（続きを読み落とすと、済んだ前の Dispatch を今のものと取り違える）。"""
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


def retire(old, wt, root, began):
    """立て直した旧担当を片付ける。新しい担当のターンが始まったと確かめられたら（began）、旧担当の今の Dispatch を
    worker-release（報告を済ませていなければ worker-stop）し、居場所の worktree を消す。居場所に git で追跡されていない・変更されたファイル
    （HANDOFF などの引き継ぎ）や、作り直せない無視されたファイルが残っていれば消さない（2026-12-11 の minato-aidx の窓口は HANDOFF 2 本を
    ~/drafts へ移してから消した）。返すのは (出力に足す片付けの記録, 窓口に知らせる 1 文か None)。"""
    w = old.get("worker") or {}
    dispatch = current_dispatch(w["run_id"], w["task_id"]) if w.get("run_id") and w.get("task_id") else w.get("dispatch_id")
    rec = {"owner": old["id"], "dispatch": dispatch}
    path = ((orca("worktree", "show", "--worktree", "id:" + wt).get("result") or {}).get("worktree") or {}).get("path") if wt else None
    rec["worktree"] = path
    main = repo_main(path) if path else None
    shared = bool(path) and (os.path.realpath(path) in {os.path.realpath(x) for x in (root, main) if x} or wt == os.environ.get("ORCA_WORKTREE_ID"))
    rm = "orca worktree rm --worktree %s --delete-branch" % shlex.quote("path:" + path) if path and not shared else None
    if not began:
        rec["kept"] = "new_lead_not_started"
        return rec, ("新しい担当のターンが %d 秒で始まらなかったので、旧担当 %s（Dispatch %s・居場所 %s）を残した。担当の行と replaced の行は書く。"
                     "新しい担当が動き出したら、旧担当を orca orchestration worker-release --dispatch %s（報告を済ませていなければ worker-stop）で片付け、"
                     "%s"
                     % (LEAD_TURN_WAIT, old["id"], dispatch or "不明", path or "不明", dispatch or "<旧担当の Dispatch>",
                        "居場所に残ったファイルを確かめてから %s で消す" % rm if rm else "居場所は窓口か本線か自分の worktree なので消さない" if shared
                        else "居場所は orca worktree ps で確かめる"))
    if not dispatch:
        rec["kept"] = "dispatch_not_found"
        return rec, "旧担当 %s の今の Dispatch を Orca で引けなかったので、止めず、居場所 %s も消していない" % (old["id"], path or "不明")
    shown = orca("orchestration", "worker-show", "--dispatch", dispatch)
    state = (shown.get("result") or {}).get("state")
    # worker-release は報告を済ませた（succeeded・failed）worker のもの。stopped・abandoned はもう止まっている
    verb = {"succeeded": "worker-release", "failed": "worker-release", "stopped": None, "abandoned": None}.get(state, "worker-stop")
    if not shown.get("ok") or not state:
        rec["kept"] = "not_stopped"
        return rec, "旧担当 %s の Dispatch %s の様子を Orca で読めなかったので、止めず、居場所 %s も消していない" % (old["id"], dispatch, path or "不明")
    if verb:
        said = orca("orchestration", verb, "--dispatch", dispatch)
        rec["action"] = verb
        # release の retained（閉じる端末が無い）・release_pending（まだ閉じていない）は 0 で終わるが、止めたとは言えない
        if not said.get("ok") or re.search(r'"(stop_unknown|release_pending|retained)"', json.dumps(said)):
            rec["kept"] = "not_stopped"
            return rec, "旧担当 %s の Dispatch %s を %s で片付けられなかったので、居場所 %s を消していない（%s）" % (
                old["id"], dispatch, verb, path or "不明", json.dumps(said.get("result") or said.get("error"), ensure_ascii=False)[:200])
    if not path:
        rec["kept"] = "worktree_not_found"
        return rec, "旧担当 %s は片付けたが、居場所の worktree を Orca で引けなかったので消していない（orca worktree ps で確かめる）" % old["id"]
    if shared:
        rec["kept"] = "worktree_is_shared"
        return rec, "旧担当 %s は片付けたが、居場所 %s は窓口か本線か自分の worktree なので消していない" % (old["id"], path)
    left = sweep.leftovers(path, main)
    rest = left.get("files", []) + left.get("dirs", []) + left.get("own", [])
    if left.get("error"):
        rec["kept"], rec["left"] = "inspection_failed", rest
        return rec, "旧担当 %s は片付けたが、居場所 %s に残ったファイルを確かめられなかった（%s）ので消していない%s" % (
            old["id"], path, left["error"], "。分かった分は %s" % "、".join(rest) if rest else "")
    if rest:
        rec["kept"], rec["left"] = "files_left", rest
        return rec, "旧担当 %s は片付けたが、居場所 %s に残ったファイル（%s）があるので消していない。要るものを移してから %s で消す" % (
            old["id"], path, "、".join(rest), rm)
    gone = orca("worktree", "rm", "--worktree", "path:" + path, "--delete-branch")
    if not gone.get("ok"):
        rec["kept"] = "worktree_rm_failed"
        return rec, "旧担当 %s は片付けたが、居場所 %s を消せなかった（%s）" % (old["id"], path, ((gone.get("error") or {}).get("message") or "理由不明")[:160])
    rec["removed"] = True
    outcome = (gone.get("result") or {}).get("branchDeleteOutcome")
    if outcome:
        rec["branch"] = outcome
    return rec, None

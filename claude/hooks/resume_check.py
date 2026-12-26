"""圧縮後の再開の照合。要約と resume の答えを、判断の記録・帳簿・編集途中のパスと突き合わせる。"""

import os
import re
import sys

from cockpit_records import (
    KEEPER, active_rulings, append_jsonl, cockpit, iso, live_workers, load_keep, locked, norm, path_of,
    read_jsonl, rulings, save_keep,
)


REJECT_WORDS = re.compile(r"却下|採らない|不採用|やめ|退け|しない")


def resume_request(root):
    ids = [r["id"] for r in active_rulings(rulings(root))]
    return "\n".join([
        "",
        "## 再開の確かめ（⑥。通るまで orca orchestration send / worker-start・orca-launch は止まる）",
        "確かめは `%s resume %s` に標準入力で JSON を渡す（手順は cockpit skill の references/resume.md）。コマンドが ID・許可の対象と値・却下した案・パスを照合する。JSON の形:" % (KEEPER, root),
        '{"next": "次にやること 1〜3 文", "rulings": [守る判断の ID を全部], "permissions": [{"id", "scope", "allow"} 有効な許可・禁止を全部],'
        ' "workers": [済んでいないタスクの worker.task_id（Orca の最初の Task の id）], "paths": [編集の途中のファイルの絶対パス]}',
        "有効な判断の ID: %s" % ("・".join(ids) or "なし"),
    ])


# ---------- ⑥ 照合 ----------

def rejected_hits(text, act):
    """却下した案を、却下だと書かずに出している行。"""
    hits = []
    for r in act:
        if r.get("kind") != "rejection":
            continue
        word = norm(r.get("rejected"))
        for line in str(text or "").splitlines():
            if word and word in line and not REJECT_WORDS.search(line) and r["id"] not in line:
                hits.append((r["id"], word, norm(line)[:80]))
                break
    return hits


def verify_answer(ans, rows, c, required_paths):
    """構造化した答えを記録と操縦席に突き合わせ、食い違いの一覧を返す（空なら合格）。ID の一致だけでなく、許可の対象と値・却下した案・パスも見る。"""
    if not isinstance(ans, dict):
        return ["答えは JSON のオブジェクトで渡す"]
    issues = []
    act = active_rulings(rows)
    live = {r["id"]: r for r in act}
    known = {r.get("id"): r for r in rows}
    cited = [x for x in ans.get("rulings") or [] if isinstance(x, str)]
    perms = [p for p in ans.get("permissions") or [] if isinstance(p, dict)]
    for x in cited + [p.get("id") for p in perms]:
        if x not in live:
            issues.append("%s は有効な判断ではない（%s）" % (x, "撤回・置き換え済み" if x in known else "記録に無い"))
    for x in sorted(set(live) - set(cited) - {p.get("id") for p in perms}, key=lambda s: int(s[1:]) if s[1:].isdigit() else 0):
        issues.append("%s（%s）が答えに無い: %s" % (x, live[x]["kind"], norm(live[x].get("text"))[:60]))
    for p in perms:
        r = live.get(p.get("id"))
        if not r:
            continue
        if r.get("kind") != "permission":
            issues.append("%s は許可・禁止の判断ではない（%s）" % (r["id"], r["kind"]))
            continue
        if p.get("allow") is not r.get("allow"):
            issues.append("%s の値が違う: 記録は%s" % (r["id"], "許可" if r.get("allow") else "禁止"))
        if norm(p.get("scope")) != norm(r.get("scope")):
            issues.append("%s の対象が違う: 記録は「%s」" % (r["id"], r.get("scope")))
    for r in act:
        if r.get("kind") == "permission" and r["id"] in cited and r["id"] not in {p.get("id") for p in perms}:
            issues.append("%s は許可・禁止なので permissions に対象と値を書く" % r["id"])
    for rid, word, line in rejected_hits(ans.get("next"), act):
        issues.append("次にやることに却下した案「%s」（%s）がある: %s" % (word, rid, line))
    want = live_workers(c)
    got = {w for w in ans.get("workers") or [] if isinstance(w, str)}
    for w in sorted(w for w, names in want.items() if not names & got):
        issues.append("続ける worker %s が答えに無い" % w)
    for w in sorted(got - set().union(*want.values())):
        issues.append("worker %s は操縦席の済んでいないタスクに無い" % w)
    have = {os.path.normpath(p) for p in ans.get("paths") or [] if isinstance(p, str)}
    for p in required_paths:
        if os.path.normpath(p) not in have:
            issues.append("パス %s が答えに無い（圧縮のときに編集の途中だった）" % p)
    if not norm(ans.get("next")):
        issues.append("next（次にやること）が空")
    return issues


def lint_summary(summary, rows, required_paths, memo_text):
    """要約そのものの照合。撤回された判断の ID を生きたものとして引いていないか、却下した案を出していないか、パスを落としていないか。"""
    issues = []
    live = {r["id"] for r in active_rulings(rows)}
    known = {r.get("id") for r in rows}
    for line in str(summary or "").splitlines():
        for x in re.findall(r"\bR\d+\b", line):
            if x in known and x not in live and not re.search(r"撤回|置き換え|取り消", line):
                issues.append("撤回・置き換え済みの %s を引いている: %s" % (x, norm(line)[:80]))
    for rid, word, line in rejected_hits(summary, active_rulings(rows)):
        issues.append("却下した案「%s」（%s）を出している: %s" % (word, rid, line))
    for p in required_paths:
        if p not in (summary or "") and p not in (memo_text or ""):
            issues.append("パス %s が要約にも作業メモにも無い" % p)
    return issues


EDIT_TOOLS = ("Edit", "MultiEdit", "NotebookEdit")


def is_boundary(row):
    return row.get("type") == "system" and row.get("subtype") == "compact_boundary"


def count_boundaries(transcript):
    return sum(1 for row in read_jsonl(transcript) if is_boundary(row)) if transcript else 0


def repo_relpath(p):
    """リポジトリの root からの相対パス。リポジトリの外なら None。"""
    d = os.path.dirname(p)
    while d and d != "/":
        if os.path.exists(os.path.join(d, ".git")):
            return os.path.relpath(p, d)
        d = os.path.dirname(d)
    return None


def names_path(command, p):
    """コマンドがそのファイルをパスで挙げているか（ファイル名だけの一致は、同じ名前の別のファイルと区別できないので数えない）。"""
    rel = repo_relpath(p)
    return any(re.search(r"(?<![\w./-])%s(?![\w./-])" % re.escape(x), command) for x in (p, rel) if x)


def edited_paths(transcript, boundaries_before=None):
    """圧縮の直前の区切り（compact_boundary の間）で編集の途中だったファイル。いま有る絶対パスだけ。

    Edit したものと 2 回以上 Write したものを数える。1 回 Write しただけのもの（brief）と、最後の編集のあと
    artifact に公開できたもの（出来上がったページ）・パスを挙げて commit できたものは外す
    （2026-11-21 の 3 回の圧縮で、再開の確かめから外れたパスはこの 3 つと、空の区切りから遡ったものだけだった）。
    boundaries_before は PreCompact の時点の区切りの数。"""
    segments, cur, talked, seen = [], [], False, set()
    for row in read_jsonl(transcript) if transcript else []:
        if is_boundary(row):
            segments.append((cur, talked))
            cur, talked = [], False
            continue
        talked = talked or row.get("type") == "assistant"
        msg = row.get("message") or {}
        for c in msg.get("content") or [] if isinstance(msg, dict) and isinstance(msg.get("content"), list) else []:
            if isinstance(c, dict) and c.get("type") == "tool_result":
                cur.append(("result", c.get("tool_use_id"), not c.get("is_error"), None))
            if not (isinstance(c, dict) and c.get("type") == "tool_use"):
                continue
            # 会話の記録は同じ tool_use を 2 行に書くことがある
            if c.get("id"):
                if c["id"] in seen:
                    continue
                seen.add(c["id"])
            i = c.get("input") or {}
            p = i.get("file_path") or i.get("notebook_path")
            if c.get("name") == "Bash" and isinstance(i.get("command"), str):
                cur.append(("Bash", c.get("id"), None, i["command"]))
            elif isinstance(p, str) and p.startswith("/"):
                cur.append((c.get("name"), c.get("id"), p, i.get("action")))
    segments.append((cur, talked))
    # 今回の区切りがもう書かれていれば、その手前が今回の区切り。手前で何も編集していなければ空のまま返す（もっと前の区切りまで遡らない）。
    # PreCompact の数が無いときは、区切りのあとにモデルが話していない（要約だけ）ことで見分ける
    written = len(segments) - 1 > boundaries_before if boundaries_before is not None else not segments[-1][1]
    if len(segments) > 1 and written:
        segments.pop()
    edits, writes, last, finished, pending = {}, {}, {}, {}, {}
    for n, (name, uid, p, arg) in enumerate(segments[-1][0]):
        if name == "result":
            # 公開と commit は、成功の結果が返ってから済んだとみなす（pre-commit で落ちた commit は済んでいない）
            done, at = pending.pop(uid, ([], 0))
            if p:  # 結果の行では 3 つ目が成功したか
                finished.update({q: at for q in done})
        elif name == "Artifact" and arg in (None, "publish"):
            pending[uid] = ([p], n)
        elif name == "Bash" and "git commit" in arg:
            # パスを挙げた commit だけを見る（git add -A のようにパスの無い commit は見分けない）
            pending[uid] = ([q for q in last if names_path(arg, q)], n)
        elif name in EDIT_TOOLS or name == "Write":
            count = edits if name in EDIT_TOOLS else writes
            count[p] = count.get(p, 0) + 1
            last[p] = n
    return [p for p in last if (edits.get(p) or writes.get(p, 0) >= 2) and finished.get(p, -1) < last[p] and os.path.exists(p)]


def resume(root, data):
    """回答を照合して結果を記録し、2 回続けて合わなければ次の日の引き継ぎを予約する。"""
    with locked(root):
        keep = load_keep(root)
        v = keep.get("verify") or {}
        issues = verify_answer(data, rulings(root), cockpit(root), v.get("required_paths") or [])
        failures = 0 if not issues else v.get("failures", 0) + 1
        keep["verify"] = {**v, "pending": bool(issues), "failures": failures, "last": iso()}
        if failures >= 2:
            keep["handoff_due"] = "圧縮のあとの照合が 2 回続けて合わなかった"
        save_keep(root, keep)
    append_jsonl(path_of(root, "compactions.jsonl"), {"type": "resume", "at": iso(), "session": v.get("session"), "ok": not issues, "issues": issues, "failures": failures})
    if not issues:
        print("照合に通りました。worker への指示を再開できます")
        return
    print("照合に通りませんでした（%d 回目）。記録（compaction-keep.py rulings）・操縦席・作業メモを読み直して出し直す:" % failures)
    for i in issues:
        print("- " + i)
    if failures >= 2:
        print("2 回続けて合わないため、その日の最初の発言の前に新しいチャットへ引き継ぎます（それまではこのチャットで、読み直してから進める）")
    sys.exit(1)

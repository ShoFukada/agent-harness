"""窓口の Stop。日本語の返事、判断の書き漏れ、再開の照合、未反映の操作・未仕分けの発言、作業メモを確かめる。"""

import json
import os
import re
import time

from cockpit_records import (
    cockpit, done_decisions, ledger_guard, load_keep, mtime, out, path_of, rulings, save_keep, state_report, ts, utterances,
)


# 作業メモの目安は CLAUDE.md の 1〜2k トークン。日本語は 1 字 3 バイト・1 字 1 トークン前後なので、2k トークンでおよそ 6〜8KB
MEMO_LIMIT = 8 * 1024
# 反映待ちの整理・棚卸しの指示で Stop を差し戻す間隔。subagent を待つあいだに知らせのターンが続いても、同じ指示で毎ターン止めない（t163）
TIDY_NUDGE_SEC = 1800
# 許可・禁止・撤回らしい言い回し。当たったターンに判断を記録していなければ Stop で促す。誤検知はメインが一言書いて終える。
PERMISSION_WORDS = re.compile(
    r"て(も)?(いい|よい|OK)|OK|許可|任せ|しないで|するな|禁止|やめて|ダメ|だめ|使わない|"
    r"触らない|触らないで|止めて|待って|勝手に|しなくていい|不要|撤回|取り消"
)
# 返事が英語主体かの判定（R55「日本語で説明して。」）。コード・URL・引用ブロック・鉤括弧の中と、パス・識別子・オプションの語は数えない
NON_PROSE = re.compile(r"```.*?(?:```|\Z)|~~~.*?(?:~~~|\Z)|`[^`\n]*`|https?://\S+|^[ \t]*>.*$|「[^「」]*」|『[^『』]*』", re.S | re.M)
NON_PROSE_TOKEN = re.compile(r"[^\s「」（）()、。]*(?:/|_|\w\.\w|::|=)[^\s「」（）()、。]*|(?<!\S)--?\w\S*")
JA_CHAR = re.compile(r"[ぁ-ゖァ-ヺー一-龯々〆ヵヶ]")
EN_WORD = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)?")
# 「OK」「Done.」のような短い返事は止めない。日本語 1 字を英単語 0.5 語と見て、英単語が日本語の字数の 2 倍を超えたら英語主体
EN_MIN_WORDS = 6


def unsorted_utterances(report):
    """state.ts の checks.unsorted（仕分けていない発言の id）。読めなければ空（ターンの終わりを止めない）。"""
    got = (report.get("checks") or {}).get("unsorted") or []
    return [x.get("id") if isinstance(x, dict) else x for x in got if isinstance(x, (str, dict))] if isinstance(got, list) else []


def tidy_reason(keep, pending):
    """窓の整理・棚卸しの指示（state.ts の checks.unapplied_tidy）を、報告を書かずに残したままターンを終えないための差し戻し（t163）。

    aoba で、合図は届いて読まれたのに、圧縮・別の依頼・許可待ちのあいだに後回しになり、窓に「実行中」のまま 9 件たまった。
    同じ指示の組には TIDY_NUDGE_SEC に 1 回だけ返す（subagent を待つあいだの知らせのターンで毎回止めない）。新しい指示が増えたらすぐ返す。
    pending は state.ts の checks.unapplied_tidy。None は読めなかったときで、何も返さず印も消さない。"""
    if pending is None:
        return None
    ops = [n for n in pending if isinstance(n, int)]
    if not ops:
        keep.pop("tidy_nudge", None)
        return None
    last = keep.get("tidy_nudge") or {}
    if set(ops) <= set(last.get("ops") or []) and time.time() - (last.get("clock") or 0) < TIDY_NUDGE_SEC:
        return None
    keep["tidy_nudge"] = {"ops": ops, "clock": time.time()}
    return ("窓の整理・棚卸しの指示 op %s が反映待ち（窓に「反映待ち」と出ている）。cockpit skill の references/tidy.md で実行し、"
            "結果の報告のカード（tidy_ops に番号）を cockpit-write で書く（書けば反映済みになり、窓の一覧から消える）。"
            "subagent などを待っている途中なら、何を待っているかを一言書いて終える" % "・".join(str(n) for n in ops))


def english_reply(msg):
    """地の文が英語主体なら (日本語の字数, 英単語の数)、そうでなければ None。コード・URL・パス・識別子・オプション・引用は数えない。"""
    prose = NON_PROSE.sub(" ", msg or "")
    prose = NON_PROSE_TOKEN.sub(" ", prose)
    ja, words = len(JA_CHAR.findall(prose)), len(EN_WORD.findall(prose))
    return (ja, words) if words >= EN_MIN_WORDS and ja * 2 < words else None


def on_stop(root, inp):
    session = inp.get("session_id") or ""
    keep = load_keep(root)
    reasons = []
    # 「返事は日本語」は他の Stop の差し戻しのあとの返事にも効かせるので、stop_hook_active を見ずにターンに 1 回だけ止める
    mine = (keep.get("turns") or {}).get(session)
    en = english_reply(inp.get("last_assistant_message"))
    if en and mine is not None and not mine.get("ja_nudged"):
        mine["ja_nudged"] = True
        reasons.append("【返事】最後の返事が英語主体（日本語 %d 字・英単語 %d 語。コード・パス・コマンドは数えない）。深田さんへの返事は、作業の合間の説明・"
                       "subagent や担当の報告の中継を含めて日本語で書く。同じ内容を日本語で書き直して終える" % en)
    if not inp.get("stop_hook_active"):
        reasons += ["【記録】" + r for r in record_reasons(root, keep, session)]
    save_keep(root, keep)
    if reasons:
        out({"decision": "block", "reason": "\n".join(reasons) + "\nこれを済ませてから終える"})


def resume_reason(keep, session):
    v = keep.get("verify") or {}
    if v.get("pending") and v.get("session") == session:
        return "圧縮のあとの再開の確かめをまだ通っていない。cockpit skill の「圧縮のあと」の JSON を compaction-keep.py resume に渡す"


def decision_reason(c, rows, since):
    noted = {r.get("dec") for r in rows if r.get("dec")}
    missing = [x.get("id") for x in done_decisions(c) if (ts(x.get("resolved_at")) or 0) >= (ts(since) or 0) and x.get("id") not in noted]
    if missing:
        return ("操縦席で決まったカード %s が判断の記録に無い。決定・制約・許可・却下した案を compaction-keep.py rule で書く（残す判断が無いなら kind: none で dec にカードの id を書く）" % "・".join(missing))


def permission_reason(root, session, turn_at, wrote):
    last = next((u for u in reversed(utterances(root)) if u.get("session") == session), None)
    hit = PERMISSION_WORDS.search(last.get("prompt", "")) if last and (ts(last.get("at")) or 0) >= (ts(turn_at) or 0) else None
    if hit and not wrote:
        return ("このターンの深田さんの発言に許可・禁止・撤回らしい言い回し（「%s」）がある。判断なら compaction-keep.py rule で原文付きで書く（撤回は supersedes で置き換える）。違うならそう一言書いて終える" % hit.group(0))


def may_have_tidy(root, c):
    # state.ts は 1〜2 秒かかるので、未仕分けを見るときか、反映していない整理・棚卸しの指示がありうるときだけ呼ぶ（どれが残るかは state.ts が決める）
    applied = set(c.get("applied_ops") or [])
    try:
        with open(os.path.join(root, ".orca", "cockpit.user.json"), encoding="utf-8") as fh:
            log = json.load(fh).get("ops") or []
        return any(isinstance(o, dict) and o.get("type") == "tidy" and o.get("op_id") not in applied for o in log)
    except FileNotFoundError:
        return False
    except (OSError, ValueError, AttributeError):
        return None  # 読めない回は分からない


def unsorted_reason(report):
    loose = unsorted_utterances(report)
    if loose:
        return ("仕分けていない深田さんの発言がある（%s）。発言ごとに、新しい依頼（requests に utterances で結ぶ）・既存の依頼への追記か返答・依頼でない（intake.none）を"
                "cockpit-write で書き、intake.through を進める（cockpit skill の references/schema.md「依頼の帳簿」）" % "・".join(str(x) for x in loose[:10]))


def memo_reason(root):
    # 作業メモの古さでは止めない（R184。帳簿を書くたびに差し戻すと、窓口の会話が事務で埋まる）。作業メモは節目と圧縮の前に書く
    memo = mtime(path_of(root, "state.md"))
    size = os.path.getsize(path_of(root, "state.md")) if memo else 0
    if size > MEMO_LIMIT:
        return ("作業メモ .orca/cockpit/state.md が %.1fKB あり、目安の 1〜2k トークン（%dKB）を超えている。済んだ時刻つきの行を .orca/cockpit/state.history.md へ移し、"
                "state.md は Compact instructions の見出しで今の状態だけにする（cockpit skill の「メインの作業メモ」）" % (size / 1024, MEMO_LIMIT // 1024))


def record_reasons(root, keep, session):
    """判断の書き漏れ・作業メモ・再開の確かめ・未仕分け。ターンに 1 回だけ（nudged）。"""
    mine = (keep.get("turns") or {}).get(session)
    if mine is None and keep.get("turn_at"):
        # セッションごとに持つ前の hook が受けた発言のターン（入れ替えた直後の 1 ターン）
        mine = {"at": keep["turn_at"], "clock": keep.get("turn_clock"), "nudged": keep.get("stop_nudged") == keep["turn_at"]}
    mine = mine or {}
    turn_at = mine.get("at")
    if not turn_at or mine.get("nudged"):
        return []
    rows = rulings(root)
    wrote = mtime(path_of(root, "rulings.jsonl")) >= (mine.get("clock") or 0)
    c = cockpit(root)
    since = keep.setdefault("since", turn_at)
    reasons = [
        resume_reason(keep, session),
        decision_reason(c, rows, since),
        permission_reason(root, session, turn_at, wrote),
    ]
    guard = ledger_guard(os.path.join(root, ".orca"))
    maybe_tidy = may_have_tidy(root, c)
    report = (state_report(root) if guard or maybe_tidy else None) or {}
    # 操作が無ければ印を消す。ログか state.ts が読めなければ前の印を残す。
    pending = (report.get("checks") or {}).get("unapplied_tidy")
    if maybe_tidy is False:
        pending = []
    elif maybe_tidy is None or not isinstance(pending, list):
        pending = None
    reasons.append(tidy_reason(keep, pending))
    if guard:
        reasons.append(unsorted_reason(report))
    reasons.append(memo_reason(root))
    reasons = [r for r in reasons if r]
    if reasons:
        mine["nudged"] = True
        keep.setdefault("turns", {})[session] = mine
    return reasons

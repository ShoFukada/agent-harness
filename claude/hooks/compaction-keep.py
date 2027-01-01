#!/usr/bin/env python3
"""操縦席のあるワークスペースのメインが、自動圧縮を何十回重ねても決定・制約・許可・却下理由・パスを落とさずに続けるための hook と道具。

元の記録は会話の外（<root>/.orca/cockpit/）に置き、圧縮のたびにそこから組み直す。要約は薄く保ち、記録を写させない。
  rulings.jsonl      ① 判断の記録。メインが決めた時点で `rule` で 1 行足す。撤回は置き換え（supersedes）として書く
  utterances.jsonl   ② 深田さんの発言の原文。UserPromptSubmit が id（u-<行番号>）を付けて追記する（モデルを通さない。Orca の知らせは除く）
  compactions.jsonl  圧縮の回数・要約の大きさ・state.md の古さ・照合の結果
  keep.json          ⑥ 再開の確かめと ⑦ 引き継ぎの状態
  handoff.json       ⑦ 引き継いだことを窓に 1 行出すための知らせ（窓が読む）

hook（標準入力に Claude Code の hook の JSON）:
  UserPromptSubmit  ② 発言の記録、⑦ 引き継ぎ（その日の最初の発言の前）、作業メモの「今の順番」を流す（知らせのターンは ID と理由だけ。R186）
  PreCompact        ③ 薄い要約の指示（stdout が要約の指示になる）
  PostCompact       記録と、要約の照合（撤回された判断の ID・却下した案・落ちたパス）
  SessionStart      ④ 組み直し（compact。最後の発言より後に届いた Orca の知らせの見出しも）と、引き継いだ新しいチャットへの組み直し（startup）
  PreToolUse(Bash)  ⑥ 照合を通るまで worker・担当への新しい指示（orca orchestration send / worker-start・orca-launch）を止める
                    switch を打つ会話の id を控える（窓口を替える道具が読む。main_switch.py）
  PreToolUse(Write・Edit・MultiEdit)  帳簿（.orca/cockpit.json）の直書きを断り、書く道具 cockpit-write を案内する（COCKPIT_LEDGER_GUARD=1 のときだけ）
  PostToolUse       1 ターンで呼び出しや読んだファイルが多い窓口に、作業を出すよう 1 回促す（subagent は数えない）
  Stop              ① 判断の書き漏れ・⑤ state.md の大きさ・⑥ 未回答・仕分けていない発言（COCKPIT_LEDGER_GUARD=1 のときだけ）を、ターンの終わりに 1 回促す。
                    最後の返事が英語主体なら、それとは別にターンに 1 回だけ日本語で書き直させる

道具（メインが Bash で呼ぶ。root を省くと cwd から操縦席を探す）:
  compaction-keep.py rule [root] < 判断の JSON      ① 1 行足して ID を出す（同じ返しの同じ判断は足さずに既にある行を出す）
  compaction-keep.py rulings [root] [kind]           有効な判断を原文で出す（kind で constraint などに絞る）
  compaction-keep.py slots [root]                    空き枠と待ちのタスク（開始・再開のときに hook が出す）
  compaction-keep.py relay --batch < 発言の配列   知らせなら true、発言なら false の配列を同じ順で返す（操縦席の仕分けと書き込み用）
  compaction-keep.py relay < hook の入力の JSON      prompt が Orca・窓・背景の作業の知らせなら exit 0、深田さんの発言なら exit 1（periodic-reminder.sh が使う）
  compaction-keep.py ledger-guard root               仕分けの検査が効くとき exit 0、効かないとき exit 1
  compaction-keep.py start-context [--memo PATH LABEL] [--root ROOT]  periodic-reminder.sh が渡す冒頭にメモと制約などを足す
  compaction-keep.py resume [root] < 答えの JSON     ⑥ 照合する。合わなければ exit 1
  compaction-keep.py consult-context root カード [--since R<n> [--return <return_id>]]  カードの相談の文脈の束
                                                     （--since は、その判断より後に増えた関係する判断だけ。--return の返しから書いた行は除く）
  compaction-keep.py consult-return root カード < 返しの JSON  カードの相談の返しを、番号を付けて返しの記録 <カード id>.returns.jsonl に
                                                     保存し、窓口の Run に送る（return_id と送信の結果を 1 行ずつ出す）
  compaction-keep.py consult-marks                   consult が使う印と id の書式（JSON）
  compaction-keep.py register-chat root カード 会話id  起動したチャットをカードの相談として登録する
  compaction-keep.py ask-binding root 質問            控えの頭の結び先（JSON）
  compaction-keep.py ask-context root 質問 [--since R<n> [--return <return_id>]]  窓からの質問の文脈（--since は増えた判断だけ）
  compaction-keep.py switch [root] [--agent antigravity]  窓口を替える。新しい窓口の会話の中で 1 回打つ（Run の引き継ぎ・窓口の種類と
                                                     会話 id の記録・再開の確かめ・受信箱の読み直し。main_switch.py。Claude は --agent を付けない。
                                                     種類を替えないなら、深田さんが新しい会話に話しかけたときに hook が同じことをする）
  compaction-keep.py unreflected [root] [--json]     カードの相談と質問の返しの記録にあって、判断の記録か帳簿に入っていない返し・
                                                     返しの無い「この答えを窓口に返す」・担当に伝えていない返し（判定は state.ts の
                                                     checks.unreflected_returns。先に切り替え前のメモの返しを記録へ取り込む）

操縦席のあるワークスペースのメインだけに効く（periodic-reminder.sh の find_cockpit_root と同じ判定。相談スレッドでは動かない）。
メインの UserPromptSubmit は、Orca の今の Run が帳簿の main.run_id と同じときに、会話 id と席を main-session.json に書く（設計 11.6 の 4）。
深田さんの発言のターンで、その会話が Run を持たなければ switch と同じ手順で main.run_id を引き継ぐ（窓口は最後に話しかけた本線の会話。
main_switch.py の bind_main。t178）。記録の窓口の種類は、switch か引き継ぎのときだけ替わる。
例外はカードの相談（claude/bin/consult --card が CONSULT_CARD=<root>#<カード id> を付けて立てる。Orca のチャットで立てたものは
環境変数の代わりに .orca/consult/chats.json の登録で見分ける。chat_card）で、UserPromptSubmit だけが
発言を root の発言の記録に card 付きで足し、前のターンのあとに増えた関係する判断とカードの rev の変化を流す（設計 10.3・10.7）。
もう 1 つの例外は窓からの質問（consult --ask が CONSULT_ASK=<root>#<質問 id> を付けて立てる）で、UserPromptSubmit が発言を ask 付きで
足して判断を流し、Stop が答えを控え ask-<質問 id>.md に足し、末尾の【窓口への返し】を ask-<質問 id>.returns.jsonl に保存して窓口に知らせ、
SessionStart(compact) が文脈を流し直す（設計 11 章）。
操縦席の無いワークスペースでも、Orca の窓口（orca_main_root）の UserPromptSubmit は発言の原文だけを同じ形で
<root>/.orca/cockpit/utterances.jsonl に残す。帳簿・引き継ぎ・判断の催促と PostToolUse の促しはしない。
モデルは呼ばない。hook はプロンプトを妨げないよう、壊れた入力でも exit 0 で黙る。

このファイルは hook の振り分け・組み直し・引き継ぎ・帳簿の直書き止め・道具の口を持つ。カードの相談と窓からの質問は
consult_returns.py、判断と発言の記録・帳簿の読み取り・keep.json・state.ts の呼び出しは cockpit_records.py、
窓口の会話の記録と窓口を替える道具は main_switch.py、再開の照合は resume_check.py、ターンの終わりの検査は stop_checks.py にある。
"""

import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import textwrap
import time

# nix-darwin は ~/.claude/hooks にこの clone の hooks のフォルダを張る。同じフォルダのモジュールを読む
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from cockpit_records import (  # noqa: E402
    ASK_ID, BINDING, CARD_ID, KEEPER, NOTICE_PREFIX, ORCA_RESTART, RETURN_ID, active_rulings, add_ruling, append_jsonl, append_notice, append_utterance,
    chat_home, cockpit, cockpit_root_at, cockpit_state_path, is_relay, iso, ledger_guard, load_keep, locked, mtime, norm, now, orca_mail,
    open_lines, orca, orca_result, out, path_of, read_json, read_jsonl, ruling_line, rulings, run_orca, save_keep, state_report, ts, unwrap_prompt, utterances,
    write_json
)
from consult_returns import (  # noqa: E402
    ASK_QUESTION_HEAD, CHAT_MARK, ask_binding, ask_context, ask_since, chat_card, check_return, consult_context, consult_scope,
    find_card, notify_main, on_ask_session_start, on_ask_stop, on_thread_prompt, register_chat, related_since, returns_report, save_return,
    thread_target, unreflected_lines, unreflected_returns
)
from main_switch import (  # noqa: E402
    AGENTS, bind_main, claim_switch, launch_args, main_agent, retired, switch, switch_hint
)
from resume_check import count_boundaries, edited_paths, lint_summary, resume, resume_request  # noqa: E402
from stop_checks import on_stop  # noqa: E402


RECENT_UTTERANCES = 10
# 同時に動かす worker の上限（窓口が 11/21 に決めた。席を切り替えても全部の席が利用枠に当たるようなら下げる）。数はここだけに置き、skill は slots の出力を指す
WORKER_LIMIT = 4
HANDOFF_FRESH_SEC = 1800
# 引き継ぎ（launch_chat）が新しい窓口に渡す最初の発言の頭。中の時刻は keep.json の handoff.at で、その引き継ぎの 1 回だけ効く
HANDOFF_PROMPT = re.compile(r"【引き継ぎ ([^】\s]+)】")
# Claude Code は hook の 1 つの出力が 10,000 字を超えると、全文をファイルに逃がして先頭 2,000 字だけを会話に渡す。
HOOK_TEXT_LIMIT = 9500
FIT_MIN_LINE = 24
# 引用したパス（"/…/orca" orchestration send・"/…/orca-launch"）も当てる。ヒアドキュメントの本文と行継続は判定の前に外す（strip_command）。
WORKER_SEND = re.compile(
    r"(?:^|[\s;&|(`\"'/])(?:orca[\"']?\s+[\"']?orchestration[\"']?\s+[\"']?(?:send|worker-start)|orca-launch)\b")
# 窓口が 1 ターンで作業を抱え込んだ目安（R69）。読むのは CLAUDE.md の「3 ファイル以上を読む調べものは subagent」、呼び出しは確認と指示で収まる 20 回前後より少し上
BUSY_TOOL_CALLS = 25
BUSY_READ_FILES = 3


def orca_main_root(start):
    """操縦席の無いワークスペースの窓口の root。cwd のリポジトリが元のチェックアウト（.git がフォルダ）で、Orca がこの端末に付けた
    worktree（ORCA_WORKTREE_ID の「<repo id>::<パス>」）がそのリポジトリのときだけ。担当と worker は子の worktree（.git がファイル）に立ち、
    そこから別のチェックアウトへ移っても端末の worktree は子のままなので外れる（worktree-flow の references/launch.md「担当を立てる（窓口）」）。"""
    own = (os.environ.get("ORCA_WORKTREE_ID") or "").partition("::")[2]
    if not own:
        return None
    d = os.path.abspath(start) if start else ""
    while d and d != "/":
        git = os.path.join(d, ".git")
        if os.path.exists(git):
            return d if os.path.isdir(git) and os.path.realpath(d) == os.path.realpath(own) else None
        d = os.path.dirname(d)
    return None


# ---------- ④ 組み直し ----------

def slot_lines(root, report):
    """空いた枠と待ちのタスク。作業中と未着手は state.ts の判定（report。読めなければ None）で数える（手書きの run は worker_done のあとも残り、枠を占めたままに見える）。"""
    c = cockpit(root)
    rows = {t.get("id"): t for t in (c.get("tasks") or []) if isinstance(t, dict)} if isinstance(c, dict) else {}
    shown = report.get("tasks") if isinstance(report, dict) else None
    if not isinstance(shown, list):
        head = "## 空き枠と待ちのタスク（上限 %d。state.ts を読めず、作業中の数と空きは不明。node %s <root> で確かめる）" % (WORKER_LIMIT, cockpit_state_path())
        idle = [t for t in rows.values() if t.get("state") == "idle" or (isinstance(t.get("wait"), dict) and t["wait"].get("kind") == "slot")]
    else:
        busy = sum(1 for t in shown if isinstance(t, dict) and t.get("from") == "working")
        head = "## 空き枠と待ちのタスク（上限 %d・作業中 %d・空き %d。worker_done の取り込みと再開のときに、優先の順に空き枠へ出す）" % (WORKER_LIMIT, busy, max(0, WORKER_LIMIT - busy))
        idle = [rows.get(t.get("id")) or t for t in shown if isinstance(t, dict) and t.get("state") == "idle"]
    out = ["", head]
    for t in idle:
        w = t.get("worker") if isinstance(t.get("worker"), dict) else {}
        who = " worker run %s・task %s" % (w.get("run_id") or "-", w.get("task_id") or "-") if w else ""
        out.append("- %s（%s）: %s%s" % (t.get("id"), t.get("stream") or "仕事なし", norm(t.get("title")), who))
    return out + ([] if idle else ["- 待ちのタスクは無い"])


def clip_lines(text, width, source):
    lines, cut = [], False
    for line in text.split("\n"):
        if len(line) > width and line.strip() and not line.lstrip().startswith("#"):
            line, cut = line[:width - 1] + "…", True
        lines.append(line)
    return "\n".join(lines + (["（長い行を %d 字で切った。全文は %s）" % (width, source)] if cut else []))


def collapse(text, source):
    head = next((x for x in text.split("\n") if x.strip()), "")
    return "%s\n%s（%d 字を省いた。全文は %s）" % ("\n" if text.startswith("\n") else "", head, len(text), source)


def fit(blocks, limit=HOOK_TEXT_LIMIT):
    """blocks は (本文, 全文の読み方, 削る順) の列で、"\\n" でつなぐ。読み方が None の塊は削らない。削る順の大きい塊から削る。"""
    cur = [b[0] for b in blocks]
    for tier in sorted({b[2] for b in blocks if b[1]}, reverse=True):
        if len("\n".join(cur)) <= limit:
            break
        idx = [i for i, b in enumerate(blocks) if b[1] and b[2] == tier]

        def size(width):
            return len("\n".join(clip_lines(blocks[i][0], width, blocks[i][1]) if i in idx else t for i, t in enumerate(cur)))
        lo, hi, best = FIT_MIN_LINE, max(len(x) for i in idx for x in blocks[i][0].split("\n")), None
        while lo <= hi:
            mid = (lo + hi) // 2
            if size(mid) <= limit:
                best, lo = mid, mid + 1
            else:
                hi = mid - 1
        for i in idx:
            cur[i] = clip_lines(blocks[i][0], best, blocks[i][1]) if best else collapse(blocks[i][0], blocks[i][1])
    return "\n".join(cur)


def start_context(head, memo, root):
    """--memo <path> <見出し> で作業メモを、--root <root> で操縦席の有効な制約・空き枠・反映していない返しを足す。"""
    blocks = [(head.rstrip("\n"), None, 0)]
    if memo:
        path, label = memo
        if os.path.isfile(path):
            with open(path, encoding="utf-8") as fh:
                blocks.append(("\n# 作業メモ (%s)\n%s" % (label, fh.read().rstrip()), path, 1))
    root = cockpit_root_at(root) if root else None
    if root:
        try:
            rules = ["- " + ruling_line(r) for r in active_rulings(rulings(root)) if r.get("kind") == "constraint"]
            if rules:
                blocks.append(("\n".join(["", "# 守る制約（.orca/cockpit/rulings.jsonl の有効な constraint。原文つき）"] + rules),
                               "%s rulings %s constraint" % (KEEPER, root), 1))
        except (OSError, ValueError) as e:
            blocks.append(("\n【記録】有効な制約を読み出せなかった（%s）。%s rulings %s constraint で出せる" % (e, KEEPER, root), None, 0))
        # 空き枠と返しの未反映は、state.ts の 1 回の出力から読む（state.ts は Orca を読むので 1 回に数秒かかる）
        try:
            report = returns_report(root)
            left = unreflected_lines(root, report)
        except OSError as e:
            report, left = state_report(root), ["", "【記録】反映していない返しを読み出せなかった（%s）。%s unreflected %s で出せる" % (e, KEEPER, root)]
        blocks.append(("\n".join(slot_lines(root, report)), "%s slots %s" % (KEEPER, root), 1))
        if left:
            blocks.append(("\n".join(left), "%s unreflected %s" % (KEEPER, root), 1))
    return fit(blocks)


def reassembly(root, heading):
    # 時刻を推し量って書かないよう、組み直しの先頭に今の時刻を出す（推し量った時刻は何時間もずれる）
    blocks = [("今の時刻: %s（date の値。過去の出来事の時刻は op・ログ・git の記録から取る）\n# %s（compaction-keep。元の記録は .orca/cockpit/ にある）"
               % (now().strftime("%Y-%m-%d %H:%M %z"), heading), None, 0)]
    memo = path_of(root, "state.md")
    if os.path.isfile(memo):
        with open(memo, encoding="utf-8") as fh:
            blocks.append(("\n## 作業メモ (.orca/cockpit/state.md)\n" + fh.read().rstrip(), memo, 1))
    opens = open_lines(cockpit(root))
    blocks.append(("\n".join(["", "## 開いている操縦席のカードと済んでいないタスク（状態は state.ts の出力で読む）"] + (opens or ["- なし"])),
                   "node %s %s の出力" % (cockpit_state_path(), root), 1))
    report = returns_report(root)
    blocks.append(("\n".join(slot_lines(root, report)), "%s slots %s" % (KEEPER, root), 1))
    left = unreflected_lines(root, report)
    if left:
        blocks.append(("\n".join(left), "%s unreflected %s" % (KEEPER, root), 1))
    act = active_rulings(rulings(root))
    held = [r for r in act if r.get("kind") != "decision"]
    blocks.append(("\n".join(["", "## 有効な判断（.orca/cockpit/rulings.jsonl。撤回・置き換え済みのものは除いてある。有効かは %s rulings %s の出力で確認し、省いた分は示された全文の参照先を読む）" % (KEEPER, root),
                              "### 制約・許可・却下"] + (["- " + ruling_line(r) for r in held] or ["- なし"])),
                   "%s rulings %s" % (KEEPER, root), 2))
    blocks.append(("\n".join(["### 決定"] + (["- " + ruling_line(r) for r in act if r.get("kind") == "decision"] or ["- なし"])),
                   "%s rulings %s decision" % (KEEPER, root), 3))
    recent = utterances(root)[-RECENT_UTTERANCES:]
    blocks.append(("\n".join(["", "## 深田さんの直近の発言 %d 件（原文。古い順）" % len(recent)]
                             + (["- %s\n%s" % (u.get("at", ""), textwrap.indent(str(u.get("prompt") or ""), "  ")) for u in recent] or ["- なし"])),
                   path_of(root, "utterances.jsonl") + "（発言の直近 %d 件。Orca の知らせの行は除く）" % len(recent), 4))
    return blocks


def late_notices(root):
    """深田さんの最後の発言より後に窓口の Run の受信箱へ届いた知らせ（古い順）。

    要約は圧縮の直前に届いた知らせを落とす（2026-11-21 に担当の知らせを 1 時間ほど見落とした）。
    check は既読にするので使わず、既読にしない inbox で読む。chat の窓口は自分の Run を run-current で引ける。"""
    said = utterances(root)
    since = ts(said[-1].get("at")) if said else None
    run = orca_result(orca("orchestration", "run-current")).get("runId") if since is not None else None
    if not isinstance(run, str) or not run:
        return [], None
    msgs = orca_result(orca("orchestration", "inbox", "--terminal", "run:" + run, "--full", "--limit", "50")).get("messages")
    late = [m for m in msgs if isinstance(m, dict) and (ts(m.get("created_at")) or 0) > since] if isinstance(msgs, list) else []
    return sorted(late, key=lambda m: ts(m.get("created_at"))), run


def notice_lines(msgs, run):
    if not msgs:
        return []
    return ["", "## 深田さんの最後の発言より後に届いた Orca の知らせ %d 件（古い順。要約に入っていないことがある。本文は orca orchestration inbox --terminal run:%s --full にある）" % (len(msgs), run)] + [
        "- %s %s（%s）: %s" % (m.get("created_at", ""), m.get("from_handle", ""), m.get("type", ""), norm(m.get("subject"))) for m in msgs]


def takeover_text(root, lead, full):
    """窓口を引き継いだ会話に出す文（switch と hook の引き継ぎで同じ）。lead は fit の塊。full なら組み直しの記録も付ける。"""
    return fit(lead + (reassembly(root, "窓口を替えたあとの組み直し") if full else []) + [(resume_request(root), None, 0)])


# ---------- ⑦ 引き継ぎ ----------

def repeat_presses(root, since):
    log = read_json(os.path.join(root, ".orca", "cockpit.user.json"), {})
    after = ts(since) if since else None
    return [o for o in log.get("ops") or [] if isinstance(o, dict) and o.get("type") == "repeat"
            and ts(o.get("at")) is not None and (after is None or ts(o.get("at")) > after)]


def handoff_reason(root, keep):
    # 照合が 2 回続けて合わなかった予約は、そのあと照合が通っても消さない（引き継ぐまで残す）
    if keep.get("handoff_due"):
        return keep["handoff_due"]
    if len(repeat_presses(root, keep.get("handoff_at"))) >= 2:
        return "窓の「記録の再読を依頼」が 2 回押された"
    return None


def first_of_day(prior):
    """直前までの発言の最後が今日より前（または発言が無い）なら、これがその日の最初の発言。"""
    if not prior:
        return True
    t = ts(prior[-1].get("at", ""))
    if t is None:
        return True
    return datetime.datetime.fromtimestamp(t, now().tzinfo).date() < now().date()


def launch_chat(root, prompt, agent, attempt):
    """帳簿に書いた種類の新しい窓口を起こし、深田さんの発言を最初のメッセージとして渡す（--prompt が無いと空のチャットのまま答えない）。
    起こしただけでは窓口の Run の知らせが届かない。新しい窓口の hook が、頭の【引き継ぎ <attempt>】の付いた最初のターンを深田さんの
    発言のターンとして扱い、Run を引き継ぐ（bind_main）。発言は前の窓口が記録したので記録し直さない。"""
    first = "【引き継ぎ %s】（前のチャットから引き継いだ深田さんの発言。組み直しの記録を読み、再開の確かめを通してから答える）\n\n" % attempt + prompt
    try:
        done = run_orca(launch_args(agent, root, first), timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, str(e)
    return done.returncode == 0, (done.stdout or done.stderr).strip()[:300]


# ---------- hook ----------

def fresh_handoff(h):
    """起動中か、受け取られた直後の引き継ぎ。この間は次の引き継ぎを起こさない（新しいチャットに渡した発言で連鎖させない）。"""
    at = ts((h or {}).get("at"))
    return (h or {}).get("state") in ("launching", "launched", "taken") and at is not None and now().timestamp() - at <= HANDOFF_FRESH_SEC


# 作業メモの先頭に窓口が持つ「今の順番」（R184）。形は cockpit skill の「メインの作業メモ」
ORDER_HEAD = "## 今の順番"
ORDER_MAX = 3
ORDER_WIDTH = 120  # 1 行の上限（字）。長い理由で流し込みが膨らまないように


def order_lines(root, relay=False):
    """今の順番の 1〜3 行。深田さんの発言のターンはタスクの題を帳簿から添え、知らせのターン（relay）は ID と理由だけにする（R186）。
    帳簿の next は添えない。作業メモの順番と食い違う古い next が「次」として並んだため（監査の指摘 2）。"""
    try:
        with open(path_of(root, "state.md"), encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        text = ""
    rows, inside = [], False
    for line in text.split("\n"):
        if line.strip() == ORDER_HEAD:
            inside = True
            continue
        if inside and line.lstrip().startswith("#"):
            break
        # 字下げした補足の行は数えない（3 件の枠を食わないように）
        if inside and re.match(r"(?:\d+[.)]|[-*])\s+\S", line):
            rows.append(re.sub(r"^(?:\d+[.)]|[-*])\s+", "", line).strip())
    if not rows:
        # 知らせのターンには書くよう促さない（念押しを流さない。R186）
        return [] if relay else ["【今の順番】作業メモ .orca/cockpit/state.md の先頭に「%s」が無い（書き方は cockpit skill の references/memo.md「今の順番」）" % ORDER_HEAD]
    c = cockpit(root)
    tasks = {t.get("id"): t for t in (c.get("tasks") or []) if isinstance(t, dict)} if isinstance(c, dict) and not relay else {}
    out = ["【今の順番】" if relay else "【今の順番】（作業メモの先頭）"]
    for n, row in enumerate(rows[:ORDER_MAX], 1):
        # ja-review が「t119 監査」を「t119監査」に詰めるので、\b（漢字も単語の文字）でなく数字の切れ目で ID を取る
        m = re.match(r"(t\d+)(?!\d)", row)
        title = (tasks.get(m.group(1)) or {}).get("title") if m else None
        line = "%d. %s%s" % (n, row, "（%s）" % title if title else "")
        out.append(line if len(line) <= ORDER_WIDTH else line[:ORDER_WIDTH - 1] + "…")
    return out


def not_speech(prompt):
    # agy は会話の圧縮の操作も人の入力として渡す（Claude Code は渡さない）。質問への返答の「/compact」は残すので、is_relay には入れない
    return is_relay(prompt) or prompt.strip() == "/compact"


def on_prompt(root, inp):
    session = inp.get("session_id") or ""
    prompt = inp.get("prompt") or ""
    with locked(root):
        prior = utterances(root)
        keep = load_keep(root)
        # ターンはセッションごとに持つ。引き継ぎで同じワークスペースに 2 つのチャットがあると、片方の Stop がもう片方のターンを消費するため
        # ファイルの mtime と比べる時刻（clock）は、時計を差し替えるテストでも実時間で持つ
        keep["turns"] = {k: v for k, v in (keep.get("turns") or {}).items() if time.time() - (v.get("clock") or 0) < 7 * 86400}
        keep["turns"][session] = {"at": iso(), "clock": time.time()}
        for old in ("turn_at", "turn_clock", "stop_nudged"):  # セッションごとに持つ前の欄
            keep.pop(old, None)
        if not_speech(prompt):
            # Orca の知らせだけを記録する（窓の合図・相談の知らせ・背景の作業の知らせは、待ちを解く出来事ではない）
            mail = orca_mail(prompt)
            if mail or prompt.strip() == ORCA_RESTART:
                append_notice(root, {"at": iso(), "session": session, "prompt": mail or ORCA_RESTART})
            save_keep(root, keep)
            bind_main(root, inp, False, takeover_text)
            # 知らせが続く離席中も順番を見失わないよう、ID と理由だけを流す（R186。件数・念押し・checks は流さない）
            lines = order_lines(root, relay=True)
            if lines:
                print("\n".join(lines))
            return
        mark = HANDOFF_PROMPT.match(prompt)
        h = keep.get("handoff") or {}
        # 前の窓口が記録して渡した発言（launch_chat）。記録し直さず（仕分けが 2 回になる）、引き継ぎも起こさない
        forwarded = bool(mark) and h.get("at") == mark.group(1) and not h.get("forwarded_to")
        go = False
        # 起こしている間に深田さんが別の会話に話しかけ、その会話が引き継ぎを受けていれば、渡した発言では Run を取り返さない
        speaking = not forwarded or h.get("to_session") in (None, session)
        if forwarded:
            keep["handoff"] = {**h, "forwarded_to": session}
        else:
            reason = handoff_reason(root, keep)
            prev = keep.get("handoff")
            # 起動に失敗して launching のまま残っても、期限を過ぎれば次の日にもう一度試せる
            # 退いた会話の発言では起こさない。その発言で bind_main がその会話を窓口に戻し（R253）、次の日からはほかの窓口と同じに判定する
            go = bool(reason) and first_of_day(prior) and not fresh_handoff(prev) and not retired(root, session)
            attempt = iso()
            if go:
                # 起動より先に保存する。新しいチャットの SessionStart と最初の発言は起動の途中で走ることがある
                agent = main_agent(root)
                keep["handoff"] = {"state": "launching", "at": attempt, "reason": reason, "from_session": session, "prompt": prompt, "agent": agent}
            # 発言も起動より先に記録する。新しいチャットに渡した同じ発言が「その日の最初」と数えられないように
            append_utterance(root, {"at": attempt, "session": session, "prompt": prompt, **({"handoff": True} if go else {})})
        save_keep(root, keep)
        # 発言の記録から Run の引き継ぎまでを同じロックの中で済ませる（ほぼ同時に話しかけた 2 つの会話で、先の発言が後の発言の引き継ぎを取り返さないように）
        taken = [] if go else bind_main(root, inp, speaking, takeover_text)
    if not go:
        print("\n".join(order_lines(root) + taken))
        return
    ok, detail = launch_chat(root, prompt, agent, attempt)
    with locked(root):
        keep = load_keep(root)
        h = keep.get("handoff") or {}
        mine = h.get("at") == attempt
        # CLI がタイムアウトなどで失敗を返しても、新しいチャットが受け取っていれば引き継ぎは済んでいる
        ok = ok or (mine and h.get("state") == "taken")
        if ok:
            if mine and h.get("state") == "launching":
                h["state"] = "launched"
            keep["handoff"] = h
            keep["handoff_at"] = attempt
            keep.pop("handoff_due", None)
            v = keep.get("verify") or {}
            if v.get("session") == session:
                keep["verify"] = {}
        elif mine:
            if prev is None:
                keep.pop("handoff", None)
            else:
                keep["handoff"] = prev
        save_keep(root, keep)
    append_jsonl(path_of(root, "compactions.jsonl"), {"type": "handoff", "at": iso(), "session": session, "reason": reason, "ok": ok, "detail": detail})
    if ok:
        write_json(path_of(root, "handoff.json"), {"at": attempt, "reason": reason})
        out({"decision": "block",
             "reason": "このチャットが前の内容を正しく保ちにくくなったため（%s）、同じワークスペースの新しい%sに引き継ぎました。"
                       "いまの発言は新しい窓口に渡しました。Orca のチャットの一覧から新しいチャットを開いてください。"
                       % (reason, "Gemini のチャット" if agent == "antigravity" else "チャット")})
    else:
        print("【引き継ぎ】%sため新しいチャットへの引き継ぎを試みたが失敗した（%s）。現在のチャットで続いている。元の記録は .orca/cockpit/（state.md・rulings.jsonl・utterances.jsonl）にある" % (reason, detail))
        with locked(root):
            taken = bind_main(root, inp, True, takeover_text)
        print("\n".join(order_lines(root) + taken))


def on_bare_prompt(root, inp):
    prompt = inp.get("prompt") or ""
    if not_speech(prompt):
        return
    with locked(root):
        append_utterance(root, {"at": iso(), "session": inp.get("session_id") or "", "prompt": prompt})


THIN = """この要約は 1.5k トークン以内で書く。次の記録は圧縮のあとに hook が原文で流し直すので、中身を写さず ID で指す（R12・d51・t3・o1 など）:
- 作業メモ .orca/cockpit/state.md
- 操縦席 .orca/cockpit.json（カード・タスク・担当・worker）
- 判断の記録 .orca/cockpit/rulings.jsonl（決定・制約・許可・却下した案）
- 深田さんの発言の記録 .orca/cockpit/utterances.jsonl（直近 10 件を流す）
作業中のことだけを具体的に書く。落とさないもの: いま触っているファイルの絶対パス・リンク・タスクと項目の ID・担当と worker の dispatch id・実行中のジョブの ID・直前のエラー文言の原文。
撤回・置き換え済みの判断を有効なものとして書かない。却下した案を次の一手に書かない。見出しは CLAUDE.md の Compact instructions に従う。"""


def on_precompact(root, inp):
    lines = [THIN]
    memo = mtime(path_of(root, "state.md"))
    newest = max(mtime(os.path.join(root, ".orca", "cockpit.json")), mtime(path_of(root, "rulings.jsonl")))
    if memo and newest > memo:
        lines.append("作業メモが操縦席・判断の記録より %d 分古い。作業メモに無い直近の決定と変更を、ID 付きで要約の冒頭に残す。" % ((newest - memo) // 60))
    elif not memo:
        lines.append("作業メモ（.orca/cockpit/state.md）がまだ無い。作業中のことを Compact instructions の見出しで具体的に残す。")
    # PostCompact で、今回の区切りがもう会話の記録に書かれたかを数の増減で見分けるため
    keep = load_keep(root)
    keep["precompact"] = {"session": inp.get("session_id") or "", "boundaries": count_boundaries(inp.get("transcript_path"))}
    save_keep(root, keep)
    print("\n".join(lines))


def on_postcompact(root, inp):
    session = inp.get("session_id") or ""
    summary = inp.get("compact_summary") or ""
    rows = rulings(root)
    memo_path = path_of(root, "state.md")
    memo_text = open(memo_path, encoding="utf-8").read() if os.path.isfile(memo_path) else ""
    keep = load_keep(root)
    pre = keep.get("precompact") or {}
    required = edited_paths(inp.get("transcript_path"), pre.get("boundaries") if pre.get("session") == session else None)
    issues = lint_summary(summary, rows, required, memo_text)
    memo = mtime(memo_path)
    newest = max(mtime(os.path.join(root, ".orca", "cockpit.json")), mtime(path_of(root, "rulings.jsonl")))
    log = path_of(root, "compactions.jsonl")
    n = sum(1 for r in read_jsonl(log) if r.get("type") == "compact" and r.get("session") == session) + 1
    append_jsonl(log, {"type": "compact", "at": iso(), "session": session, "trigger": inp.get("trigger"), "n": n,
                       "summary_chars": len(summary), "state_md_age_sec": int(now().timestamp() - memo) if memo else None,
                       "state_md_stale": bool(memo) and newest > memo, "summary_issues": issues, "required_paths": required})
    keep.pop("precompact", None)
    if retired(root, session):
        save_keep(root, keep)
        return
    v = keep.get("verify") or {}
    keep["verify"] = {"pending": True, "since": iso(), "session": session, "failures": v.get("failures", 0) if v.get("pending") else 0,
                      "required_paths": required, "summary_issues": issues}
    save_keep(root, keep)


def on_session_start(root, inp):
    source = inp.get("source")
    session = inp.get("session_id") or ""
    keep = load_keep(root)
    h = keep.get("handoff") or {}
    if source == "startup" and h.get("state") in ("launching", "launched") and h.get("from_session") != session:
        at = ts(h.get("at"))
        if at is not None and now().timestamp() - at <= HANDOFF_FRESH_SEC:
            keep["handoff"] = {**h, "state": "taken", "to_session": session}
            keep["verify"] = {"pending": True, "since": iso(), "session": session, "failures": 0, "required_paths": []}
            save_keep(root, keep)
            text = fit(reassembly(root, "前のチャットからの引き継ぎ（%s）" % h.get("reason", "")) + [
                ("\n## 最初のメッセージ\n最初のメッセージは、前のチャットで受けた深田さんのこの日の最初の発言（原文）。そのターンで hook が窓口の Run を引き継ぐ"
                 "。窓口は再開の確かめを通ってから答える。", None, 0),
                (resume_request(root), None, 0)])
            out({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": text}})
            return
    if source == "startup":
        hint = switch_hint(root, session)
        if hint:
            out({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": hint}})
        return
    # 確かめ待ちは 1 つしか持てない。退いた会話が上書きすると、今の窓口の停止が外れる（窓口に戻るときは takeover_text が記録を渡す）
    if source != "compact" or retired(root, session):
        return
    v = keep.get("verify") or {}
    if not (v.get("pending") and v.get("session") == session):
        keep["verify"] = {"pending": True, "since": iso(), "session": session, "failures": v.get("failures", 0) if v.get("pending") else 0,
                          "required_paths": v.get("required_paths", []) if v.get("session") == session else []}
        save_keep(root, keep)
    msgs, run = late_notices(root)
    # chat の窓口の hook から run-current で Run を引けたかを、次の本物の圧縮で確かめられるよう残す
    append_jsonl(path_of(root, "compactions.jsonl"), {"type": "notices", "at": iso(), "session": session, "run": run, "n": len(msgs)})
    blocks = reassembly(root, "圧縮のあとの組み直し")
    if msgs:
        blocks.append(("\n".join(notice_lines(msgs, run)), "orca orchestration inbox --terminal run:%s --full" % run, 4))
    blocks.append((resume_request(root), None, 0))
    issues = (keep.get("verify") or {}).get("summary_issues") or []
    if issues:
        blocks.append(("\n## 要約の照合で見つかった食い違い（要約より上の記録を正とする）\n" + "\n".join("- " + i for i in issues), None, 0))
    out({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": fit(blocks)}})


def strip_command(command):
    """行継続をつなぎ、ヒアドキュメントの本文を外す（resume に渡す JSON の中の「orca orchestration send」で止めないため）。"""
    out_lines, ends = [], []
    for line in command.replace("\\\n", " ").split("\n"):
        if ends:
            if line.strip() == ends[0]:
                ends.pop(0)
            continue
        out_lines.append(line)
        ends += re.findall(r"<<-?\s*['\"]?([A-Za-z_][A-Za-z0-9_]*)['\"]?", line)
    return "\n".join(out_lines)


def on_pretool(root, inp):
    if inp.get("tool_name") != "Bash":
        return
    command = strip_command((inp.get("tool_input") or {}).get("command") or "")
    # 窓口を替える道具は、打った会話の id をここで控えて読む（agy の道具は自分の会話 id を受け取れない）。
    # 道具が立てる再開の確かめは同じ呼び出しの後ろには効かないので、worker・担当への指示と 1 回にまとめたものは断る
    if claim_switch(root, inp, command):
        if WORKER_SEND.search(command):
            out({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                        "permissionDecisionReason": "窓口を替える道具（compaction-keep.py switch）と worker・担当への指示を 1 回の呼び出しにまとめない。"
                                                                    "switch だけを打ち、再開の確かめを通してから指示を出す"}})
        return
    if retired(root, inp.get("session_id")) and WORKER_SEND.search(command):
        out({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                    "permissionDecisionReason": "この会話は窓口を退いた（compaction-keep.py switch で別の会話が窓口になった）。worker・担当への指示は今の窓口から出す。"
                                                                "深田さんがこの会話に話しかけると、hook が窓口の Run を引き継いでこの会話を窓口に戻す"}})
        return
    v = load_keep(root).get("verify") or {}
    if not (v.get("pending") and v.get("session") == inp.get("session_id")):
        return
    if WORKER_SEND.search(command):
        out({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                    "permissionDecisionReason": "圧縮のあとの再開の確かめ（compaction-keep.py resume）を通るまで、worker・担当への新しい指示（orca orchestration send / worker-start・orca-launch）を止めている。"
                                                                "記録と操縦席を読み直し、cockpit skill の「圧縮のあと」の形で答えてから打ち直す"}})


def on_posttool(root, inp):
    if inp.get("agent_id"):  # 窓口のターンにサブエージェントの道具の呼び出しを数えない
        return
    keep = load_keep(root)
    mine = (keep.get("turns") or {}).get(inp.get("session_id") or "")
    if mine is None or mine.get("busy_nudged"):
        return
    mine["tools"] = mine.get("tools", 0) + 1
    reads = mine.setdefault("reads", [])
    p = (inp.get("tool_input") or {}).get("file_path") if inp.get("tool_name") == "Read" else None
    p = os.path.normpath(os.path.join(inp.get("cwd") or root, p)) if isinstance(p, str) and p else None
    if p and p not in reads:
        reads.append(p)
    busy = mine["tools"] >= BUSY_TOOL_CALLS or len(reads) >= BUSY_READ_FILES
    mine["busy_nudged"] = busy
    save_keep(root, keep)
    if busy:
        out({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext":
             "【窓口】このターンでツールを %d 回呼び、別々のファイルを %d 件読んだ。窓口の作業の出し方（subagent・worker・担当）は"
             "役割の文書 roles/main.md にある。すぐ終わる確認ならこのまま続けてよい" % (mine["tools"], len(reads))}})


# ---------- 帳簿を書く道具に限る（操縦席 版 3） ----------

WRITE_TOOLS = ("Write", "Edit", "MultiEdit")
LEDGER_DENY = ("操縦席の帳簿（.orca/cockpit.json）は Write・Edit で書かない。型・参照・rev・仕分けを検査する書く道具 cockpit-write で、"
               "変えるカード・タスク・依頼・intake・applied_ops を id 単位で渡す（cockpit skill の references/schema.md「書く道具」）。"
               "検査に通らなければ理由が返るので、直して渡し直す")


def ledger_path(path, cwd):
    """操縦席の帳簿なら実体のパス、違えば None。相対パスは cwd から、symlink は実体まで解く（.orca の中で cockpit.json とだけ書いても、別名のリンクでも当てる）。"""
    if not path:
        return None
    p = os.path.realpath(os.path.join(cwd or os.getcwd(), str(path)))
    return p if os.path.basename(p).lower() == "cockpit.json" and os.path.basename(os.path.dirname(p)).lower() == ".orca" else None


def deny_ledger_write(inp):
    """Write・Edit・MultiEdit の対象が操縦席の帳簿なら断る。worker・担当の場所でも同じ（操縦席を書かない）。"""
    if not (inp.get("hook_event_name") == "PreToolUse" and inp.get("tool_name") in WRITE_TOOLS):
        return False
    target = ledger_path((inp.get("tool_input") or {}).get("file_path"), inp.get("cwd"))
    if not (target and ledger_guard(os.path.dirname(target))):
        return False
    out({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": LEDGER_DENY}})
    return True


def on_card_prompt(root, card_id, inp):
    on_thread_prompt(root, inp, "card", card_id, card_id)


def on_ask_prompt(root, ask_id, inp):
    bound = ask_binding(root, ask_id)
    on_thread_prompt(root, inp, "ask", ask_id, bound.get("カード"), bound.get("仕事"))


HOOKS = {
    "main": {"UserPromptSubmit": on_prompt, "PreCompact": on_precompact, "PostCompact": on_postcompact,
             "SessionStart": on_session_start, "PreToolUse": on_pretool, "PostToolUse": on_posttool, "Stop": on_stop},
    "bare": {"UserPromptSubmit": on_bare_prompt},
    "card": {"UserPromptSubmit": on_card_prompt},
    "ask": {"UserPromptSubmit": on_ask_prompt, "Stop": on_ask_stop,
            "SessionStart": lambda root, ask_id, inp: on_ask_session_start(root, ask_id, inp, fit)},
}


def conversation(inp):
    """(会話の種類, root, 相談・質問の id)。壊れた結び先や顧客の相談、worker は窓口として扱わない。"""
    home = chat_home(inp)
    card = os.environ.get("CONSULT_CARD") or chat_card(home, inp)
    if card:
        return "card", *thread_target(card, CARD_ID)
    ask = os.environ.get("CONSULT_ASK")
    if ask:
        return "ask", *thread_target(ask, ASK_ID)
    if os.environ.get("CONSULT_THREAD") or os.environ.get("ORCA_WORKER") == "1":
        return None
    root = cockpit_root_at(home)
    if root:
        return "main", root, None
    if inp.get("hook_event_name") == "UserPromptSubmit":
        root = orca_main_root(home)
        if root:
            return "bare", root, None
    return None


def note_turn():
    """ターンの始まりを会話ごとに控える。窓と state.ts が、担当の要約を今のターンで書いたものか見分ける（window/turns.ts）。
    Orca の一覧には始まりが無く、画面を誰も開いていないと観測もできないため、発言を受けたここで書く。"""
    chat = os.environ.get("ORCA_AGENT_SESSION_ID") or os.environ.get("ORCA_PANE_KEY")
    # 担当が裏で起こす相談役と worker は、担当の会話の id を受け継ぐことがある
    if not chat or os.environ.get("CONSULT_THREAD") or os.environ.get("ORCA_WORKER") == "1":
        return
    folder = os.path.join(os.environ.get("COCKPIT_DIR") or os.path.expanduser("~/Library/Application Support/cockpit"), "turns")
    path = os.path.join(folder, re.sub(r"[^A-Za-z0-9_-]", "_", chat))
    os.makedirs(folder, exist_ok=True)
    if not os.path.exists(path):
        for old in os.scandir(folder):
            if time.time() - old.stat().st_mtime > 30 * 86400:
                os.remove(old.path)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        f.write(str(int(time.time() * 1000)))
    os.replace(tmp, path)


def hook():
    try:
        inp = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return
    if not isinstance(inp, dict) or deny_ledger_write(inp):
        return
    kind = None
    if inp.get("hook_event_name") == "UserPromptSubmit":
        inp["prompt"] = unwrap_prompt(inp.get("prompt"))
        try:
            note_turn()
        except OSError as e:
            print("compaction-keep: %s" % e, file=sys.stderr)
    try:
        target = conversation(inp)
        if not target:
            return
        kind, root, tid = target
        event = inp.get("hook_event_name")
        fn = HOOKS[kind].get(event)
        if not root or not fn:
            return
        if tid:
            fn(root, tid, inp)
        elif event == "UserPromptSubmit":
            # 発言の記録は自分でロックする（引き継ぎで新しいチャットを起こす間は外す）。
            fn(root, inp)
        else:
            with locked(root):
                fn(root, inp)
    except (OSError, ValueError) as e:
        # 質問では、結び先が無くなり文脈を作れない場合も知らせるだけにする。
        if isinstance(e, ValueError) and kind != "ask":
            raise
        # 記録に失敗しても、プロンプトと作業は止めない
        print("compaction-keep: %s" % e, file=sys.stderr)


# ---------- 道具 ----------

def cmd_consult_marks(args):
    out({"notice": NOTICE_PREFIX, "chat": CHAT_MARK, "question": ASK_QUESTION_HEAD,
         "card_id": CARD_ID.pattern, "ask_id": ASK_ID.pattern})


def cmd_relay(args):
    # 操縦席が古い行をまとめて判定する。1 行ごとに Python を起こさず、短縮前の全文を使う。
    if args.batch:
        prompts = read_input()
        if not isinstance(prompts, list) or not all(isinstance(p, str) for p in prompts):
            sys.exit("compaction-keep: relay --batch < 発言の配列")
        out([is_relay(p) for p in prompts])
        return
    try:
        inp = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        inp = {}
    sys.exit(0 if isinstance(inp, dict) and isinstance(inp.get("prompt"), str) and is_relay(inp["prompt"]) else 1)


def cmd_ledger_guard(args):
    # periodic-reminder.sh が未仕分けの発言を出すかを、この hook と同じ判定で決める。
    sys.exit(0 if ledger_guard(os.path.join(args.root, ".orca")) else 1)


def cmd_start_context(args):
    print(start_context(sys.stdin.read(), args.memo, args.root))


def cmd_register_chat(args):
    if not CARD_ID.fullmatch(args.card) or not args.session:
        sys.exit("compaction-keep: register-chat <root> <カード id> <会話 id>")
    try:
        register_chat(args.root, args.card, args.session)
    except OSError as e:
        sys.exit("compaction-keep: チャットを登録できなかった: %s" % e)


def cmd_ask_binding(args):
    if not ASK_ID.fullmatch(args.ask):
        sys.exit("compaction-keep: ask-binding <root> <質問 id（ask3）>")
    out(ask_binding(args.root, args.ask))


def print_rulings(rows):
    print("\n".join("- " + ruling_line(r) for r in rows) or "- なし")


def cmd_consult_context(args):
    root, card_id = args.root, args.card
    if not CARD_ID.fullmatch(card_id):
        sys.exit("compaction-keep: consult-context <root> <カード id> [--since R<n> [--return <return_id>]]")
    if args.since is None:
        try:
            print(consult_context(root, card_id))
        except ValueError as e:
            sys.exit("compaction-keep: %s" % e)
        return
    card = find_card(root, card_id)
    if card is None:
        sys.exit("compaction-keep: カード %s が帳簿に無い" % card_id)
    stream, tasks, _ = consult_scope(root, card)
    # 反映中の返しから窓口自身が書いた判断は「増えた判断」に数えない。
    new = related_since(rulings(root), card_id, stream, tasks, args.since)
    print_rulings(r for r in new if not args.own or r.get("from_return") != args.own)


def read_input(error="JSON を読めない"):
    try:
        return json.loads(sys.stdin.read())
    except ValueError as e:
        sys.exit("compaction-keep: %s: %s" % (error, e))


def cmd_consult_return(args):
    root, card_id = args.root, args.card
    if not CARD_ID.fullmatch(card_id):
        sys.exit("compaction-keep: consult-return <root> <カード id> < 返しの JSON")
    if find_card(root, card_id) is None:
        sys.exit("compaction-keep: カード %s が帳簿に無い" % card_id)
    data = read_input("返しの JSON を読めない")
    if not isinstance(data, dict):
        sys.exit("compaction-keep: 返しは JSON のオブジェクト 1 つ")
    ret, err = check_return(data, card_id, False, read_json(os.path.join(root, ".orca", "cockpit.user.json"), {}).get("ops"))
    if err:
        sys.exit("compaction-keep: 返しを保存しなかった: %s" % err)
    try:
        row, added = save_return(root, card_id, ret, False, session=os.environ.get("CLAUDE_SESSION_ID") or "")
    except OSError as e:
        sys.exit("compaction-keep: 返しを保存できなかった: %s" % e)
    if not added:
        print("compaction-keep: 同じ%sの返し %s が保存済みなので、新しい番号を付けずに送り直す" % (
            "差し戻し（replaces %s）" % ret["replaces"] if ret.get("replaces") else "op" if ret.get("op") is not None else "中身", row["return_id"]), file=sys.stderr)
    print("return_id %s" % row["return_id"])
    mid, why = notify_main(root, card_id, row, False)
    print("message %s" % mid if mid else "送った（message の id は読めなかった）" if not why else "送れなかった: %s" % why)


def cmd_ask_context(args):
    if not ASK_ID.fullmatch(args.ask):
        sys.exit("compaction-keep: ask-context <root> <質問 id（ask3）> [--since R<n> [--return <return_id>]]")
    try:
        if args.since is None:
            print(ask_context(args.root, args.ask))
        else:
            print_rulings(ask_since(args.root, args.ask, args.since, args.own))
    except ValueError as e:
        sys.exit("compaction-keep: %s" % e)


def cmd_unreflected(args):
    try:
        report = returns_report(args.root, files=True)
    except OSError as e:
        sys.exit("compaction-keep: 返しの記録を読めない: %s" % e)
    left = unreflected_returns(report)
    if left is None:
        sys.exit("compaction-keep: state.ts を読めない（理由は node %s %s --files の出力にある）" % (cockpit_state_path(), args.root))
    if args.json:
        out(left)
    else:
        print("\n".join(unreflected_lines(args.root, report)).strip())


def cmd_rulings(args):
    for r in active_rulings(rulings(args.root)):
        if args.kind is None or r.get("kind") == args.kind:
            print(ruling_line(r))


def cmd_switch(args):
    text, err = switch(args.root, args.agent, takeover_text)
    if text:
        print(text)
    if err:
        sys.exit("compaction-keep switch: " + err)


def cmd_slots(args):
    print("\n".join(slot_lines(args.root, state_report(args.root))).strip())


def cmd_rule(args):
    data = read_input()
    try:
        with locked(args.root):
            row, added = add_ruling(args.root, data, os.environ.get("CLAUDE_SESSION_ID") or "")
    except ValueError as e:
        sys.exit("compaction-keep rule: %s" % e)
    head = "記録しました" if added else "同じ返しの同じ判断が記録済みのため足していません"
    print("%s: %s" % (head, ruling_line(row)) if row["kind"] in BINDING else "%s: %s %s" % (head, row["id"], row["kind"]))


def cmd_resume(args):
    resume(args.root, read_input())


class ToolParser(argparse.ArgumentParser):
    def error(self, message):
        # 引数の誤りも従来の道具と同じく標準エラーと exit 1 で返す。
        sys.exit("compaction-keep: %s" % message)


def agent_name(value):
    if value not in AGENTS:
        sys.exit("compaction-keep: --agent には %s を渡す" % "・".join(AGENTS))
    return value


def return_id(value):
    if not RETURN_ID.fullmatch(value):
        sys.exit("compaction-keep: --return には return_id（d21-1）を渡す")
    return value


def since_number(value):
    m = re.fullmatch(r"R?(\d+)", value)
    if not m:
        sys.exit("compaction-keep: --since には判断の id（R80）を渡す")
    return int(m.group(1))


def tool_parser():
    parser = ToolParser(prog="compaction-keep.py", add_help=False, allow_abbrev=False)
    commands = parser.add_subparsers(required=True)

    def command(name, fn):
        cmd = commands.add_parser(name, add_help=False, allow_abbrev=False)
        cmd.set_defaults(run=fn, cockpit=False, main_only=False)
        return cmd

    def workspace(name, fn, *, required=False, main_only=False):
        cmd = command(name, fn)
        cmd.add_argument("root", nargs=None if required else "?")
        cmd.set_defaults(cockpit=True, main_only=main_only)
        return cmd

    command("relay", cmd_relay).add_argument("--batch", action="store_true")
    command("consult-marks", cmd_consult_marks)
    command("ledger-guard", cmd_ledger_guard).add_argument("root")
    start = command("start-context", cmd_start_context)
    start.add_argument("--memo", nargs=2, metavar=("PATH", "LABEL"))
    start.add_argument("--root")

    workspace("rule", cmd_rule, main_only=True)
    workspace("resume", cmd_resume, main_only=True)
    workspace("switch", cmd_switch, main_only=True).add_argument("--agent", type=agent_name, default="claude")
    workspace("slots", cmd_slots)
    workspace("rulings", cmd_rulings).add_argument("kind", nargs="?")
    workspace("unreflected", cmd_unreflected).add_argument("--json", action="store_true")

    chat = workspace("register-chat", cmd_register_chat, required=True)
    chat.add_argument("card")
    chat.add_argument("session")
    workspace("ask-binding", cmd_ask_binding, required=True).add_argument("ask")
    workspace("consult-return", cmd_consult_return, required=True).add_argument("card")
    for name, fn, target in (("consult-context", cmd_consult_context, "card"), ("ask-context", cmd_ask_context, "ask")):
        context = workspace(name, fn, required=True)
        context.add_argument(target)
        context.add_argument("--since", type=since_number)
        context.add_argument("--return", dest="own", type=return_id)
    return parser


def tool(argv):
    parser = tool_parser()
    args = parser.parse_args(argv)
    if getattr(args, "own", None) and args.since is None:
        parser.error("--return は --since と一緒に渡す")
    thread = "compaction-keep: 相談スレッドは判断の記録を書かない。決まったことは窓口に返す（役割の「窓口に返す」）"
    if args.main_only and (os.environ.get("CONSULT_THREAD") or chat_card(os.getcwd())):
        sys.exit(thread)
    if args.cockpit:
        args.root = cockpit_root_at(args.root if args.root is not None else os.getcwd())
        if not args.root:
            sys.exit("compaction-keep: 操縦席（.orca/cockpit.json）が見つからない")
        if args.main_only and chat_card(args.root):
            sys.exit(thread)
    args.run(args)


if __name__ == "__main__":
    if len(sys.argv) > 1:
        tool(sys.argv[1:])
    else:
        hook()

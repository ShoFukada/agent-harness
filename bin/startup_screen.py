"""Claude Code の起動時に入力を止める画面を見分ける。"""

import re

from orca_cli import orca, result

# Claude Code が起動のときに出して入力を止める画面。上から順に当てる。
STARTUP_SCREENS = (
    ("ログインの画面（この席はログインし直しが要る）",
     re.compile(r"(?i)select login method|please run /login|not logged in|invalid api key|oauth token (?:has )?(?:expired|revoked)")),
    ("フォルダを信頼するかの確認（この席で初めて開く作業場所）", re.compile(r"(?i)do you trust|trust this folder|trust the files in this")),
    ("auto mode を既定にするかの確認", re.compile(r"(?i)set auto mode as my default")),
    ("bypass permissions の同意の確認", re.compile(r"(?i)yes, i accept")),
    ("初回の設定の画面", re.compile(r"(?i)choose the text style|let's get started")),
    # 席ごとに承認が要り、席を移した端末が止まる（2026-11-22 の切り替えで ca-test-plan の端末が止まった）。承認は席ごとに人が一度する（R205）
    ("CLAUDE.md の外部 import の承認（External imports）", re.compile(r"(?i)external (?:claude\.md )?(?:file )?imports|imports files outside")),
)
# 画面の下のこの行数だけを見る。上には開き直した会話の文が残り、確認の画面の文言を含むことがある。
SCREEN_LINES = 25


def screen_tail(handle):
    """端末の今の画面の、空でない最後の行（最大 SCREEN_LINES 行）。読めなければ []。"""
    t = result(orca("terminal", "read", "--terminal", handle, "--screen", timeout=30, report=False)).get("terminal") or {}
    return [l.rstrip() for l in t.get("tail") or [] if l.strip()][-SCREEN_LINES:]


def startup_screen(lines):
    """画面の行から、起動時の確認の画面の名前。当たらなければ None。"""
    text = " ".join(" ".join(lines).split())
    return next((name for name, pat in STARTUP_SCREENS if pat.search(text)), None)

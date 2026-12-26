#!/usr/bin/env python3
"""書き込んだ日本語の空白を詰め、静的な lint の候補を知らせる。

  ja-review.py --hook post   < PostToolUse(Write/Edit/MultiEdit/apply_patch) の入力 JSON

.md / .mdx / .html / .txt のうち、今回の書き込みで変わった行だけを対象にする。
指示文・作業メモ・契約書の条文、1 MB を超えるファイル、UTF-8 で読めないファイルは除く。
ja_spacing で日本語と英数字の間の半角の空白を詰め、読んだ後に変更がなければファイルを更新する。
yomiyasu_lint には HTML のタグを落とした本文を渡し、ja-vocab-lint が拾う語は重ねて知らせない。
詰めた行と lint の候補は additionalContext で返す。JA_REVIEW_SKIP または JA_REVIEW_ACTIVE があれば何もしない。
"""

import difflib
import json
import os
import re
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import ja_spacing  # noqa: E402
import ja_yomiyasu  # noqa: E402
from ja_vocab import VOCAB  # noqa: E402

POST_MAX_FINDINGS = 10
POST_DEADLINE = 25
MAX_FILE_BYTES = 1024 * 1024
GIT_TIMEOUT = 5
TEXT_EXTENSIONS = (".md", ".mdx", ".html", ".txt")
INSTRUCTION_NAMES = {"claude.md", "claude.local.md", "agents.md", "gemini.md", "skill.md", "reminder.md"}
INSTRUCTION_DIRS = {".claude", ".codex", ".agy", "agents", "skills", "commands", "rules", "prompts",
                    "scratchpad"}
INSTRUCTION_NAME_RE = re.compile(r"\Abrief(?:[-_.]|\Z)")
LEGAL_DIRS = {"contracts"}
GUIDE = "ja-writing skill の「書き方の規則」"
JAPANESE_RE = re.compile(r"[ぁ-ゖァ-ヺ一-龯々〆ヵヶ]")
HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", re.M)


def read_raw(path):
    """改行コードをそのまま残して読む。1 MB 超と UTF-8 で読めないファイルは対象外（None）。"""
    try:
        if os.path.getsize(path) > MAX_FILE_BYTES:
            return None
        with open(path, encoding="utf-8", newline="") as fh:
            return fh.read()
    except (OSError, UnicodeDecodeError, ValueError):
        return None


def replace_file(path, before, text):
    """(置き換えたか, 置き換えなかった理由)。読んだ後に変わっていたファイルは触らない。"""
    if read_raw(path) != before:
        return False, "書き直し中にファイルが変わったので更新しなかった"
    directory = os.path.dirname(os.path.abspath(path))
    try:
        handle, temporary = tempfile.mkstemp(prefix=".ja-review-", dir=directory)
    except OSError:
        return False, "ファイルを更新できなかった"
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        try:
            os.chmod(temporary, os.stat(path).st_mode & 0o7777)
        except OSError:
            pass
        os.replace(temporary, path)
    except OSError:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        return False, "ファイルを更新できなかった"
    return True, ""


def normalize(text):
    return (text or "").replace("\r\n", "\n").replace("\r", "\n")


def parse_patch(text):
    paths = []
    for raw in (text or "").splitlines():
        m = re.match(r"\*\*\* (Add|Update|Move to)(?: File)?: (.+)$", raw)
        if m:
            target = m.group(2).strip()
            if target not in paths:
                paths.append(target)
    return paths


def written_paths(tool_input, cwd):
    """書き込み先の絶対パス。file_path か apply_patch のエンベロープから拾う。"""
    path = tool_input.get("file_path")
    if isinstance(path, str) and path:
        return [path]
    if isinstance(tool_input.get("command"), str):
        return [os.path.join(cwd, rel) if cwd and not os.path.isabs(rel) else rel
                for rel in parse_patch(tool_input["command"])]
    return []


def is_instruction_file(path):
    """エージェント向けの指示文と作業メモ、契約書の条文。書き直さない。"""
    parts = os.path.normpath(path).lower().split(os.sep)
    name = parts[-1]
    return (name in INSTRUCTION_NAMES
            or INSTRUCTION_NAME_RE.match(name) is not None
            or any(p in INSTRUCTION_DIRS or p in LEGAL_DIRS for p in parts[:-1]))


def emit(payload):
    json.dump(payload, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")


def fragments(tool_input, path, cwd):
    """書き込みが入れた文字列の断片。ファイル全体を書いたときは None。"""
    if isinstance(tool_input.get("content"), str):
        return None
    if isinstance(tool_input.get("edits"), list):
        return [e.get("new_string") for e in tool_input["edits"] if isinstance(e, dict)]
    if "new_string" in tool_input:
        return [tool_input.get("new_string")]
    if isinstance(tool_input.get("command"), str) and VOCAB is not None:
        return [fragment for rel, parts in VOCAB.parse_patch(tool_input["command"])
                if os.path.normpath(os.path.join(cwd, rel)) == os.path.normpath(path)
                for fragment in parts]
    return None


def original_of(result):
    """Write / Edit の結果（tool_response）にある、書き込む前の本文。

    新しいファイルは ""、書いていない（staged）か分からないときは None。
    """
    if not isinstance(result, dict) or result.get("staged") is True:
        return None
    if isinstance(result.get("originalFile"), str):
        return result["originalFile"]
    if result.get("type") == "create":
        return ""
    return None


def lines_since(before, after):
    """before から after で変わった行（after での 1 始まりの行番号）の集合。消しただけの所は含まない。"""
    diff = difflib.SequenceMatcher(None, normalize(before).split("\n"), normalize(after).split("\n"), autojunk=False)
    return {j + 1 for tag, _, _, j1, j2 in diff.get_opcodes() if tag != "equal" for j in range(j1, j2)}


def written_lines(tool_input, before, after):
    """1 つの書き込みが after で変えた行。

    Edit は before の中の old_string の位置から決める。本文全体の行の差分だと、近くに同じ内容の行が
    あるとき、変えていない方の行を変えたと取り違える。
    """
    old, new = tool_input.get("old_string"), tool_input.get("new_string")
    if isinstance(old, str) and old and isinstance(new, str) and not tool_input.get("replace_all") \
            and before.count(old) == 1:
        start = normalize(before[:before.find(old)]).count("\n")
        return {start + n for n in lines_since(old, new)}
    return lines_since(before, after)


def git_changed_lines(path):
    """HEAD から変わった行の番号の集合。git の管理外か HEAD に無いファイルは None（全行が新しい）。

    git を呼べなかったときは空の集合を返し、どの行も直さない。
    """
    directory, name = os.path.split(os.path.abspath(path))
    try:
        if subprocess.run(["git", "-C", directory, "rev-parse", "--is-inside-work-tree"],
                          capture_output=True, timeout=GIT_TIMEOUT).returncode != 0:
            return None
        tree = subprocess.run(["git", "-C", directory, "ls-tree", "-z", "HEAD", "--", name],
                              capture_output=True, timeout=GIT_TIMEOUT)
        if tree.returncode != 0:
            return set()
        if not tree.stdout:
            return None
        diff = subprocess.run(
            ["git", "-C", directory, "diff", "--no-color", "--no-ext-diff", "-U0", "HEAD", "--", name],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=GIT_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return set()
    if diff.returncode != 0:
        return set()
    lines = set()
    for m in HUNK_RE.finditer(diff.stdout):
        start = int(m.group(1))
        lines.update(range(start, start + int(m.group(2) or 1)))
    return lines


def changed_lines(tool_input, before, text, path, cwd):
    """今回変わった行の番号。全行が新しいときは None。

    書き込む前の本文が無ければ、Edit や apply_patch の断片を本文から探す。
    ファイル全体の書き込みと、断片が複数箇所にあるときは HEAD との差分を使う。
    """
    if before is not None:
        return written_lines(tool_input, before, text)
    parts = fragments(tool_input, path, cwd)
    if parts is None:
        return git_changed_lines(path)
    lines = set()
    ambiguous = False
    for fragment in parts:
        if not isinstance(fragment, str) or not fragment.strip():
            continue
        # 別の hook が先に空白を詰めた場合も、位置が一意に決まる断片を使う。
        found = [f for f in (fragment, ja_spacing.tighten(fragment)) if f in text]
        if not found:
            continue
        placed = next((f for f in found if text.count(f) == 1), None)
        if placed is None:
            ambiguous = True
            continue
        first = text.count("\n", 0, text.find(placed)) + 1
        span = placed[:-1] if placed.endswith("\n") else placed
        lines.update(range(first, first + span.count("\n") + 1))
    if ambiguous:
        lines.update(git_changed_lines(path) or ())
    return lines


def known_word(finding):
    """ja-vocab-lint の単語表にもある slop_vocabulary。同じ語を 2 つの hook から指摘しない。"""
    if finding.get("rule") != "slop_vocabulary" or VOCAB is None:
        return False
    word = re.search(r"「([^」]+)」", finding.get("message") or "")
    return bool(word and VOCAB.scan(word.group(1))["hits"])


def lint_notice(path, findings):
    shown = ["%s 行目 %s: %s" % (f.get("line"), f.get("rule"), " ".join((f.get("snippet") or "").split())[:40])
             for f in findings[:POST_MAX_FINDINGS]]
    if len(findings) > POST_MAX_FINDINGS:
        shown.append("ほか %d 件" % (len(findings) - POST_MAX_FINDINGS))
    return ("%s に yomiyasu の lint の候補がある。%sに照らして直すものだけ直す（意味や用語を担う表現は残す）:\n%s"
            % (path, GUIDE, "\n".join("- " + line for line in shown)))


def spacing_notice(path, before, after):
    numbers = [str(n) for n, (a, b) in enumerate(
        zip(normalize(before).split("\n"), normalize(after).split("\n")), 1) if a != b]
    return ("%s の %s 行目で、日本語と英数字の間の半角の空白を詰めた（%s）。"
            "このファイルを続けて Edit するなら読み直す" % (path, "・".join(numbers), GUIDE))


def hook_post(payload):
    tool_input = payload.get("tool_input") or {}
    response = payload.get("tool_response")
    if isinstance(response, dict) and response.get("staged") is True:
        return
    cwd = payload.get("cwd") or ""
    deadline = time.monotonic() + POST_DEADLINE
    notes = []
    for path in written_paths(tool_input, cwd):
        if not path.lower().endswith(TEXT_EXTENSIONS) or is_instruction_file(path):
            continue
        if deadline - time.monotonic() < 1:
            break
        raw = read_raw(path)
        if raw is None:
            continue
        text = normalize(raw)
        if not JAPANESE_RE.search(text):
            continue
        lines = changed_lines(tool_input, original_of(response), text, path, cwd)
        tightened = ja_spacing.tighten(raw, lines)
        if tightened != raw:
            written, _ = replace_file(path, raw, tightened)
            if written:
                text = normalize(tightened)
                notes.append(spacing_notice(path, raw, tightened))
        prose = ja_yomiyasu.html_text(text) if path.lower().endswith(".html") else text
        if not JAPANESE_RE.search(prose):
            continue
        findings = ja_yomiyasu.lint(prose, timeout=deadline - time.monotonic())
        if not findings:
            continue
        findings = [f for f in findings
                    if (lines is None or f.get("line") in lines) and not known_word(f)]
        if findings:
            notes.append(lint_notice(path, findings))
    if notes:
        emit({"hookSpecificOutput": {
            "hookEventName": payload.get("hook_event_name") or "PostToolUse",
            "additionalContext": "\n\n".join(notes),
        }})


def main(argv):
    if os.environ.get("JA_REVIEW_SKIP") or os.environ.get("JA_REVIEW_ACTIVE"):
        return 0
    if argv != ["--hook", "post"]:
        sys.stderr.write(__doc__)
        return 0
    try:
        payload = json.load(sys.stdin)
    except ValueError:
        return 0
    hook_post(payload)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        sys.exit(0)

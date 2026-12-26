import functools
import json
import os
import re
import shlex
import subprocess
import sys


# label の変更を見落とさないよう、一覧は一度の PreToolUse 内だけで共有する。
@functools.lru_cache(maxsize=1)
def profiles():
    try:
        result = subprocess.run(["orca", "browser", "tab", "profile", "list", "--json"],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=3, check=True)
        data = json.loads(result.stdout)
        if data["ok"] is True and isinstance(data["result"]["profiles"], list):
            return data["result"]["profiles"]
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        pass
    return []


def allowed_profile(profile_id):
    labels = [p.get("label") for p in profiles() if isinstance(p, dict) and p.get("id") == profile_id]
    return (bool(profile_id) and len(labels) == 1 and isinstance(labels[0], str)
            and bool(labels[0].strip()) and "admin" not in labels[0].casefold())


def options(args, name):
    for i, arg in enumerate(args):
        if arg == name:
            yield args[i + 1] if i + 1 < len(args) else ""
        elif arg.startswith(name + "="):
            yield arg[len(name) + 1:]


def subcommands(args):
    # Orca は --json browser cookie --page <id> get の順でも受け付ける。
    words = []
    it = iter(args)
    for arg in it:
        if not arg.startswith("--"):
            words.append(arg)
        elif "=" not in arg and arg not in ("--json", "--headless", "--focus", "--show-profile", "--include-changed",
                                           "--secure", "--httpOnly"):
            next(it, None)
    return words


def browser_reason(words, args, worker, different_host):
    if words[:1] == ["exec"]:
        for value in options(args, "--command"):
            inner = shlex.split(value)
            reason = browser_reason(subcommands(inner), inner, worker, different_host)
            if reason:
                return reason
    if words and words[0] in ("cookie", "cookies"):
        if words[1:2] in (["get"], ["list"]) or words == ["cookies"]:
            return "Cookie の値が出力されるため、取得を止めました。"
        if worker and len(words) > 1 and words[1] != "sources":
            return "worker は Cookie の取り込み・更新・書き込みはできません。担当に依頼してください。"
    if not worker:
        return None
    if words[:2] == ["tab", "profile"] and len(words) > 2 and words[2] not in ("list", "show"):
        return "worker はブラウザのプロファイルを変更できません。担当に依頼してください。"
    for profile in options(args, "--profile"):
        if different_host or not allowed_profile(profile):
            return "worker は admin または名前を確認できないプロファイルを使えません。"
    return None


def commands(command):
    # 改行も区切りにする。引用した説明文や URL の中の空白・記号は引数に残す。
    lexer = shlex.shlex(command.replace("\\\n", ""), posix=True, punctuation_chars=";&|()<>\n\x60")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    lexer.commenters = ""
    segment = []
    for token in lexer:
        if token in (">", ">>", "<"):
            next(lexer, None)
        elif token and all(c in lexer.punctuation_chars for c in token):
            if segment:
                yield segment
            segment = []
        else:
            segment.append(token)
    if segment:
        yield segment


def shell_reason(command, worker):
    # 二重引用符の中のコマンド置換は shlex では一つの引数にまとまる。
    for part in re.finditer(r"'[^']*'|(?<!\\)\$\(([^()]*)\)", command):
        if part[1] and "orca" in part[1]:
            reason = shell_reason(part[1], worker)
            if reason:
                return reason
    for segment in commands(command):
        different_host = False
        for i, word in enumerate(segment):
            name = os.path.basename(word)
            if re.match(r"^[A-Za-z_]\w*=", word):
                different_host |= word.startswith(("ORCA_ENVIRONMENT=", "ORCA_PAIRING_CODE="))
                continue
            if name in ("env", "sudo", "command", "exec", "time", "nohup", "if", "then", "else", "do", "!", "{",
                        "--", "-i", "--ignore-environment"):
                continue
            args = segment[i + 1:]
            if name in ("sh", "bash", "zsh") and len(args) >= 2 and re.fullmatch("-[a-zA-Z]*c", args[0]):
                reason = shell_reason(args[1], worker)
                if reason:
                    return reason
            if name not in ("orca", "orca-dev", "orca-ide") or "--help" in args:
                break
            words = subcommands(args)
            if worker and words[:2] == ["repo", "set"] and list(options(args, "--browser-profile")):
                return "worker は案件のブラウザのプロファイルを変更できません。"
            if words[:1] == ["browser"]:
                # 別の接続先の id は、この hook が取得した一覧では判定できない。
                different_host |= any(a.split("=")[0] in ("--environment", "--pairing-code") for a in args)
                reason = browser_reason(words[1:], args, worker, different_host)
                if reason:
                    return reason
            break
    return None


def risky_browser_text(command):
    # heredoc の文章で引用符が閉じないことがある。別の行や別のコマンドの語はつなげない。
    plain = command.replace("\\\n", "").replace("'", "").replace('"', "")
    for part in re.split(r"[\n;&|]", plain):
        if re.search(r"\borca\b.*--browser-profile\b", part):
            return True
        if re.search(r"\borca\b.*\bbrowser\b.*(?:\bcookies?\b|--profile\b|"
                     r"\btab\s+profile\s+(?:set|use-default|clone|create|delete)\b)", part):
            return True
    return False


def decision(data):
    worker = os.environ.get("ORCA_WORKER") == "1"
    tool = data.get("tool_name", "Bash")
    if worker and re.fullmatch(r"mcp__.*backlog.*__.*", tool, re.I):
        action = tool.rsplit("__", 1)[-1].lower().removeprefix("backlog_")
        if not action.startswith(("get_", "list_", "search_", "count_")):
            return "worker は Backlog の読み取りだけ行えます。書き込みは担当に依頼してください。"
    if tool == "Bash":
        command = (data.get("tool_input") or {}).get("command", "")
        try:
            return shell_reason(command, worker)
        except ValueError:
            if risky_browser_text(command):
                return "Orca のブラウザ操作を判別できません。コマンドを分けてください。"
    return None


if __name__ == "__main__":
    reason = decision(json.load(sys.stdin))
    if reason:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                                "permissionDecisionReason": reason}}, ensure_ascii=False))

"""担当の居場所を保護し、片付けの前に失うファイルを調べる。"""

import filecmp
import os
import subprocess

# ルートから写される自分用のメモと設定。ルートと同じ中身でも、確かめた後に人が保存しうるので無人では消さない。
LOCAL_NOTES = {"CLAUDE.local.md", ".claude/settings.local.json"}
# 消しても作り直せる、無視されたディレクトリの名前。ここに無い無視されたディレクトリ（postgres_data など）は固有のデータとして残す。
REGEN = {"node_modules", ".venv", "venv", "dist", "build", ".next", ".nuxt", ".output", "__pycache__", ".turbo", ".cache",
         ".pytest_cache", ".mypy_cache", ".ruff_cache", ".parcel-cache", ".svelte-kit", "coverage", ".tox", ".gradle"}


def git(path, *args):
    return subprocess.run(["git", "-C", path] + list(args), capture_output=True, text=True)


def failed(r, what):
    return "git %s が通らない（%s）" % (what, " ".join(r.stderr.split())[:120])


def lock_reason(task):
    return "orca-launch --lead の担当の居場所 " + task


def protect_lead(path, task):
    """会話や端末がなくなっても、開いている担当の居場所を Orca の自動掃除から守る。"""
    result = git(path, "worktree", "lock", "--reason", lock_reason(task), path)
    return failed(result, "worktree lock") if result.returncode else None


def unprotect_lead(path, task):
    """この Task を立てたときの印だけを外す。旧版で立てた印のない担当はそのまま片付けられる。"""
    result = git(path, "worktree", "list", "--porcelain", "-z")
    if result.returncode:
        return False, failed(result, "worktree list")
    for record in result.stdout.split("\0\0"):
        location, *fields = record.split("\0")
        if not location.startswith("worktree ") or os.path.realpath(location[9:]) != os.path.realpath(path):
            continue
        lock = next((f for f in fields if f == "locked" or f.startswith("locked ")), None)
        if not lock:
            return False, None
        if not task or lock != "locked " + lock_reason(task):
            return False, "この担当を立てたときとは別のロックがある"
        result = git(path, "worktree", "unlock", path)
        if result.returncode:
            return False, failed(result, "worktree unlock")
        return True, None
    return False, "git worktree list に居場所がない"


def same_file(a, b):
    """a が b の写し（別の実体で中身が同じ通常ファイル）か。b が a を指すリンクなら写しではない。"""
    return all(os.path.isfile(x) and not os.path.islink(x) for x in (a, b)) and not os.path.samefile(a, b) \
        and filecmp.cmp(a, b, shallow=False)


def entries(out):
    """git status --porcelain -z の 1 件ずつ。改名とコピーの元のパスは飛ばす。"""
    parts, out_ = out.split("\0"), []
    i = 0
    while i < len(parts):
        if parts[i]:
            out_.append(parts[i])
            i += 1 if not parts[i].startswith("## ") and set(parts[i][:2]) & {"R", "C"} else 0
        i += 1
    return out_


def cache(path, rel):
    """rel が、中身が「*」だけの .gitignore を置いたディレクトリ（.pytest_cache・.husky/_ など道具が作り直す置き場）の下にあるか。"""
    d = os.path.dirname(rel)
    while d:
        try:
            with open(os.path.join(path, d, ".gitignore"), encoding="utf-8") as fh:
                if [l.strip() for l in fh if l.strip() and not l.startswith("#")] == ["*"]:
                    return True
        except (OSError, UnicodeDecodeError):
            pass
        d = os.path.dirname(d)
    return False


def leftovers(path, root):
    """worktree と一緒に消えて戻せないもの。{"head": status の ## の行の今のブランチ, "files": 未 commit・未追跡のファイル,
    "dirs": 作り直せると決めていない無視されたディレクトリ, "own": ルートと違うかルートに無い無視されたファイル}。git が通らなければ {"error": 1 行}。
    ルートから写された CLAUDE.local.md なども数える（確かめたあとに人が保存しうるので、無人では消さない）。"""
    st = git(path, "status", "--porcelain", "-z", "--branch", "--untracked-files=all")
    if st.returncode != 0:
        return {"error": failed(st, "status")}
    head, files = None, []
    for line in entries(st.stdout):
        if line.startswith("## "):
            head = line[3:].split("...", 1)[0]
        else:
            files.append(line[3:])
    # git の外の .env などは worktree と一緒に消えて戻せない（2026-11-21 に local-dev の worktree の .env がルートと違っていた）。
    # 無視の規則に当たったディレクトリは、REGEN の名前（node_modules・.venv など）だけを作り直せるものとして見ない。
    # それ以外（postgres_data・minio_data など）はローカルの DB などの固有のデータでありうるので、中身を見ずに残す理由にする。
    # matching にするのは、未追跡のディレクトリの中の無視されたファイル（config/.env）が config/ に畳まれないようにするため。
    ig = git(path, "status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=all")
    if ig.returncode != 0:
        return {"head": head, "files": files, "error": failed(ig, "status --ignored")}
    ignored = [l[3:] for l in entries(ig.stdout) if l.startswith("!! ")]
    dirs = [d for d in ignored if d.endswith("/") and os.path.basename(d.rstrip("/")) not in REGEN and not cache(path, d.rstrip("/"))]
    own = [f for f in ignored if not f.endswith("/") and os.path.basename(f) != ".DS_Store" and not cache(path, f)
           and (f in LOCAL_NOTES or not (root and same_file(os.path.join(path, f), os.path.join(root, f))))]
    return {"head": head, "files": files, "dirs": dirs, "own": own}

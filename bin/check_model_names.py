"""役割表の外にある版つきのモデル名を探す。python3 bin/check_model_names.py <フォルダ>"""

import argparse
import os
from pathlib import Path
import re
import subprocess
import sys

# 表示名とコマンドの ID を拾う。Astra や Neon の後ろの整数はレビューの回数にも使う。
MODEL = re.compile(r"(?<![a-z0-9])(?:(?:claude[ -])?(?:opus|sonnet|haiku|fable)|gpt|gemini)[ -]?\d+(?:[.-]\d+)*"
                   r"(?:[ -](?:astra|sol|neon|carbon|pro|flash))?"
                   r"|(?<![a-z0-9])claude[ -]\d+(?:[.-]\d+)*[ -](?:opus|sonnet|haiku|fable)"
                   r"|(?<![a-z0-9])(?:astra|neon|carbon)[ -]?\d+\.\d+", re.I)
TABLE = Path(__file__).resolve().parents[1] / "claude/bin/agent_models.py"


def files(root):
    if (root / ".git").exists():
        names = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=root)
        for name in os.fsdecode(names).split("\0"):
            if name:
                yield root / name
    else:
        for folder, dirs, names in os.walk(root):
            dirs[:] = sorted(set(dirs) - {".git", ".orca", "node_modules", "__pycache__"})
            for name in sorted(names):
                yield Path(folder) / name


def find_model_names(folder):
    """検査に引っかかった行を「相対パス:行番号: モデル名」で返す。"""
    root = Path(folder).resolve()
    if not root.is_dir():
        raise NotADirectoryError(root)
    for file in files(root):
        path = file.relative_to(root)
        # 架空の会話・記録は起動設定ではない。テスト本体の期待値は検査する。
        if {"testdata", "fixtures"} & set(path.parts):
            continue
        if file.is_symlink() or not file.is_file() or path.name.startswith(".env"):
            continue
        if path.suffix not in ("", ".py", ".sh", ".ts", ".js", ".md", ".txt", ".html", ".json", ".toml", ".yaml", ".yml", ".nix"):
            continue
        in_table = False
        for n, line in enumerate(file.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            if file == TABLE and line.startswith("SLOTS = {"):
                in_table = True
            if in_table:
                if line.startswith("}"):
                    in_table = False
                continue
            # 経緯を残す理由がある行と、拒否を確かめるための不正な入力だけを除く。
            if re.search(r"<!-- model-history: \S.+?-->", line):
                continue
            if path.name.endswith(("_test.py", ".test.ts")) and line.rstrip().endswith(("# model-rejected", "// model-rejected")):
                continue
            for hit in MODEL.finditer(line):
                yield f"{path}:{n}: {hit.group()}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    folder = parser.parse_args().folder
    if not folder.is_dir():
        parser.error(f"フォルダが無い: {folder}")
    problems = list(find_model_names(folder))
    for problem in problems:
        print(problem)
    sys.exit(bool(problems))

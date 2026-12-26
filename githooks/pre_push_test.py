import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HOOK = Path(__file__).resolve().with_name("pre-push")


class PrePush(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.env = {"HOME": str(self.home), "PATH": os.environ["PATH"], "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null"}
        self.names = self.home / ".config/nix-darwin/claude/client-names.txt"
        self.names.parent.mkdir(parents=True)
        self.names.write_text("# 見本\naoba\n青葉物流\n@example.com\n", encoding="utf-8")
        self.repo = self.home / "repo"
        self.git("init", "-q", "--bare", str(self.home / "remote.git"), cwd=self.home)
        self.git("init", "-q", "-b", "main", str(self.repo), cwd=self.home)
        self.git("config", "core.hooksPath", str(HOOK.parent))
        self.git("remote", "add", "origin", str(self.home / "remote.git"))
        self.commit("最初の版", "ok")
        self.push()

    def git(self, *args, cwd=None, ok=True):
        r = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", *args],
                           cwd=cwd or self.repo, env=self.env, capture_output=True, text=True)
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def commit(self, message, text, name="a.txt"):
        (self.repo / name).write_text(text + "\n", encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)

    def push(self, *args, blocked=None):
        r = self.git("push", "-q", *(args or ("origin", "main")), ok=blocked is None)
        if blocked:
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(blocked, r.stderr)

    def test_clean_push_passes(self):
        # 語の一部（aobaya）は当てない。
        self.commit("直す", "aobaya の画面")
        self.push()

    def test_names_in_file_message_and_path_are_blocked(self):
        for message, text, name, where in (
            ("直す", "Aoba-haisha の表示", "a.txt", "a.txt:1:"), ("直す", "青葉物流さま向け", "a.txt", "a.txt:1:"),
            ("直す", "info@example.com", "a.txt", "a.txt:1:"), ("件名\n\naoba で起きた", "ok2", "a.txt", "の文: aoba"),
            ("直す", "ok", "aoba.md", "ファイル名: aoba.md")):
            with self.subTest(text=text, message=message, name=name):
                self.commit(message, text, name)
                self.push(blocked=where)
                self.git("reset", "-q", "--hard", "origin/main")

    def test_name_removed_by_a_later_commit_is_blocked(self):
        self.commit("足す", "aoba")
        self.commit("消す", "ok")
        self.push(blocked="commit ")
        self.push("origin", "main:refs/heads/other", blocked="commit ")

    def test_name_left_in_the_pushed_version_is_blocked(self):
        self.git("config", "core.hooksPath", "/dev/null")
        self.commit("前からある", "aoba")
        self.push()
        self.git("config", "core.hooksPath", str(HOOK.parent))
        self.commit("別の直し", "ok", "b.txt")
        self.push(blocked="a.txt:1:")

    def test_rewritten_history_can_be_pushed(self):
        self.commit("直す", "ok2")
        self.push()
        self.git("commit", "-q", "--amend", "-m", "書き換えた")
        self.push("--force", "origin", "main")

    def test_missing_or_empty_list_blocks(self):
        self.commit("直す", "ok2")
        self.names.write_text("# 空\n", encoding="utf-8")
        self.push(blocked="一覧が空")
        self.names.unlink()
        self.push(blocked="push を止めました")

    def test_deleting_a_branch_passes(self):
        self.push("origin", "main:refs/heads/other")
        self.push("origin", ":refs/heads/other")


if __name__ == "__main__":
    unittest.main()

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


COMMAND = Path(__file__).resolve().with_name("backlog-mcp")


class BacklogMcp(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        fake = self.home / "npx"
        fake.write_text("""#!/bin/sh
set -eu
test "$PWD" = /
test "$*" = '--yes --ignore-scripts backlog-mcp-server@0.26.1'
test "$BACKLOG_DOMAIN" = fake.invalid
test "$BACKLOG_API_KEY" = 'sample#test'
test -z "${UNRELATED-}"
test "$LOG_LEVEL" = silent
echo "$BACKLOG_DOMAIN $BACKLOG_API_KEY" >&2
echo started
""")
        fake.chmod(0o755)
        self.projects = self.home / ".config/nix-darwin/claude/backlog-projects.txt"
        self.projects.parent.mkdir(parents=True)
        self.projects.write_text("aoba/haisha\nminato/order\nhokuto/ticket\n")
        self.env = dict(os.environ, HOME=str(self.home), PATH=str(self.home) + ":" + os.environ["PATH"],
                        BACKLOG_API_KEY="ambient", BACKLOG_DOMAIN="ambient", UNRELATED="ambient")

    def repo(self, name):
        root = self.home / "medurance" / name
        root.mkdir(parents=True)
        self.git(root, "init", "-q")
        (root / ".env").write_text("export BACKLOG_API_KEY = 'sample#test' # note\n"
                                   'BACKLOG_DOMAIN="fake.invalid"\nUNRELATED=ignored\n')
        return root

    def git(self, root, *args):
        subprocess.run(["git", "-c", "user.name=fixture", "-c", "user.email=test@example.invalid",
                        "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
                       cwd=root, env=self.env, check=True, capture_output=True)

    def launch(self, cwd, error=None):
        r = subprocess.run([COMMAND], cwd=cwd, env=self.env, capture_output=True, text=True)
        for value in ("fake.invalid", "sample#test", "ambient"):
            self.assertNotIn(value, r.stdout + r.stderr)
        if error:
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(error, r.stderr)
            self.assertEqual(r.stdout, "")
        else:
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(r.stdout, "started\n")

    def test_listed_roots(self):
        for project in ("aoba/haisha", "minato/order", "hokuto/ticket"):
            self.launch(self.repo(project))

    def test_linked_worktree_uses_original_env(self):
        root = self.repo("minato/order")
        self.git(root, "commit", "--allow-empty", "-m", "fixture")
        wt = self.home / "other"
        self.git(root, "worktree", "add", "--detach", str(wt))
        (wt / "sub").mkdir()
        self.launch(wt / "sub")
        (wt / ".env").write_text("BACKLOG_DOMAIN=wrong\n")
        self.launch(wt)

    def test_outside_and_same_name_are_refused(self):
        self.launch(self.home, "対象外")
        self.launch(self.repo("other/order"), "対象外")

    def test_missing_list_is_refused(self):
        root = self.repo("aoba/haisha")
        self.projects.unlink()
        self.launch(root, "一覧")

    def test_missing_empty_or_malformed_values_are_refused(self):
        root = self.repo("aoba/haisha")
        path = root / ".env"
        path.unlink()
        self.launch(root, ".env")
        for key in ("", "BACKLOG_API_KEY=", "BACKLOG_API_KEY='sample#test"):
            path.write_text("BACKLOG_DOMAIN=fake.invalid\n" + key)
            self.launch(root, ".env")


if __name__ == "__main__":
    unittest.main()

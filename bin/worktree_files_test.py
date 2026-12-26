"""担当の立て直し時に残すファイルを、実際の Git の無視規則で確かめる。"""

import subprocess
import tempfile
import unittest
from pathlib import Path

from worktree_files import leftovers


class WorktreeFilesTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "child"
        subprocess.run(["git", "init", "-q", self.path], check=True)
        (self.path / ".git/info/exclude").write_text(
            "postgres_data/\nnode_modules/\nCLAUDE.local.md\n*.local\n")

    def test_database_survives_but_dependencies_can_be_rebuilt(self):
        for name in ["postgres_data", "node_modules"]:
            (self.path / name).mkdir()
            (self.path / name / "file").touch()
        self.assertEqual(leftovers(self.path, self.root)["dirs"], ["postgres_data/"])

    def test_local_notes_and_distinct_files_survive_even_inside_untracked_dirs(self):
        for base in [self.path, self.root]:
            (base / "CLAUDE.local.md").touch()
            (base / "copy.local").touch()
            (base / "config").mkdir()
            (base / "config/data.local").write_text(base.name)
        (self.path / "config/new").touch()
        result = leftovers(self.path, self.root)
        self.assertCountEqual(result["own"], ["CLAUDE.local.md", "config/data.local"])
        self.assertEqual(result["files"], ["config/new"])

    def test_link_back_to_the_child_is_not_a_copy(self):
        child = self.path / "copy.local"
        child.touch()
        (self.root / child.name).symlink_to(child)
        self.assertEqual(leftovers(self.path, self.root)["own"], ["copy.local"])


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""書き込んだ行だけの空白詰めと lint の通知、yomiyasu との連携を確かめる。"""

import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location("ja_review", os.path.join(_HERE, "ja-review.py"))
review = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(review)


class TempDir(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ja-review-test-")
        self.addCleanup(shutil.rmtree, self.dir, True)

    def write(self, name, text):
        path = os.path.join(self.dir, name)
        directory = os.path.dirname(path)
        if not os.path.isdir(directory):
            os.makedirs(directory)
        with io.open(path, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        return path

    def read(self, path):
        with io.open(path, encoding="utf-8", newline="") as fh:
            return fh.read()


class ReadGuards(TempDir):
    def test_oversized_file_is_not_read(self):
        path = self.write("big.md", "あ" * (review.MAX_FILE_BYTES // 3 + 10))
        self.assertGreater(os.path.getsize(path), review.MAX_FILE_BYTES)
        self.assertIsNone(review.read_raw(path))

    def test_non_utf8_file_is_not_read(self):
        path = os.path.join(self.dir, "sjis.md")
        with open(path, "wb") as fh:
            fh.write("日本語の本文。".encode("shift_jis"))
        self.assertIsNone(review.read_raw(path))

    def test_plain_file_is_read_as_is(self):
        path = self.write("a.md", "本文。\r\n")
        self.assertEqual(review.read_raw(path), "本文。\r\n")


class ReplaceFile(TempDir):
    def test_unchanged_file_is_replaced(self):
        path = self.write("a.md", "元の本文\n")
        self.assertEqual(review.replace_file(path, "元の本文\n", "直した本文\n"), (True, ""))
        self.assertEqual(self.read(path), "直した本文\n")

    def test_file_changed_underneath_is_left_alone(self):
        path = self.write("a.md", "他の人が書いた本文\n")
        written, problem = review.replace_file(path, "元の本文\n", "直した本文\n")
        self.assertFalse(written)
        self.assertIn("書き直し中にファイルが変わった", problem)
        self.assertEqual(self.read(path), "他の人が書いた本文\n")

    def test_permissions_are_kept(self):
        path = self.write("a.md", "元の本文\n")
        os.chmod(path, 0o640)
        review.replace_file(path, "元の本文\n", "直した本文\n")
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o640)

    def test_no_temporary_file_is_left_behind(self):
        path = self.write("a.md", "元の本文\n")
        review.replace_file(path, "元の本文\n", "直した本文\n")
        self.assertEqual([n for n in os.listdir(self.dir) if n.startswith(".ja-review-")], [])


class WrittenPaths(TempDir):
    def test_file_path_is_taken_as_is(self):
        self.assertEqual(review.written_paths({"file_path": "/tmp/a.md", "content": "本文"}, ""),
                         ["/tmp/a.md"])

    def test_apply_patch_paths_resolve_against_cwd(self):
        command = "*** Begin Patch\n*** Update File: docs/a.md\n@@\n+本文\n*** End Patch\n"
        self.assertEqual(review.written_paths({"command": command}, "/work"),
                         ["/work/docs/a.md"])

    def test_unrelated_input_yields_nothing(self):
        self.assertEqual(review.written_paths({"pattern": "本文"}, ""), [])


class ChangedLines(TempDir):
    def test_lines_since_the_original_exclude_edit_context(self):
        before = "既存の 3 件\n旧文\n残り 4 件\n"
        text = "既存の 3 件\n新文\n残り 4 件\n"
        edit = {"file_path": "a.md", "old_string": before, "new_string": text}
        self.assertEqual(review.changed_lines(edit, before, text, "a.md", self.dir), {2})

    def test_a_new_file_from_the_original_is_every_line(self):
        self.assertEqual(review.changed_lines({"content": "一\n二\n"}, "", "一\n二\n", "a.md", ""), {1, 2})

    def test_original_of_reads_edit_and_create_results(self):
        self.assertEqual(review.original_of({"filePath": "a", "originalFile": "前"}), "前")
        self.assertEqual(review.original_of({"type": "create", "filePath": "a", "originalFile": None}), "")
        self.assertIsNone(review.original_of({"filePath": "a", "originalFile": "前", "staged": True}))
        self.assertIsNone(review.original_of({"filePath": "a", "success": True}))
        self.assertIsNone(review.original_of(None))

    def test_a_fragment_ending_in_a_newline_does_not_take_the_next_line(self):
        text = "一\n新しい行\n三\n"
        edit = {"file_path": "a.md", "old_string": "x", "new_string": "新しい行\n"}
        self.assertEqual(review.changed_lines(edit, None, text, "a.md", self.dir), {2})

    def test_an_edit_next_to_an_identical_line_is_placed_by_its_position(self):
        edit = {"file_path": "a.md", "old_string": "旧文", "new_string": "3 件"}
        self.assertEqual(review.changed_lines(edit, "旧文\n3 件", "3 件\n3 件", "a.md", self.dir), {1})


def git(directory, *args):
    subprocess.run(["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.com",
                    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"] + list(args),
                   check=True, capture_output=True)


class GitChangedLines(TempDir):
    def setUp(self):
        TempDir.setUp(self)
        git(self.dir, "init", "-q")
        self.path = self.write("doc.md", "一\n二\n三\n四\n")
        git(self.dir, "add", "doc.md")
        git(self.dir, "commit", "-qm", "init")

    def test_lines_changed_since_head(self):
        self.write("doc.md", "一\n2\n三\n四\n五\n")
        self.assertEqual(review.git_changed_lines(self.path), {2, 5})

    def test_an_unchanged_file_has_no_lines(self):
        self.assertEqual(review.git_changed_lines(self.path), set())

    def test_a_failed_tree_lookup_changes_no_lines(self):
        real = subprocess.run

        def broken(args, **kwargs):
            if "ls-tree" in args:
                return subprocess.CompletedProcess(args, 128, b"", b"fatal: bad tree")
            return real(args, **kwargs)
        with mock.patch.object(review.subprocess, "run", broken):
            self.assertEqual(review.git_changed_lines(self.path), set())

    def test_a_git_failure_changes_no_lines(self):
        def timeout(*args, **kwargs):
            raise subprocess.TimeoutExpired("git", 5)
        with mock.patch.object(review.subprocess, "run", timeout):
            self.assertEqual(review.git_changed_lines(self.path), set())

    def test_untracked_and_outside_git_are_none(self):
        self.assertIsNone(review.git_changed_lines(self.write("new.md", "一\n")))
        outside = tempfile.mkdtemp(prefix="ja-review-nogit-")
        self.addCleanup(shutil.rmtree, outside, True)
        path = os.path.join(outside, "a.md")
        with io.open(path, "w", encoding="utf-8") as fh:
            fh.write("一\n")
        self.assertIsNone(review.git_changed_lines(path))


INSTALLED_SETTINGS = os.path.expanduser("~/.claude/settings.json")


class Installation(unittest.TestCase):
    def hook_entries(self, *events):
        if not os.path.exists(INSTALLED_SETTINGS):
            self.skipTest("入れた先の settings（%s）が無い" % INSTALLED_SETTINGS)
        with io.open(INSTALLED_SETTINGS, encoding="utf-8") as fh:
            settings = json.load(fh)
        found = []
        for event in events:
            for group in settings["hooks"].get(event, []):
                for hook in group.get("hooks", []):
                    if "ja-review.sh" in hook.get("command", ""):
                        found.append(hook)
        return found

    def test_post_hook_is_installed(self):
        posts = self.hook_entries("PostToolUse")
        self.assertEqual(len(posts), 1)
        self.assertIn("post", posts[0]["command"])


class InstructionFiles(unittest.TestCase):
    def test_agent_instruction_files_are_skipped(self):
        for path in ("/r/CLAUDE.md", "/r/CLAUDE.local.md", "/r/sub/AGENTS.md", "/r/.claude/skills/x/SKILL.md",
                     "/r/agents/common.md", "/r/claude/skills/dev-stack/SKILL.md",
                     "/r/.codex/AGENTS.md", "/r/codex/reminder.md"):
            self.assertTrue(review.is_instruction_file(path), path)

    def test_scratchpad_and_briefs_are_skipped(self):
        for path in ("/tmp/session/scratchpad/plan.md", "/r/brief-timeline.md",
                     "/r/docs/brief.md"):
            self.assertTrue(review.is_instruction_file(path), path)

    def test_contract_clauses_are_skipped(self):
        for path in ("/r/contracts/templates/07-member-itaku.md", "/r/contracts/MED-X-001/kihon.md"):
            self.assertTrue(review.is_instruction_file(path), path)

    def test_human_documents_are_kept(self):
        for path in ("/r/docs/proposal.md", "/r/README.md", "/r/notes/議事録.md",
                     "/r/site/index.html", "/r/memo.txt", "/r/briefing-notes.md"):
            self.assertFalse(review.is_instruction_file(path), path)


yomiyasu = review.ja_yomiyasu


class YomiyasuRules(TempDir):
    """yomiyasu の SKILL.md の見出しが変わったら、ここで落ちて気づく（nix flake update yomiyasu の後に流す）。"""

    def test_principles_drop_the_structural_sections(self):
        text = yomiyasu.principles()
        self.assertIn("### 最優先ルール: 意味の保持", text)
        self.assertIn("### 直訳語、漢語の詰まり、連用形名詞", text)
        for heading in yomiyasu.STRUCTURAL_SECTIONS:
            self.assertNotIn(heading, text)
        self.assertNotIn(yomiyasu.LEAD_IN, text)
        self.assertNotIn("## 2. 実行手順", text)

    def test_doc_types_and_persona_are_readable(self):
        block = yomiyasu.gemini_block("proposal", client=True)
        self.assertIn("文書の種類 proposal", block)
        self.assertIn("書き手と読み手", block)
        for kind in yomiyasu.DOC_TYPES:
            self.assertIn(kind, yomiyasu.gemini_block(kind))

    def fake_root(self, skill):
        self.write("skills/yomiyasu/SKILL.md", skill)
        patcher = mock.patch.dict(os.environ, {"JA_YOMIYASU_DIR": self.dir})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_missing_structural_heading_is_reported(self):
        self.fake_root("## 1. 基本原則\n### 最優先ルール: 意味の保持\n本文\n## 2. 実行手順\n")
        with self.assertRaises(yomiyasu.Unavailable):
            yomiyasu.principles()

    def test_missing_install_is_reported_and_tools_are_skipped(self):
        with mock.patch.dict(os.environ, {"JA_YOMIYASU_DIR": self.dir}):
            with self.assertRaises(yomiyasu.Unavailable):
                yomiyasu.gemini_block()
            self.assertIsNone(yomiyasu.lint("本文です。"))
            self.assertIsNone(yomiyasu.meaning_risks("本文です。", "本文だ。"))


class YomiyasuDocType(unittest.TestCase):
    def test_marker_wins_over_the_file_name(self):
        self.assertEqual(yomiyasu.detect_doc_type("---\ntitle: x\ndoc-type: formal\n---\n本文", "提案.md"), "formal")

    def test_html_meta_and_comment(self):
        self.assertEqual(yomiyasu.detect_doc_type('<meta name="doc-type" content="manual">'), "manual")
        self.assertEqual(yomiyasu.detect_doc_type("<!-- doc-type: mail -->\n本文"), "mail")

    def test_file_name(self):
        self.assertEqual(yomiyasu.detect_doc_type("本文", "/p/docs/議事録_1111.md"), "minutes")
        self.assertEqual(yomiyasu.detect_doc_type("本文", "/p/proposal-v2.md"), "proposal")

    def test_unknown_type_and_no_clue_decide_nothing(self):
        self.assertIsNone(yomiyasu.detect_doc_type("<!-- doc-type: memo -->\n本文", "提案.md"))
        self.assertIsNone(yomiyasu.detect_doc_type("本文", "/p/notes.md"))


class YomiyasuTools(unittest.TestCase):
    def test_html_text_keeps_line_numbers_and_drops_code(self):
        prose = yomiyasu.html_text('<p>一行目\n<b\nclass="x">三行目</b></p>\n<script>\nvar a = "日本語";\n</script>\n<p>六行目</p>')
        lines = prose.split("\n")
        self.assertIn("一行目", lines[0])
        self.assertIn("三行目", lines[2])
        self.assertIn("六行目", lines[6])
        self.assertNotIn("日本語", prose)

    def test_lint_skips_list_ratio_and_label_colons(self):
        text = "".join("- **項目%d**: 説明です。\n" % i for i in range(8)) + "完了しました🎉\n"
        rules = set(f["rule"] for f in yomiyasu.lint(text))
        self.assertIn("emoji_prohibited", rules)
        self.assertFalse(rules & yomiyasu.LINT_SKIP)

    def test_lost_permission_is_a_risk(self):
        self.assertEqual(yomiyasu.meaning_risks("stg で起動してよいか、明日までに確かめます。\n",
                                                "stg で起動して問題ないか、明日までに確かめます。\n"),
                         ["modality"])

    def test_added_number_is_a_risk(self):
        self.assertIn("number", yomiyasu.meaning_risks("同期は 19 ジョブだった。\n",
                                                       "直近 21 日の同期は 19 ジョブだった。\n"))

    def test_added_actor_inside_html_is_a_risk(self):
        page = "<html><body><p>明日までに確認します。</p></body></html>\n"
        self.assertIn("added_actors", yomiyasu.meaning_risks(
            page, page.replace("明日まで", "担当者が明日まで")))

    def test_kana_spelling_of_a_negation_is_not_a_risk(self):
        self.assertEqual(yomiyasu.meaning_risks("指定の無い起動は、今と同じ文字列になります。\n",
                                                "指定のない起動は、現在と同じ文字列になります。\n"), [])


class Hook(TempDir):
    def run_hook(self, mode, payload):
        stdin, stdout = sys.stdin, sys.stdout
        sys.stdin = io.StringIO(json.dumps(payload))
        sys.stdout = io.StringIO()
        try:
            review.main(["--hook", mode])
            return sys.stdout.getvalue()
        finally:
            sys.stdin, sys.stdout = stdin, stdout


class Skip(Hook):
    def test_skip_env_silences_the_hook(self):
        for flag in ("JA_REVIEW_SKIP", "JA_REVIEW_ACTIVE"):
            with self.subTest(flag=flag), mock.patch.dict(os.environ, {flag: "1"}):
                path = self.write("report.md", "確認した 3 件。")
                self.assertEqual(self.run_hook("post", {"tool_input": {"file_path": path, "content": self.read(path)}}), "")
                self.assertEqual(self.read(path), "確認した 3 件。")


class Post(Hook):
    BODY = "# 報告\n\n確認しました。\n\n台帳を更新しました。\n\n完了しました🎉\n"

    def run_post(self, tool_input):
        output = self.run_hook("post", {"hook_event_name": "PostToolUse", "cwd": self.dir,
                                        "tool_name": "Write", "tool_input": tool_input})
        return json.loads(output)["hookSpecificOutput"]["additionalContext"] if output.strip() else None

    def test_written_file_gets_the_lint_findings(self):
        path = self.write("report.md", self.BODY)
        context = self.run_post({"file_path": path, "content": self.BODY})
        self.assertIn(path, context)
        self.assertIn("7 行目 emoji_prohibited", context)

    def test_words_in_the_vocabulary_table_are_left_to_ja_vocab_lint(self):
        path = self.write("report.md", self.BODY)
        self.assertNotIn("台帳", self.run_post({"file_path": path, "content": self.BODY}))

    def test_edit_reports_only_the_edited_lines(self):
        path = self.write("report.md", self.BODY)
        self.assertIsNone(self.run_post({"file_path": path, "old_string": "確認",
                                         "new_string": "確認しました。"}))
        self.assertIn("emoji_prohibited", self.run_post(
            {"file_path": path, "old_string": "完了", "new_string": "完了しました🎉"}))

    def test_edit_whose_text_appears_twice_is_not_pinned_to_the_first_line(self):
        body = "確認しました。🎉\n\n確認しました。\n"
        path = self.write("report.md", body)
        self.assertIsNone(self.run_post({"file_path": path, "old_string": "変更対象です。",
                                         "new_string": "確認しました。"}))

    def test_html_is_linted_as_prose(self):
        page = "<html><body>\n<p>完了しました🎉</p>\n<script>const s = '🎉';</script>\n</body></html>\n"
        path = self.write("page.html", page)
        context = self.run_post({"file_path": path, "content": page})
        self.assertIn("2 行目 emoji_prohibited", context)
        self.assertNotIn("3 行目", context)

    def test_instruction_files_and_code_are_skipped(self):
        for name in ("CLAUDE.md", "notes.py"):
            path = self.write(name, self.BODY)
            self.assertIsNone(self.run_post({"file_path": path, "content": self.BODY}))

    def test_edit_tightens_spacing_only_on_the_edited_lines(self):
        body = "# 報告\n\n昨日は 3 件を直した。\n\n```\n3 件\n```\n"
        path = self.write("report.md", body)
        edited = body.replace("# 報告", "# 報告\n\n今日は Neon が 2 件を見た。")
        self.write("report.md", edited)
        context = self.run_post({"file_path": path, "old_string": "# 報告",
                                 "new_string": "# 報告\n\n今日は Neon が 2 件を見た。"})
        self.assertEqual(self.read(path), edited.replace("は Neon が 2 件", "はNeonが2件"))
        self.assertIn("3 行目で、日本語と英数字の間の半角の空白を詰めた", context)

    def test_edit_with_context_tightens_only_the_changed_line(self):
        before = "既存の 3 件\n旧文\n残り 4 件\n"
        after = "既存の 3 件\n新しい 5 件\n残り 4 件\n"
        path = self.write("report.md", after)
        self.run_hook("post", {"hook_event_name": "PostToolUse", "cwd": self.dir, "tool_name": "Edit",
                               "tool_input": {"file_path": path, "old_string": before, "new_string": after},
                               "tool_response": {"filePath": path, "originalFile": before}})
        self.assertEqual(self.read(path), "既存の 3 件\n新しい5件\n残り 4 件\n")

    def test_a_staged_edit_changes_nothing(self):
        path = self.write("report.md", "旧文\n既存の 3 件\n")
        self.run_hook("post", {"hook_event_name": "PostToolUse", "cwd": self.dir, "tool_name": "Edit",
                               "tool_input": {"file_path": path, "old_string": "旧文", "new_string": "3 件"},
                               "tool_response": {"filePath": path, "originalFile": "旧文\n既存の 3 件\n",
                                                 "staged": True}})
        self.assertEqual(self.read(path), "旧文\n既存の 3 件\n")

    def test_write_of_a_new_file_tightens_every_line_outside_code(self):
        body = "3 件を `git status` で見た。\r\n\r\n```\r\n3 件\r\n```\r\n"
        path = self.write("new.md", body)
        self.run_post({"file_path": path, "content": body})
        self.assertEqual(self.read(path), body.replace("3 件を", "3件を", 1))

    def test_write_of_a_tracked_file_tightens_only_the_git_diff(self):
        git(self.dir, "init", "-q")
        path = self.write("doc.md", "古い 3 件。\n\n古い 4 件。\n")
        git(self.dir, "add", "doc.md")
        git(self.dir, "commit", "-qm", "init")
        body = "古い 3 件。\n\n新しい 5 件。\n"
        self.write("doc.md", body)
        self.run_post({"file_path": path, "content": body})
        self.assertEqual(self.read(path), "古い 3 件。\n\n新しい5件。\n")

    def test_instruction_files_are_not_tightened(self):
        path = self.write("CLAUDE.md", "3 件を直す。\n")
        self.run_post({"file_path": path, "content": "3 件を直す。\n"})
        self.assertEqual(self.read(path), "3 件を直す。\n")

    def test_apply_patch_reports_the_added_lines(self):
        path = self.write("report.md", self.BODY)
        patch = "*** Begin Patch\n*** Update File: report.md\n@@\n-完了\n+完了しました🎉\n*** End Patch\n"
        self.assertIn("emoji_prohibited", self.run_post({"command": patch}))


if __name__ == "__main__":
    unittest.main()

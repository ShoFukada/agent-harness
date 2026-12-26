#!/usr/bin/env python3
"""Claude と Codex が共用する PreToolUse の入力を、登録先の hook に渡す。"""

import json
import os
import subprocess
import tempfile
import unittest
from unittest.mock import patch

HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "deny-destructive-ops.sh")
DROP = 'psql -c "drop table x"'


def decision(command, worker=None, **fields):
    env = os.environ.copy()
    env.pop("ORCA_WORKER", None)
    if worker is not None:
        env["ORCA_WORKER"] = worker
    payload = json.dumps({"tool_input": {"command": command}, **fields})
    r = subprocess.run([HOOK], input=payload, env=env, text=True, capture_output=True, check=True)
    return json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"] if r.stdout.strip() else None


class DestructiveOps(unittest.TestCase):
    def test_worker_without_agent_id(self):
        for command in (DROP, "terraform destroy", "aws ec2 terminate-instances", "docker compose down -v"):
            with self.subTest(command=command):
                self.assertEqual(decision(command, worker="1"), "deny")

    def test_main_and_lead_pass_through(self):
        self.assertIsNone(decision(DROP))
        self.assertIsNone(decision(DROP, worker="0", agent_type="lead"))

    def test_subagent_without_worker_marker(self):
        self.assertEqual(decision(DROP, agent_id="sub-1"), "deny")

    def test_read_only_command_passes(self):
        self.assertIsNone(decision('psql -c "select 1"', worker="1"))


class Browser(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        fake = os.path.join(directory.name, "orca")
        with open(fake, "w") as f:
            f.write("""#!/bin/sh
[ "$*" = "browser tab profile list --json" ] || exit 1
printf '%s' "$PROFILES"
""")
        os.chmod(fake, 0o755)
        profiles = [{"id": "p1", "label": "Work"}, {"id": "p2", "label": "Work Admin@"}]
        env = patch.dict(os.environ, PATH=directory.name + os.pathsep + os.environ["PATH"],
                         PROFILES=json.dumps({"ok": True, "result": {"profiles": profiles}}))
        env.start()
        self.addCleanup(env.stop)

    def test_cookie_values_never_reach_the_tool(self):
        for cmd in ("orca browser cookie get --json", "true && LANG=C /opt/bin/orca 'browser' cookie \"get\" | cat",
                    "echo ok\nenv X='x y' orca browser cookie get", "command orca browser cookie \\\n get",
                    "bash -lc 'orca browser cookie get'", "x=$(orca browser cookie get)",
                    'printf "%s" "$(orca browser cookie get)"', "orca --json browser cookie --page x get",
                    "orca browser cookie get>/dev/null", "env -i A=b orca browser cookie get",
                    "orca browser exec --command 'cookies get'"):
            with self.subTest(cmd=cmd):
                self.assertEqual(decision(cmd, tool_name="Bash"), "deny")
                self.assertEqual(decision(cmd, worker="1", tool_name="Bash", session_id="codex"), "deny")

    def test_workers_cannot_change_profiles_or_cookies(self):
        for args in ("browser tab profile set --profile p1", "browser tab profile set-default --profile=p1",
                     "browser tab profile use-default", "browser tab profile clone --profile p1",
                     "browser tab profile delete --profile p1", "browser tab profile create --label admin",
                     "browser cookie import --domain example.org", "browser cookie refresh", "browser cookie set",
                     "browser cookie delete", "repo set --repo name:x '--browser-profile=inherit'",
                     "repo set --browser-profile p1 --repo name:x", "repo --repo name:x set --browser-profile=p1"):
            with self.subTest(args=args):
                command = "pwd; env LC_ALL=C orca " + args + " || true"
                self.assertEqual(decision(command, worker="1"), "deny")
                self.assertIsNone(decision(command, worker="0"))

    def test_profile_id_must_resolve_to_a_non_admin_label(self):
        command = "orca browser tab create "
        for args in ("--profile p2", '--profile="p2"', "--profile unknown", "--profile $ID",
                     "--profile p1 --profile p2", "--profile p1 --environment remote"):
            with self.subTest(args=args):
                self.assertEqual(decision(command + args, worker="1"), "deny")
                self.assertIsNone(decision(command + args))
        self.assertIsNone(decision(command + "--profile 'p1'", worker="1"))
        for reply in ("", "{}", '{"ok":true,"result":{"profiles":[{"id":"p1"}]}}'):
            with patch.dict(os.environ, PROFILES=reply):
                self.assertEqual(decision(command + "--profile=p1", worker="1"), "deny")

    def test_reads_and_mentions_pass(self):
        for cmd in ("orca browser cookie sources", "orca browser tab profile list --json",
                    "orca browser tab profile show --page p", "orca browser tab list && orca browser snapshot",
                    "orca repo set --repo name:x --upstream none", "orca browser get text --element @e1",
                    "echo 'orca browser cookie get'", 'rg "orca browser cookie set" .', "orca --json browser cookie sources",
                    "orca browser fill --text 'orca browser cookie get'", "orca browser cookie get --help"):
            with self.subTest(cmd=cmd):
                self.assertIsNone(decision(cmd, worker="1"))


class Backlog(unittest.TestCase):
    def test_worker_writes_only(self):
        for tool in ("add_issue", "update_issue_comment", "delete_wiki", "mark_notification_as_read",
                     "reset_unread_notification_count", "backlog_add_issue_comment"):
            name = "mcp__backlog__" + tool
            with self.subTest(tool=tool):
                self.assertEqual(decision("", worker="1", tool_name=name), "deny")
                self.assertIsNone(decision("", tool_name=name))
        for name in ("mcp__backlog__get_issue", "mcp__backlog__count_issues", "mcp__backlog__search_issues",
                     "mcp__backlog__backlog_get_document", "mcp__backlog__list_projects", "mcp__other__add_issue"):
            self.assertIsNone(decision("", worker="1", tool_name=name))


if __name__ == "__main__":
    unittest.main()

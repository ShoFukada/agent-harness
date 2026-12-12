#!/usr/bin/env python3
"""破壊的操作の文字列を hook に渡し、worker とサブエージェントだけが拒否されることを確かめる。"""

import json
import os
import subprocess
import unittest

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


if __name__ == "__main__":
    unittest.main()

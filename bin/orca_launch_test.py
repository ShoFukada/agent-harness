#!/usr/bin/env python3
"""orca-launch のテスト。orca は ORCA_CLI_COMMAND で偽物に差し替え、呼ばれた引数を記録する。"""

import importlib.util
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from check_model_names import find_model_names

HERE = os.path.dirname(os.path.abspath(__file__))
LAUNCH = os.path.join(HERE, "orca-launch")
_loader = SourceFileLoader("orca_launch", LAUNCH)
ol = importlib.util.module_from_spec(importlib.util.spec_from_loader("orca_launch", _loader))
_loader.exec_module(ol)
HEAD, NAME_MAX = ol.name_rule()
RULES = "## どの worker にも渡す決まり\n- 操縦席を書かない\n- 途中経過を送らない"

FAKE = r'''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["FAKE_LOG"], "a") as fh:
    fh.write(json.dumps(args) + "\n")
def out(result): print(json.dumps({"ok": True, "result": result}))
if args[:2] == ["worktree", "show"]:
    out({"worktree": {"path": os.environ["FAKE_WT"], "id": "r::wt", "parentWorktreeId": os.environ.get("FAKE_PARENT")}})
elif args[:2] == ["worktree", "set"]:
    out({})
elif args[:2] == ["mcp", "list"]:
    if os.environ.get("FAKE_MCP") == "error":
        print(json.dumps({"ok": False, "error": {"message": "runtime_unavailable"}}))
        sys.exit(1)
    out({"servers": json.loads(os.environ.get("FAKE_MCP") or "[]")})
elif args[:2] == ["reference", "add"]:
    if os.environ.get("FAKE_REFERENCE_ERROR"):
        print(json.dumps({"ok": False, "error": {"message": os.environ["FAKE_REFERENCE_ERROR"]}}))
        sys.exit(1)
    out({})
elif args[:2] == ["terminal", "create"]:
    out({"terminal": {"handle": "term_x"}})
elif args[:2] == ["terminal", "wait"]:
    blocked = os.environ.get("FAKE_BLOCKED")
    stuck = blocked or os.environ.get("FAKE_SCREEN")
    out({"wait": {"satisfied": not stuck, "status": "running", **({"blockedReason": blocked} if blocked else {})}})
elif args[:2] == ["terminal", "read"]:
    out({"terminal": {"tail": json.loads(os.environ.get("FAKE_SCREEN") or "[]")}})
elif args[:2] == ["account", "list"] and os.environ.get("FAKE_ACCOUNTS"):
    seen = sum(1 for l in open(os.environ["FAKE_LOG"]) if '"account", "list"' in l)
    later = os.environ.get("FAKE_ACCOUNTS_LATER")
    out(json.loads(later if later and seen > 1 else os.environ["FAKE_ACCOUNTS"]))
elif args[:2] == ["terminal", "close"]:
    print(os.environ.get("FAKE_CLOSE") or '{"ok": true, "result": {}}')
elif args[:2] == ["orchestration", "worker-start"]:
    if "--terminal" not in args:  # --lead は起動を Orca に任せる
        assert "ORCA_WORKER" not in os.environ and "ORCA_WORKER=" not in " ".join(args)
    spec = args[args.index("--spec-file") + 1]
    with open(os.environ["FAKE_LOG"] + ".spec", "w") as fh:
        fh.write(open(spec).read())
    if os.environ.get("FAKE_START_FAIL"):
        print(os.environ["FAKE_START_FAIL"])
        sys.exit(1)
    out({"runId": "run_1", "taskId": "task_1", "dispatchId": "ctx_1", "terminal": "term_x", "state": "ready",
         **json.loads(os.environ.get("FAKE_START") or "{}")})
elif args[:2] == ["orchestration", "worker-show"] and "--full" not in args and args[args.index("--dispatch") + 1] != "ctx_1":
    # 立て直した旧担当の Dispatch
    out({"state": os.environ.get("FAKE_OLD_STATE") or "failed", "liveness": "exited"})
elif args[:2] == ["orchestration", "worker-show"] and "--full" not in args:
    # 要約の worker-show は呼ばれた順に FAKE_TURN の値を返し、尽きたら最後の値を返す
    seen = [l for l in open(os.environ["FAKE_LOG"]) if l.startswith('["orchestration", "worker-show", "--dispatch", "ctx_1"') and "--full" not in l]
    turns = json.loads(os.environ.get("FAKE_TURN") or '[{"state": "ready", "liveness": "live", "activity": "working"}]')
    out(turns[min(len(seen), len(turns)) - 1])
elif args[:2] == ["terminal", "send"]:
    out({"send": {"accepted": True}})
elif args[:2] == ["orchestration", "worker-show"]:
    shown = json.loads(os.environ.get("FAKE_SHOW") or '{"terminalResource": {"endpointIncarnation": "structured:sess_new"}, "terminal": {"handle": "term_w"}}')
    shown.setdefault("worker", {})["worktreeId"] = "repo::" + os.environ["FAKE_NEW_WT"]
    out(shown)
elif args[:2] == ["orchestration", "worker-stop"]:
    said = os.environ.get("FAKE_STOP") or '{"ok": true, "result": {"state": "stopped", "processAction": "closed_agent_terminal"}}'
    print(said)
    sys.exit(0 if '"ok": true' in said and "stop_unknown" not in said else 1)
elif args[:2] == ["orchestration", "worker-release"]:
    print(os.environ.get("FAKE_RELEASE") or '{"ok": true, "result": {"state": "released"}}')
elif args[:2] == ["orchestration", "task-list"]:
    out({"tasks": [{"id": t} for t in json.loads(os.environ.get("FAKE_LINKS") or '{"task_old": {"id": "ctx_old"}}')]})
elif args[:2] == ["orchestration", "dispatch-show"]:
    link = json.loads(os.environ.get("FAKE_LINKS") or '{"task_old": {"id": "ctx_old"}}').get(args[args.index("--task") + 1])
    if link == "fail":
        print('{"ok": false, "error": {"code": "runtime_unavailable"}}')
        sys.exit(1)
    out({"dispatch": link})
elif args[:2] == ["worktree", "rm"]:
    print(os.environ.get("FAKE_RM") or '{"ok": true, "result": {"branchDeleteOutcome": "deleted"}}')
elif args[:2] == ["orchestration", "worker-list"]:
    out({"workers": json.loads(os.environ.get("FAKE_WORKERS") or "[]")})
elif args[:2] == ["agent", "list"]:
    out({"agents": [{"orcaSessionId": "sess_lead", "worktreeId": "repo::/lead"}, {"orcaSessionId": "sess_agy", "worktreeId": "repo::/agy"}]})
elif args[:2] == ["terminal", "list"]:
    out({"terminals": []})
'''


# lock と unlock は Git に渡さず、どの居場所をいつ操作したかだけを記録する。
FAKE_GIT = r'''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if args[:1] == ["-C"] and args[2:3] == ["worktree"]:
    verb = args[3]
    if verb in ("lock", "unlock"):
        with open(os.environ["FAKE_LOG"], "a") as fh:
            fh.write(json.dumps(["git", *args]) + "\n")
        sys.exit(int(verb == os.environ.get("FAIL_GIT")))
    if verb == "list" and os.environ.get("FAKE_OLD_LOCK"):
        sys.stdout.write("worktree " + args[1] + "\0locked " + os.environ["FAKE_OLD_LOCK"] + "\0\0")
        sys.exit(0)
os.execv(os.environ["REAL_GIT"], ["git", *args])
'''


class ModelDefaults(unittest.TestCase):
    def test_models_only_in_slots(self):
        problems = list(find_model_names(Path(HERE).parent))
        self.assertFalse(problems, "役割表の外にモデル名が残っている\n" + "\n".join(problems))

    def test_checker_reports_paths_and_lines_including_tests(self):
        # 検査で断られる入力だけを作る。現行の版も将来の版も、表の外には書かない。
        model = ol.SLOTS["worker"].model
        display = "Gemini " + "99 Neon"
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for name in ("testdata/memo.md", "fixtures/sample.json", "tests/launch_test.py", "bin/tool"):
                path = root / name
                path.parent.mkdir(exist_ok=True)
                path.write_text("Astra 3 の中 1\n" + model + "\n")
            (root / "README.md").write_text(display + "\n" + model + " <!-- model-history: 測定時の版 -->\n")
            (root / "deny_test.py").write_text(model + "  # model-rejected\n")
            expected = ["bin/tool:2: " + model, "tests/launch_test.py:2: " + model, "README.md:1: " + display]
            self.assertCountEqual(find_model_names(d), expected)
            r = subprocess.run([sys.executable, os.path.join(HERE, "check_model_names.py"), d], capture_output=True, text=True)
            self.assertEqual(r.returncode, 1, r.stderr)
            self.assertCountEqual(r.stdout.splitlines(), expected)

    def test_cli_and_orca_model_arguments(self):
        for slot, (agent, model, effort) in ol.SLOTS.items():
            with self.subTest(slot=slot):
                if agent == "antigravity":
                    cli = orca = ["--model", f"{model}-{effort}"]
                else:
                    orca = ["--model", model] + (["--effort", effort] if effort else [])
                    cli = ["--model", model, "-c", f'model_reasoning_effort="{effort}"'] if agent == "codex" else orca
                self.assertEqual(ol.model_args(slot), cli)
                self.assertEqual(ol.model_args(slot, target="orca"), orca)

    def test_command_substitution_preserves_toml_quotes(self):
        script = Path(HERE).parent / "claude/bin/agent_models.py"
        for slot in ("codex_review", "visual"):
            args = subprocess.check_output(["bash", "-c", 'printf "%s\\n" $(python3 "$1" "$2")', "_", script, slot], text=True)
            self.assertEqual(args.splitlines(), ol.model_args(slot))


class LaunchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.wt = os.path.join(self.tmp, "wt")
        self.cfg = os.path.join(self.tmp, "cfg")
        fake = os.path.join(self.tmp, "orca")
        with open(fake, "w") as fh:
            fh.write(FAKE)
        os.chmod(fake, 0o755)
        self.new_wt = os.path.join(self.tmp, "win-lead 2")
        fake_git = Path(self.tmp, "git")
        fake_git.write_text(FAKE_GIT)
        fake_git.chmod(0o755)
        self.log = os.path.join(self.tmp, "log")
        self.spec = os.path.join(self.tmp, "brief.md")
        with open(self.spec, "w") as fh:
            fh.write("brief")
        # 決まりの文言はリポジトリの中から読むので、入口と読む相手を一時のリポジトリの形に写して差し替える
        repo = os.path.join(self.tmp, "repo")
        for rel in ("bin/orca-launch", "bin/launch_runtime.py", "bin/replace_lead.py", "claude/bin/agent_models.py",
                    "bin/startup_screen.py", "bin/worktree_files.py", "bin/orca_cli.py", "bin/cockpit_ledger.py",
                    "orca/plugins/cockpit/src/names.ts", "claude/bin/agy_launch.py",
                    "claude/bin/sandbox_tmp.py"):
            os.makedirs(os.path.dirname(os.path.join(repo, rel)), exist_ok=True)
            shutil.copy(os.path.join(HERE, "..", rel), os.path.join(repo, rel))
        self.launch = os.path.join(repo, "bin", "orca-launch")
        self.rules = os.path.join(repo, "claude", "skills", "worktree-flow", "references", "worker-rules.md")
        os.makedirs(os.path.dirname(self.rules))
        with open(self.rules, "w") as fh:
            fh.write(RULES + "\n")
        self.env = {**{k: v for k, v in os.environ.items() if k not in ("ORCA_WORKTREE_ID", "ORCA_WORKER")}, "ORCA_CLI_COMMAND": fake, "FAKE_LOG": self.log, "FAKE_WT": self.wt,
                    "CLAUDE_CONFIG_DIR": self.cfg, "ORCA_WORKER_SETTINGS": "/s/worker.json",
                    "FAKE_NEW_WT": self.new_wt, "REAL_GIT": shutil.which("git"), "PATH": self.tmp + os.pathsep + os.environ["PATH"],
                    "HOME": self.tmp, "ORCA_LAUNCH_LEAD_TURN_WAIT_S": "0"}

    def run_launch(self, *extra, title="t", **env):
        return subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--title", title,
                               "--spec-file", self.spec, *extra], capture_output=True, text=True,
                              env={**self.env, **env}, cwd=self.tmp)

    def calls(self):
        with open(self.log) as fh:
            return [json.loads(l) for l in fh]

    def test_starts_with_account_model_settings(self):
        r = self.run_launch("--agent", "claude", "--keep-open")
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        cmd = create[create.index("--command") + 1]
        self.assertIn("CLAUDE_CONFIG_DIR=" + self.cfg, cmd)
        self.assertIn(shlex.join(ol.model_args("worker_claude")) + " --settings /s/worker.json", cmd)
        start = next(x for x in self.calls() if x[:2] == ["orchestration", "worker-start"])
        self.assertEqual(start[start.index("--terminal") + 1], "term_x")
        self.assertEqual(self.spec_text(), RULES + "\n\nbrief\n")
        self.assertIn("--keep-open", start)
        self.assertEqual(create[create.index("--title") + 1], "作業｜t")
        (setw,) = [x for x in self.calls() if x[:2] == ["worktree", "set"]]
        self.assertEqual(setw[setw.index("--display-name") + 1], "作業｜t")
        self.assertEqual(setw[setw.index("--workspace-status") + 1], "in-progress")
        self.assertEqual(json.loads(r.stdout)["dispatchId"], "ctx_1")

    WAITING = {"state": "ready", "stage": "input_accepted", "liveness": "unverifiable"}
    LIVE = {"state": "ready", "stage": "input_accepted", "liveness": "live", "activity": "working"}

    def turn(self, *turns, start=None, agent="claude", **env):
        return self.run_launch("--agent", agent, **{"ORCA_LAUNCH_TURN_WAIT_S": "0", "FAKE_TURN": json.dumps(list(turns)),
                                  "FAKE_START": json.dumps(start or {"turnStart": "unsupported"}), **env})

    def sends(self):
        return [c for c in self.calls() if c[:2] == ["terminal", "send"]]

    def shows(self):
        return [c for c in self.calls() if c[:2] == ["orchestration", "worker-show"]]

    def test_ready_without_an_observed_turn_waits_for_the_worker_to_go_live(self):
        # 2026-12-06: worker-start は ready を返したが、brief は入力欄に入ったまま送信されず、liveness は unverifiable のままだった
        r = self.turn(self.WAITING, self.LIVE, ORCA_LAUNCH_TURN_WAIT_S="5")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.sends(), [])
        self.assertEqual(self.shows(), [["orchestration", "worker-show", "--dispatch", "ctx_1", "--json"]] * 2)
        out = json.loads(r.stdout)
        self.assertEqual((out["state"], out["turnStart"], out["turnStarted"]), ("ready", "unsupported", True))

    def test_turn_that_does_not_start_gets_one_more_enter(self):
        r = self.turn(self.WAITING, self.LIVE)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.sends(), [["terminal", "send", "--terminal", "term_x", "--enter", "--json"]])
        out = json.loads(r.stdout)
        self.assertEqual((out["enterResent"], out["turnStarted"]), (True, True))

    def test_turn_that_never_starts_fails_after_one_enter(self):
        r = self.turn(self.WAITING)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(len(self.sends()), 1)
        out = json.loads(r.stdout)
        self.assertEqual((out["dispatchId"], out["turnStarted"], out["enterResent"]), ("ctx_1", False, True))
        self.assertIn("orca terminal read --terminal term_x --screen", r.stderr)
        self.assertIn("orca-launch --stop ctx_1", r.stderr)

    def test_idle_claude_that_only_announced_its_start_is_not_a_started_turn(self):
        # 2026-12-12: 起動の SessionStart で claude が状態 done を送るので、brief を入力欄に残したままでも liveness は live（30 分は新しい状態）。
        # live だけで始まったと見て true を返し、2 本が 3 時間半止まった
        idle = {"state": "ready", "stage": "input_accepted", "liveness": "live", "activity": "done", "lastActivity": "just now"}
        r = self.turn(idle)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(len(self.sends()), 1)
        self.assertEqual((json.loads(r.stdout)["turnStarted"], json.loads(r.stdout)["enterResent"]), (False, True))
        open(self.log, "w").close()
        r = self.turn(idle, {**idle, "activity": "working"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((json.loads(r.stdout)["turnStarted"], len(self.sends())), (True, 1))

    def test_turn_waiting_for_a_permission_counts_as_started(self):
        # ターンの中で許可を待つ claude は、Orca に状態 waiting を送る（PreToolUse・PermissionRequest）
        r = self.turn({"state": "ready", "liveness": "live", "activity": "waiting"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.sends(), [])

    def test_worker_that_already_reported_counts_as_started(self):
        r = self.turn({"state": "succeeded", "liveness": "unverifiable"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.sends(), [])

    def test_turn_orca_saw_start_is_not_checked_again(self):
        for seen in ("observed", "permission", "queued"):
            open(self.log, "w").close()
            r = self.turn(self.WAITING, start={"turnStart": seen})
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual((self.shows(), self.sends()), ([], []))

    def test_start_orca_still_holds_is_not_checked(self):
        r = self.turn(self.WAITING, start={"state": "starting"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.shows(), self.sends()), ([], []))

    def test_codex_and_agy_turns_are_checked_like_claude(self):
        # codex と agy の Orca の hook も、起動の直後は done、ターンの中で working を送る（2026-12-12 に端末で確かめた）
        idle = {"state": "ready", "liveness": "live", "activity": "done"}
        for agent in ("codex", "antigravity"):
            open(self.log, "w").close()
            r = self.turn(idle, self.LIVE, agent=agent)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual((json.loads(r.stdout)["turnStarted"], len(self.sends())), (True, 1), agent)
            open(self.log, "w").close()
            r = self.turn(idle, agent=agent)
            self.assertEqual(r.returncode, 1, agent)
            self.assertEqual(json.loads(r.stdout)["turnStarted"], False, agent)

    def test_withheld_enter_is_left_to_the_caller(self):
        # Orca が Enter を控えた（画面に確認が出た）ときに Enter を送ると、確認の選択肢を選んでしまう
        failed = {"ok": False, "result": {"dispatchId": "ctx_1", "state": "outcome_unknown", "stage": "submit_withheld",
                                          "turnStart": "unobserved", "lastError": "Orca typed the brief but did not press Enter"}}
        r = self.run_launch(FAKE_START_FAIL=json.dumps(failed))
        self.assertEqual(r.returncode, 1)
        self.assertEqual((self.sends(), self.closes(), self.shows()), ([], [], []))
        self.assertEqual(json.loads(r.stdout)["state"], "outcome_unknown")

    def test_refused_start_closes_the_terminal_it_made(self):
        refused = {"ok": False, "error": {"code": "invalid_argument", "message": "A worker starts helpers in a new agent on this host",
                                          "data": {"effectsApplied": False}}}
        r = self.run_launch(FAKE_START_FAIL=json.dumps(refused))
        self.assertEqual(r.returncode, 1)
        self.assertEqual(self.closes(), [["terminal", "close", "--terminal", "term_x", "--json"]])

    SHOWN = {"dispatch": {"runId": "run_9"}, "terminal": {"handle": "term_w"},
             "terminalResource": {"ownershipState": "external", "terminalHandle": "term_w"}}

    def stop(self, said, shown=SHOWN, **env):
        return subprocess.run([sys.executable, self.launch, "--stop", "ctx_9"], capture_output=True, text=True,
                              env={**self.env, "FAKE_STOP": json.dumps(said), "FAKE_SHOW": json.dumps(shown), **env}, cwd=self.tmp)

    def closes(self):
        return [c for c in self.calls() if c[:2] == ["terminal", "close"]]

    def test_stop_closes_the_terminal_orca_left_as_external(self):
        # 2026-11-28: orca-launch の端末は worker-start --terminal で渡すので、Orca は外の端末と見て worker-stop で閉じなかった。
        external = {"dispatchId": "ctx_9", "state": "stop_unknown", "processAction": "none",
                    "lastError": "The worker terminal is external; no terminal was closed."}
        for said in ({"ok": True, "result": external},
                     {"ok": False, "error": {"code": "stop_unknown", "message": "The worker terminal is external; no terminal was closed."}}):
            open(self.log, "w").close()
            r = self.stop(said)
            self.assertEqual(r.returncode, 0, r.stderr)
            out = json.loads(r.stdout)
            self.assertEqual((out["dispatchId"], out["terminal"], out["closed"]), ("ctx_9", "term_w", True))
            self.assertEqual(self.closes(), [["terminal", "close", "--terminal", "term_w", "--json"]])
        # Orca が閉じたとき・外の端末でない理由で止められなかったときは、端末に触らない。
        for said, code in (({"ok": True, "result": {"dispatchId": "ctx_9", "state": "stopped", "processAction": "closed_agent_terminal"}}, 0),
                           ({"ok": True, "result": {"dispatchId": "ctx_9", "state": "stop_unknown", "lastError": "The recorded worker process is exited; no terminal was closed."}}, 1)):
            open(self.log, "w").close()
            r = self.stop(said)
            self.assertEqual(r.returncode, code, r.stderr)
            self.assertFalse(self.closes())

    def test_stop_closes_the_terminal_of_a_worker_that_already_reported(self):
        # 2026-11-28: worker_done のあとの ctx_bf42b7ec6f92 に --stop を打つと、worker-stop は alreadySettled・processAction none を返し、
        # 端末 term_885487e5 は running のまま残った。片付けの多くは worker_done のあとなので、ここで閉じる。
        settled = {"ok": True, "result": {"dispatchId": "ctx_9", "state": "succeeded", "alreadySettled": True, "processAction": "none"}}
        r = self.stop(settled, FAKE_WORKERS=json.dumps([{"dispatchId": "ctx_9", "state": "succeeded", "terminal": "term_w"},
                                                        {"dispatchId": "ctx_8", "state": "ready", "terminal": "term_other"}]))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout), {**settled["result"], "terminal": "term_w", "closed": True})
        self.assertEqual(self.closes(), [["terminal", "close", "--terminal", "term_w", "--json"]])
        self.assertIn(["orchestration", "worker-list", "--run", "run_9", "--limit", "100", "--json"], self.calls())
        # 端末がもう無い（terminal_handle_stale）なら、閉じたものとして扱う。
        open(self.log, "w").close()
        r = self.stop(settled, FAKE_CLOSE=json.dumps({"ok": False, "error": {"code": "terminal_handle_stale", "message": "terminal_handle_stale"}}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["alreadyGone"], True)
        # ほかの理由で閉じられなければ失敗にする。
        open(self.log, "w").close()
        r = self.stop(settled, FAKE_CLOSE=json.dumps({"ok": False, "error": {"code": "runtime_unavailable"}}))
        self.assertEqual(r.returncode, 1)
        self.assertIn("閉じられなかった", r.stderr)

    def test_stop_leaves_a_terminal_that_is_not_its_own_to_close(self):
        settled = {"ok": True, "result": {"dispatchId": "ctx_9", "state": "succeeded", "alreadySettled": True, "processAction": "none"}}
        # 同じ端末で続きの Dispatch が動いていれば閉じない（続きの worker を止めてしまう）。
        r = self.stop(settled, FAKE_WORKERS=json.dumps([{"dispatchId": "ctx_10", "state": "ready", "terminal": "term_w"},
                                                        {"dispatchId": "ctx_9", "state": "succeeded", "terminal": "term_w"}]))
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual((out["closed"], out["usedBy"]), (False, ["ctx_10"]))
        self.assertFalse(self.closes())
        # orchestration dispatch で渡した端末（Orca の端末の記録が無い）と、Orca が持つ端末には触らない。
        for shown in ({"dispatch": {"runId": "run_9"}, "terminal": {"handle": "term_w"}},
                      {**self.SHOWN, "terminalResource": {"ownershipState": "owned", "terminalHandle": "term_w"}}):
            open(self.log, "w").close()
            r = self.stop(settled, shown)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(json.loads(r.stdout)["closed"], False)
            self.assertFalse(self.closes())

    def test_name_over_the_limit_is_refused_before_anything_starts(self):
        # 頭の「作業｜」も含めて上限を超えたら、何も起こさずに断る（R146・R181）。上限ちょうどは通す。
        title = "あ" * (NAME_MAX - len(HEAD))
        r = self.run_launch(title=title)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("名前「%s｜%s」が %d 字で、上限の %d 字を超える" % (HEAD, title, NAME_MAX + 1, NAME_MAX), r.stderr)
        self.assertFalse(os.path.exists(self.log), "orca を 1 回も呼ばない")
        r = self.run_launch(title=title[1:])
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        self.assertEqual(create[create.index("--title") + 1], "%s｜%s" % (HEAD, title[1:]))

    def test_worktree_without_parent_hangs_under_the_launcher(self):
        # 担当が --title で立てる worker: 作ったときに親が付かなかった worktree は、立てる人の作業場所の子にする。
        r = self.run_launch(ORCA_WORKTREE_ID="r::lead")
        self.assertEqual(r.returncode, 0, r.stderr)
        (setw,) = [x for x in self.calls() if x[:2] == ["worktree", "set"]]
        self.assertEqual(setw[setw.index("--parent-worktree") + 1], "id:r::lead")

    def test_worktree_parent_recorded_at_creation_is_kept(self):
        r = self.run_launch(ORCA_WORKTREE_ID="r::lead", FAKE_PARENT="r::other")
        self.assertEqual(r.returncode, 0, r.stderr)
        (setw,) = [x for x in self.calls() if x[:2] == ["worktree", "set"]]
        self.assertNotIn("--parent-worktree", setw)

    def test_worktree_without_parent_or_launcher_is_named(self):
        r = self.run_launch()
        self.assertEqual(r.returncode, 0, r.stderr)
        (setw,) = [x for x in self.calls() if x[:2] == ["worktree", "set"]]
        self.assertNotIn("--parent-worktree", setw)
        self.assertIn("親を付けていない", r.stderr)

    def test_rules_are_added_once(self):
        # 渡した brief（先頭に決まりが入ったもの）で打ち直しても、決まりは 1 回だけ。
        with open(self.spec, "w") as fh:
            fh.write(RULES + "\n\nbrief\n")
        r = self.run_launch()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.spec_text().count(RULES), 1)
        self.assertEqual(self.spec_text(), RULES + "\n\nbrief\n")

    def test_cockpit_name_over_the_limit_asks_orca_nothing(self):
        # 担当のいるタスクでも、担当の worktree を Orca に問い合わせる前に断る（Codex 高）。
        root = self.cockpit([{"id": "o1", "title": "x", "stream": "s1", "session": "sess_lead", "state": "open"}])
        with open(os.path.join(root, ".orca", "cockpit.json")) as fh:
            c = json.load(fh)
        c["tasks"][0]["title"] = "あ" * NAME_MAX
        with open(os.path.join(root, ".orca", "cockpit.json"), "w") as fh:
            json.dump(c, fh)
        r = self.run_cockpit(root)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("cockpit-write で直す", r.stderr)
        self.assertFalse(os.path.exists(self.log), "orca を 1 回も呼ばない")

    def test_blank_rules_refuse(self):
        with open(self.rules, "w") as fh:
            fh.write(" \n\n")
        r = self.run_launch()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("決まり", r.stderr)
        self.assertFalse(os.path.exists(self.log))

    def test_missing_rules_refuses(self):
        os.remove(self.rules)
        r = self.run_launch()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("worker に渡す決まり", r.stderr)
        self.assertFalse(os.path.exists(self.log))

    def test_rules_live_in_this_repo(self):
        with open(ol.WORKER_RULES, encoding="utf-8") as fh:
            self.assertTrue(fh.read().strip())

    def test_follows_the_seat_orca_has_selected(self):
        # 席を切り替えた直後で、まだ古い席で動いている担当（CLAUDE_CONFIG_DIR は古い席）から立てても、新しい席で起動する。
        accounts = {"activeAccountId": "b", "accounts": [{"id": "a", "home": self.cfg}, {"id": "b", "home": "/p/b/home"}]}
        r = self.run_launch("--agent", "claude", FAKE_ACCOUNTS=json.dumps(accounts))
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        self.assertTrue(create[create.index("--command") + 1].startswith("ORCA_WORKER=1 CLAUDE_CONFIG_DIR=/p/b/home ORCA_WORKER_SETTINGS=/s/worker.json claude "))

    def launch_command(self, *extra, env=None):
        r = subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--title", "t", "--spec-file", self.spec, *extra],
                           capture_output=True, text=True, env=env or self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        return create[create.index("--command") + 1]

    def test_shell_assigns_the_seat_and_settings_with_special_characters(self):
        # shlex.split だけでは、名前ごと引用してシェルが代入と読まない誤りを見分けられない。
        base = "/Library/Application Support/席 '日本語' \"$HOME\""
        home, settings = base + "/home", base + "/設定.json"
        cmd = self.launch_command("--agent", "claude", "--settings", settings, env={**self.env, "CLAUDE_CONFIG_DIR": home})
        probe = Path(self.tmp) / "claude"
        probe.write_text('#!/bin/sh\nprintf "%s\\n" "$ORCA_WORKER" "$CLAUDE_CONFIG_DIR" "$ORCA_WORKER_SETTINGS" "$@"\n')
        probe.chmod(0o755)
        r = subprocess.run([shutil.which("zsh") or "/bin/sh", "-f", "-c", cmd], env={"PATH": self.tmp, "HOME": self.tmp},
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.splitlines(), ["1", home, settings, *ol.model_args("worker_claude"), "--settings", settings])

    def test_given_settings_reach_helper_bins_over_the_default(self):
        # claude/bin の入口は denyRead を $ORCA_WORKER_SETTINGS から読むので、選んだ設定を --settings と同じ絶対パスで渡す
        cmd = self.launch_command("--agent", "claude", "--settings", "~/verify.json")
        given = os.path.join(self.tmp, "verify.json")
        self.assertIn("ORCA_WORKER_SETTINGS=%s claude %s --settings %s" % (given, shlex.join(ol.model_args("worker_claude")), given), cmd)
        self.assertNotIn("/s/worker.json", cmd)

    def test_given_settings_reach_helper_bins_without_the_default(self):
        env = {k: v for k, v in self.env.items() if k != "ORCA_WORKER_SETTINGS"}
        cmd = self.launch_command("--agent", "claude", "--settings", "/s/verify.json", env=env)
        self.assertIn("ORCA_WORKER_SETTINGS=/s/verify.json claude %s --settings /s/verify.json" % shlex.join(ol.model_args("worker_claude")), cmd)

    def test_seat_switched_while_starting_closes_the_terminal(self):
        a = {"activeAccountId": "a", "accounts": [{"id": "a", "home": "/p/a/home"}, {"id": "b", "home": "/p/b/home"}]}
        r = self.run_launch("--agent", "claude", FAKE_ACCOUNTS=json.dumps(a), FAKE_ACCOUNTS_LATER=json.dumps(dict(a, activeAccountId="b")))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("席が切り替わった", r.stderr)
        self.assertTrue(any(x[:2] == ["terminal", "close"] for x in self.calls()))
        self.assertFalse(any(x[:2] == ["orchestration", "worker-start"] for x in self.calls()))

    def test_system_default_seat_sets_no_config_dir(self):
        r = self.run_launch("--agent", "claude", FAKE_ACCOUNTS=json.dumps({"activeAccountId": None, "accounts": [{"id": "a", "home": self.cfg}]}))
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        cmd = create[create.index("--command") + 1]
        self.assertTrue(cmd.startswith("ORCA_WORKER=1 ORCA_WORKER_SETTINGS=/s/worker.json claude "), cmd)
        self.assertNotIn("CLAUDE_CONFIG_DIR", cmd)

    def test_blocked_prompt_does_not_dispatch(self):
        r = self.run_launch("--run", "run_9", "--keep-open", FAKE_BLOCKED="agent-trust-workspace")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("agent-trust-workspace", r.stderr)
        # やり直しのコマンドに、呼んだときの --run と --keep-open が残る
        self.assertIn("--terminal term_x --keep-open --run run_9", r.stderr)
        # やり直しのコマンドが渡す brief は、決まりを先頭に 1 回だけ足したもの
        retry = r.stderr.split("--spec-file ", 1)[1].split(" ", 1)[0]
        with open(retry) as fh:
            self.assertEqual(fh.read(), RULES + "\n\nbrief\n")
        self.assertFalse(any(x[:2] == ["orchestration", "worker-start"] for x in self.calls()))

    def test_blocked_prompt_names_the_seat_and_the_screen(self):
        accounts = {"activeAccountId": "c", "accounts": [{"id": "c", "home": "/p/c/home", "email": "seat-c@example.com"}]}
        screen = ["● 前の会話の続き: Do you trust の話をした", "", "Accessing workspace:", "/w/failover-fix",
                  "Quick safety check: Is this a project you created or one you trust?", "❯ 1. Yes, I trust this folder", "  2. No, exit"]
        r = self.run_launch("--agent", "claude", FAKE_ACCOUNTS=json.dumps(accounts), FAKE_BLOCKED="agent-trust-workspace", FAKE_SCREEN=json.dumps(screen))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("席 seat-c@example.com の端末 term_x が「フォルダを信頼するかの確認", r.stderr)
        self.assertIn("  | ❯ 1. Yes, I trust this folder", r.stderr)
        self.assertFalse(any(x[:2] == ["orchestration", "worker-start"] for x in self.calls()))

    def test_blocked_codex_names_the_agent_not_a_claude_seat(self):
        r = self.run_launch("--agent", "codex", FAKE_BLOCKED="agent-trust-workspace", FAKE_SCREEN=json.dumps(["Trust this folder?"]))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("codex の端末 term_x が", r.stderr)
        self.assertNotIn("席 システムの既定のログイン", r.stderr)

    def test_screen_orca_does_not_know_is_named_on_timeout(self):
        # auto mode の確認の画面は Orca の blockedReason に出ず、入力待ちにならないまま時間切れになる。
        accounts = {"activeAccountId": "c", "accounts": [{"id": "c", "home": "/p/c/home", "email": "seat-c@example.com"}]}
        screen = ["Auto mode lets Claude handle permission prompts automatically.", "❯ Yes, set auto mode as my default permission mode",
                  "  No, keep bypass permissions"]
        r = self.run_launch("--agent", "claude", FAKE_ACCOUNTS=json.dumps(accounts), FAKE_SCREEN=json.dumps(screen))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("席 seat-c@example.com の端末 term_x が「auto mode を既定にするかの確認」で止まっている", r.stderr)
        self.assertFalse(any(x[:2] == ["orchestration", "worker-start"] for x in self.calls()))

    def test_own_worktree_keeps_its_name(self):
        r = self.run_launch(ORCA_WORKTREE_ID="r::wt")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(any(x[:2] == ["worktree", "set"] for x in self.calls()))

    def cockpit(self, owners, said=None, utter=None, form="delegate"):
        root = os.path.join(self.tmp, "root")
        os.makedirs(os.path.join(root, ".orca", "cockpit"))
        if utter:
            with open(os.path.join(root, ".orca", "cockpit", "utterances.jsonl"), "w") as fh:
                fh.write("".join(json.dumps(u, ensure_ascii=False) + "\n" for u in utter) + "{書きかけ")
        with open(os.path.join(root, ".orca", "cockpit.json"), "w") as fh:
            json.dump({"version": 2, "workspace": {"name": "ハーネス"}, "streams": [{"id": "s1", "title": "操縦席の窓", **({"form": form} if form else {})}],
                       "tasks": [{"id": "t65", "stream": "s1", "phase": "実装", "title": "窓の版 3", "state": "run"}],
                       "owners": owners, "cards": [],
                       "requests": [{"id": "r30", "at": "", "title": "上限の判定", "tasks": ["t65"], "done_when": ["LIMIT が 3 行の上限の文言に当たる"],
                                     "utterances": said or []},
                                    {"id": "r31", "at": "", "title": "別の仕事", "tasks": ["t1"], "done_when": ["関係ない"],
                                     "utterances": [{"id": "u-9", "quote": "別の仕事の発言"}]}]}, fh)
        return root

    def run_cockpit(self, root, *extra):
        return subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--cockpit-task", "t65", "--cockpit-root", root,
                               "--spec-file", self.spec, *extra], capture_output=True, text=True, env=self.env, cwd=self.tmp)

    def test_cockpit_task_needs_a_form_and_leaves_cowork_to_the_lead(self):
        # 形の無い仕事・見張る仕事には立てない。一緒に作る仕事は、担当が自分の Run で立てるときだけ通す（t159）。
        for form, said in ((None, "形（form）が決まっていない"), ("watch", "見張る仕事で、worker を立てない"),
                           ("cowork", "一緒に作る仕事。作業は担当のチャットで進める")):
            shutil.rmtree(os.path.join(self.tmp, "root"), ignore_errors=True)
            root = self.cockpit([], form=form)
            r = self.run_cockpit(root)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(said, r.stderr)
            self.assertFalse(os.path.exists(self.log), "orca を 1 回も呼ばない")
        # 一緒に作る仕事の worker は、その仕事の開いた担当の worktree から立てるときだけ（別の Run を渡しても、担当でなければ断る）。
        r = self.run_cockpit(root, "--run", "run_lead")
        self.assertIn("worker を立てられるのはその仕事の開いた担当", r.stderr)
        shutil.rmtree(os.path.join(self.tmp, "root"))
        root = self.cockpit([{"id": "o1", "title": "窓", "stream": "s1", "session": "sess_lead", "state": "open"}], form="cowork")
        r = self.run_cockpit(root, "--run", "run_lead")
        self.assertNotEqual(r.returncode, 0)
        os.remove(self.log)
        r = subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--cockpit-task", "t65", "--cockpit-root", root,
                            "--spec-file", self.spec, "--run", "run_lead"], capture_output=True, text=True,
                           env={**self.env, "ORCA_WORKTREE_ID": "repo::/lead"}, cwd=self.tmp)
        self.assertEqual(r.returncode, 0, r.stderr)
        (setw,) = [x for x in self.calls() if x[:2] == ["worktree", "set"]]
        self.assertEqual(setw[setw.index("--parent-worktree") + 1], "id:repo::/lead")
        self.assertEqual(sum(1 for x in self.calls() if x[:2] == ["agent", "list"]), 1, "照合した担当の居場所を親にも使い、引き直さない")

    def test_lead_can_replace_the_open_lead_or_change_the_form(self):
        # 担当の交代: --replace で今の担当を立て直し、片付ける行と新しい行を同じ書き込みで書けるように出す（Astra 重大 1）。
        self.old_lead_worktree()
        root = self.cockpit([{"id": "o1", "title": "窓", "stream": "s1", "session": "sess_lead", "state": "open", **self.OLD}], form="cowork")
        r = self.run_lead(root, "--replace", "o1")
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out["replaced"], {"id": "o1", "title": "窓", "stream": "s1", "session": "sess_lead", "state": "done", **self.OLD})
        self.assertEqual(out["owner"]["id"], "o2")
        self.assertNotIn("stream", out)
        # 形の変更: --form で新しい形の頭で立て、仕事の form を一緒に出す（Astra 重大 2）。
        shutil.rmtree(os.path.join(self.tmp, "root"))
        os.remove(self.log)
        r = self.run_lead(self.cockpit([]), "--form", "cowork")
        self.assertEqual(r.returncode, 0, r.stderr)
        (start,) = [x for x in self.calls() if x[:2] == ["orchestration", "worker-start"]]
        self.assertEqual(start[start.index("--display-name") + 1], "%s｜操縦席の窓" % ol.form_heads()["cowork"])
        self.assertEqual(start[start.index("--agent") + 1], "antigravity")
        self.assertEqual(start[start.index("--model") + 1], ol.model_args("consult")[1])
        self.assertNotIn("--effort", start)
        self.assertEqual(json.loads(r.stdout)["stream"], {"id": "s1", "title": "操縦席の窓", "form": "cowork"})
        r = self.run_lead(os.path.join(self.tmp, "root"), "--replace", "o9")
        self.assertIn("開いた担当 o9 がいない", r.stderr)
        # orca agent launch のチャットの handle を terminal に書いた前の担当は、session に読み替えて片付ける行を出す（書く道具が terminal の形を断るため。t183）。
        shutil.rmtree(os.path.join(self.tmp, "root"))
        os.remove(self.log)
        self.old_lead_worktree()
        root = self.cockpit([{"id": "o4", "title": "窓", "stream": "s1", "terminal": "orca_session_id:sess_agy", "state": "open", **self.OLD}], form="cowork")
        r = self.run_lead(root, "--replace", "o4")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["replaced"], {"id": "o4", "title": "窓", "stream": "s1", "session": "sess_agy", "state": "done", **self.OLD})
        self.assertIn(["worktree", "show", "--worktree", "id:repo::/agy", "--json"], self.calls())

    OLD = {"worker": {"run_id": "run_old", "task_id": "task_old"}}

    def git(self, *args, cwd=None):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args], cwd=cwd, check=True, capture_output=True)

    def old_lead_worktree(self):
        """旧担当の居場所（本線の子の worktree）を self.wt に作る。偽の orca の worktree show はこのパスを返す。"""
        main = os.path.join(self.tmp, "main")
        if os.path.isdir(main):
            shutil.rmtree(main)
            shutil.rmtree(self.wt, ignore_errors=True)
        os.makedirs(main)
        self.git("init", "-q", "-b", "main", cwd=main)
        for name, body in ((".gitignore", "scratchpad/\n"), ("README.md", "x\n")):
            with open(os.path.join(main, name), "w") as fh:
                fh.write(body)
        self.git("add", ".", cwd=main)
        self.git("commit", "-q", "-m", "init", cwd=main)
        self.git("worktree", "add", "-q", "-b", "old-lead", self.wt, cwd=main)

    def replace(self, **env):
        root = os.path.join(self.tmp, "root")
        if not os.path.isdir(root):
            self.cockpit([{"id": "o1", "title": "窓", "stream": "s1", "session": "sess_lead", "state": "open", **self.OLD}], form="cowork")
        return subprocess.run([sys.executable, self.launch, "--lead", "s1", "--name", "win-lead", "--cockpit-root", root, "--spec-file", self.spec,
                               "--replace", "o1"], capture_output=True, text=True, env={**self.env, **env}, cwd=self.tmp)

    def cleanup_calls(self):
        verbs = (["orchestration", "worker-release"], ["orchestration", "worker-stop"], ["worktree", "rm"])
        return [c for c in self.calls() if c[:2] in verbs]

    def test_current_dispatch_matches_cockpit_window(self):
        # 帳簿と偽の Orca を共用し、窓の taskLink による続き・やり直しの読み替えも含めて比べる。
        links = {"next": {"id": "d3", "follow_up_of_dispatch_id": "d2"},
                 "first": {"id": "d1"}, "other": {"id": "d4"}, "empty": None,
                 "retry": {"id": "d2", "retry_of_dispatch_id": "d1"}}
        c = {"tasks": [{"id": key, "worker": {"run_id": "run_1", "task_id": key}}
                       for key in ("first", "retry", "other", "empty", "missing", "next")]}
        c["tasks"][-1]["state"] = "ok"
        env = {**self.env, "FAKE_LINKS": json.dumps(links)}
        with mock.patch.dict(os.environ, env):
            current = {t["id"]: d for t in ol.ledger.tasks(c, pending=True) if (d := ol.ledger.current_dispatch(t))}
        script = """
            import { readFileSync } from 'node:fs'
            import { orcaCli } from './orca/plugins/cockpit/window/server.ts'
            import { currentDispatches } from './orca/plugins/cockpit/window/orca-state.ts'
            const cli = orcaCli(process.env.ORCA_CLI_COMMAND)
            const chain = { tasks: cli.runTasks, link: cli.taskLink }
            const { current } = await currentDispatches(JSON.parse(readFileSync(0, 'utf8')), chain, new Map())
            console.log(JSON.stringify(current))
        """
        window = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(c), env=env,
                                cwd=Path(HERE).parent, capture_output=True, text=True)
        self.assertEqual(window.returncode, 0, window.stderr)
        self.assertEqual(current, {"first": "d3", "retry": "d3", "other": "d4"})
        self.assertEqual(current, json.loads(window.stdout))

    def test_replace_retires_the_old_lead_and_removes_its_worktree(self):
        # 2026-12-09: 担当を立て直した 17 分後に深田さんが「古いほうのworker消して欲しい」。新しい担当のターンが始まったら、
        # 旧担当の今の Dispatch（続きをたどった先）を報告を済ませていれば release、動いていれば stop し、居場所を消す。
        self.old_lead_worktree()
        links = {"task_old": {"id": "ctx_old"}, "task_old2": {"id": "ctx_old2", "follow_up_of_dispatch_id": "ctx_old"}}
        r = self.replace(FAKE_LINKS=json.dumps(links), FAKE_TURN=json.dumps([self.WAITING, self.LIVE]), ORCA_LAUNCH_LEAD_TURN_WAIT_S="5",
                         FAKE_START=json.dumps({"turnStart": "unsupported"}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.cleanup_calls(), [["orchestration", "worker-release", "--dispatch", "ctx_old2", "--json"],
                                                ["worktree", "rm", "--worktree", "path:" + self.wt, "--delete-branch", "--json"]])
        out = json.loads(r.stdout)
        self.assertEqual(out["retired"], {"owner": "o1", "dispatch": "ctx_old2", "worktree": self.wt, "action": "worker-release",
                                          "removed": True, "branch": "deleted"})
        self.assertEqual(out["replaced"]["state"], "done")
        # 旧担当がまだ動いている（報告を済ませていない）なら worker-stop で止める。
        open(self.log, "w").close()
        r = self.replace(FAKE_OLD_STATE="ready", FAKE_START=json.dumps({"turnStart": "observed"}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([c[:2] for c in self.cleanup_calls()], [["orchestration", "worker-stop"], ["worktree", "rm"]])
        # 止められなかったら居場所を消さない。
        open(self.log, "w").close()
        r = self.replace(FAKE_OLD_STATE="ready", FAKE_START=json.dumps({"turnStart": "observed"}),
                         FAKE_STOP=json.dumps({"ok": False, "error": {"code": "stop_unknown", "message": "The recorded worker process is exited"}}))
        self.assertEqual(r.returncode, 1)
        self.assertEqual([c[:2] for c in self.cleanup_calls()], [["orchestration", "worker-stop"]])
        self.assertEqual(json.loads(r.stdout)["retired"]["kept"], "not_stopped")
        self.assertIn("worker-stop で片付けられなかった", r.stderr)

    def test_replace_does_not_remove_what_it_could_not_prove_stopped(self):
        self.old_lead_worktree()
        seen = {"FAKE_START": json.dumps({"turnStart": "observed"})}
        # release が retained・release_pending を返したら（0 で終わる）、端末を閉じたと言えないので居場所を消さない。
        for outcome in ("retained", "release_pending"):
            open(self.log, "w").close()
            r = self.replace(FAKE_RELEASE=json.dumps({"ok": True, "result": {"dispatchId": "ctx_old", "outcome": outcome}}), **seen)
            self.assertEqual(r.returncode, 1)
            self.assertEqual([c[:2] for c in self.cleanup_calls()], [["orchestration", "worker-release"]])
            self.assertEqual(json.loads(r.stdout)["retired"]["kept"], "not_stopped")
        # 続きの Dispatch を引く問い合わせが失敗したら、前の Dispatch と取り違えず、何もしない。
        open(self.log, "w").close()
        r = self.replace(FAKE_LINKS=json.dumps({"task_old": {"id": "ctx_old"}, "task_old2": "fail"}), **seen)
        self.assertEqual(r.returncode, 1)
        self.assertEqual((self.cleanup_calls(), json.loads(r.stdout)["retired"]["kept"]), ([], "dispatch_not_found"))
        # 受け取りの記録が無い前の形の担当も、何もせず、担当の 2 行は出す。
        shutil.rmtree(os.path.join(self.tmp, "root"))
        self.cockpit([{"id": "o1", "title": "窓", "stream": "s1", "session": "sess_lead", "state": "open"}], form="cowork")
        open(self.log, "w").close()
        r = self.replace(**seen)
        self.assertEqual(r.returncode, 1)
        out = json.loads(r.stdout)
        self.assertEqual((self.cleanup_calls(), out["retired"]["kept"], out["replaced"]["state"], out["owner"]["id"]), ([], "dispatch_not_found", "done", "o2"))
        # 旧担当がもう止まっている（stopped）なら、release も stop もせずに居場所を消す。
        shutil.rmtree(os.path.join(self.tmp, "root"))
        open(self.log, "w").close()
        r = self.replace(FAKE_OLD_STATE="stopped", **seen)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([c[:2] for c in self.cleanup_calls()], [["worktree", "rm"]])
        # 居場所を git で確かめられなければ、消さず、消すコマンドも出さない。
        plain = os.path.join(self.tmp, "plain")
        os.makedirs(plain)
        open(self.log, "w").close()
        r = self.replace(FAKE_WT=plain, **seen)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(json.loads(r.stdout)["retired"]["kept"], "inspection_failed")
        self.assertNotIn("worktree rm", r.stderr)
        self.assertEqual([c[:2] for c in self.cleanup_calls()], [["orchestration", "worker-release"]])

    def test_lead_protects_the_actual_child_and_stops_replacement_if_lock_fails(self):
        self.old_lead_worktree()
        r = self.replace(FAIL_GIT="lock", FAKE_START=json.dumps({"turnStart": "observed"}))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("ロックできなかった", r.stderr)
        self.assertEqual(json.loads(r.stdout)["owner"]["worker"]["task_id"], "task_1")
        self.assertNotIn("replaced", json.loads(r.stdout))
        self.assertEqual(self.cleanup_calls(), [])
        self.assertEqual([c for c in self.calls() if c[0] == "git"], [
            ["git", "-C", self.new_wt, "worktree", "lock", "--reason", "orca-launch --lead の担当の居場所 task_1", self.new_wt]])

    def test_replace_unlocks_only_its_task_and_restores_the_lock_on_failure(self):
        self.old_lead_worktree()
        old = "orca-launch --lead の担当の居場所 task_old"
        r = self.replace(FAKE_OLD_LOCK=old, FAKE_START='{"turnStart":"observed"}')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(json.loads(r.stdout)["retired"]["removed"])
        self.assertEqual([c for c in self.calls() if c[0] == "git" or c[:2] == ["worktree", "rm"]][1:], [
            ["git", "-C", self.wt, "worktree", "unlock", self.wt],
            ["worktree", "rm", "--worktree", "path:" + self.wt, "--delete-branch", "--json"]])
        open(self.log, "w").close()
        r = self.replace(FAKE_OLD_LOCK=old, FAKE_RM='{"ok":false}', FAKE_START='{"turnStart":"observed"}')
        self.assertEqual(json.loads(r.stdout)["retired"]["kept"], "worktree_rm_failed")
        steps = [c for c in self.calls() if c[0] == "git" or c[:2] == ["worktree", "rm"]]
        self.assertEqual(steps[1:], [
            ["git", "-C", self.wt, "worktree", "unlock", self.wt],
            ["worktree", "rm", "--worktree", "path:" + self.wt, "--delete-branch", "--json"],
            ["git", "-C", self.wt, "worktree", "lock", "--reason", old, self.wt]])
        for reason in ("手元の DB", old + "2"):
            open(self.log, "w").close()
            r = self.replace(FAKE_OLD_LOCK=reason, FAKE_START='{"turnStart":"observed"}')
            self.assertEqual(json.loads(r.stdout)["retired"]["kept"], "lock_check_failed")
            self.assertFalse(any("unlock" in c or "rm" in c for c in self.calls()))
        open(self.log, "w").close()
        r = self.replace(FAKE_OLD_LOCK=old, FAIL_GIT="unlock", FAKE_START='{"turnStart":"observed"}')
        self.assertEqual(json.loads(r.stdout)["retired"]["kept"], "lock_check_failed")
        self.assertFalse(any("rm" in c for c in self.calls()))

    def test_replace_keeps_a_worktree_with_handoff_files(self):
        # 2026-12-11: 窓口は旧担当の居場所の HANDOFF 2 本を ~/drafts へ移してから消した。
        # 追跡されていない・変更されたファイルと、gitignore された置き場のファイルが残っていれば消さずに止め、何が残ったかを出す。
        self.old_lead_worktree()
        os.makedirs(os.path.join(self.wt, "scratchpad"))
        for rel, body in (("HANDOFF.md", "引き継ぎ"), ("README.md", "書き換え"), ("scratchpad/state.md", "作業メモ")):
            with open(os.path.join(self.wt, rel), "w") as fh:
                fh.write(body)
        r = self.replace(FAKE_START=json.dumps({"turnStart": "observed"}))
        self.assertEqual(r.returncode, 1)
        self.assertEqual([c[:2] for c in self.cleanup_calls()], [["orchestration", "worker-release"]], "旧担当は片付けるが、居場所は消さない")
        out = json.loads(r.stdout)
        self.assertEqual((out["retired"]["kept"], sorted(out["retired"]["left"])), ("files_left", ["HANDOFF.md", "README.md", "scratchpad/"]))
        self.assertIn("残ったファイル（", r.stderr)
        self.assertIn("HANDOFF.md", r.stderr)
        self.assertIn("orca worktree rm --worktree path:%s --delete-branch" % self.wt, r.stderr)
        self.assertEqual(out["owner"]["id"], "o2", "担当の行と replaced の行はそのまま出す")
        self.assertTrue(os.path.isfile(os.path.join(self.wt, "HANDOFF.md")))

    def test_replace_keeps_the_old_lead_when_the_new_one_does_not_start(self):
        self.old_lead_worktree()
        r = self.replace(FAKE_TURN=json.dumps([self.WAITING]), FAKE_START=json.dumps({"turnStart": "unsupported"}))
        self.assertEqual(r.returncode, 1)
        self.assertEqual(self.cleanup_calls(), [])
        self.assertEqual(self.sends(), [], "担当には Enter を送り直さない")
        out = json.loads(r.stdout)
        self.assertEqual(out["retired"], {"owner": "o1", "dispatch": "ctx_old", "worktree": self.wt, "kept": "new_lead_not_started"})
        self.assertEqual((out["owner"]["id"], out["replaced"]["state"]), ("o2", "done"))
        self.assertIn("旧担当 o1（Dispatch ctx_old・居場所 %s）を残した" % self.wt, r.stderr)
        self.assertIn("orca orchestration worker-release --dispatch ctx_old", r.stderr)
        # Orca が預かっただけ（queued）・落ちたかもしれない（failed）も、始まったと数えない。
        for start, turn in (({"turnStart": "queued"}, self.WAITING), ({"turnStart": "unsupported"}, {"state": "failed", "liveness": "exited"})):
            open(self.log, "w").close()
            r = self.replace(FAKE_TURN=json.dumps([turn]), FAKE_START=json.dumps(start))
            self.assertEqual(r.returncode, 1)
            self.assertEqual((self.cleanup_calls(), json.loads(r.stdout)["retired"]["kept"]), ([], "new_lead_not_started"))
        # worker-start が断ったら、旧担当には触らない。
        open(self.log, "w").close()
        r = self.replace(FAKE_START_FAIL=json.dumps({"ok": False, "error": {"code": "invalid_argument"}}))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("旧担当 o1 はそのまま", r.stderr)
        self.assertEqual(self.cleanup_calls(), [])

    def test_main_with_a_cockpit_binds_workers_to_tasks(self):
        # 操縦席のある窓口からの --title だけの起動は断る。担当（--run）と、操縦席の無い場所からは今までどおり。
        root = self.cockpit([])
        r = subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--title", "t", "--spec-file", self.spec],
                           capture_output=True, text=True, env=self.env, cwd=root)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--cockpit-task <タスクの id> で立てる", r.stderr)
        r = subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--title", "t", "--spec-file", self.spec, "--run", "run_lead"],
                           capture_output=True, text=True, env=self.env, cwd=root)
        self.assertEqual(r.returncode, 0, r.stderr)

    def run_lead(self, root, *extra):
        return subprocess.run([sys.executable, self.launch, "--lead", "s1", "--name", "win-lead", "--cockpit-root", root, "--spec-file", self.spec, *extra],
                              capture_output=True, text=True, env=self.env, cwd=self.tmp)

    def test_lead_takes_the_head_from_the_form_and_prints_the_owner_row(self):
        heads = ol.form_heads()
        root = self.cockpit([{"id": "o3", "title": "前の担当", "stream": "s1", "session": "sess_old", "state": "done"}], form="cowork")
        r = self.run_lead(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        (start,) = [x for x in self.calls() if x[:2] == ["orchestration", "worker-start"]]
        name = "%s｜操縦席の窓" % heads["cowork"]
        self.assertEqual(start[start.index("--display-name") + 1], name)
        self.assertEqual(start[start.index("--task-title") + 1], name)
        self.assertEqual(start[start.index("--worktree") + 1], "new-child")
        self.assertEqual(start[start.index("--name") + 1], "win-lead")
        self.assertEqual(start[start.index("--agent") + 1], "antigravity")
        self.assertEqual(start[start.index("--model") + 1], ol.model_args("consult")[1])
        self.assertNotIn("--effort", start)
        self.assertEqual(self.spec_text(), "brief", "担当の brief に worker の決まりを足さない")
        self.assertEqual(json.loads(r.stdout)["owner"], {"id": "o4", "title": "操縦席の窓", "stream": "s1", "agent": "antigravity", "session": "sess_new",
                                                         "worker": {"run_id": "run_1", "task_id": "task_1"}, "state": "open"})

    def test_delegate_lead_defaults_to_claude(self):
        r = self.run_lead(self.cockpit([]))
        self.assertEqual(r.returncode, 0, r.stderr)
        (start,) = [x for x in self.calls() if x[:2] == ["orchestration", "worker-start"]]
        self.assertEqual(start[start.index("--agent") + 1], "claude")
        self.assertEqual(start[start.index("--model") + 1], ol.SLOTS["delegate"].model)
        self.assertNotIn("--effort", start)

    def test_lead_effort_is_an_orca_flag_only_for_claude(self):
        for form, slot in (("delegate", "delegate"), ("cowork", "consult")):
            root = self.cockpit([], form=form)
            r = self.run_lead(root, "--effort", "low")
            self.assertEqual(r.returncode, 0, r.stderr)
            start, = [x for x in self.calls() if x[:2] == ["orchestration", "worker-start"]]
            self.assertEqual(start[start.index("--model"):start.index("--keep-open")], ol.model_args(slot, "orca", "low"))
            shutil.rmtree(root)
            os.remove(self.log)

    def test_delegate_lead_keeps_override_for_explicit_antigravity(self):
        r = self.run_lead(self.cockpit([]), "--agent", "antigravity")
        self.assertEqual(r.returncode, 0, r.stderr)
        (start,) = [x for x in self.calls() if x[:2] == ["orchestration", "worker-start"]]
        self.assertEqual(start[start.index("--agent") + 1], "antigravity")
        self.assertEqual(start[start.index("--model") + 1], ol.model_args("delegate_antigravity")[1])

    def test_cowork_lead_accepts_explicit_claude(self):
        r = self.run_lead(self.cockpit([], form="cowork"), "--agent", "claude")
        self.assertEqual(r.returncode, 0, r.stderr)
        (start,) = [x for x in self.calls() if x[:2] == ["orchestration", "worker-start"]]
        self.assertEqual(start[start.index("--agent") + 1], "claude")
        self.assertEqual(start[start.index("--model") + 1], ol.SLOTS["consult_claude"].model)

    def test_gemini_lead_starts_in_a_terminal_and_writes_the_terminal(self):
        # Orca が agy を端末で開いたときは、担当の行に session ではなく端末の handle を書く。
        root = self.cockpit([], form="cowork")
        show = {"terminalResource": {"endpointIncarnation": "repo::/lead", "terminalHandle": "term_g"}}
        r = subprocess.run([sys.executable, self.launch, "--lead", "s1", "--name", "win-lead", "--cockpit-root", root, "--spec-file", self.spec,
                            "--model", "gemini-custom-low"], capture_output=True, text=True, env={**self.env, "FAKE_SHOW": json.dumps(show)}, cwd=self.tmp)
        self.assertEqual(r.returncode, 0, r.stderr)
        (start,) = [x for x in self.calls() if x[:2] == ["orchestration", "worker-start"]]
        self.assertEqual(start[start.index("--agent") + 1], "antigravity")
        self.assertEqual(start[start.index("--model") + 1], "gemini-custom-low")
        self.assertEqual(json.loads(r.stdout)["owner"], {"id": "o1", "title": "操縦席の窓", "stream": "s1", "agent": "antigravity", "terminal": "term_g",
                                                         "worker": {"run_id": "run_1", "task_id": "task_1"}, "state": "open"})

    def test_gemini_lead_refuses_other_models_and_workers(self):
        root = self.cockpit([], form="cowork")
        for model in ("claude-opus-5-6", "gpt-6.3-astra"):  # model-rejected
            r = self.run_lead(root, "--agent", "antigravity", "--model", model)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("R108", r.stderr)
            self.assertFalse(os.path.exists(self.log), "orca を 1 回も呼ばない")
        r = self.run_lead(root, "--agent", "codex")
        self.assertIn("claude か antigravity", r.stderr)
        # worker も Gemini 以外は、orca に何も頼まずに断る（-- のあとの --model も見る）
        for extra in (("--model", "gpt-6.3-astra"), ("--", "--model", "claude-opus-5-6")):  # model-rejected
            r = self.run_launch("--agent", "antigravity", "--run", "run_lead", *extra)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("R108", r.stderr)
            self.assertFalse(os.path.exists(self.log))

    def test_endpoint_takes_a_chat_session_or_a_real_terminal(self):
        shows = [{"terminalResource": {"terminalHandle": "structworker_1"}},  # チャットができる前の handle は端末ではない
                 {"terminalResource": {"terminalHandle": "structworker_1", "endpointIncarnation": "structured:sess_9"}}]
        with mock.patch.object(ol, "orca", side_effect=[{"ok": True, "result": x} for x in shows]), mock.patch.object(ol.time, "sleep"):
            self.assertEqual(ol.endpoint_of("ctx_1")[0], {"session": "sess_9"})
        with mock.patch.object(ol, "orca", return_value={"ok": True, "result": {"worker": {"agentTerminalHandle": "term_w"}}}):
            self.assertEqual(ol.endpoint_of("ctx_1")[0], {"terminal": "term_w"})
        with mock.patch.object(ol, "orca", return_value={"ok": True, "result": {"terminalResource": {"terminalHandle": "structworker_1"}}}), \
                mock.patch.object(ol.time, "sleep"):
            self.assertEqual(ol.endpoint_of("ctx_1", tries=3)[0], {})

    def test_lead_is_refused_without_a_form_or_with_an_open_owner(self):
        for form, owners, said in ((None, [], "形（form）が決まっていない"), ("watch", [], "見張る仕事で、担当を置かない"),
                                   ("delegate", [{"id": "o1", "title": "x", "stream": "s1", "session": "sess_lead", "state": "open"}], "担当 o1 がいる")):
            shutil.rmtree(os.path.join(self.tmp, "root"), ignore_errors=True)
            r = self.run_lead(self.cockpit(owners, form=form))
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(said, r.stderr)
            self.assertFalse(os.path.exists(self.log), "orca を 1 回も呼ばない")
        shutil.rmtree(os.path.join(self.tmp, "root"))
        r = subprocess.run([sys.executable, self.launch, "--lead", "s1", "--cockpit-root", self.cockpit([]), "--spec-file", self.spec],
                           capture_output=True, text=True, env=self.env, cwd=self.tmp)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--lead には --name", r.stderr)

    def test_cockpit_task_names_parents_and_passes_done_when(self):
        root = self.cockpit([{"id": "o1", "title": "窓の版 3", "stream": "s1", "session": "sess_lead", "state": "open"}])
        r = self.run_cockpit(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        (setw,) = [x for x in self.calls() if x[:2] == ["worktree", "set"]]
        self.assertEqual(setw[setw.index("--display-name") + 1], "作業｜窓の版 3")
        self.assertEqual(setw[setw.index("--comment") + 1], "操縦席の窓 › t65｜worker が作業中")
        self.assertEqual(setw[setw.index("--parent-worktree") + 1], "id:repo::/lead")
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        self.assertEqual(create[create.index("--title") + 1], "作業｜窓の版 3")
        spec = self.spec_text()
        self.assertTrue(spec.startswith(RULES + "\n\nbrief\n\n## 済の条件"))
        self.assertEqual(spec.count(RULES), 1)
        self.assertIn("- r30#1: LIMIT が 3 行の上限の文言に当たる", spec)
        self.assertNotIn("r31", spec)
        with open(os.path.join(root, ".orca", "cockpit.json")) as fh:
            self.assertIn("t65", fh.read())

    def spec_text(self):
        with open(self.log + ".spec") as fh:
            return fh.read()

    def test_cockpit_task_issue_links(self):
        cases = json.loads((Path(HERE) / "testdata" / "issue-links.json").read_text(encoding="utf-8"))
        root = self.cockpit([], said=[{"id": "u-1", "quote": "原文"}])
        path = Path(root) / ".orca" / "cockpit.json"
        original = path.read_text()
        for case in cases:
            with self.subTest(case=case["name"]):
                c = json.loads(original)
                task, stream = c["tasks"][0], c["streams"][0]
                task.update(case["task"])
                stream.update(case["stream"])
                expected = case["expected"]
                self.assertEqual(ol.ledger.issue_links(task, stream), expected)
                path.write_text(json.dumps(c))
                Path(self.log).write_text("")
                r = self.run_cockpit(root)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertNotIn("referenceError", json.loads(r.stdout))
                spec = self.spec_text()
                before, after = spec.split("## 深田さんの発言の原文")
                self.assertIn("> 原文", after)
                bullets = [f"- {link['key']} {link['url']}" for link in expected]
                section = "\n\n## 関係する課題\n" + "\n".join(bullets) + "\n" if bullets else ""
                self.assertEqual(before, RULES + "\n\nbrief\n\n## 済の条件（操縦席の依頼。戻りはこの番号ごとに証拠を返す）"
                                 + "\n- r30#1: LIMIT が 3 行の上限の文言に当たる\n" + section + "\n\n")
                github = [link["url"] for link in expected if link["provider"] == "github"]
                refs = [args for args in self.calls() if args[0] == "reference"]
                self.assertEqual(refs, [["reference", "add", *github, "--worktree", "id:r::wt", "--json"]] if github else [])

    def test_issue_reference_failure_still_delivers_brief(self):
        root = self.cockpit([])
        path = Path(root) / ".orca" / "cockpit.json"
        c = json.loads(path.read_text())
        c["requests"] = []
        c["tasks"][0]["sources"] = ["https://github.com/acme/api/issues/7"]
        path.write_text(json.dumps(c))
        self.env["FAKE_REFERENCE_ERROR"] = "reference unavailable"
        r = self.run_cockpit(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        receipt = json.loads(r.stdout)
        self.assertEqual(receipt["referenceError"], "reference unavailable")
        self.assertEqual(receipt["dispatchId"], "ctx_1")
        self.assertEqual(self.spec_text(), RULES + "\n\nbrief\n\n## 関係する課題\n- acme/api#7 https://github.com/acme/api/issues/7\n")

    def test_cockpit_task_passes_utterances_verbatim(self):
        # 原文は発言の記録の全文。記録に無い発言は依頼の引用で補う。ほかのタスクの依頼の発言は足さない。
        root = self.cockpit([], said=[{"id": "u-4", "quote": "記録に無い発言"}, {"id": "u-2", "quote": "一行目"}],
                            utter=[{"id": "u-2", "at": "2026-11-21T19:41:00+09:00", "prompt": "一行目\n二行目の細部"}])
        r = self.run_cockpit(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        spec = self.spec_text()
        self.assertIn("- r30#1: LIMIT が 3 行の上限の文言に当たる", spec)
        self.assertIn("深田（u-2）:\n> 一行目\n> 二行目の細部\n\n深田（u-4）:\n> 記録に無い発言\n", spec)
        self.assertNotIn("u-9", spec)
        self.assertNotIn("省いた", spec)

    def test_cockpit_task_removes_history_before_limiting_the_brief(self):
        prompt = ("[Conversation context carried over from an earlier agent in this chat.]\n" + "履歴" * 6000 +
                  "\n[End of prior conversation context. Respond to the user’s message below.]\n\n今の依頼の全文")
        root = self.cockpit([], said=[{"id": "u-2", "quote": "今の依頼"}], utter=[{"id": "u-2", "prompt": prompt}])
        r = self.run_cockpit(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        spec = self.spec_text()
        self.assertIn("深田（u-2）:\n> 今の依頼の全文", spec)
        self.assertNotIn("履歴履歴", spec)

    def test_cockpit_task_keeps_each_quote_and_skips_broken_lines(self):
        # 記録に無い同じ発言を別の依頼が別の箇所で引いたら両方残す。UTF-8 が途中で切れた行があってもほかの行は読む（Codex 中 4・5）
        root = self.cockpit([], said=[{"id": "u-1", "quote": "前半の引用"}],
                            utter=[{"id": "u-3", "at": "", "prompt": "全文"}])
        path = os.path.join(root, ".orca", "cockpit", "utterances.jsonl")
        with open(path, "rb") as fh:
            body = fh.read()
        with open(path, "wb") as fh:
            fh.write('{"id": "u-2", "prompt": "途中'.encode()[:-1] + b"\n" + '{"id": "u-4", "prompt": "壊'.encode()[:-1] + b'"}\n' + body)
        with open(os.path.join(root, ".orca", "cockpit.json")) as fh:
            c = json.load(fh)
        c["requests"].append({"id": "r32", "at": "", "title": "同じ発言", "tasks": ["t65"], "done_when": ["x"],
                              "utterances": [{"id": "u-1", "quote": "後半の引用"}, {"id": "u-3", "quote": "全"}, {"id": "u-4", "quote": "壊れた行の引用"}]})
        with open(os.path.join(root, ".orca", "cockpit.json"), "w") as fh:
            json.dump(c, fh)
        r = self.run_cockpit(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        spec = self.spec_text()
        self.assertIn("深田（u-1）:\n> 前半の引用", spec)
        self.assertIn("深田（u-1）:\n> 後半の引用", spec)
        self.assertIn("深田（u-3）:\n> 全文", spec)
        self.assertIn("深田（u-4）:\n> 壊れた行の引用", spec)
        self.assertNotIn("\ufffd", spec)

    def test_cockpit_task_cuts_old_utterances_over_the_limit(self):
        big = lambda n, ch: {"id": "u-%d" % n, "at": "", "prompt": ch * 5000}
        root = self.cockpit([], said=[{"id": "u-%d" % n, "quote": "x"} for n in (3, 10, 7)],
                            utter=[big(3, "古"), big(7, "中"), big(10, "新")])
        r = self.run_cockpit(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        spec = self.spec_text()
        self.assertIn("深田（u-10）:", spec)
        self.assertNotIn("深田（u-7）:", spec)
        self.assertIn("古い発言 u-7・u-3 を省いた", spec)

    def test_cockpit_task_without_owner_hangs_under_main(self):
        root = self.cockpit([])
        r = self.run_cockpit(root)
        self.assertEqual(r.returncode, 0, r.stderr)
        (setw,) = [x for x in self.calls() if x[:2] == ["worktree", "set"]]
        self.assertEqual(setw[setw.index("--parent-worktree") + 1], "path:" + root)

    def started_agent(self, r):
        """立てた端末の起動コマンドの先頭（環境変数の代入を除く）と、受け取りの agent。"""
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        argv = shlex.split(create[create.index("--command") + 1])
        self.assertEqual(argv[0], "ORCA_WORKER=1")
        argv = argv[next(i for i, x in enumerate(argv[1:], 1) if "=" not in x):]
        return argv[:5 if argv[0] == "codex" else 3], json.loads(r.stdout)["agent"]

    def test_worker_defaults_to_worker_slot_for_both_forms(self):
        r = self.run_cockpit(self.cockpit([]))
        self.assertEqual(self.started_agent(r), (["codex", *ol.model_args("worker")], "codex"))
        shutil.rmtree(os.path.join(self.tmp, "root"))
        os.remove(self.log)
        root = self.cockpit([{"id": "o1", "title": "窓", "stream": "s1", "session": "sess_lead", "state": "open"}], form="cowork")
        r = subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--cockpit-task", "t65", "--cockpit-root", root,
                            "--spec-file", self.spec, "--run", "run_lead"], capture_output=True, text=True,
                           env={**self.env, "ORCA_WORKTREE_ID": "repo::/lead"}, cwd=self.tmp)
        self.assertEqual(self.started_agent(r), (["codex", *ol.model_args("worker")], "codex"))

    def test_title_worker_defaults_to_worker_slot(self):
        self.assertEqual(self.started_agent(self.run_launch()), (["codex", *ol.model_args("worker")], "codex"))

    def test_lead_title_worker_defaults_to_worker_slot(self):
        r = self.run_launch("--run", "run_lead")
        self.assertEqual(self.started_agent(r), (["codex", *ol.model_args("worker")], "codex"))

    def test_given_worker_agent_wins(self):
        for given, head in (("claude", ["claude", *ol.model_args("worker_claude")]), ("antigravity", ["agy", *ol.model_args("worker_antigravity")])):
            shutil.rmtree(os.path.join(self.tmp, "root"), ignore_errors=True)
            if os.path.exists(self.log):
                os.remove(self.log)
            r = self.run_cockpit(self.cockpit([]), "--agent", given)
            self.assertEqual(self.started_agent(r), (head, given))

    def test_verification_uses_default_worker_and_isolated_chrome(self):
        with open(self.spec, "w") as f:
            f.write("PostgreSQL と dev サーバーを起動し、Playwright の E2E を実行し、画面を操作して録画する")
        argv = self.launched()
        self.assertEqual(argv[:9], ["codex", *ol.model_args("worker"), "--sandbox", "danger-full-access", "--ask-for-approval", "never"])
        self.assertNotIn("--settings", argv)
        chrome, = [x for x in argv if x.startswith("mcp_servers.chrome-devtools=")]
        self.assertEqual(argv[argv.index(chrome) - 1], "-c")
        self.assertIn('default_tools_approval_mode="approve"', chrome)
        for flag in ("--headless", "--isolated", "--redactNetworkHeaders", "--no-file-navigations", "--no-javascript-evaluation"):
            self.assertIn(flag, chrome)
        tools, _ = json.JSONDecoder().raw_decode(chrome.split("enabled_tools=")[1])
        self.assertTrue({"new_page", "click", "take_snapshot", "take_screenshot", "screencast_start", "screencast_stop"} <= set(tools))
        self.assertFalse({"upload_file", "evaluate_script", "get_network_request"} & set(tools))

    def test_settings_are_refused_for_agents_that_do_not_read_them(self):
        root = self.cockpit([])
        for agent in ([], ["--agent", "codex"], ["--agent", "antigravity"]):
            r = self.run_cockpit(root, "--settings", "/s/settings.worker.verify.json", *agent)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("--settings を付けない", r.stderr)
            self.assertNotIn("--agent claude", r.stderr)
            self.assertFalse(os.path.exists(self.log), "orca を 1 回も呼ばない")
        r = self.run_cockpit(root, "--settings", "/s/verify.json", "--agent", "claude")
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        self.assertIn("--settings /s/verify.json", create[create.index("--command") + 1])
        self.assertNotIn("chrome-devtools", create[create.index("--command") + 1])

    def test_default_codex_on_the_main_worktree_says_why(self):
        main, _ = self.git_worktree()
        r = subprocess.run([sys.executable, self.launch, "--worktree", "path:" + main, "--cockpit-task", "t65", "--cockpit-root", self.cockpit([]),
                            "--spec-file", self.spec], capture_output=True, text=True, env={**self.env, "FAKE_WT": main}, cwd=self.tmp)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("本線", r.stderr)
        self.assertIn("worker は既定で codex", r.stderr)
        self.assertFalse(any(c[:2] in (["terminal", "create"], ["worktree", "set"]) for c in self.calls()))

    def test_cockpit_task_unknown(self):
        root = self.cockpit([])
        r = subprocess.run([sys.executable, self.launch, "--worktree", "path:" + self.wt, "--cockpit-task", "t99", "--cockpit-root", root,
                            "--spec-file", self.spec], capture_output=True, text=True, env=self.env, cwd=self.tmp)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("タスク t99 が無い", r.stderr)

    def git_worktree(self):
        """本物の git の worktree を作り、(本線, 子の worktree) を返す。"""
        main, wt = os.path.join(self.tmp, "main"), os.path.join(self.tmp, "gitwt")
        git = lambda *a: subprocess.run(["git", *a], check=True, capture_output=True)
        git("init", "-q", main)
        git("-C", main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
        git("-C", main, "worktree", "add", "-q", "-b", "w", wt)
        return os.path.realpath(main), os.path.realpath(wt)

    def launched(self, *extra, **env):
        r = self.run_launch(*extra, **env)
        self.assertEqual(r.returncode, 0, r.stderr)
        create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
        argv = shlex.split(create[create.index("--command") + 1])
        self.assertEqual(argv[0], "ORCA_WORKER=1")
        return argv[1:]

    def test_codex_worker_runs_without_sandbox_and_trusts_repo_root(self):
        main, wt = self.git_worktree()
        argv = self.launched("--agent", "codex", "--", "--search", FAKE_WT=wt)
        chrome, = [x for x in argv if x.startswith("mcp_servers.chrome-devtools=")]
        self.assertEqual(argv, ["codex", *ol.model_args("worker"), "--sandbox", "danger-full-access",
                                "--ask-for-approval", "never", "-c", 'projects={"%s"={trust_level="trusted"}}' % main,
                                "-c", chrome, "--search"])
        self.assertEqual([c for c in self.calls() if c[:2] == ["account", "list"]], [], "codex は Claude の席を読まない")

    MCP = [{"id": "id-c7", "name": "context7", "agentsOff": []}, {"id": "id-cua", "name": "cua-driver", "agentsOff": ["opencode"]},
           {"id": "id-n", "name": "notion", "agentsOff": []}]

    def relay(self, i, agent):
        return ["mcp", "connect", i, "--agent", agent, "--workspace", "r::wt"]

    def test_worker_gets_registered_mcp_through_orca(self):
        # terminal create の端末には Orca が登録を渡さず、worker で context7 と cua-driver が見えなかった（12/26）
        argv = self.launched("--agent", "codex", FAKE_MCP=json.dumps(self.MCP))
        for name, i in (("context7", "id-c7"), ("cua-driver", "id-cua")):
            given = 'mcp_servers.%s={command="orca",args=%s}' % (name, json.dumps(self.relay(i, "codex")))
            self.assertEqual(argv[argv.index(given) - 1], "-c")
        self.assertNotIn("mcp_servers.notion", " ".join(argv))
        os.remove(self.log)
        argv = self.launched("--agent", "claude", FAKE_MCP=json.dumps(self.MCP))
        config, = [x for x in argv if x.startswith("--mcp-config=")]
        self.assertEqual(json.loads(config.split("=", 1)[1]), {"mcpServers": {
            "context7": {"command": "orca", "args": self.relay("id-c7", "claude")},
            "cua-driver": {"command": "orca", "args": self.relay("id-cua", "claude")}}})
        os.remove(self.log)
        self.assertNotIn("mcp", " ".join(self.launched("--agent", "antigravity", FAKE_MCP=json.dumps(self.MCP))))

    def test_worker_starts_without_mcp_that_is_off_or_unreadable(self):
        off = [{**x, "agentsOff": ["codex"]} if x["name"] == "context7" else x for x in self.MCP]
        for given, names in ((json.dumps(off), "context7"), ("error", "context7・cua-driver")):
            r = self.run_launch("--agent", "codex", FAKE_MCP=given)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("登録に %s が無い" % names, r.stderr)
            create = next(x for x in self.calls() if x[:2] == ["terminal", "create"])
            self.assertNotIn("mcp_servers.context7", create[create.index("--command") + 1])
            os.remove(self.log)

    def test_worker_slot_change_is_used_on_the_next_launch(self):
        # 同じモデルを使う codex_review は据え置き、テスト用の写しで worker の行だけ替える。
        table = Path(self.tmp, "repo", "claude", "bin", "agent_models.py")
        with table.open("a") as f:
            f.write('\nSLOTS["worker"] = SLOTS["worker"]._replace(model="gpt-next", effort="low")\n')
        argv = self.launched()
        self.assertEqual(argv[:5], ["codex", "--model", "gpt-next", "-c", 'model_reasoning_effort="low"'])

    def test_worker_effort_overrides_config_even_without_extra_args(self):
        self.assertEqual(ol.SLOTS["worker"].effort, "medium")
        for extra, effort in (([], "medium"), (["--agent", "codex", "--effort", "high"], "high"),
                              (["--", "-c", "other=true"], "medium")):
            with self.subTest(extra=extra):
                cmd = self.launch_command(*extra)
                self.assertIn(shlex.join(["codex", *ol.model_args("worker", effort=effort), "--sandbox"]), cmd)
                self.assertEqual(cmd.count("model_reasoning_effort="), 1)
                os.remove(self.log)

    def test_codex_legacy_flags_override_only_their_own_setting(self):
        for flags in (["-c", 'model_reasoning_effort="high"'], ["--config=model_reasoning_effort=high"],
                      ["-cmodel_reasoning_effort=high", "--model=gpt-x"]):
            argv = self.launched("--effort", "medium", "--", *flags)
            self.assertEqual(argv[-len(flags):], flags)
            self.assertEqual(sum("model_reasoning_effort" in x for x in argv), 1)
            self.assertEqual(sum(x.startswith("--model") for x in argv), 1)
            os.remove(self.log)

    def test_effort_for_agy_uses_one_suffix_and_no_effort_flag(self):
        argv = self.launched("--agent", "antigravity", "--model", "gemini-custom-high", "--effort", "low")
        self.assertEqual(argv[:3], ["agy", "--model", "gemini-custom-low"])
        self.assertNotIn("--effort", argv)

    def test_codex_model_given_after_the_dashes_is_not_doubled(self):
        # 前の呼び方。codex は --model を 2 回受けると「cannot be used multiple times」で起動しない
        argv = self.launched("--agent", "codex", "--", "-m", "gpt-x")
        self.assertNotIn("--model", argv)
        self.assertEqual(argv[1:3], ol.model_args("worker")[2:])
        self.assertEqual(argv[-2:], ["-m", "gpt-x"])

    def test_codex_worker_is_refused_on_the_main_worktree(self):
        main, _ = self.git_worktree()
        r = self.run_launch("--agent", "codex", FAKE_WT=main)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("本線", r.stderr)
        self.assertFalse(any(c[:2] in (["terminal", "create"], ["worktree", "set"]) for c in self.calls()))

    def test_codex_worker_outside_git_gets_no_trust_or_git_dirs(self):
        argv = self.launched("--agent", "codex", "--model", "gpt-x")
        self.assertEqual(argv[:3], ["codex", "--model", "gpt-x"])
        self.assertNotIn("--add-dir", argv)
        self.assertFalse(any(x.startswith("projects=") for x in argv))

    def test_agy_worker_runs_gemini_and_trusts_only_this_worktree(self):
        argv = self.launched("--agent", "antigravity")
        self.assertEqual(argv[:4], ["agy", *ol.model_args("worker_antigravity"), "--dangerously-skip-permissions"])
        # agy は worktree ごとに信頼を聞く。--settings はその起動だけで、settings.json に貯めない
        self.assertEqual(argv[4:], ["--settings", json.dumps({"trustedWorkspaces": [self.wt]})])
        self.assertEqual([c for c in self.calls() if c[:2] == ["account", "list"]], [], "agy は Claude の席を読まない")


if __name__ == "__main__":
    unittest.main()

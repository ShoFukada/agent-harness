---
name: gh-stack
description: 積み重ねた PR（stack）を gh-stack で作る・見る・直す・push・submit・sync・rebase・merge する。複数に分かれる作業を、レビューしやすいブランチに分けるときにも使う。「PR を分けて」「stack に積んで」「親の PR が変わった」「下の層を直して」「gh stack」で発動する。
metadata:
  author: github
  version: "0.1.0"
---

# gh-stack

`gh stack` manages linear chains of dependent branches and PRs (`(main) <- auth <- api <- frontend`, left = **bottom** merged first, right = **top**; `up` moves toward top, `down` toward trunk). For layer splitting, read `references/stack-design.md`.

## Setup

```bash
gh stack --version                     # managed by home.nix (nix); do NOT run `gh extension install`
git config rerere.enabled true
git config remote.pushDefault origin   # required when multiple remotes exist
```

## Non-interactive rules (avoid PTY TUI hangs)

Under a PTY, bare commands open interactive prompts or full-screen TUIs and block forever. Always pass explicit flags (and `--remote <name>` if `remote.pushDefault` is unset):

| Always run | Never run bare | Why |
|---|---|---|
| `gh stack view --json` | `gh stack view` | opens TUI under PTY (`--short` is human text) |
| `gh stack submit --auto` | `gh stack submit` | prompts for PR titles |
| `gh stack merge <target> --yes` | `gh pr merge` | `gh pr merge` breaks stack bases |
| `gh stack init <branch>...` | `gh stack init` | prompts for branch names |
| `gh stack add <branch>` | `gh stack add` | prompts and fails even when piped |
| `gh stack checkout <target>` | `gh stack checkout` | opens selection menu |
| `gh stack up` / `down` / `top` / `bottom` | `gh stack switch` / `modify` | menu/TUI-only (restructure via `unstack` + `init`) |

If `checkout <pr>` fails because another local stack covers those branches, run `gh stack unstack --local` first, then retry.

## Core workflow & draft discipline

- **Create the stack before editing** rather than splitting trunk commits later.
- **Edit the owning layer**: check `gh stack view --json`, switch to the owning branch (`down` / `checkout`), commit, run `gh stack rebase --upstack`, return with `gh stack top`, and `gh stack push`.
- **Keep upper layers draft (never pass `--open`)**: `submit --auto` creates draft PRs, whereas `--open` marks new and existing PRs ready and triggers expensive CI (~20+ billed min/layer) on every restack. Mark **only the bottom unmerged PR** ready (`gh pr ready <n>`), merge one layer at a time (`gh stack merge <bottom PR> --yes [--squash|--merge|--rebase]`), then `gh stack sync --prune` and ready the next layer.

```bash
gh stack init auth
git add ... && git commit -m "Add auth middleware"
gh stack add api
git add ... && git commit -m "Add API routes"
gh stack submit --auto          # push all & open draft PRs (use `gh pr edit` for custom title/body)
gh stack view --json            # verify state on stdout (ignore stderr status text)
```

`view --json` fields: `trunk`, `currentBranch`, `branches[]` (`name`, `head`, `base`, `isCurrent`, `isMerged`, `isQueued`, `needsRebase`, optional `pr: {number, url, state}`).

## Exit codes

| Code | Meaning & Recovery |
|---|---|
| 0 | Nominal success — **NOT proof** for `sync`/`push`/`submit`/`rebase` (v0.1.0 bugs can exit 0 on failure or `Sync aborted`); always verify `view --json` and remote SHAs |
| 1 / 4 / 5 | Generic error (read stderr) / GitHub API failure (`gh auth status`) / Invalid args (`<cmd> --help`, NOT `gh stack help <cmd>`) |
| 2 | Not in a stack (`init` or `checkout <stack-or-PR-number>`; branch names resolve locally only) |
| 3 | Rebase conflict — after `rebase`: resolve, `git add`, `gh stack rebase --continue` (or `--abort`); after `sync`: branches were restored, run `gh stack rebase` to reproduce and resolve |
| 6 | Branch in multiple stacks — `checkout` a branch unique to the target stack |
| 7 / 8 / 10 | Rebase in progress (`rebase --continue`/`--abort`) / Lock held (retry in ~5s) / Interrupted modify (`gh stack modify --abort`) |
| 9 | Stacked PRs not enabled on repository — report to user |

## References (open on demand)

- [references/known-issues-v0.1.0.md](references/known-issues-v0.1.0.md): **read before `push`, `submit`, `sync`, `rebase`, or `merge`** (silent exit-0 failures, single-writer rule, trunk push bug).
- [references/stack-design.md](references/stack-design.md): choosing layer boundaries before creating a stack.
- [references/commands.md](references/commands.md): per-command preconditions, atomicity, and merge-queue behavior.
- [references/troubleshooting.md](references/troubleshooting.md): divergence, squash-merge recovery, stack reordering, and `gh stack link` across worktrees.

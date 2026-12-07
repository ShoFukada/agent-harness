---
name: tidy-branches
description: マージ済みのローカルブランチとgit worktreeを掃除するときに使う。「ブランチ片付けて」「とっ散らかってる」「worktree掃除して」「マージ済みブランチ消して」で発動する。取り込んだ直後のworktreeの片付けには使わない（worktree-flow skill）。
metadata:
  language: ja
---

# ブランチとworktreeの掃除

前提としてリポジトリの`delete_branch_on_merge`が有効であること（無効なら`gh api -X PATCH repos/{owner}/{repo} -f delete_branch_on_merge=true`を提案する。`fetch.prune`はglobal設定済み）。

## 削除してよい条件（3つすべてを満たすものだけ。迷うものは消さずに報告する）

1. `git fetch --prune`直後の`git branch -vv`でupstreamが`[gone]`になっている
2. ローカルの先端がそのブランチのマージ済みPRの`headRefOid`の祖先である（`git merge-base --is-ancestor <tip> <mergedOid>`。squash mergeでも内容がmainに入っている根拠になる）
3. worktreeでチェックアウト中（`branch -vv`の行頭が`+`）なら、そのworktreeの`git status --short`が空である

- defaultブランチ（`main`）・upstreamを持たない未pushブランチ・locked worktree・`git status`が空でないworktreeには触らない
- `delete_branch_on_merge`を有効にする前にマージされてupstreamが残っているブランチは、`gh pr list --state merged --head <branch>`でマージ済みPRが見つかり、ローカルの先端と今の`origin/<branch>`の両方が条件2を満たすときだけremoteごと削除してよい（`gh api -X DELETE "repos/{owner}/{repo}/git/refs/heads/<branch>"`）

## 手順と報告

```bash
git fetch --prune --quiet
git branch -vv | awk '/: gone\]/ {sub(/^[+*]? */,""); print $1}'
gh pr list --state merged --head "$branch" --limit 1 --json headRefOid --jq '.[0].headRefOid'

# worktreeがあるときは先に git -C <path> status --short が空であることを確かめ、Orca CLIで外す（素の git worktree remove は使わない）
orca worktree rm --worktree <selector>
git branch -D "$branch"
```

報告には「削除したブランチ・worktreeの数」と「残した全件と理由（未push / upstreamあり / 先端の不一致：マージに入っていない`git log <mergedOid>..<branch> --oneline`を添える / locked / 未コミット変更あり）」を並べる。

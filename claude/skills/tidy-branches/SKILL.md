---
name: tidy-branches
description: マージ済みのローカルブランチと git worktree を掃除するときに使う。「ブランチ片付けて」「とっ散らかってる」「worktree 掃除して」「マージ済みブランチ消して」で発動する。取り込んだ直後の worktree の片付けには使わない（worktree-flow skill）。
metadata:
  language: ja
---

# ブランチ・worktree の掃除

前提: リポジトリの`delete_branch_on_merge`が有効であること（無効なら`gh api -X PATCH repos/{owner}/{repo} -f delete_branch_on_merge=true`を提案する。`fetch.prune`はglobal設定済み）。

## 削除してよい条件（3つすべてを満たすものだけ。曖昧なら消さずに報告）

1. `git fetch --prune`直後の`git branch -vv`でupstreamが`[gone]`である
2. ローカルtipが、そのブランチのマージ済みPRの`headRefOid`のancestorである（`git merge-base --is-ancestor <tip> <mergedOid>`。squash mergeでも内容がmainに入っている証明になる）
3. worktreeにチェックアウト中（`branch -vv`の行頭`+`）なら、そのworktreeの`git status --short`が空である

- **絶対に触らないもの**: defaultブランチ（`main`）・upstreamを持たない未pushブランチ・locked worktree・`git status`が空でないworktree
- **`delete_branch_on_merge`有効化より前にマージされたupstream生存ブランチ**: `gh pr list --state merged --head <branch>`でマージ済みPRが見つかり、ローカルtipと現在の`origin/<branch>`の**両方**が条件2を満たすときだけremoteごと削除してよい（`gh api -X DELETE "repos/{owner}/{repo}/git/refs/heads/<branch>"`）

## 手順と報告

```bash
git fetch --prune --quiet
git branch -vv | awk '/: gone\]/ {sub(/^[+*]? */,""); print $1}'
gh pr list --state merged --head "$branch" --limit 1 --json headRefOid --jq '.[0].headRefOid'

# worktreeがある場合は先に git -C <path> status --short が空であることを確認し、Orca CLIで外す（生の git worktree remove は使わない）
orca worktree rm --worktree <selector>
git branch -D "$branch"
```

報告には「削除したブランチ・worktree数」と「**残した全件と理由**（未push / upstreamあり / tip不一致：マージに入っていない`git log <mergedOid>..<branch> --oneline`を添付 / locked / dirty）」を列挙する。

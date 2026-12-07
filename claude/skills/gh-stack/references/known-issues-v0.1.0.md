# v0.1.0の既知問題

公式skill（`SKILL.md`と他の`references/`）は`gh-stack` v0.1.0リリース時点の内容で、リリース後に報告された不具合は含まれていない。ここはこのリポジトリで足したもの。`gh-stack`を更新したら、各issueが閉じているか確認して古くなった項目を削ること。

## 終了コード0を成功と見なさない

`submit` / `sync` / `push` / `rebase`は失敗しても0を返し、成功メッセージまで出すことがある。

- 非対話の`sync`はdivergenceを検出すると何もせずに終了する（`SKILL.md`に記載あり）
- atomic pushが失敗しても成功表示のまま0を返す（[issue #417](https://github.com/github/gh-stack/issues/417)）。`push`はドキュメントにはatomicと書かれているが実装ではatomicを無効にして呼んでおり、複数ブランチの一部だけが反映されうる（[issue #216](https://github.com/github/gh-stack/issues/216)）
- `push`はremoteを解決できないと何もpushせず成功表示で0を返す（[issue #412](https://github.com/github/gh-stack/issues/412)）。`branch.autoSetupMerge=always`の環境で`git switch -c`したブランチは`branch.<name>.remote`が`.`になり該当する。`SKILL.md`のSetupにある`remote.pushDefault`の設定で防げる
- `origin`がrename前の古いリポジトリ名を指していると、`submit`はpushとPR作成の成功を表示するがremoteには何も作られず、表示されたPR番号も実在しない（[issue #461](https://github.com/github/gh-stack/issues/461)）
- `rebase --upstack`はworking treeに未コミット変更があって`git rebase`を始められなくても「✓ Rebased」と表示して0を返し、ブランチは動いていない（[issue #440](https://github.com/github/gh-stack/issues/440)。mainでは修正済みだがv0.1.0リリースには未反映）。rebase系を実行する前に`git status --short`が空であることを確かめる

実行後は`gh stack view --json`とremoteのブランチSHAを確認し、狙った状態になっているか自分で確かめる。出力に`Sync aborted`や`⚠`があれば失敗として扱う。

## stackのブランチには1か所からだけ書き込む

`gh stack push`は、fetchした時点でremoteにしか存在しなかったコミットを`--force-with-lease`で巻き戻したうえ成功扱いにすることがある（[issue #380](https://github.com/github/gh-stack/issues/380)）。

1人での開発でも、CI botの自動コミット・GitHub Web UIでの編集・別セッションのエージェントが同じブランチにpushしていれば起こる。remoteにだけ変更がありうるなら、pushの前にfetchして差分を確かめる。

`gh stack checkout`の「Local stack matches remote」表示は保存済みメタデータ同士の比較で、実際のローカルブランチrefとは照合していない（[issue #413](https://github.com/github/gh-stack/issues/413)）。この表示を「remoteに取りこぼしはない」の根拠にしない。

## 公開済みstackを組み替えたらsubmitを使う

順序を変えた後、PRのbaseを更新する前に`gh stack push`すると、GitHubが空のdiffをmergedと誤認してPRを戻せなくなる報告がある（[issue #411](https://github.com/github/gh-stack/issues/411)）。

組み替えた後は途中で`push`せず、`submit --auto`でブランチの親子関係・PRのbase・stackをまとめて更新する。

## `sync`がtrunkに直接pushした報告がある

trunkが先に進み、かつ下層を手動でrebase済みの状態で`sync`すると、mergeが走ってそのマージコミットが`origin/main`に直接pushされた報告がある（[issue #442](https://github.com/github/gh-stack/issues/442)）。警告なしの成功表示で、PRは未マージのまま残る。確実な回避策は報告されていないため、stackのブランチを手動でrebaseしてから`sync`を呼ぶ混ぜ方をしない。`sync`の後は`origin/<trunk>`のSHAが動いていないかも確かめ、動いていたら操作を止めてユーザーに報告する。

## 下層の変更は上層すべてに波及する

下層を1つ直すと、上の層すべてでrebase・force-push・CI再実行が連鎖し、レビュー履歴も追いにくくなる（[issue #354](https://github.com/github/gh-stack/issues/354)）。変わりやすい設計判断を下層に置かない。

## `merge`が失敗しても`gh pr merge`で個別にマージしない

base PRが未マージの状態で`gh stack merge`が失敗した後、base PRだけを手動でマージすると、上のPRがforce-pushでrebaseされ、diffが変わらないのにapproveが全件消えてCIもpendingに戻る（[issue #446](https://github.com/github/gh-stack/issues/446)）。マージは常に`gh stack merge <PR番号|stack番号> --yes`で下から行い、途中のPRを個別にマージしない。

## ブランチ名を`git branch -m`で変えない

`init`済みのブランチを`git branch -m`で改名すると`.git/gh-stack`のメタデータが旧名のまま残り、`view`も`checkout`もそのstackを見つけられなくなる（[issue #423](https://github.com/github/gh-stack/issues/423)）。改名したいときは`unstack`→改名→`init`で作り直す。見失った後は旧名に戻すのが一番早い。

## worktree内で作ったstackのローカル状態はworktreeと一緒に消える

stackのローカル状態は`$GIT_DIR`配下に置かれるため、worktree内で`init`したstackは`git worktree remove`で消える（[issue #459](https://github.com/github/gh-stack/issues/459)）。submit済みなら`gh stack checkout <stack番号>`で戻せるが、未submitのstackと、remoteにstack情報が作られない1ブランチだけのstackは戻せない。worktreeを消す前にsubmit済みであることを確かめる。

## pushが止まって見えたらpre-push hookを疑う

`push`はhookのstdoutを捨てて実行するため、対話式のpre-push hookがあると入力待ちの表示が出ないまま止まる（[issue #420](https://github.com/github/gh-stack/issues/420)）。止まって見えたらhookの有無を確認し（`ls .git/hooks/pre-push`、huskyなど）、必要なら`git push`を直接実行して出力を見る。

## 「Stacked PRs are not enabled for this repository」（exit 9）は権限エラーのこともある

`gh`に複数アカウントがログインしていて、選択中のアカウントが対象リポジトリへの権限を持たないときもこのエラーが出る（[issue #394](https://github.com/github/gh-stack/issues/394)）。exit 9が出たら機能が無効と決めつけて報告する前に`gh auth status`でアカウントを確かめ、必要なら`gh auth switch -u <アカウント>`してやり直す。

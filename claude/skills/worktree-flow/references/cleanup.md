# 片付け

worktree-flow skillのSKILL.mdから分けた詳細。workerや担当の結果を取り込んでworktreeを消すときに読む。

取り込み時の片付けと、済にする書き込みの検査を続ける。Orca の自動掃除は取りこぼしの一部だけを拾う。

| 段階 | いつ | 何が起きるか |
|---|---|---|
| 1. 取り込んだその場 | 窓口・担当がworker_doneを取り込んだとき | 下の手順でworktreeを消す |
| 2. 済にする書き込み | 操縦席のあるワークスペースで、タスクを `ok` にするとき | cockpit-writeが、動いているworkerや任せる仕事の担当が残っていれば書き込みを断り、片付けの手順を返す |
| 3. Orca の自動掃除 | merged または bot-workspaces に当たったとき | 保護条件に当たらない worktree を確認なしで消す |

## 1. 取り込んだその場で消す

一緒に作る仕事（`form: cowork`）では、担当の完了報告を受けて全タスクを済にしても、担当のチャット・端末と居場所のworktreeを残す。担当が立てたworkerの後片付けは通常どおり行う。

担当を片付ける前に、深田の発言・操作・判断がその担当の片付けを指すことを確かめる。操作の場合は10秒の取り消し猶予を過ぎてから記録を読み直す。下の手順で片付けたら、担当の行に`state: "done"`と`closed_by`（`u-…`・`op:…`・`R…`）を同じ書き込みで書く。外の待ちだけ残るときはタスクを開いたまま引き継ぐ。立て直しのときは`orca-launch --replace`が出した旧担当と新担当を同じ書き込みで書く（根拠は不要）。

1. そのworktreeから読み込んでいるOrcaの開発用プラグイン（`orca plugin list --json` の `isDev` で、`source.reference` がそのworktreeの下にあるもの）を `orca plugin dev unload <dir>` で外す。外せなければworktreeを消さない
2. 未commit・未pushの変更、無視されたDBや固有のファイル、defaultブランチに入っていないcommitがないことを確かめる。未取り込みのcommitは `git cherry -v main HEAD` に `+` がないかで確認し、squash mergeで入れたものは中身を確かめる
3. ロック中は Git・Orca の画面・CLI のどれからも削除できない。本線で `git worktree list --porcelain` を読み、片付けるパスのロックを確認する。ほかの開いた担当が同じ居場所にいれば解除しない。`orca-launch --lead の担当の居場所 <task_id>` の Task が帳簿の担当と一致すれば、削除の直前に `git worktree unlock <path>` を実行する。移行時などに人が付けたロックは、理由が解消し窓口が片付けを認めたときだけ、元の理由を控えて同様に解除する
4. `orca worktree rm --worktree path:<path> --delete-branch` を実行する。失敗して居場所が残ったら、直前に外したロックだけを `git worktree lock --reason 'orca-launch --lead の担当の居場所 <task_id>' <path>` で戻す（手動のロックは控えた理由を使う）。Orcaはmainに入ったと確認できないブランチを残すため、取り込まないと決めたブランチは `git branch -D` で消し、戻すためのSHAを報告に書く

- Orcaが作ったworkerの端末は、Orcaがworker_doneを受けてから約2分後に自動で閉じる（`--keep-open` で立てたものを除く）
- orca-launchで立てたworkerの端末はOrcaから外の端末に見えるため、worker_doneのあとも `worker-stop` でも閉じない（2026-11-28に報告済みのworkerの端末が `running` のまま残った）。取り込んだあとも、worker_doneを返さないworkerを止めるときも、`orca-launch --stop <Dispatch>` で止めて端末を閉じる
  - `orca-launch --stop` は `worker-stop` を呼び、Orcaが端末を閉じなかったとき（`stop_unknown: The worker terminal is external`、または報告済みの `alreadySettled`）にその端末を `terminal close` で閉じる。端末がもうなければ閉じたものとして扱う
  - 同じ端末で続きのDispatchが動いているときと、外の端末でないときは閉じず、`closed: false` と理由（`terminal_in_use`・`terminal_not_external`）を出す
- 任せる仕事を終えた担当と、深田が片付けを指示した一緒に作る担当は、`orca orchestration worker-release --dispatch <担当の今の Dispatch>` で片付ける。worker_doneを返さずにチャットを閉じた担当（Dispatchが `ready` のまま）は `worker-stop` で止める。担当の居場所のworktreeも上の手順で消す
- stackが全部マージされる前など、worktreeを残したいときは本線から `git worktree lock --reason '残す理由' <path>` で保護する。completed だけでは自動掃除を防げない

## 2. 済にする書き込みを断る条件

cockpit-writeは、タスクを `ok` にする書き込み時にOrcaの今のDispatch（Run内のTaskの続き・やり直しをたどった先）を読み、次の場合は書き込まず片付けの手順を返す（R240）。

- タスクに紐づくworkerのDispatchがまだ動いている（worker_doneを返しておらず、端末も消えていない）: worker_doneを待って取り込むか、`orca-launch --stop` で止める（worker_doneのあとも、orca-launchで立てたworkerの端末は `orca-launch --stop` で閉じる）
- 任せる仕事のタスクが全部済になるのに、担当が開いたまま: 担当を `worker-release`（または `worker-stop`）で片付け、同じ書き込みで担当の `state` を `done` にする。`done` にした担当でも、Dispatchが動いているか、worker_doneのあとも端末が残っている（`worker-release` していない）場合は断る
- 一緒に作る担当を立て直し以外で`done`にするとき、`closed_by`の根拠が無い、同じ案件にその記録が無い、操作が取り消されている、または別の担当の「片付ける」を指している場合
- 済にしないままタスクや担当の `worker` を外したり、別の受け取りに替えたりする書き込みも、前のDispatchが動いていれば断る（記録を外してから済にして検査をすり抜けないようにするため）

終わったworkerの記録（タスクの `worker` 欄）は履歴として残したまま済にできる。

## 3. Orca の自動掃除

全案件で merged と bot-workspaces を使う（R322）。PR を使わず本線に直接入れたものは、通常は unchanged に分類されるので取り込み時に片付ける。Bot の規則では未pushのcommitや無視されたファイルも消え得る。残すものができたら先にロックする。

`orca-launch --lead` は担当の居場所をロックする。会話を閉じても、操縦席で担当が開いている間はそのロックを外さない。`--replace` は旧担当を片付ける直前に、自分で付けた理由のロックだけを外す。手動で片付ける場合は上の手順に従う。

`orca workspace cleanup preview` で現在の候補、`orca workspace cleanup report` で結果を確認する。Orca は操縦席の帳簿や開発用プラグインの読み込み元を確認しない。判断に迷えばロックして窓口に知らせる。

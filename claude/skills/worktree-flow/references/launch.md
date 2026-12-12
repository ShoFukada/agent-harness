# worker を立てるときの細部

worktree-flow skill の SKILL.md から分けた細部。`orca-launch` が確認画面や時間切れで止まったとき、担当を立てるとき、brief を書くとき、Orca のプラグインを触る worker を立てるときに読む。

## orca-launch がすること
- `orca-launch`（`~/.config/agent-harness/bin/orca-launch`、`~/.local/bin` に symlink）は次の処理を 1 回で行う。最後に `runId`・`taskId`・`dispatchId`・`terminal`・`state`・`turnStart`（Orca が見たターンの始まり）・`turnStarted`（orca-launch が確かめた結果）を JSON で出力する
- 端末を「作業｜<短い題>」の題で作り、claude の worker は `env CLAUDE_CONFIG_DIR=<Orcaで今選ばれている席のhome> claude --model opus --settings $ORCA_WORKER_SETTINGS` で起動する。`$ORCA_WORKER_SETTINGS` は home.nix が settings.worker.json を指す。`--settings <ファイル>` を渡すとそれで起動する（下の「worker の設定」）。codex と agy の起動の形は下の「codex と agy の worker」
- 表示名「作業｜<短い題>」が上限を超えたら、何も起こさずに exit 非 0 で断る。頭の語と上限は操縦席の names.ts の `WORKER_HEAD`・`NAME_MAX` から読む（値の文書の置き場所は references/sidebar.md）
- worktree の表示名を「作業｜<短い題>」、状態を in-progress にする（呼んだエージェントと同じ worktree に立てるときは変えない）。親は、`--cockpit-task` を指定したときは仕事の担当（いなければ窓口）、それ以外は作成時の記録とし、記録が無ければ立てる人の worktree（`$ORCA_WORKTREE_ID`）にする
- brief の先頭に references/worker-rules.md を足す（brief に既に入っていれば足さない。ファイルが読めなければ立てずに断る）
- 入力待ちになるまで待機し、`orca orchestration worker-start --spec-file <brief> --terminal <handle>` で brief を Task として渡す
- 渡したあと、worker のターンが始まったことを確かめてから受け取りを出す。worker-start の `ready` は送信を確かめていないことがある（受け取りの `turnStart` が `unsupported`。2026-12-06 に 2 本が brief を入力欄に入れたまま 2 時間止まった）。`worker-show` の `liveness` が `live` で `activity` が `working` か `waiting` になるのを 30 秒待ち（`live` だけでは見ない。起動した claude は SessionStart で状態 `done` を送り、Orca はそれを 30 分のあいだ新しい状態と見て `live` にする。2026-12-12 に 2 本が brief を入力欄に入れたまま `live`・`done` で止まり、`turnStarted: true` と出ていた）、ならなければ Enter を 1 回だけ送り直して、もう 30 秒待つ。それでもならなければ、受け取りに `turnStarted: false` を付けて exit 非 0 で止まる。`orca terminal read --terminal <handle> --screen` で入力欄を見て、送るか `orca-launch --stop <Dispatch>` で片付ける。Orca が Enter を控えたとき（画面に確認が出た）は worker-start が `outcome_unknown` で失敗するので、Enter は送らない。codex と agy の worker も同じに確かめる（どちらも Orca の hook が、起動の直後は `done`、ターンの中で `working` を送る。2026-12-12 に端末で確かめた）
- 席は claude の worker だけが`orca account list --agent claude`で読む（codex と agy は Orca のシステムの既定のログインで動く）。システムの既定のログインが選ばれていれば`CLAUDE_CONFIG_DIR`を付けず、Orcaが読めなければ呼んだエージェントの値を使う。入力待ちになった時点で席を読み直し、起動の途中で席が切り替わっていたら、Taskを渡さずに端末を閉じて止まる（その端末はOrca による再起動の対象に入らず、古い席のまま残るため）。その場合は同じ`orca-launch`を打ち直す
- `--cockpit-task <タスクの id>` を指定したときは、ワークスペースの cockpit.json から、そのタスクを `tasks[]` に持つ依頼の完了条件（依頼の id・番号・本文）を brief の末尾に足して渡す。brief に手で書いた完了条件と食い違ったら、cockpit.json 側を正とする

## codex と agy の worker
- 深田の決定（R288）で、コードを書く worker と任せる仕事の作業は GPT-6.3 Astra（`codex`）、一緒に作る仕事の worker は Gemini 4 Carbon（`antigravity`）で立てる
- `--agent` を省くと、`--cockpit-task` のタスクの仕事の形（`streams[].form`）で決まる: `delegate` は `codex`、`cowork` は `antigravity`。`--cockpit-task` が無い（`--title` で立てる）ときは `claude`。`--agent` を渡せばそれに従い、既定のモデルは決まった agent のもの（claude は `opus`）を引く。担当（`--lead`）の既定は `claude` のまま
- 担当は帳簿を持たず `--title` で立てるので、既定は `claude` になる。R288 に合わせて、任せる仕事の担当は `--agent codex`、一緒に作る仕事の担当は `--agent antigravity` を付ける
- 受け取りの JSON の `agent` に立てた agent が出る。`--settings` は claude だけが読むので、codex と agy に渡すと何も起こさずに断る（検証用の設定を黙って落とさない）。検証用の設定で立てるときは `--agent claude` を付ける
- codex は `codex --model gpt-6.3-astra --sandbox workspace-write --ask-for-approval never` で起動する
  - 書けるのは worktree の中と一時フォルダ、commit に要る git の置き場所（worktree の gitdir と共有の `objects`・`refs`・`logs`）だけ。`.git/hooks` と `.git/config` とホーム（`~/.codex/config.toml` が書ける場所にしている `~/.claude` も `writable_roots=[]` で外す）には書けない（2026-12-12 に `Operation not permitted` で断るのを確かめた）
  - 共有の `.git` の直下のファイル（`packed-refs` など）には書けない。2026-12-12 の試しでは、`git commit` が `Unable to create '.../.git/packed-refs.lock': Operation not permitted` と出しながら exit 0 で commit を作り、ブランチの ref も正しく進んだ（loose の ref に書くため）。packed-refs を書き換える操作（packed のブランチを消す・`git pack-refs`）は通らない。worker は commit までなので困らない
  - 本線（リポジトリのルートの worktree）には立てない。本線では gitdir が共有の `.git` そのもので、commit を許すと hooks・config ごと書けるため。子の worktree を作って立てる。`--agent` を省いて仕事の形から codex になったときは、断りの文に「任せる仕事の既定の codex にした」と出る
  - `--ask-for-approval never` は、sandbox で止まった操作を人に聞かずにモデルへ返す（端末で許可を待って止まらない。worker-rules.md の「sandbox を迂回しない」と同じ形）
  - ネットワークは開けている（`sandbox_workspace_write.network_access=true`）。worker は `orca` の CLI で Orca の unix socket に話し、codex の sandbox はネットワークを切ると unix socket も断るため。Claude の worker の許可リスト（github・npm・pypi など）より広い
  - リポジトリのルートの信頼を、起動のたびに `-c projects={...}` で渡す。`--sandbox` を渡しても codex は信頼の画面を出し、答えを `~/.codex/config.toml` に書く。そのファイルは nix の symlink なので、画面で答えると symlink を普通のファイルに置き換えてしまう
  - モデルは `--model` で替えられる（`-- -m <モデル>` の前の呼び方も通る）。`--` のあとは codex の引数に足す。`--add-dir`・`-c` などを足すと sandbox は広がるので、足すのは呼ぶ人の判断
- agy は `agy --model gemini-4-carbon-high --dangerously-skip-permissions --settings '{"trustedWorkspaces": ["<worktree>"]}'` で起動する
  - モデルは一緒に作る仕事の worker の既定の Gemini 4 Carbon（R288）。許可の扱いは Orca が担当を起こすときと同じ（確認を出さず、危険な操作は agy の hook が止める）。sandbox は付かない
  - agy は worktree ごとに信頼を聞き、答えを `~/.gemini/antigravity-cli/settings.json` に貯める。`--settings` はその起動だけで保存しないので、worktree を消しても記録が残らない
  - `--model`・`-model`（`--` のあとも含む）に Gemini 以外を渡すと、何も起こさずに断る（R108）
  - `agy_launch.py` の `neon_home` は通さない。通すと `~/.gemini/config/hooks.json` が隠れ、Orca に状態を送る hook と安全の hook が動かない
- worker_done の受け取りと `orca-launch --stop` は claude と同じ（端末は orca-launch が作るので、Orca は外の端末と見る）。2026-12-12 に窓口から codex と agy を 1 本ずつ立て、どちらも `turnStarted: true`・worker_done が届き・`--stop` で端末を閉じたのを確かめた

## 確認の画面で止まったとき
- 確認の画面で止まったら、Task を渡さずに exit 非 0 で止め、端末の handle・理由・渡すためのコマンド（呼んだときの `--run` などを含む）を出す。Task も Dispatch もまだ無いので、Orca の escalation は来ない。呼んだエージェントがその場で片付ける（Orca も確認の画面の端末には Task を送らない。送ると指示の文字が「No, exit」を選び、worker が閉じることがある）
- よく出るのは、そのリポジトリで初めて claude を起こすときの信頼の確認（信頼はリポジトリの本体のパスに付くので、同じリポジトリの別の worktree では出ない）。`orca terminal read --terminal <handle> --screen` で並びを読み、深田に答えてもらうか、窓口が「Yes, I trust this folder」を選んでから、出てきたコマンドで渡す。並びは「No, exit」が上のことがあるので、番号で選ばない。信頼を `.claude.json` に先に書くことはしない（動いている claude も書き換え、排他できないので、ほかの項目の更新を消す）
- 入力待ちにならずに時間切れになったときも同じ。渡さないなら `orca terminal close --terminal <handle>` で閉じ、worktree を片付ける
- `worker-start --agent` で立てた担当が信頼の確認で止まったときは、Task を送らずに coordinator へ escalation（never started など）が来る。`orca-launch` で立てる worker は、確認の画面では Task を渡す前に止まるので来ない

## 担当を立てる（窓口）
- brief をファイルに書く。深田の言葉は要約し直さず、決めた経緯とあわせて原文を引用して入れる（間に担当を挟むと文脈が落ちるので、ここで落とさない）。先頭に「`~/.config/nix-darwin/claude/roles/lead.md` を読み、その役割に従う」と書く
- 先に操縦席の仕事（`streams[]`）と形（`form` の `delegate` か `cowork`）を書いておく。担当は仕事を受け持つ（タスクではない）
- 立てる（窓口のワークスペースの root から）:
  ```bash
  orca-launch --lead <仕事の id> --name <slug>-lead --spec-file <brief>
  # 一緒に作る仕事の担当は Gemini（agy）で立てる（R245）
  orca-launch --lead <仕事の id> --name <slug>-lead --spec-file <brief> --agent antigravity
  ```
  - 道具が、窓口の子の worktree（new-child）に担当を立て、表示名とチャットの題を「<形>｜<仕事の題>」にする（頭は仕事の形から。references/sidebar.md の仕事の行）。形を手で打たない。形の無い仕事・見張る仕事には立てない。担当の立て直し（`--replace`）と、形を変えながら立てる（`--form`）ときの書き方は cockpit skill の references/workers.md
  - `--agent` の既定は `claude`（Orca のチャット、モデル `claude-opus-5-5`）。`--agent antigravity` は `orca orchestration worker-start --agent antigravity --model gemini-4-neon-high` で立てる。担当は Orca のチャットか端末のタブに立ち（どちらかは Orca が決める）、深田はそこで話す。`--model` に Gemini 以外を渡すと断る（agy では Gemini のモデルだけを使う。R108）
  - 道具が出した担当の行（`owner`。チャットなら `session`、端末なら `terminal` と、受け取りの `worker` を持つ）を、立てた直後に 1 回の書き込みでそのまま操縦席の `owners[]` に書く。タスクの `worker` には書かない（書く欄は cockpit skill の references/workers.md）
  - チャットの題をあとで変えるときは `orca chat rename --session <id> --name "<題>"`。id は `orca worktree ps --json` の、そのチャットの `agents[].orcaSessionId`
- 担当は窓口の子の worktree（担当の居場所。commit はしない）に立つ。窓口と同じ worktree に立てると、操縦席を見つけた窓口用の hook（periodic-reminder・compaction-keep）が担当をメインと見なし、操縦席の更新を求め、圧縮のあとに担当の送信を止めてしまう。Orca の worker-start には環境変数を渡す手段が無いので、居場所で分ける（操縦席は git に入れないため、子の worktree には無い）
- Gemini の担当は、Orca が `agy --dangerously-skip-permissions` で起動する（確認の画面は出ない）。危険な操作は agy の hook（agent-harness の claude/hooks/agy-hook.py が Claude と同じ hook を呼ぶ）だけが止める。別系統の目として Claude に相談・レビューを頼むときは `claude-ro` を使う（下の「Gemini から Claude に相談する」）
- Claude の担当は窓口と同じ設定（sandboxなし）で動き、立てたときにOrcaで選ばれている席（Claudeのアカウント）を使う。席が切り替わると、account-failover が担当の裏で動く claude を止め、担当は次のメッセージで同じ会話・同じ Dispatch のまま現在の席で再起動する（references/notify.md の「利用枠の上限に当たったとき」）
- 続きの仕事を渡す: `orca orchestration send --to dispatch:<担当の今の Dispatch の id> --subject "<題>" --body-file <brief>`。担当が作業中なら今の応答の後に届き、終わっていれば続きの Task になる。操縦席の担当の行の `worker` は最初の Task のまま書き換えない（現在の Dispatch は操縦席の判定がたどる）

## Gemini から Claude に相談する
- Gemini の窓口・担当が、別系統の目として Claude（Opus）に相談・レビューを頼む道具。Claude の窓口・担当・worker は使わない（自分が Claude なので、相談は Codex か Neon に出す）
  ```bash
  /Users/fukadasho/.config/agent-harness/claude/bin/claude-ro <リポジトリの絶対パス> <prompt のファイル> <答えのファイル>
  ```
  - prompt と答えは `/tmp/claude-<uid>`（`/tmp/claude-501`）の中に置く。答えの本文は答えのファイル、エラーと失敗したときの出力は `<答えのファイル>.log` に出る
  - Claude はリポジトリを読むだけで、書く・コマンドを実行する・Web を見る・MCP を使うことはできない。調べものや書かせる作業は頼まない
  - サブスクリプションの `claude -p`（モデル `claude-opus-5-5`）で動き、API キーの環境変数は渡さない（従量課金にしない）。Orca で選ばれている Claude の席が claude.ai のログインでなければ、呼ばずに止まる
  - 渡すのはリポジトリ。ホームとその上は断る

## brief の書き方
- 会話で方針を固めたタスクは、出た文脈・決定事項を brief に圧縮して渡す。brief の質がそのまま引き継ぎの質になるので、目的・制約・決定済み事項・期待する出力をすべて書く。人間に直接引き継ぐ worker は、`--activate` と `terminal switch` でカードとターミナルを人間の画面に出して「続きはこの worker と」と伝える（その worker は見張らない）
- 所有の 1 文: Medurance が長く保守するリポジトリでは、brief に「あなたがこのコードの所有者で、長く保守する。重複や崩れた構造は直してよい。直したものは PR 本文に全部並べる」の 1 文を入れる。顧客が差分を小さく保ちたい案件（顧客がレビューする・顧客のリポジトリに出す・契約や運用で差分の大きさが縛られている）では入れない。迷ったら入れない
  - 元は Anthropic のガイド（Prompting Claude Fable 5.2 の「Say who owns the code」）。Fable 5.2 の測定で、重複の統合が 10% 未満から約 75% に上がり、出力のトークンが 70〜80% 増えた。Opus 5.5 での効果量は測っていない
  - 入れた worker の PR は、頼んだ変更と所有として直したものを分けて読む。直したものが PR 本文に並んでいなければ差し戻す
- Orca のプラグイン（`orca/plugins/<name>/` など）を触る worker の brief には、下の「Orca のプラグインを触る worker」の決まりを書く

## worker の設定
- worker は settings.worker.json（窓口だけで使う MCP を止め、Claude Code の sandbox を有効にした設定）で動く。sandbox で止まったときの決まりは orca-launch が brief に足す（references/worker-rules.md）
- DB（PostgreSQL）・dev サーバー・ブラウザ・録画で確かめる作業は、検証用の設定（`--agent claude --settings ~/.config/nix-darwin/claude/settings.worker.verify.json`。既定の設定に PostgreSQL の起動を足したもの）で立てる。設定は claude だけが読むので、任せる仕事のタスクでも `--agent claude` を付ける。Codex・顧客の SharePoint・Neon を worker に使わせるときの呼び方、Playwright と dev サーバーの決まりは references/worker-env.md にある

## Orca のプラグインを触る worker
- `orca plugin dev load` / `dev watch` で読み込むと、同じ名前の本物のプラグイン（操縦席なら `local.cockpit`）を置き換える。読み込み元の worktree を消すとプラグインの worker が止まり、元に戻った本物は承認待ちになる（操縦席の窓が Orca の前面に合わせて切り替わらなくなる）
- 確認は、まず `orca plugin test .`・`orca plugin check .`・窓なら別ポートで動かした常駐プロセスで済ませる。Orca に読み込まないと確かめられないときだけ dev load し、報告の前に `orca plugin dev unload <dir>` で外す。外したことを報告に書く

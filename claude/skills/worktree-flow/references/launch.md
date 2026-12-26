# worker を立てるときの細部

worktree-flow skill の SKILL.md から分けた細部。`orca-launch` が確認画面や時間切れで止まったとき、担当を立てるとき、brief を書くとき、Orca のプラグインを触る worker を立てるときに読む。

## orca-launch がすること
- `orca-launch`（`~/.config/agent-harness/bin/orca-launch`、`~/.local/bin` に symlink）は次の処理を 1 回で行う。最後に `runId`・`taskId`・`dispatchId`・`terminal`・`state`・`turnStart`（Orca が見たターンの始まり）・`turnStarted`（orca-launch が確かめた結果）を JSON で出力する
- どの agent でも worker の起動コマンドに `ORCA_WORKER=1` を付ける。破壊的な操作を止める hook が、これで worker を見分ける。担当（`--lead`）には付けない。Orca が端末の CLI を見分けられるように、先頭に `env` を置かず、環境変数の値だけを引用符で囲む
- Orca に登録した MCP のうち context7 と cua-driver を、`orca-launch` が Codex と Claude の worker に `orca mcp connect` で渡す（Orca が自動で渡すのは `orca agent launch` の端末だけで、`orca terminal create` の端末には渡らない）。agy は Orca が書いた `~/.gemini/config/mcp_config.json` を読む
- 端末を「作業｜<短い題>」の題で作り、claude の worker は `ORCA_WORKER=1 CLAUDE_CONFIG_DIR='<Orca で選んだ席の home>' ORCA_WORKER_SETTINGS='<設定の絶対パス>' claude $(python3 ~/.config/agent-harness/claude/bin/agent_models.py worker_claude) --settings '<設定の絶対パス>'` で起動する。`$ORCA_WORKER_SETTINGS` には home.nix が settings.worker.json を設定する。`--settings <ファイル>` を渡すとそれで起動する（下の「worker の設定」）。codex と agy の起動の形は下の「codex と agy の worker」を見る
- 表示名「作業｜<短い題>」が上限を超えたら、何も起こさずに exit 非 0 で断る。頭の語と上限は操縦席の names.ts の `WORKER_HEAD`・`NAME_MAX` から読む（値の記載先は references/sidebar.md）
- worktree の表示名を「作業｜<短い題>」、状態を in-progress にする（呼んだエージェントと同じ worktree に立てるときは変えない）。親は、`--cockpit-task` を指定したときは仕事の担当（いなければ窓口）、それ以外は作成時の記録とし、記録が無ければ立てる人の worktree（`$ORCA_WORKTREE_ID`）にする
- brief の先頭に references/worker-rules.md を足す（brief に既に入っていれば足さない。ファイルが読めなければ立てずに断る）
- 入力待ちになるまで待機し、`orca orchestration worker-start --spec-file <brief> --terminal <handle>` で brief を Task として渡す
- 渡したあと、worker のターン開始を確かめてから結果を出力する。worker-start の `ready` は送信を確かめていないことがある（出力の `turnStart` が `unsupported`。2026-12-06 に 2 本が brief を入力欄に入れたまま 2 時間止まった）。`worker-show` の `liveness` が `live` で `activity` が `working` か `waiting` になるまで 30 秒待ち、ならなければ Enter を 1 回だけ送り直してもう 30 秒待つ。それでもならなければ、出力に `turnStarted: false` を付けて exit 非 0 で止まる。`live` だけでは見ない（起動した claude は SessionStart で `done` を送り、Orca は 30 分間それを新しい状態と見て `live` にするため。2026-12-12 に 2 本が brief を入力欄に入れたまま `live`・`done` で止まり、`turnStarted: true` と出た）。止まったときは `orca terminal read --terminal <handle> --screen` で入力欄を確かめてから、送るか、`orca-launch --stop <Dispatch>` で片付ける。Orca が画面の確認を見て Enter を控えたときは worker-start が `outcome_unknown` で失敗するため、Enter は送らない。codex と agy の worker も同様に確かめる（どちらも Orca の hook が起動直後に `done`、ターン中に `working` を送ることを 2026-12-12 に端末で確かめた）
- 席を`orca account list --agent claude`で読むのは claude の worker だけとする（codex と agy は Orca のシステム既定のログインで動く）。システム既定のログインが選ばれていれば`CLAUDE_CONFIG_DIR`を付けず、Orcaから読めなければ呼んだエージェントの値を使う。入力待ちになった時点で席を読み直し、起動中に切り替わっていたら Task を渡さず端末を閉じて止まる（Orca の再起動対象に入らず古い席のまま残るため）。そのときは同じ`orca-launch`を打ち直す
- `--cockpit-task <タスクの id>` 指定時は、ワークスペースの cockpit.json から対象タスクを `tasks[]` に持つ依頼の完了条件（依頼の id・番号・本文）を brief の末尾に足す。brief に手で書いた完了条件と食い違ったら cockpit.json 側を正とする
- タスクか仕事の `sources` に Backlog・GitHub の課題 URL があれば、完了条件の後ろに「関係する課題」として課題キーと URL を足す。GitHub Issue は worker の worktree にも `orca reference add` で結ぶ。結べなくても起動は続け、出力の `referenceError` に理由を出す

## codex と agy の worker
- worker は仕事の形によらず役割表の `worker` で立てる（R294）。窓口の `--cockpit-task`、担当の `--title` と `--run`、操縦席の無い場所の `--title` で共通とする。`--agent`・`--model` を明示すればその指定を使う
- 出力の JSON の `agent` に立てた agent が出る。`--settings` は claude だけが読むので、codex と agy に渡すと何も起こさずに断る。以前の検証用の起動例が残っていたら `--agent` と `--settings` を両方外す
- codex は `ORCA_WORKER=1 codex $(python3 ~/.config/agent-harness/claude/bin/agent_models.py worker) --sandbox danger-full-access --ask-for-approval never` で起動する（R301）
  - sandbox は付けず、端末で承認を待たない。操作は Codex の hook だけが検査する（R288）。検査の対象と限界は [worker-sandbox.md](../../../../docs/worker-sandbox.md) にある
  - 本線（リポジトリのルートの worktree）には立てない。子の worktree を作って作業場所を分ける。書き込み先はその中に制限されない
  - リポジトリのルートへの信頼設定を、起動のたびに `-c projects={...}` で渡す。信頼の画面で答えると、Codex が `~/.codex/config.toml` に書き込み、nix の symlink を普通のファイルに置き換えてしまう
  - 考える量は役割表の既定を使う。権限・課金・データの移行・公開APIに関わる作業、横断の設計、原因の分からないバグ、同じ問題で2回失敗した場合に限り、`orca-launch` に `--effort high` を付けてよい。以前の `-- -c model_reasoning_effort=…` も通る
  - モデルは `--model` で替えられる（従来の `-- -m <モデル>` も通る）。`--` のあとは codex の引数に足す
- agy は `ORCA_WORKER=1 agy $(python3 ~/.config/agent-harness/claude/bin/agent_models.py worker_antigravity) --dangerously-skip-permissions --settings '{"trustedWorkspaces": ["<worktree>"]}'` で起動する
  - `--agent antigravity` を指定した worker には `worker_antigravity` を使う。許可の扱いは Orca が担当を起こすときと同じ（確認を出さず、危険な操作は agy の hook が止める）。sandbox は付かない
  - agy は worktree ごとに信頼を聞き、答えを `~/.gemini/antigravity-cli/settings.json` に貯める。`--settings` はその起動だけに適用され保存されないため、worktree を消しても記録が残らない
  - `--model`・`-model`（`--` のあとも含む）に Gemini 以外を渡すと、何も起こさずに断る（R108）
  - `agy_launch.py` の `neon_home` は通さない。通すと `~/.gemini/config/hooks.json` が隠れ、Orca に状態を送る hook と安全の hook が動かない
- worker_done の受信と `orca-launch --stop` は claude と同じ（端末は orca-launch が作るので、Orca は外の端末と見る）。2026-12-12 に窓口から codex と agy を 1 本ずつ立て、どちらも `turnStarted: true` になり、worker_done が届き、`--stop` で端末が閉じたことを確かめた

## 確認の画面で止まったとき
- 確認の画面で止まったら、Task を渡さずに exit 非 0 で終了し、端末の handle・理由・渡すためのコマンド（呼んだときの `--run` などを含む）を出す。Task も Dispatch もまだ無いので、Orca の escalation は来ない。呼んだエージェントがその場で片付ける（Orca も確認の画面の端末には Task を送らない。送ると指示の文字で「No, exit」が選ばれ、worker が閉じることがある）
- よく出るのは、そのリポジトリで初めて claude を起こすときの信頼の確認（信頼はリポジトリ本体のパスに付くため、同じリポジトリの別 worktree では出ない）。`orca terminal read --terminal <handle> --screen` で並びを読み、深田に答えてもらうか、窓口が「Yes, I trust this folder」を選んでから、先に出たコマンドで渡す。「No, exit」が上のことがあるため番号では選ばない。信頼設定を `.claude.json` に先に書かない（動いている claude も書き換え、排他できないため、ほかの項目の更新が消える）
- 入力待ちにならずに時間切れになったときも同じ扱いになる。渡さないなら `orca terminal close --terminal <handle>` で閉じ、worktree を片付ける
- `worker-start --agent` で立てた担当が信頼の確認で止まったときは、Task を送らずに coordinator へ escalation（never started など）が来る。`orca-launch` で立てる worker は、確認の画面では Task を渡す前に止まるので来ない

## 担当を立てる（窓口）
- brief をファイルに書く。深田の言葉は要約し直さず、決めた経緯とあわせて原文を引用して入れる（間に担当を挟むと文脈が落ちるので、ここで落とさない）。先頭に「`~/.config/nix-darwin/claude/roles/lead.md` を読み、その役割に従う」と書く
- 先に操縦席の仕事（`streams[]`）と形（`form` の `delegate` か `cowork`）を書いておく。担当は仕事を受け持つ（タスクではない）
- 立てる（窓口のワークスペースの root から）:
  ```bash
  orca-launch --lead <仕事の id> --name <slug>-lead --spec-file <brief>
  ```
  - 道具が、窓口の子の worktree（new-child）に担当を立て、表示名とチャットの題を「<形>｜<仕事の題>」にする（先頭の語は仕事の形から決まる。references/sidebar.md の仕事の行）。形を手で打たない。形の無い仕事・見張る仕事には立てない。担当の立て直し（`--replace`）と、形を変えながら立てる（`--form`）ときの書き方は cockpit skill の references/workers.md を見る
  - 一緒に作る仕事の担当は `consult`、任せる仕事の担当は `delegate` で立てる。`--form` を付けたときは変更後の形で選ぶ。`--agent`・`--model` の指定が優先される。任せる仕事で `--agent antigravity` だけを指定すると `delegate_antigravity` を使う。agy では Gemini 以外を断る（R108）。担当は Orca が選んだチャットか端末のタブで深田と話す
  - 道具が出した担当の行（`owner`。チャットなら `session`、端末なら `terminal` と、起動結果の `worker` を持つ）を、立てた直後に 1 回の書き込みでそのまま操縦席の `owners[]` に書く。タスクの `worker` には書かない（書く欄は cockpit skill の references/workers.md）
  - チャットの題をあとで変えるときは `orca chat rename --session <id> --name "<題>"` を使う。id には `orca worktree ps --json` の対象チャットの `agents[].orcaSessionId` を渡す
- 担当は窓口の子の worktree（担当の居場所。commit はしない）に立つ。`orca-launch --lead` は作成後にその場所を Git でロックする。会話を閉じても印を残し、片付けるときに references/cleanup.md の順で外す。窓口と同じ worktree に立てると、操縦席を見つけた窓口用の hook（periodic-reminder・compaction-keep）が担当をメインと見なし、操縦席の更新を求め、圧縮のあとに担当の送信を止めてしまう。Orca の worker-start には環境変数を渡す手段が無いので、居場所で分ける（操縦席は git に入れないため、子の worktree には無い）
- Gemini の担当は、Orca が `agy --dangerously-skip-permissions` で起動する（確認の画面は出ない）。危険な操作は agy の hook（agent-harness の claude/hooks/agy-hook.py が Claude と同じ hook を呼ぶ）だけが止める。別系統の目として Claude に相談・レビューを頼むときは `claude-ro` を使う（下の「Gemini から Claude に相談する」）
- Claude の担当は窓口と同じ設定（sandboxなし）で動き、立てたときにOrcaで選ばれている席（Claudeのアカウント）を使う。席が切り替わると、account-failover が担当の裏で動く claude を止め、担当は次のメッセージで同じ会話・同じ Dispatch のまま現在の席で再起動する（references/notify.md の「利用枠の上限に当たったとき」）
- 続きの仕事を渡す: `orca orchestration send --to dispatch:<担当の今の Dispatch の id> --subject "<題>" --body-file <brief>`。担当が作業中なら今の応答の後に届き、終わっていれば続きの Task になる。操縦席の担当の行の `worker` は最初の Task のまま書き換えない（現在の Dispatch は操縦席の判定がたどる）

## Gemini から Claude に相談する
- Gemini の窓口・担当が、別系統の目として Claude に相談・レビューを頼むときに使う。Claude の窓口・担当・worker は使わない（自分が Claude なので、相談は Codex か Neon に出す）
  ```bash
  /Users/fukadasho/.config/agent-harness/claude/bin/claude-ro <リポジトリの絶対パス> <prompt のファイル> <答えのファイル>
  ```
  - prompt と答えは `/tmp/claude-<uid>`（`/tmp/claude-501`）の中に置く。答えの本文は答えのファイル、エラーと失敗したときの出力は `<答えのファイル>.log` に出る
  - Claude はリポジトリを読むだけで、書く・コマンドを実行する・Web を見る・MCP を使うことはできない。調べものや書かせる作業は頼まない
  - サブスクリプションの `claude -p`（役割は `code_review`）で動き、API キーの環境変数は渡さない（従量課金にしない）。Orca で選ばれている Claude の席が claude.ai のログインでなければ、呼ばずに止まる
  - 渡すのはリポジトリ。ホームとその上は断る

## brief の書き方
- 会話で方針を固めたタスクは、出た文脈・決定事項を brief に圧縮して渡す。brief の質がそのまま引き継ぎの質になるので、目的・制約・決定済み事項・期待する出力をすべて書く。人間に直接引き継ぐ worker は、`--activate` と `terminal switch` でカードとターミナルを人間の画面に出して「続きはこの worker と」と伝える（その worker は見張らない）
- 所有の 1 文: Medurance が長く保守するリポジトリでは、brief に「あなたがこのコードの所有者で、長く保守する。重複や崩れた構造は直してよい。直したものは PR 本文に全部並べる」の 1 文を入れる。顧客が差分を小さく保ちたい案件（顧客がレビューする・顧客のリポジトリに出す・契約や運用で差分の大きさが縛られている）では入れない。迷ったら入れない
  - Anthropic のガイドの「Say who owns the code」では、測定対象の Fable で重複の統合が 10% 未満から約 75% に上がり、出力のトークンが 70〜80% 増えた。Opus での効果量は測っていない
  - 入れた worker の PR は、頼んだ変更と所有者として直した箇所を分けて読む。直した箇所が PR 本文に並んでいなければ差し戻す
- Orca のプラグイン（`orca/plugins/<name>/` など）を触る worker の brief には、下の「Orca のプラグインを触る worker」の決まりを書く

## worker の設定
- PostgreSQL・dev サーバー・Playwright の E2E・画面操作・録画も既定の codex で立てる。`orca-launch` がその worker だけに `-c` で chrome-devtools MCP の起動引数と使える道具を渡す。使う道具の手順を [worker-env.md](worker-env.md) から brief に写す
- `--agent claude` を明示した場合だけ、Claude Code の設定（既定は `$ORCA_WORKER_SETTINGS`）を `--settings` で替えられる。Codex・顧客の SharePoint・Neon を使わせるときの呼び方も [worker-env.md](worker-env.md) にある
- sandbox で止まったときの決まりは orca-launch が brief に足す（references/worker-rules.md）

## Orca のプラグインを触る worker
- `orca plugin dev load` / `dev watch` で読み込むと、同名の通常プラグイン（操縦席なら `local.cockpit`）が置き換わる。`dev unload` や読み込み元の worktree の削除で外すと、通常プラグインの承認も外れて承認待ちになり、右のパネルが止まり、操縦席の窓も Orca の前面に合わせて切り替わらなくなる。元に戻すには深田の承認が 1 回要る
- 確認は、まず `orca plugin test .`・`orca plugin check .`・窓なら別ポートで動かした常駐プロセスで済ませる。Orca に読み込まないと確かめられないときだけ、外したあとの承認まで含めて許可を取ってから dev load し、報告の前に `orca plugin dev unload <dir>` で外す。外したことを報告に書く

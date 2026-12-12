# worker の sandbox の仕組み

起動と brief に書くコマンドは worktree-flow の [worker-env.md](../claude/skills/worktree-flow/references/worker-env.md) にある。

## Codex（既定）
`orca-launch` は Codex の worker を `--sandbox danger-full-access --ask-for-approval never` で起動する（R301）。以前の sandbox では Chromium の Mach サービスの登録が `Permission denied (1100)` で止まり、PostgreSQL の `initdb` も共有メモリの確保（`shmget`）で止まったため。

**Codex の worker とそこから起動するテストやアプリは、利用者の権限で worktree の外にも書き込める。** ホームや共有の `.git/config`・`.git/hooks` も対象になる。ファイルの読み取りや通信先にも Codex の sandbox による制限はない。子の worktree に立てる決まりは作業場所を分けるために残す。

操作を検査するのは Codex の hook だけ（R288）。nix-darwin の `codex/config.toml` で、破壊的な操作、パッケージ管理（pip・brew）、worker_done での先送り、従量課金の LLM API、操縦席の帳簿の直書きなどを検査する。hook が見るのは対象の道具に渡した入力で、子プロセスの操作までは検査しない。

`deny-destructive-ops.sh` は、環境変数が `ORCA_WORKER=1` の worker と、hook の入力に `agent_id` があるサブエージェントの破壊的なコマンドを止める。Codex と agy の入力には `agent_id` がないので、`orca-launch` が全 agent の worker に `ORCA_WORKER=1` を渡す。担当（`--lead`）には付けない。Claude の席を切り替える `account-failover` も、元の worker の印を引き継ぐ。

- **PostgreSQL** は一時フォルダで `initdb` と `pg_ctl` を直接使う。DB と dev サーバーは `127.0.0.1` の空きポートで待ち受ける
- **Playwright の E2E** は案件のコマンドをそのまま実行する。Chromium に `--single-process` は不要
- **画面操作と録画** には `chrome-devtools` MCP を使う。MCP の承認はシェルの設定とは別で、`--ask-for-approval never` では事前に許可していない `new_page` が承認待ちで失敗する
  - `orca-launch` は Codex worker の起動時だけ `-c` で MCP の設定を渡す。Chrome は headless でプロファイルを使い捨てにする。起動場所を固定し、案件の node_modules を使わない。ファイル URL への移動と任意の JavaScript の評価を切り、通信の秘密を含むヘッダーを伏せる
  - `enabled_tools` で画面の観察・操作・撮影に使う道具に絞り、このサーバーのその道具だけを事前に許可する。アップロードや通信本文の取得は含めない。道具を増やすときは、この事前許可も広がることに注意する。シェルの sandbox と MCP の承認は別に確認する
- **設定を替えた後の確認** は新しい worker で行う。Playwright のテストで localhost のページを開いてボタンを押し、結果を検証して画像と動画を確認する。MCP でも画面操作と録画を確かめる。DB は一時クラスタで init・start・status・SQL・stop を通す。失敗したコマンドとエラーは報告に残す

## Claude Code を明示した場合
以下は `settings.worker.json` と `settings.worker.verify.json` で動く Claude Code の設定と記録を扱う。

### 目的
- workerが読んだ文に仕込まれた指示に従っても、鍵を外部の宛先に送れないようにする（2026-11から試行中）
- 止まる操作が多くて作業にならなければ、settings.worker.json の `sandbox` と、PostToolUse・PostToolUseFailureのhookを外して元に戻す

### 囲う範囲
- 囲われるのはBashのコマンドだけ。hook・MCP・WebFetch・ファイルを読み書きする道具は外で動く
- 通信できるのはGitHub・npm・PyPI・Playwrightのブラウザ配布先だけ（`strictAllowlist` なのでbypassPermissionsでも止まる）。止められたコマンドをsandboxの外でやり直すこと（`dangerouslyDisableSandbox`）もできない。orca CLIはOrcaのsocketフォルダを許可しているので使える。`orca terminal` でsandboxの外にコマンドを出せるので、ここは抜け道として残っている
- 書けるのはworktree・`$TMPDIR`・そのworktreeの元のリポジトリの `.git`（Claude Codeが自動で許可する。別のリポジトリの `.git` は書けない）・npm / uv / pnpmのキャッシュ。Claudeの設定フォルダは書けないので、workerからは別のリポジトリを信頼済みにできない（workerはworkerを立てない）。`.git/config` と `.git/hooks` はClaude Codeが守る場所で、許可を足しても書けない。`git push -u` はupstreamの設定で失敗するので、workerには `git push origin HEAD` でpushさせる
- AWS・1Password・gcloud・Dockerの資格情報、GitHub以外のssh鍵（`*.pem`・bastionの鍵）、guestctl（旧名spo）のブラウザプロフィール（`~/.local/share/spo-cli`。顧客テナントのCookieが入っている）は読めない。GitHubへのpushに使う `~/.ssh/id_rsa` とghの認証情報は読めるので、GitHubのAPIを宛先にした持ち出し（攻撃者のリポジトリへのコメントなど）は止まらない。これを止めるには、鍵を付けるプロキシかGitHub操作の制限が要る
- pnpm（v11以降）は `$TMPDIR` を参照せず `/tmp/pnpm-*-<uid>` にロックを置くので、その4つをallowWriteに入れている
- dockerは既定・検証用のどちらでも使えない。ソケットを許可すると、コンテナが /Users をbind mountして外部へ送れるようになり、sandboxを丸ごと抜けられるため、許可しないと決めた。docker composeが要る検証は窓口か担当がsandboxの外で実行する

### sandboxの外で動かす入口（`excludedCommands`）
どれも、他のコマンドとつないだり引数に `$(...)` を埋め込んだりした呼び出しは、PreToolUseの sandbox-exclude-guard.py が止める。コマンド名を含むだけの読み取りコマンド（`grep ... claude/bin/pg-sandboxed` など）も止まる。ただし名前の直後に `/` が続くもの（`neon-polish` という名前のworktreeの下のパスなど）は、入口として実行できないので止めない。

- `claude/bin/pg-sandboxed`（検証用だけ）: Claude CodeのsandboxはSysVの共有メモリ（`shmget`）を許す設定を持たず、PostgreSQLは起動時にそれを必ず使うので、sandboxの中では起動できない。pg-sandboxed は nix-darwin のinitdb・pg_ctl を、自前のSeatbelt（denyReadの秘密は読めない・書けるのはデータのフォルダだけ・通信はlocalhostの指定のポートでの待ち受けとフォルダの中のsocketだけで、TCPの発信はできない）で囲って起こす。`COPY ... PROGRAM` や `archive_command` もこの中で動く。検証用は既定に pg-sandboxed を足しただけで、`claude/bin/pg-sandboxed_test.py` が差分をこれだけに保つ
- `claude/bin/codex-ro`: codexは ~/.codex に書き自分でもSeatbeltを張るので、中では起動できない。codex-ro が、config.toml・app・plugin・web検索を切り、コマンドを「読むだけ・通信なし・denyReadを読めない」で走らせ、promptと回答を `/tmp/claude-<uid>` の中に限る
- `claude/bin/guestctl-ro`（旧名の `claude/bin/spo-ro` も残してあり、guestctl-ro に渡す）: guestctlは顧客のテナントやワークスペースにログインしたChromeのプロフィールをまるごと使い、Chromeは環境変数のプロキシを見ないので、中では動かない。プロフィールとMicrosoft・Slackの宛先をsandboxに許すと、どのコマンドでもCookieを読んで送れるので、許さない。guestctl-ro は読む操作（sharepointのwhoami・ls・stat・cat・lists・search・items・`get -o <一時領域>`・`api GET`、teamsのchats・channels・messages、`slack file -o <一時領域>`）だけを通し、アップロード・作成・移動・削除・リストの更新・loginは断る。`get` と `slack file` の保存先は `/tmp/claude-<uid>` の中に限る
  - 外で動くguestctlとそのPythonをworkerに書き換えさせないため、`~/.local/share/uv/tools` と `~/.local/share/uv/python` は `denyWrite` にしてある（workerでは `uv tool install` と `uv python install` ができない）。`/usr/bin/python3`（XcodeのPython）はバイトコードを `~/Library/Caches/com.apple.python` から読むので、ここも `denyWrite` にしてある。書けると、外で動く codex-ro・guestctl-ro・hookのimportに任意のコードを差し込める
- `claude/bin/neon-design-review`: agyは ~/.gemini に書きGoogleに通信するので、中では起動できない。入口は、画像と product.md を `/tmp/claude-<uid>` の中に限ってリンクをたどらずにコピーし、dev-standards プラグインの `scripts/design-review-neon.py` を走らせ、コマンド・書き込み・URL・MCPを拒否するsettingsと `--sandbox` でagyを呼ばせる
- `claude/bin/neon-polish`: 日本語の仕上げ（ja-writing skillの polish.py）もagyを使うので、中では動かない。入口は、文章を `/tmp/claude-<uid>` の中に限ってリンクをたどらずに1回だけ読み込み、読んだ本文を隣の `../skills/ja-writing/polish.py` に渡す（走らせるスクリプトは引数で受けず、通す引数は `--diff`・`--audience`・`--doc-type` だけ）。仕上げの後に yomiyasu_diff へ渡す一時ファイルは、workerが書けない利用者の一時フォルダ（/var/folders/…/T）に作る。workerの `$TMPDIR` に作ると、書く前にlinkへ差し替えられ、外の権限で任意のファイルを上書きさせられるため。agyには `--sandbox` と、コマンド・書き込み・ファイルとURLの読み取り・MCPを拒否するsettingsを渡す。`read_file(*)` が全部のファイルを断るので、workerのdenyReadは名指ししない（名指しすると `~/.claude.json` などClaudeを指すパスをagyに渡すことになる）。窓口や担当が polish.py を直に呼ぶときも、ja-review hookの書き直しも、同じく道具を拒否する（`agy_launch.text_only_args`）

### sandboxの中で起きること
- 1回のBashでバックグラウンドで起動したプロセスは、次のBashからはkillできない。sandboxのsignalは同じsandboxの中にしか届かず、Bashの呼び出しごとにsandboxが別になる。`pkill`・`pgrep` もsandboxの中では動かない
- PlaywrightのChromiumは `--single-process` を付けないと、自身のmachサービスを登録できずに落ちる（`bootstrap_check_in ... MachPortRendezvousServer: Permission denied`）。Claude Codeのsandboxにはこれを許可する設定がない
- sandboxからは `/tmp` の直下に書き込めない。allowWriteに `/private/tmp/pr-assets-*` を足しても、フォルダは作れるが中には書き込めなかった（2026-11-21）

### settings.worker.json のMCPと道具
- tldv・backlog・chrome-devtools など窓口でしか使わないMCPを止め、セッションごとに増えるプロセスを減らす。workerでそれらが要る作業は窓口か担当が受け持つ
- SlackのMCPはworkerでも使え、briefに書かれたスレッドをworkerが自分で読み返せる。送信・予約・下書き・canvasとリストの作成と更新・リアクション・チャンネル作成・ファイルアップロードの道具は `permissions.deny` で止めてある（bypassPermissionsでも止まる）。SlackのMCPに道具が増えたら、読むだけのもの以外をこのdenyに足す。顧客のSlackのMCP（slack-<顧客>）は、その顧客のリポジトリとそのworktreeでだけ起動する（`claude/mcp.projects.json`）
- effortは settings.json のmodelSettingsで決まるため、設定しない
- workerの1回の呼び出しごとに含まれる道具の定義を減らすため、workerが使っていない道具とMCPを外してある（7日のログで呼んだ回数が0か、窓口と担当が受け持つもの）:
  - `deniedMcpServers` にxmcp・notion・beeper
  - `disableClaudeAiConnectors: true`（claude.ai のコネクタ（Gmail・Drive・Calendar・Docs・Figmaなど）を全部止める）
  - `enableArtifact: false`（artifactの公開は担当と窓口が受け持つ）
  - `permissions.deny` にAskUserQuestion（workerはcoordinatorに `orca orchestration ask` で聞く）・Workflow・ScheduleWakeup
  - 残したのはSlack（ローカルのslackのMCP）とClaude in Chrome。Notion・Gmailなどの内容が要る作業は、briefに貼って渡す
- 既定の設定を直したら、検証用の設定にも同じ修正を入れる

### 止まった操作の記録
止まった操作は `~/Library/Logs/claude-sandbox/worker.jsonl` に1行ずつ残る（PostToolUseのhookの sandbox-blocked-log.py）。通信の拒否は `kinds` が `network`、ファイルとsocketの拒否は `denied`（sandbox以外の理由のOperation not permittedも入るのでcommandを見て仕分ける）。数えるときは `jq -r '.lines[]' ~/Library/Logs/claude-sandbox/worker.jsonl | sort | uniq -c | sort -rn`

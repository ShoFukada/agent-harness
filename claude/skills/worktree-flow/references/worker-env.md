# worker の設定と sandbox

worktree-flow skill の SKILL.md から分けた細部。worker の作業が sandbox で止まったとき、worker に Codex・顧客の SharePoint・Neon を使わせる brief を書くとき、DB・dev サーバー・ブラウザ・録画で確かめる worker を立てるときに読む。sandbox が何をなぜ止めるかと、settings.worker.json を直すときの内容は agent-harness の docs/worker-sandbox.md にある。

## Codex で検証する（既定）
DB・dev サーバー・画面操作・録画も、通常の `orca-launch` に brief を渡す。`--agent` と `--settings` は省く。worker はこの文書を読まないので、次のうち使う手順と、対象の環境・URL・ポート・証跡の置き場所を brief に書く。並列なら worker ごとにポート・データのフォルダ・ファイル名を分ける。sandbox や MCP の承認で止まったら、コマンド・道具名とエラー原文を報告する（references/worker-rules.md）。

### PostgreSQL
nix-darwin の `pg-sandboxed.rules` が入った新しい Codex で使う。次はポート 54329 の例。`mktemp` の出力で下の `/tmp/claude-501/pg.XXXXXX` を置き換える。`/usr/bin/python3` で始まる 4 行は、規則が照合できるように、変数・連結・リダイレクトのない独立したコマンドとして 1 行ずつ呼ぶ。

```bash
mkdir -p -m 700 /tmp/claude-501
mktemp -d /tmp/claude-501/pg.XXXXXX
/usr/bin/python3 -I -B /Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed init /tmp/claude-501/pg.XXXXXX
/usr/bin/python3 -I -B /Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed start /tmp/claude-501/pg.XXXXXX 54329
/usr/bin/python3 -I -B /Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed status /tmp/claude-501/pg.XXXXXX
psql -X -h 127.0.0.1 -p 54329 -U postgres -c 'select 1'
```

アプリの接続先は `postgres://postgres@127.0.0.1:54329/postgres`。認証は trust なので手元のテストデータだけを入れる。確認後はアプリを止めてから次を実行し、停止を確認して自分のデータのフォルダを消す。docker のソケットは使わない。

```bash
/usr/bin/python3 -I -B /Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed stop /tmp/claude-501/pg.XXXXXX
```

### dev サーバー
- 案件の起動コマンドで `127.0.0.1` の空きポートに限定して待ち受ける。LLM を呼ぶアプリは stub（`LLM_BACKEND=stub`）か記録済みの応答にする
- 例として、公開してよいファイルだけを置いた `public` を `python3 -m http.server 52341 --bind 127.0.0.1 --directory public` で配る。Codex の端末セッション（`exec_command` の `tty=true`、短い `yield_time_ms`）に残し、別のコマンドで `curl -fsS http://127.0.0.1:52341/` を確かめる。終わったら元のセッションに Ctrl-C を送り、終了を確かめる

### ブラウザと録画
1. 画面の検証には Codex の `chrome-devtools` MCP を指定する。Claude のプラグインの `.mcp.json` は読まない。普段のブラウザや `ui-login` の専用 Chrome とはセッションが別になる。ログインが必要で検証用 Chrome に入れないときは、秘密を入力したり Cookie を移したりせずに報告する
2. `new_page(url=対象の URL)` を呼び、返った `pageId` を使う。`resize_page` で利用者の画面サイズに合わせ、`take_snapshot` の uid を使って `click` や `fill` で操作する。画面が変わったら snapshot を取り直す
3. 引数なしの `mktemp -d` で証跡用のフォルダを作る（`$TMPDIR` の下）。chrome-devtools MCP が書けるのは `$TMPDIR` の下だけで、`/tmp/claude-501` や worktree の中を指すと `is not within any of the configured workspace roots` で断る。録画は操作前に `screencast_start(pageId, filePath=絶対パスの.mp4)`、各手順の画像は `take_screenshot(pageId, filePath=絶対パスの.png)`。途中で失敗しても同じページで `screencast_stop(pageId)` を呼んでから `close_page` で閉じる。別タブは同じ録画に入らない
4. `ffprobe -v error -show_entries stream=codec_name,width,height:format=duration -of json <動画のパス>` で映像と長さを確かめ、証跡を指定先に移す。画面操作の QA と、Playwright の E2E を走らせる作業は区別する。後者が起動できなければ未実施と報告する

## Claude Code を明示したときの設定
以下は `--agent claude` の場合だけに適用する。`--settings` を省くと `$ORCA_WORKER_SETTINGS` を使う。PostgreSQL を許した設定も選べる。

| | 既定（settings.worker.json） | 検証用（settings.worker.verify.json） |
|---|---|---|
| 使う作業 | コードを書く・テストを実行する・調べる | DB・dev サーバー・ブラウザ・録画で確かめる作業（画面の確認・E2E・demo-record・DB を使うテスト） |
| PostgreSQL | 起動できない | `claude/bin/pg-sandboxed` で起動できる（下の「PostgreSQL（検証用だけ）」） |
| dev サーバー・Playwright・ffmpeg | 使える（下の Claude Code の手順を使う） | 同じ |
| docker | 使えない | 使えない（docker compose が要る検証は窓口か担当が sandbox の外で実行する） |
| 秘密の読み取り・外への通信・Slack の送信 | 閉じている | 既定と同じ |

- brief には、使う道具の決まり（下の各節）をそのまま写す。worker はこの文書を読まない
- worker では Notion・Gmail などの MCP と claude.ai のコネクタを止めてある（使えるのは Slack の読み取りと Claude in Chrome）。それらの中身が要る作業は、brief に本文を貼って渡す
- sandbox で止まったときの決まりは、orca-launch が references/worker-rules.md を brief の先頭に足して渡す（brief に手で書かない）。止まった操作の記録の読み方は、docs/worker-sandbox.md の「止まった操作の記録」にある

## Claude Code の brief に書く 1 行のコマンド
どれも他のコマンドとつながず 1 行で呼ぶ（つないだり引数に `$(...)` を埋めたりすると sandbox-exclude-guard.py が止める。名前を含むだけの読み取りコマンドも止まるので、中身は Read で読む）。

### PostgreSQL（検証用だけ）
- `mkdir /tmp/claude-501/<名前>`（フォルダは sandbox の中で先に作る。pg-sandboxed は作らない）
- `/Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed init /tmp/claude-501/<名前>`
- `/Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed start /tmp/claude-501/<名前> <ポート>`
- 接続は sandbox の中から `psql -h 127.0.0.1 -p <ポート> -U postgres`（`::1` も可。認証は trust）。アプリには `postgres://postgres@127.0.0.1:<ポート>/postgres` を渡す
- 状態は `/Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed status /tmp/claude-501/<名前>`
- 終わったら `/Users/fukadasho/.config/agent-harness/claude/bin/pg-sandboxed stop /tmp/claude-501/<名前>`（止まるまで最大 10 秒待つ）で止め、フォルダを消す
- docker compose の DB は使えない。案件の DB が docker compose 前提なら、PostgreSQL（この Mac の nix のものは 16） を pg-sandboxed で立てて接続先を差し替えるか、窓口に返す

### Codex
- 呼び方は codex-review skill

### 顧客の SharePoint・Teams・Slack
- worker は guestctl skill を読んでも素の `guestctl` を打つので、brief には「`/Users/fukadasho/.config/agent-harness/claude/bin/guestctl-ro <sharepoint|teams|slack> <サブコマンド> '<URL>'` を、他のコマンドとつながずに 1 行で呼ぶ」と書く。通すのは読み取り操作だけで、`get` と `slack file` の保存先は `/tmp/claude-<uid>` の中に限る。呼び方の細部は guestctl-ro の先頭の説明にある
- Slack Connect で外部の組織が上げたファイルは、まず Slack の MCP の `slack_read_file` にメッセージの File ID（`F...`）を渡して読む（外部のファイルは検索に出ないが、File ID なら読めることがある）。`file_not_found` が返ったときと、Slack の MCP が入っていないワークスペースのときだけ `guestctl-ro slack file` を使う

### Neon の画面の採点（dev-standards の design-review）
- brief には「撮った画像を `/tmp/claude-<uid>` の中のフォルダに置き、`/Users/fukadasho/.config/agent-harness/claude/bin/neon-design-review <フォルダ> --kind business|lp` を他のコマンドとつながずに 1 行で呼ぶ」と書く

### Neon の日本語の仕上げ（深田が頼んだときだけ）
- 通常の作業では通さない。深田が Neon での仕上げを明示的に頼んだときだけ、worker の sandbox 内からは文章を `/tmp/claude-<uid>` にコピーし、`/Users/fukadasho/.config/agent-harness/claude/bin/neon-polish <file> --diff` を他のコマンドとつながずに 1 行で呼ぶ（引数は `--diff`・`--audience client|internal`・`--doc-type <種類>` だけ）

## Claude Code の dev サーバー（両設定共通）
- 127.0.0.1 と ::1 での listen と、そこへの curl・ブラウザの接続は通る（`allowLocalBinding`）
- 1 回の Bash でバックグラウンド起動したプロセスは、次の Bash からは kill できない。dev サーバーは Bash の `run_in_background` で起動するか、起動・確認・停止を 1 つの Bash の中で済ませる。`pkill`・`pgrep` は sandbox の中では動かない

## Claude Code のブラウザと録画（両設定共通）
- Playwright の Chromium は、起動引数に `--single-process` を付ける（`chromium.launch({ args: ['--single-process'] })`、`@playwright/test` なら `use: { launchOptions: { args: ['--single-process'] } }`）。付けないと落ちる。案件の playwright.config に足すときは、sandbox の中で動くときだけ付ける（環境変数で切り替える）
- スクリーンショット・`recordVideo` の録画・ffmpeg での mp4 と GIF への書き出しは通る
- demo-record は pr-assets の作業場を `/tmp/pr-assets-<番号>` に作るが、sandbox からは `/tmp` の直下に書けない。brief に「pr-assets の作業場は `/tmp/claude-501/pr-assets-<番号>` に作る」と書く

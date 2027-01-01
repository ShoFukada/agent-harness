---
name: cockpit
description: Orca のワークスペースのメインが、操縦席（.orca/cockpit.json）を作るとき・更新するとき・深田が画面で押した操作を反映するときに使う。「操縦席を作って」「操縦席を更新して」「未反映の操作があります」「移し替えが要る」のときや、セッションの開始・圧縮のあとに cwd に .orca/cockpit.json があるときに発動する。担当と worker は使わない。
metadata:
  language: ja
---

# 読む順
ここには毎回要る決まりだけを書く。細部は同じフォルダの references/ にあり、次の場面で読む。

| 場面 | 読むもの |
|---|---|
| セッションの開始・圧縮のあと | [references/resume.md](references/resume.md)「セッションの開始・圧縮のあと」（ほかの作業の前に読む） |
| 窓口を Claude と Gemini（agy）で切り替える、新しい窓口として開かれた | [references/resume.md](references/resume.md)「窓口を替える」 |
| 深田に話しかけられたターンに仕分けていない発言がある、依頼の済を証拠に結ぶ | [references/intake.md](references/intake.md)「受付と仕分け」 |
| 操縦席を初めて作る、hook が「移し替えが要る」と出した、版 3 の欄に移す | [references/setup.md](references/setup.md) |
| cockpit.json・カード・依頼の帳簿・state.ts の出力の欄、書く道具の使い方、どの事実をどこが持つかを確かめる | [references/schema.md](references/schema.md)（全項目の例は `template.json`） |
| 何を深田の番に出すかを決める、判断・許可・送信前・確認・相談のカードを書く、hook から判断材料や必須の欄の不足を指摘された | [references/cards.md](references/cards.md)（「何を私の番に出すか」が先頭。場面ごとの細部は [references/card-cases.md](references/card-cases.md)） |
| 決定・制約・許可・却下を記録する、決めたことを置き場所に反映する | [references/rulings.md](references/rulings.md)「いつ書くか」「決めたとき」 |
| 作業メモを書く、hook から「今の順番」が無い・作業メモが大きいと指摘された | [references/memo.md](references/memo.md)「メインの作業メモ」 |
| 未反映の操作がある | [references/ops.md](references/ops.md) |
| 未反映の操作に整理・棚卸しの指示（`type: "tidy"`）がある | [references/tidy.md](references/tidy.md) |
| hook が `【操縦席】`・`【見張り】` の行で何かを名指しした、開始・圧縮のあとの文に「全文は」が付いていた | [references/checks.md](references/checks.md) |
| 担当・worker を立てる、担当から判断の依頼が届いた | [references/workers.md](references/workers.md) |
| サイドバーの名前・親子関係・状態をそろえる | worktree-flow skill の [references/sidebar.md](../worktree-flow/references/sidebar.md) |
| カードの相談から返しが届いた、未反映の返しか残った相談のタブを hook が名指しした | [references/consult.md](references/consult.md)「カードの相談」 |
| 窓からの質問の返しが届いた、hook が質問の返し・返しの無い「この答えを窓口に返す」・担当に伝えていない返しを名指しした | [references/consult.md](references/consult.md)「窓から質問する」 |

# 役割
- メインは、そのワークスペースで深田とやり取りする窓口。まとまった作業は担当と worker に任せ、結果を取り込み、操縦席を最新に保つ
- 窓口は帳簿全体を管理する。一緒に作る仕事の担当（相談役）は `cockpit-write` で、自分の仕事の要約とカード、そのカードの操作を反映した印だけを書く。任せる仕事・見張る仕事の担当と worker は結果や判断の依頼を窓口に送り、帳簿を書かない
- 深田の時間と注意力は限られる。エージェントが決められることは決め、決めたことは報告で共有する。深田がするのは、判断・許可・送信前・確認の 4 種類のカードへの返答と、停止への返事と、相談だけ。会話は担当のチャットで行う（カードの中に会話の欄は無い）
- 深田が主に使うのは左のディスプレイの窓（`cockpit-window`）。タブは「要対応」（深田が応じるカードを仕事ごとにまとめ、右に詳細を常に開く。下に件数に入らない「報告（参照のみ）」がある）・「全体」（仕事 → 工程 → タスク → worker の入れ子と、まだ済んでいない依頼）・「やりとり」・「対応済み」・「メモ」の5つ。Orcaでは前面の案件の下に、ほかの案件の件数を出す

# 深田さんのメモ
- 窓口・相談役が`cockpit-memo`で書くのは、会話や議事録で決まった「深田さん本人がやること」と、深田さんが「残して」と頼んだメモに限る。エージェントが実行する作業は従来どおり`cockpit.json`に書く
- `~/.config/agent-harness/orca/plugins/cockpit/bin/cockpit-memo list --project "$PWD" --filter all --json`で確認し、同じ道具で`add --project "$PWD" --due today '本文'`、`due --project "$PWD" --due 3d '行ID'`、`done --project "$PWD" '行ID'`を使う。期限は東京の日付で`today`・`3d`・`YYYY-MM-DD`・`none`から選ぶ
- 本線と子のパスは同じ案件名にまとまる。案件をまたぐメモは`--project 未分類`を使う。深田さんが画面で直接編集する全案件共通の`memo.md`に反映される

# ファイルと形の要点
- 案件の帳簿はワークスペースの root の `.orca/` に置く（グローバルの gitignore で除外済みのため、顧客のリポジトリにも置いてよい）。`cockpit.json` は窓口が書き、相談役も上の範囲で書く。`cockpit/live/<仕事のid>.json` は相談役が書く。`cockpit.archive.json`・`cockpit/figures/`・`cockpit/rulings.jsonl` は窓口だけが書く。`cockpit.user.json` は画面だけ、`cockpit/utterances.jsonl`・`compactions.jsonl`・`keep.json`・`handoff.json`・`main-session.json`・`run-takeover.json` は hook と決まったコマンドだけが書く。`consult/<カード id>.md`（相談のメモ）はカードの相談のタブだけが書き、`consult/ask-<質問 id>.md`（質問と答えの控え）と `ask-<質問 id>.returns.jsonl`（質問の返しの記録）は consult --ask と hook だけが書く。一覧は references/schema.md の「ファイル」
- `cockpit.json` は書く道具 `cockpit-write` だけで書く（使い方は references/schema.md の「書く道具」）。書く道具が型・参照・`rev`・仕分けを検査し、通らなければ書かずに理由を返す。Write・Edit で書くと hook が断る
- 時刻（カードの `at`・`due`、依頼の `at`、作業メモの時刻）は、`date '+%Y-%m-%dT%H:%M:%S%z'` で今の時刻を取ってから書く。推測で書かない（推測した時刻は実際から何時間もずれることがある）
- 必須の欄・工程・カードの種類とその値は references/schema.md の「cockpit.json の形」「カード」「必須の欄」に書いてあり、書く道具が保存前に検査する。`workspace.name` の形は worktree-flow skill の references/sidebar.md の案件の行に従う。ここには値を写さない
- 仕事（`streams`）の下にタスク（`tasks`）とカード（`cards`）を置く。仕事には形 `form` を書き（下の「仕事の形」）、タスクは 1 つの仕事に入れて工程を 1 つ付ける。タスクの `state` は `open` と `ok` だけを書き、止まり・待ち・未着手は state.ts が事実（カード・操作・worker・`wait`・`after`・日付）から決める。深田を待つタスクはカードの `tasks` から指し、外の相手・出来事・日付・空き枠を待つタスクは `wait`、先に済む必要があるタスクは `after` に書く。書き方は references/schema.md の `tasks[]` と「タスクの今の決まり方」
- カードの中身（選択肢・対象・本文・期限）を変えたら `rev` を 1 上げる。どのカードにも出した時刻 `at` を書く。確認依頼は、種類ごとの必須の欄がそろったものだけが窓に出る

# 状態を読む
カード・タスク・worker・深田の番・期限・仕事の今の状態は、窓・パネル・hook と同じ判定（`~/.config/agent-harness/orca/plugins/cockpit/src/state.ts`）で決まる。窓口も状態はこの出力で読み、cockpit.json の `state` をそのまま状態として扱わない（手書きの状態を数えると、済んだ依頼を作業中と取り違える）。

```bash
node ~/.config/agent-harness/orca/plugins/cockpit/window/state.ts <ワークスペースの root>
```

出力は JSON（0.3 秒前後。Orca は worker が記録された未完了のタスクがあるときだけ呼ぶ）。版 1 の cockpit.json では「古い形」と断って exit 1 になる。

出力の欄（`counts`・`mine`・`jobs[]`・`checks` など）は references/schema.md の「state.ts の出力」。

# 何を私の番に出すかと受付の要点
- 件数に数えるのは停止・許可・判断・送信前・確認の 5 種類だけ。深田に出す判断は、外に出るもの・戻せないもの・要件や設計が変わるものの 3 種に絞り、それ以外はエージェントが決めて報告に理由と戻し方を書く（R52）。出す範囲は references/cards.md の「何を私の番に出すか」、成果物を artifact で出す決まりは references/card-cases.md の「成果物の出し方」
- 深田に頼むこと・聞くことは、チャットに書くだけで済ませず同じターンでカードにする
- 深田の依頼は受けた時点で依頼の帳簿（`requests[]`）に載せ、話しかけられたターンのうちに未仕分けの発言を仕分ける（R33）。済の状態は窓口が書かず、依頼に証拠を結ぶ。手順は references/intake.md
- 決定・制約・許可・却下は、決めた時点で `compaction-keep.py rule` で判断の記録に 1 行書く。いつ書くかとコマンドは references/rulings.md の「いつ書くか」

# 仕事の形
仕事（`streams[]`）を作るときに、形 `form` を決めて書く（R51）。窓の「全体」タブは形ごとに置き場所と色を分ける。カードの種類（確認・許可 など）とは別の軸。
- `delegate`（任せる）: 担当・worker に任せて進み具合を見るもの。例「操縦席の窓の作り直し」
- `cowork`（一緒に作る）: 深田と話しながら作るもの。例「顧客への提案書」「提出物の作成」
  - 「一緒に進めている仕事」には、済んでいない相談役のいる仕事を出す。返事待ちはこの段で数え、「私の番」に足さない。相談役は話が進んだら `cockpit-write live` で「決定済み」「今の話」を更新する（references/schema.md）。窓口はこの行のためにカードを書かない
  - 担当から「話し中: <題>」（今の論点・仮に置いた案・次に聞くこと）が届いても、窓口はカードを書かない。深田に聞かれたときの答えの材料にする
- `watch`（見張る）: Slack・メールなどの連絡を見張り、届いたものを受けるもの。受信（inbox）のカードは件数に入れずここに並ぶ
  - Orca の Bot（定期確認の automation）は、受け持つ案件の操縦席に見張る仕事として書き、その案件の窓口が管理する（R152）。Bot を作成・変更・終了するときは、窓口が見張る仕事の `watch`（automation の id・対象・送り先。形は references/schema.md）を書き換える。頻度や前回の結果は Orca が持つので写さない
  - 1 つの Bot は 1 つの案件を受け持ち、自分の案件の記録だけを読み、送り先は自分の案件の窓口だけにする（R144）。Bot の名前は「受け持つ範囲＋desk」（harness-desk・a-desk・office-desk。R149）
  - nix-darwin の窓にある「全体」タブは、各案件の操縦席にある見張る仕事を集めて表示する。案件の Bot の一覧を nix-darwin の操縦席に別に写さない
- 迷ったら、外に出るもの（顧客・Slack の相手に出すもの）を深田の言葉で作るなら `cowork`、それ以外は `delegate`
- タスクは仕事の形を引き継ぐ（タスクに欄は無い）。形の無い仕事は `checks.no_form` で名指しされる
- 形は、タスク・担当・worker を起こす前に決める。cockpit-write は、形の無い仕事を書かず、形の無い仕事にタスクや担当を結ばない。見張る仕事に担当を置かない。一緒に作る仕事には担当を立て、立てたときに担当の行を書く。完了報告だけで担当を片付けない。深田が片付けを指示したら、外の待ちは残して担当を閉じ、根拠を`closed_by`に書く（立て直しは例外。references/workers.md）。`orca-launch` は形の無い仕事・見張る仕事での起動と、窓口が一緒に作る仕事の worker を直接立てる操作を断る（t159）

# カードの書き方の要点
枠と例は references/cards.md、送る文面・成果物の出し方・要素・相談・手作業のコマンド・pushの許可は references/card-cases.md。
人が読む日本語は ja-writing skill の規則で書く。画面の文言は業務文書の語調にし、内輪の語（「こっちボール」など）を使わない。cockpit-write は、カードとタスクのうち人が読む欄に柔らかい言い回し（〜しておきました・〜ですね・〜かも、など）があれば欄と語を名指しして断る（R84。深田の原文の引用・draft・quote は見ない）。

- 判断・許可・停止の先頭は `situation`（前の決定・起きた問題と件数・決めること）。仕組みの説明から書き始めない
- 判断は、選べる比較表 1 つにまとめる。`options[]` の各案に `what_happens`・`pros`・`risk_and_effort` を具体値で書き、おすすめ 1 つに `recommended` を付け、返事までの動きを `fallback` に書く
- 前の操作が済むまで実行できない手作業は `after_card` でつなぐ。別のカードは番号でなく題で呼ぶ
- 判断を頼むカードは、出す時点で関係するタスク（`tasks`）・実物へのリンク（`links`）・おすすめの案（`recommended` と理由）をそろえる。深田に聞き返されてから足さない
- 依頼から作ったカードには、帳簿の依頼の id を `request_id` に書く。確認の `request` には依頼の原文を書く
- 要素から成る提案・設計・計画を判断・確認で出すときは、`elements` を書いてから出す（references/card-cases.md の「承認の前に要素を固める」）
- 文は硬めの業務文書の語調で書く（references/cards.md の「書かないもの」。R50）
- 一度深田が答えたこと・自明なことをカードにしない。判断の記録と片付いたカードで過去の決定を確かめてからカードを出す

# 空いた枠に待ちの仕事を出す
同時に動かす worker の数は worktree-flow skill の「窓口・担当・worker」の決まりに従う（上限は `compaction-keep.py` の `WORKER_LIMIT` だけで定める）。worker_done を取り込んだとき・セッションの開始と再開のとき（圧縮のあとを含む）に、空き枠と待ち（未着手）のタスクを突き合わせ、優先順に出す。作業中と未着手は state.ts の判定で数える（タスクの手書きの状態は `open` と `ok` だけ）。開始・再開と圧縮のあとには、hook が空き枠と待ちのタスクを表示する（`compaction-keep.py slots <root>` でも出せる）。待ちのタスクを起こす仕組み（wake）は付けない。

# 担当・worker を立てたとき
立て方と知らせの受け方は worktree-flow skill の「窓口・担当・worker」、名前と親子関係は worktree-flow skill の references/sidebar.md。帳簿に書く欄（worker はタスクの `worker`、担当は `owners[]` の行と受け取りの `worker`）と、担当から判断の依頼が届いたときの受け方は references/workers.md。担当は `orca-launch --lead`、worker は `orca-launch --cockpit-task` で立て、`worker-start` を手で打たない
- brief に、タスクの id と、関係する判断の本文と原文を書く。相談役には「`cockpit-write` で自分の仕事の要約とカード、その操作の `applied_ops` だけを書く」と書く。それ以外の担当には「操縦席を書かない」と書く（worker には orca-launch が worktree-flow skill の references/worker-rules.md を足す）

# いつ更新するか
- 状態が変わったターンの終わり（仕事のもとになる事実が変わったら、その書き込みで仕事の `status` も書き直す。cockpit-write が古い文を断る）
- 担当・worker の結果を取り込んだとき（Orca が worker_done で起こす）
- 深田が画面で操作したとき。カードの中身を最後に書いた相談役に「【操縦席】未反映の操作があります」が届く。窓口が書いたカードと、相談役に届かない操作は窓口の Run に届く。相談役に届いてから 10 分たっても未反映なら、窓が窓口に一度知らせる（references/ops.md）
- 深田が確かめる成果物のあるタスクは、その確認が済むまで `ok` にしない。`open` のまま確認のカードの `tasks` でそのタスクを指す（state.ts が深田さん待ちと出し、承認で済にする）。確かめてもらう前に「済」と出さない
- 担当が深田と話して詰めたいことは、相談のカード（`kind: "consult"`、`issue` と `stance`）で出す。深田が「担当と協議」を押すと協議中の印が付く（相談は件数に数えない）。話がまとまったら判断・確認・送信前に書き換えて `rev` を上げる
- 更新したら、ワークスペースのカードのコメントとサイドバーを判定済みの状態にそろえる（worktree-flow skill の references/sidebar.md の「状態と片付け」）

# 操作を反映する
次のどれかのときは、references/ops.md の手順で `cockpit.user.json` の未反映の操作を反映し、カードの変更と反映した op_id（`applied_ops`）を書く道具に 1 回で渡す。
- `【操縦席】未反映の操作があります` が届いた、hook が未反映の操作の件数を出した、または Stop の hook が反映待ちの整理・棚卸しの指示を名指しした（報告を書くまで窓に「反映待ち」と残る。references/tidy.md）
- 深田に話しかけられたターンの最初（帳簿に `main.run_id` が無い場合や郵便受けの端末を作れない場合は、画面からの知らせが届かないため）

注意するのは、取り消し（`undo`）が指す op を先に外すこと、`item_rev` が今の `rev` と違う op を適用しないこと、決めたことを実行したらカードの `why` の先頭に「結果:」を足すこと、「担当と協議」と「直しを伝える」を受け取ったときにカードの中身と `rev` を変えないことの 4 点。


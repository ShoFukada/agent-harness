# 担当・worker を立てたとき

cockpit skill の SKILL.md から分けた詳細。担当か worker を立てたときに帳簿へ書く欄（`worker`・`owners[]`）と、担当から判断の依頼が届いたときの受け方。

立て方と知らせの受け方は worktree-flow skill の「窓口・担当・worker」。メインは窓口で、担当と自分で立てた worker の coordinator になる。

- 立てる前に、仕事（`streams[]`）と形（`form`）を決めて帳簿に書く。形の無い仕事にはタスクも担当も結べず（cockpit-write が断る）、`orca-launch` も立てない（t159。形が決まらないまま立てると、窓・サイドバー・帳簿が別々の形を言う）
- worker は `orca-launch --cockpit-task <タスクの id> --spec-file <brief>` で立てる（道具は cockpit.json を書かない。名前と親子関係は worktree-flow skill の references/sidebar.md の「worker を立てるとき」）。worker の既定は仕事の形によらず codex の GPT-6.3 Astra（R294）。受け取りの `agent` に立てた agent が出る。窓口は一緒に作る仕事（`cowork`）の worker を立てない（道具が断る）。一緒に作る仕事の作業は担当に `send` で渡し、担当が自分の Run と自分の worktree から worker を立てる（道具はその仕事の開いた担当の worktree からの起動だけを通す）
- 担当は `orca-launch --lead <仕事の id> --name <slug>-lead --spec-file <brief>` で立てる。担当の既定は一緒に作る仕事なら agy の Gemini 4 Carbon、任せる仕事なら Claude。`--form` を付けたときは変更後の形で選ぶ。表示名とチャットの題の頭（「一緒に｜」「任せる｜」）は道具が仕事の形から付ける（手で打たない）。形の無い仕事・見張る仕事には立てない。開いた担当のいる仕事には、立て直すときだけ `--replace <今の担当の id>` で立て、道具が出す片付けの行（`replaced`）と新しい担当の行を同じ書き込みで書く。立て直しでは、道具が新しい担当のターンが始まったのを確かめてから、旧担当を `worker-release`（報告を済ませていなければ `worker-stop`。もう止まっていれば何もしない）し、旧担当の居場所の worktree を消す。結果は出力の `retired` に出る。道具が 1 で終えたときは、`replaced` があれば 2 行を書き、続きは止めた理由で分かれる
  - 居場所をロックできず `replaced` がなければ、新担当は既に立っている。重ねて立てず、旧担当は開いたままにする。新担当のパスと Task を確認して印を付け、起動を確認してから交代を完了する
  - `kept: lock_check_failed` はロックが別の理由か確認や解除に失敗した。強制削除せず、理由を確認して worktree-flow の references/cleanup.md に従う
  - 居場所にファイルが残った（`kept: files_left`。`left` に、追跡されていない・変更されたファイルと、作り直せない無視されたファイルが並ぶ）: 旧担当は片付いている。HANDOFF などの引き継ぎは中身を読み、要るものを新しい担当に渡すか `~/drafts` へ移してから、worktree-flow の references/cleanup.md の順で印を外して消す
  - 新しい担当が始まらなかった（`kept: new_lead_not_started`）: 旧担当と居場所は残してある。新しい担当の入力欄を確かめて動かし、動き出したら道具が示すコマンドで旧担当を片付ける。居場所は、道具が消すコマンドを示したときだけ、残ったファイルを確かめてから消す（窓口・本線・自分の worktree は消さない）。それまで窓には旧担当が残った担当として出る
  - 居場所を確かめられなかった（`kept: inspection_failed`）: 道具は消すコマンドを出さない。道具が出した git のエラーを直して確かめ直してから消す
  - 旧担当を止められなかった・Orca で引けなかった（`kept: not_stopped`・`dispatch_not_found`・`worktree_not_found`）: 道具の文のとおり手で片付ける。居場所が窓口・本線・自分の worktree だった（`kept: worktree_is_shared`）ときは消さない
- 仕事の形を変えながら担当を立てるときは `--form <delegate|cowork>` を付け、道具が出す仕事の行（`stream`。今の行の form だけを変えたもの）も担当の行と同じ書き込みで書く（先に形だけ変えると担当のいない一緒に作る仕事になり、先に担当を立てると古い形の頭が付く）
- 立てたときの受け取りは、worker ならそのタスクの `worker: { "run_id": "...", "task_id": "..." }` に、担当なら道具が出した担当の行（`owner`）をそのまま `owners[]` に、立てた直後の 1 回の書き込みで書く。担当の行は `{ "id": "o1", "title": "<仕事の名前>", "stream": "s1", "agent": "claude", "session": "<orcaSessionId>", "worker": { "run_id": "...", "task_id": "..." }, "state": "open" }`。担当の受け取りをタスクの `worker` に書かない（cockpit-write が断る。タスクの `worker` は worker だけのもので、担当を書くと窓が担当を「worker が止まった」と出し、整理が片付けうる）。あとから書き換えない。担当に `send` で続きを渡すと Orca は Task と Dispatch を新しく作るが、state.ts が最初の Task から続き（`follow_up_of`）をたどって今の Dispatch を引く。`dispatch_id` は書かない。表示名やコメントの文からは推測しない
- 担当が端末で動くなら `session` の代わりに `terminal` に `term_…` を書く。Gemini の担当はチャットか端末で動き（どちらかは Orca が決める）、道具が出す行も端末なら `"agent": "antigravity", "terminal": "term_…"`、チャットなら `session` になる。1つの仕事に開いた担当は1人まで
- 任せる仕事では、全タスクを済にするときに担当を片付ける。一緒に作る仕事では、全タスクを済にしても担当と居場所を残す。担当の完了報告、仕事の形の変更、一般の整理の指示は、深田がその担当の片付けを指示した根拠にならない
- 一緒に作る担当の片付けは、対象と深田の指示を照合してから行う。窓・パネルの「片付ける」はreferences/tidy.mdの手順。作業や深田の判断が残れば担当を残し、外の待ちだけならタスクを開いたまま窓口に引き継ぐ。待ちが解けて作業が再開したら担当を立てる
- 片付けには`orca orchestration worker-release --dispatch <担当の今のDispatch>`（worker_doneを返していなければ`worker-stop`）を使う。居場所はworktree-flowのreferences/cleanup.mdに沿って片付ける。担当を`state: "done"`にし、一緒に作る担当には`closed_by`（`u-…`・`op:…`・`R…`）も書く。立て直しで`--replace`の2行を一緒に書くときは不要
- worker の記録があるタスクの状態は、窓と hook が Orca の今の Dispatch の様子（`orca orchestration worker-show --dispatch <id>`）から出す: 進行中、worker_done を返したら取り込み待ち、人の確認待ち・起動できない・落ちた・端末が消えたなら停止の票、Dispatch が Orca に無ければ「Orca に見つからない」の停止。開いた深田さんのカード（確認・判断など）を結んだタスクは、worker の様子より深田さん待ちが勝つ（references/schema.md の「タスクの今の決まり方」）。worker の結果を取り込んだら `state` を `ok` にする（確認のカードを出すなら `open` のまま結び、承認で済になる）。済にする書き込みは、結んだ worker の Dispatch がまだ動いているとき、その仕事のタスクが全部済になるのに担当が開いたまま（done でも Dispatch が動いたまま）のときに cockpit-write が断り、片付けの手順を返す（R240。終わった worker の `worker` 欄は履歴として残したまま済にできる）。hook が、取り込み待ちが 10 分を超えたタスク・見つからないタスク・取り込まれたのに `open` のままのタスクと結んだカードが全部閉じたのに `open` のままのタスク（`checks.stale_tasks`）を発言のたびに名指しする
- agent-harness の担当・worker の結果を取り込んで、ハーネスの設計（役・知らせの経路・帳簿を書く道具と読む道具・状態の決め方・席の切り替え・見張り）が変わったら、同じ取り込みの中で見取り図（agent-harness の `docs/harness-map.html`）と詳しい図（`docs/harness-detail.html`。タスクの状態の決まり方・書く道具の規則は実物の順番を写しているので、state.ts と cockpit-write が変わったときも）を直して commit する。図と文が実物から離れると、深田さんが仕組みを確かめる元が無くなるため（R216）
- 担当が深田の判断を求めてきたら（`判断: <題>` の send）、まず references/cards.md の「何を私の番に出すか」の 3 種（外に出る・戻せない・要件や設計が変わる）に当てはまるかを確認する。当てはまらず、戻せる小さな判断（UI の余白など）は窓口が決めて担当に返し、理由と戻し方を報告に書く。当てはまるものだけ、判断か許可のカードにして出す。`owner` に担当の id、`stream`・`tasks` に担当の仕事を書く。深田が決めたら `orca orchestration send --to dispatch:<担当の今の Dispatch> --body ...` で答えを送る（`reply` は担当に届かない。今の Dispatch は state.ts の出力で引く）
- 担当が質問で止まって深田の答えが要るなら、停止のカード（`reason` に担当の問いの原文、`answerable: true`）にする
- 担当が、案が分かれる前に深田と話して詰めたいなら、相談のカード（`issue`・`stance`・`owner`）にする
- worker が終わって worktree を片付けたら、`worker` を消す
- 担当の受け取りを `owners[].worker` に分ける前の帳簿には、担当の受け取りがタスクの `worker` にある行が残る。窓は、Dispatch のチャットが同じ仕事の開いた担当のものなら、worker として判定せず「担当「<題>」が受け持つ」と出す。その仕事に触る次の書き込みで、受け取りを担当の行の `worker` に移し、タスクの `worker` を消す

## サイドバーをそろえる
窓のカードと Orca のサイドバーを同じ名前・同じ状態にそろえる手順（`jobs[]` から打つコマンド・状態の対応・カードのコメント）と、表示名・題・親子の形は、worktree-flow skill の references/sidebar.md の「階層と題」「状態と片付け」。取り込んだ仕事の worktree の消し方は worktree-flow skill の references/cleanup.md。

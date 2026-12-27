# 知らせの経路と受け方

worktree-flow skill の SKILL.md から分けた決まり。担当・worker・カードの相談・窓口へ知らせを送るとき、coordinator として知らせを受けたとき、読み逃した知らせを探すとき、利用枠の上限に当たったときに読む。

## 知らせの経路
エージェントの会話の中へ届ける知らせは `orca orchestration send` の 1 本にそろえる（R191。深田が選んだ）。経路の決まりはこの節だけにまとめ、ほかの文書はここを参照する。

| 宛先 | `--to` |
|---|---|
| 窓口 | `run:<窓口の Run>`（帳簿の `main.run_id`）。担当・カードの相談・窓・Bot も同じ |
| 担当・worker | `dispatch:<今の Dispatch>`。worker の `question` への答えだけは `reply --id` |
| カードの相談 | 立てたときの handle（チャットは `orca_session_id:<id>`、端末は `term_…`）。Run も Dispatch も持たないため |

- 画面は今の割り当てのまま: 窓口・担当・カードの相談・Bot はチャット、worker と窓からの質問は端末。受け方は画面によって違う（下の「知らせを受ける（coordinator）」）
- 送り主: エージェントは自分の会話から送る（端末は `--from "$ORCA_TERMINAL_HANDLE"`、チャットは `--from` なし。チャットは `--from orca_session_id:` で送り主を指定できない）。Orca の外のプロセス（操縦席の窓・見張り）は送り主の端末が無いと `no_active_sender_terminal` で断られるので、AI を動かさない郵便受けの端末（タブ名「操縦席｜郵便受け」）を `--from` に指定する。見張りが会話へ送るのは判断が要る件だけで、ほかは通知と窓の帯に出す
- `orca terminal send` で端末に直接打ち込むのは次の場合だけ。受け手が `check` を打てないため
  - 質問のタブ宛て（窓が送る 2 回目以降の質問と「返しを書いて」、窓口が送る反映の知らせ）。質問の相手は Read・Grep・Glob しか使えない
  - 顧客の相談スレッドの引き継ぎ（`consult --handoff <顧客> <テーマ>`）。Neon はコマンドを使えない
- 窓口から Bot へ送る経路は作らない（Bot は自分の automation でだけ起きる）

## 知らせを受ける（coordinator）
coordinator は知らせのたびに Orca に起こされる。チャットには 1 通ずつのメッセージ（`──── From: …` の見出しと本文）で届く。端末には「You have N orchestration messages. Run `orca orchestration check --terminal <自分の handle>`」の 1 文だけが差し込まれるので、そのコマンドを 1 回打って本文を読む（読んだ分は既読になる。受け手自身が読むのが本来の使い方）。それ以外では `check` を打たない。見張りのスクリプトで読んだり、`check` を繰り返したり、`terminal read` でポーリングしたりもしない（既読になると Orca が起こすきっかけが消え、スクリプトが読んだ分は会話に届かない）。読み逃した知らせは、既読にしない `inbox` で探す（下）。応答が無いだけでは止まったと決めない。

| 届くもの | 意味 | すること |
|---|---|---|
| `worker_done`（succeeded） | Task が終わった。本文に報告 | 差分と報告の根拠を確かめて取り込む。足りなければ同じ worker に `send` で続きを渡す |
| `worker_done`（failed） | worker が失敗を報告した | 原因を読み、直せるなら `send` で続きを送り、直せないなら上に返す。failed を完了扱いにしない |
| `question` | worker の `ask` | 依頼と決まりから答えられるなら `orca orchestration reply --id <message_id> --body "<答え>"`。深田の判断が要るなら操縦席に判断のカードを出し、決まってから答える |
| `escalation`（stopReason=finished） | worker_done なしでターンを終えた | 意図して待っている状態（担当が深田と話している・worker を待っている）なら何もしない（次からは書くまで知らせない）。止まっているなら `send` で続きを促す |
| `escalation`（stopReason=lost、exited、never started） | 端末が消えた・落ちた・起動できなかった（確認の画面で止まった担当もここに含まれる） | 原因を直してから、知らせに書かれた `worker-start --task <id> --retry-of <dispatch>` でやり直すか、上に返す |
| 許可の確認で止まった | worker が人の許可待ち | Orca の設定「Let coordinators approve worker permission prompts」がオンなら `orca orchestration approve` / `deny` で答える。オフなら深田に頼む |

- 状態を確かめるときは `orca orchestration worker-list`・`worker-show --dispatch <id>`・`task-list`。読み逃した知らせは `orca orchestration inbox --terminal run:<run_id> --limit 50`
- 担当・worker・窓口のどれが止まっても誰かが気づく形にしてある: worker が止まれば担当（または窓口）に escalation が来る。担当が止まれば窓口に escalation が来る。窓口自身が止まったことは、会話の外の見張り（agent-harness の bin/stallwatch、launchd で 5 分おき）が通知と操縦席の窓の帯で深田に知らせる

## 利用枠の上限に当たったとき
- Orca の使用量表示で予備の席を確認する。全席が上限なら新しい worker を立てず、復帰時刻を担当に伝える
- Orca が対象の会話を再開したか、元の端末と `orca orchestration worker-show --dispatch <id>` で確かめる。切り替え中に重ねて起動しない
- 席の切り替え前後で worker の印、設定や制限に差があれば記録する。差だけで再開を失敗扱いにしない（R321）
- 同じ Dispatch が生きていればそのまま続ける。監視が止まっていれば必要なものを張り直す。再開できなければ上の表に従って停止理由を扱う

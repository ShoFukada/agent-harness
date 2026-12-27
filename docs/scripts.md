# 常駐スクリプトの仕組み

launchd で動かす常駐のスクリプト（stallwatch・orca-watch）が、何をどの条件で行うかの詳しい説明。入れ方は README の「入れ方」、窓口と担当が守ることは worktree-flow skill の references/notify.md と references/cleanup.md にある。日付つきの記述は、その決まりを入れたときに確かめた事実の記録。

## stallwatch の知らせ

- `--job` は終了コードとログの最後の行を見る。実行に失敗したあとでも launchctl が終了コード 0 を返したことがあるので、ログにだけ残った失敗も拾う
- 知らせは通知と窓の上の帯に出すだけで、窓口の Run には送らない。worker の完了・停止で窓口を起こすのは Orca の worker_done と escalation で、見張りからも送ると同じ知らせが二重に届き、窓口の「対応不要」の返事は誰も読まなかった（2026-11-26〜27、郵便受けに未読 120 通。t178）
- 「worker が止まったあとメインが動いていない」は、帳簿の済んでいないタスクの worker で、窓口が立てたものに限る。タスクの worker は、Task の Dispatch の受け手（`orca orchestration dispatch-show --task` の `assignee_pane_key`）で Orca の行と結ぶ（親の worktree では結ばない。担当の worktree の下に立てた worker は窓口の孫になる）。担当（帳簿の `owners[].session`。一緒に作る仕事の返事待ち・自分の worker を待つ担当）と担当が立てた worker（Dispatch の `creator_orca_session_id` が担当）・質問とカードの相談のタブ・入れ替えて帳簿から外れたチャットは出さない。問い合わせが失敗した回は前の回の答えを使う
- 止まった時刻は、同じ worker の同じターン（最後の入力と発言）で最初に見た時刻を使う。Orca が stateStartedAt を付け直しても、出し直したり、消えて 10 分後に知らせ直したりしない
- メインの利用枠・ログイン切れは、Orca が outcome: failure を付けたときに、窓口の会話記録（hook が書く `.orca/cockpit/main-session.json` の `transcript_path`）の最後の応答が API のエラー（`isApiErrorMessage`）のときだけ読む。Orca の `lastAssistantMessage` は 200 字で切った要約で、報告の中の上限の引用を拾った（2026-11-28 13:44 の誤報）
- ログ（`~/Library/Logs/stallwatch.log`）には、出たもの・知らせたもの・消えたものだけを書く

## worktree の片付け

窓口・担当は取り込んだその場で worktree を片付ける。Orca の自動掃除は全案件で merged と bot-workspaces を使う（R322）。PR を使わず本線へ直接取り込むと通常は unchanged に分類され、自動掃除には残る。担当の居場所は `orca-launch --lead` が Git でロックする。

通常は `any-local-files` で無視されたファイルも保護する。Bot の規則では無視されたファイルと未 push の commit があっても削除され得る。残すものはロックする。片付けと解除の手順は worktree-flow の references/cleanup.md にある。

`orca workspace cleanup preview` で今の規則に当たるものを、`orca workspace cleanup report` で実行結果を確かめる。操縦席の帳簿や開発用プラグインの参照は自分で確かめ、残す worktree には理由を付けて Git でロックする。手動で消すときも先に解除する（worktree-flow の references/cleanup.md）。

## Orca本体が落ちたら起動し直す

2026-11-21・22の夜、macOSの自動アップデートの再起動がOrca本体を正常に終了させ、Chromeが終了を断って再起動が中止されたため、Orcaは朝まで止まっていた。Orcaのdaemonとclaudeは動き続けていたので、Orcaを起動し直せば作業は戻る。同じとき、launchdのユーザーの領域が on-demand-only になり、一定間隔のジョブ（stallwatch）は起こされなかった。そこで、すでに動いている常駐のプロセス（orca-watch）が1分おきに `orca status` の `runtime.reachable` を見る。

- 落ちたのに気づいたら、1回だけ起動し直してよい落ち方かを決める。Orcaが最後に動いていたのを見た時刻より後にキーボードかマウスが触られていれば（`ioreg` の `HIDIdleTime`）、人が自分で終了したと見なして起動し直さない。見張りが動き出してからOrcaを一度も見ていないときと、無操作の時間を読めないときも起動し直さない
- この見分け方は入力の有無しか見ないので、両方向に外れる。人がいる間にOrcaが落ちて、そのあと別のアプリを触ると起動し直さない（人がいるので気づける）。人が触らずにOrcaを終える手段（別の端末からの終了など）では起動し直す。確実に止めておきたいときは `~/Library/Application Support/stallwatch/orca-watch.pause`（`STALLWATCH_HOME`）を置く。起動し直す直前にも見る
- 人のいないあいだに落ちていれば、気づいてから5分待って `open -a Orca` を打つ（macOSの再起動の手順は2026-11-22で47秒だった。Orcaの自己更新にかかる時間は測っていない。5分を超える手順の途中には打ちうる）。戻らなければ5分おきに試し、1時間に3回で止めて通知する。止めたあとは、最後に起動し直してから1時間たって、Orcaが動いているのを見るまで起動し直さない
- `orca status` が失敗し続けるだけでOrca本体は動いているときも、止まっていると見なす。`open -a Orca` は動いているOrcaを前に出すだけなので、3回で止まって通知する
- 起動し直す前に回数を記録に書く。書けなければ起動しない（回数を残さないまま起動し続けないため）
- `open -a Orca` を打ったこと・失敗したこと・止めたことは `~/Library/Logs/orca-watch.log` に書き、`STALLWATCH_HOME/orca-watch.json` に書いたものをstallwatchが窓の帯に合流させる。「見張りが起動し直した」は、Orcaが戻ったのを見てから12時間出す。stallwatchが起こされない間は帯に出ず、ログにだけ残る
- 見張り自身の例外ではプロセスを終えない（on-demand-only の間はlaunchdが起こし直さないため）。同じ例外はログに1回だけ書く

## 利用枠の上限で席を切り替える

Orca の「Switch accounts automatically」を使う（R309）。[公式の説明](https://orca.dev/docs/agents/usage-tracking)では、Codex が上限を確認してターンを終えると、対象の会話や端末で空いている席への切り替えを試みる。ほかの端末はそのまま動く。Claude でも再開できたかを個別に確かめる。

全席の復帰時刻は Orca の使用量表示で確認する。stallwatch は引き続き窓口の利用枠やログインのエラーを知らせる。担当と worker の再開を確かめる手順は worktree-flow の references/notify.md にある。

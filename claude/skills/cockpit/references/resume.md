# セッションの開始・圧縮のあと

cockpit skill の SKILL.md の詳細。cwd に `.orca/cockpit.json` があるセッションの開始・再開・圧縮のあとに、ほかの作業の前に読む。窓口を Claude と Gemini で乗り換えるときは末尾の「窓口を替える」も読む。

cwd に `.orca/cockpit.json` があれば、ほかの作業の前に次の手順を行う（hook が「操縦席あり・未反映の操作 n 件」か「移し替えが要る」と知らせる）。

圧縮のあとは、hook が作業メモ・開いているカードと済んでいないタスク・有効な判断の原文・深田の直近の発言 10 件と、深田の最後の発言より後に Orca から届いた知らせの見出し（窓口の Run の受信箱）を流し直す。要約と食い違えば、流し直した記録を正とする。流し直す文は hook の上限に収めるため、長いと発言・決定・制約と許可と却下の順に削られ、`全文は …` の案内が付く。付いていれば再開の確かめに答える前にそのコマンドかファイルで全文を読む（references/checks.md の「開始・再開のときに流す文が長いとき」）。知らせが並んでいたら、本文を `orca orchestration inbox --terminal run:<run_id> --full` で読み、処理したかを確かめる（要約は圧縮の直前に届いた知らせを落とす）。

Gemini（agy）の窓口では、会話の記録に圧縮の印（CHECKPOINT）が入ったあとの最初のモデル呼び出しで、発言の途中でも記録が届く。圧縮の直後の返答が道具を呼ぶときは、記録が届く前でも再開の確かめが求められる。チャットを開き直して控えが消えても、未返答の圧縮があるときだけ記録が届き、過去の圧縮は数え直さない。

1. 圧縮のあとと、引き継いだ新しいチャットでは、まず再開の確かめに答える。流し直した記録を読んだうえで、次の JSON を渡す。通るまで worker・担当への新しい指示（`orca orchestration send`・`worker-start`・`orca-launch`）は hook が止める
   ```bash
   ~/.claude/hooks/compaction-keep.py resume <ワークスペースの root> <<'JSON'
   {"next": "t3 のテストを足して dev に入れる",
    "rulings": ["R1", "R5"],
    "permissions": [{"id": "R4", "scope": "dev への反映", "allow": true}],
    "workers": ["task_808adbc9c9af"],
    "paths": ["/Users/.../claude/hooks/compaction-keep.py"]}
   JSON
   ```
   - `rulings` と `permissions` で、有効な判断の ID を漏れなく挙げる。許可・禁止は `permissions` に対象と値を記録のとおりに書く
   - `workers` には、済んでいないタスクに結んだ担当・worker の最初の Task の id（`tasks[].worker.task_id`）をすべて書き、`paths` には圧縮時に編集中だったファイルを書く。Claude の hook が求めるのは、直前の区切りで Edit したか 2 回以上 Write したもののうち、そのあと artifact への公開もパスを挙げた commit も成功していないもの（1 回 Write しただけの brief は求めない）。Gemini では会話の記録から編集中のパスを自動で拾えないので、作業メモと差分でも確かめる
   - hook は、撤回・置き換え済みの ID・許可の対象や値の食い違い・`next` に出てきた却下した案・落ちた worker とパスを指摘する。ID が合っても対象と値が違えば通らない。指摘の箇所を記録と操縦席で読み直して出し直す
   - 2 回続けて合わないか、窓かパネルの「記録の再読を依頼」が 2 回押されると、hook が次の日の最初の発言を受けた時点で同じワークスペースに新しいチャットを起こして引き継ぐ（元のチャットではその発言を止め、新しいチャットに渡す）。新しいチャットは同じ組み直しを受け取り、同じ確かめに答える。窓には引き継いだことが 1 日出る
2. 判定済みの状態（SKILL.md の「状態を読む」のコマンド）・`cockpit.json`・`cockpit.user.json`・作業メモ `.orca/cockpit/state.md`・正の記録（questions.yaml・Issue・docs）を読み、食い違いを探す
3. 未反映の操作を SKILL.md の「操作を反映する」で処理する
4. 片付けて 14 日を過ぎたカードを `cockpit.archive.json`（`{ "cards": [...] }`）に移す

## 窓口を替える
窓口は、深田が Claude と Gemini（agy）のどちらでも立てられ、途中で乗り換えてもよい（R245）。操縦席・作業メモ・判断の記録・発言の記録（`.orca/` の中）はどちらの窓口も同じファイルを読む。替えるのは Orca の Run との結び付きと、窓口の種類・会話の記録だけで、下のコマンドが 1 回で行う。

窓口は「深田が最後に話しかけた本線の会話」でもある（t178）。Orca の Run の受け取り手は Run を引き継いだ会話のままで、人がその会話を閉じると、同じワークスペースに新しい会話を開いても知らせは届かない。そこで、自分の Run を持たない本線の会話に深田が話しかけると、hook がその発言のターンで下の切り替えと同じ手順を済ませ、結果をその会話に流す（Orca は引き継いだ直後に、それまで届いていなかった知らせも届け直す）。種類を替えないならコマンドを打たなくてよい。自分の Run を持つ会話（担当など）では引き継がず、1 行で知らせる。コマンドや自動の引き継ぎで退いた会話も、深田が話しかければまた引き継ぐ（R253）。Orca の知らせのターンでは引き継がない。

1. 前の窓口: 作業メモ（`.orca/cockpit/state.md`）を今の状態に書き直してから閉じる。閉じずに残った前の窓口に知らせが届いても、記録は新しい窓口のまま変わらず、前の窓口からの worker・担当への指示は hook が止める。深田が前の窓口に話しかけると、その会話が窓口に戻る
2. 深田: Orca で同じワークスペースに新しい窓口を開く。Claude も Gemini も Orca のチャットで開ける（Gemini は端末のタブで開いてもよい）。開始の hook が、記録の窓口と違う会話に、話しかければ引き継ぐことを案内する
3. 新しい窓口: 深田の最初の発言のターンで hook が引き継ぐ。引き継げなかったと出たときと、種類を替えたのに記録の種類が古いままのときは、会話の中で次を打つ。Claude は `--agent` を付けない。Gemini は agy の run_command から打つ
   ```bash
   ~/.claude/hooks/compaction-keep.py switch <ワークスペースの root> --agent antigravity
   ```
   - 先に窓口の端末を決める。Orca のチャットの窓口（Claude のチャットと、`ORCA_STRUCTURED_SESSION=1` が付く Gemini のチャット）は端末が無いので空にする。端末の Gemini で `ORCA_TERMINAL_HANDLE` が無ければ（agy の run_command）、references/setup.md の `terminal` と同じく `orca terminal list` で同じ worktree の Gemini の端末を引く。0 か複数なら何も書き換えずに止まるので、自分の端末の handle を `ORCA_TERMINAL_HANDLE=term_… ` と前に付けて打ち直す
   - 帳簿の `main.run_id` が指す Run を `orca orchestration run-use` で引き継ぐ。担当・worker からの知らせは同じ Run に届く
   - 窓口の種類と会話 id を `.orca/cockpit/main-session.json` に書く（窓からの質問で会話を写すときの参照元）。帳簿の `main.agent`・`main.terminal` も書き換える
   - 受信箱を `orca orchestration check` で読み直し、届いていた知らせを出す
   - 再開の確かめを始め、組み直しの記録（作業メモ・開いているカード・有効な判断・直近の発言）と確かめの形を出す
   - 失敗すると理由を出して止まる。直してから打ち直す（打ち直しても同じ値を書き直すだけ）
4. 新しい窓口: 再開の確かめ（「セッションの開始・圧縮のあと」の 1）を `compaction-keep.py resume` で通す。通るまで worker・担当への新しい指示は hook が止める。出た知らせは処理したかを確かめる

自動の引き継ぎ（「セッションの開始・圧縮のあと」の 1 の「2 回続けて合わない」とき）でも、帳簿の `main.agent` と同じ種類の窓口を Orca のチャットで起こす（Gemini なら Gemini のモデルを使う）。起こされた窓口では、最初のメッセージ（頭に【引き継ぎ <時刻>】が付く）のターンで hook が同じ手順を済ませる。


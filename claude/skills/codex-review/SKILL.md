---
name: codex-review
description: Codex（codex_review）にレビュー・相談・独立した設計案を頼むときに使う。CLAUDE.mdのCodexの条件に当たったとき、行き詰まったバグや設計を相談したいとき、設計の選択肢をユーザーに出す前、「Codexに見せて」「Astraに聞いて」「別の目で見て」で発動する。日本語の文面と見た目には使わない（Neon）。
---

# Codex（codex_review）へのレビューと相談

学習系統の違うレビュー役（`codex_review`）にコード・設計・原因の反証を見せる（日本語の文面や画面の見た目は対象にしない）。

## 呼ぶ条件（ユーザーが急ぐと言ったときだけ省いてよく、省いた旨を報告に書く）

1. 同じ問題の修正が2回失敗したとき。3回目を試す前に、2回とも当然としていた前提を1文で書き、その前提が誤りなら結果が変わる観測（ログ・実際の値）を1つ添えて前提自体を疑ってもらう
2. commit前の実質差分が200行以上または5ファイル以上（自動生成・lock・機械的renameを除く）、または規模を問わず認証・権限・課金・マイグレーション・運用設定に触れる変更。バグ・境界条件・後方互換・不要な複雑さを見てもらう
3. 「本番」「リリース」「重要」と明示されたタスクのcommit前。要件一覧と実装パスを渡して漏れを確かめてもらう
4. 認証・権限・課金・データモデル・公開API・戻せないインフラ設計の着手前。自分の案を見せず要件と制約だけを渡して独立した案を作らせ、後から見比べる

行き詰まったバグや、ユーザーに出す設計の選択肢で迷うときも判断して呼ぶ。

Codex が worker・作業者として書いた差分は Claude（`code_review`）が /code-review などでレビューする（同じモデルが書いて見ると同じ見落としを繰り返すため。R288）。

## 呼び方

worker（sandbox内）からは素の`codex exec`が動かないため、`/tmp/claude-<uid>`内にファイルを置き、絶対パス1行（`cd`・`&&`・`|`・リダイレクト禁止、通信なしの読み取り専用）で呼ぶ。回答は`<out>`、session idとログは`<out>.log`に出る。
```bash
/Users/fukadasho/.config/agent-harness/claude/bin/codex-ro <リポジトリの絶対パス> <scratchpad>/codex-prompt.md <scratchpad>/codex-out.md [<session id>]
```

窓口・担当（sandbox外）からは`-o`のファイルだけを読む（stdout/stderrは会話に入れない）。`resume`は`-C`と`-s`を受け付けないため対象リポジトリ内で`-c`を使う。
```bash
codex exec $(python3 ~/.config/agent-harness/claude/bin/agent_models.py codex_review) -s read-only -C <リポジトリの絶対パス> -o <scratchpad>/codex-out.md - < <scratchpad>/codex-prompt.md 2> <scratchpad>/codex-err.txt
grep -m1 "session id:" <scratchpad>/codex-err.txt

cd <リポジトリ> && codex exec resume <session id> $(python3 ~/.config/agent-harness/claude/bin/agent_models.py codex_review) -c sandbox_mode='"read-only"' -o <scratchpad>/codex-out.md - < <scratchpad>/codex-prompt.md
```

- promptの先頭に「Claude Codeから起動されたレビュー/相談。サブエージェントの起動も`claude -p`での呼び返しもしない」と書く
- 認証切れ・利用枠の上限・timeoutで失敗したら繰り返さず「レビュー未実施」と書き、commitなどの進行可否だけユーザーに確認する

## 指摘の採否と往復の上限

言われた順に全部入れると作りすぎになるため、次の3点で採否を決め、採らなかった指摘も理由1行を添えてユーザーに報告する。
1. 壊れる具体的な道筋があるか（「〜の可能性がある」止まりなら先に再現を試す）
2. この環境の運用で実際に起きるか（1人用のMacでの他ローカルユーザー想定などは優先度を下げる）
3. 増える複雑さが防げるリスクに見合うか（見合わなければ「対処しない」）

往復は1つの変更につき2回まで（初回と、直した後の追加差分レビュー。再レビューには前回の採否と採らなかった理由を添える）。3回目が要るなら残る論点と案をユーザーに戻す。

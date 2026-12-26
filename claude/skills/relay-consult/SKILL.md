---
name: relay-consult
description: 難問でNeonとAstraの両方に交互に相談するときに使う。CLAUDE.mdのNeonの「難問の視点出し」に当たったとき（影響の大きい設計に着手する前・同じ問題の修正が2回失敗したとき・提案書の骨子を決めるとき）、「NeonとAstraで回して」「三者で詰めて」「relayして」で発動する。ふだんの差分レビュー（codex-review）とコードを書かせる作業には使わない。
---

# 三者往復の相談（Neon × Astra）

別角度の仮説を出すNeonと壊れる具体的な条件を詰めるAstraへ問いと回答を原文のまま交互に渡し、進行役が採否を決める（要約し直すと細部と発言者が落ちる）。

- 影響の大きい設計に着手する前、同じ問題の修正が2回失敗したとき、提案書・定例資料の骨子を決めるときに回す（ふだんのcommit前の差分レビューは`codex-review`でAstraだけに聞き、コード実装には使わない）
- メイン（sandbox外）から呼ぶ。workerからは使わずメインに頼む

## 問いの組み方とR29の決まり

- 話者ラベル（`深田:`・`進行役:`・`Neon:`・`Astra:`）付きの原文と関係する判断記録をそのまま並べ、相手の出力ファイルは書き写さず`cat`でつないで巡ごとのファイルに残す
- 先頭に「ファイルは読むだけで、書かない。コマンドで別のAIを呼び出さない」、Astra向けの末尾には「壊れる道筋が具体的でない指摘は挙げなくてよい」と入れる
- 自分のモデル名（Claude・Opusなど）や「Claude Codeから」「エージェントから起動された」「サブエージェント」「`claude -p`」を入れない（R29）。Astraの出力をNeonへ渡す前にも次で検査し、当たった行があればその行だけ消してからつなぐ
  ```bash
  grep -n -i -E 'claude code|claude -p|サブエージェント|opus' <astra-out>
  ```

```bash
S=<scratchpad>/relay
# 1巡目: Neon → Astra（head.md + neon-out-1.md + ask-astra.md を連結）
/Users/fukadasho/.config/agent-harness/claude/bin/neon-ro <リポジトリの絶対パス> $S/neon-prompt-1.md $S/neon-out-1.md
cat $S/head-1.md $S/neon-out-1.md $S/ask-astra-1.md > $S/astra-prompt-1.md
codex exec $(python3 ~/.config/agent-harness/claude/bin/agent_models.py codex_review) -s read-only -C <リポジトリの絶対パス> -o $S/astra-out-1.md - < $S/astra-prompt-1.md 2> $S/astra-err-1.txt
```
（git管理外の案件フォルダを対象にするときは`codex exec`に`--skip-git-repo-check`を足す。利用枠の上限やtimeoutで止まったらやり直さず、途中までの出力パスを添えて「往復は未完了」と戻す）

## 回し方と止め方（最大2巡＝Neon2回・Astra2回まで）

1. 1巡目はNeonに視点と仮説を出させ、原文を添えてAstraに壊れる道筋を出させる。認証・権限・課金・データモデル・公開API・戻せないインフラ設計では、独立性を保つため1巡目はNeonとAstraに別々に聞き、2巡目から相手の答えを渡す
2. `codex-review`の採否基準1〜3で採否を決める（Neonの賛成は根拠にせず、反対意見と仮説だけを拾う）
3. 重い指摘が残らないとき、2巡終えたとき、またはNeonとAstraが前提から割れたときに終える（割れたら2巡目を待たずに止め、前提の判断を深田に戻す）。重い指摘が残ったときだけ、1巡目の採否（不採用の理由1行付き）を添えて2巡目を回す

深田への報告には「結論（1〜3文）・採否一覧と理由1行・割れた点と各巡の出力ファイルパス・回した巡数」を並べる。

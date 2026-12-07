---
name: relay-consult
description: 難問で Neon と Astra の両方に交互に相談するときに使う。CLAUDE.md の Neon の「難問の視点出し」に当たったとき（影響の大きい設計に着手する前・同じ問題の修正が 2 回失敗したとき・提案書の骨子を決めるとき）、「Neon と Astra で回して」「三者で詰めて」「relay して」で発動する。ふだんの差分レビュー（codex-review）とコードを書かせる作業には使わない。
---

# 三者往復の相談（Neon × Astra）

視野が広く別角度の仮説を出すNeonと、細部の穴を掘るAstraに**原文のまま**交互に渡し、進行役が採否を決める（要約し直すと細部と話者情報が落ちる）。

- **回す場面**: 影響の大きい設計に着手する前、同じ問題の修正が2回失敗したとき、提案書・定例資料の骨子を決めるとき（通常のcommit前差分レビューは`codex-review`でAstraのみ、コード実装には使わない）
- **実行場所**: メイン（sandbox外）から呼ぶ。workerは使わずメインに頼む

## 問いの組み方とR29の規律

- 話者ラベル（`深田:`・`進行役:`・`Neon:`・`Astra:`）付きの原文と関係する判断記録をそのまま並べ、相手の出力ファイルは書き写さず`cat`で連結して巡ごとの別ファイルに残す
- 冒頭に「ファイルは読むだけで、書かない。コマンドで別のAIを呼び出さない」、Astra向けの末尾には「壊れるシナリオが具体的でない指摘は挙げなくてよい」と入れる
- **起動元を書かない（R29）**: 自分のモデル名（Claude・Opus等）や「Claude Codeから」「エージェントから起動された」「サブエージェント」「`claude -p`」を一切入れない。Astraの出力をNeonへつなぐ前にも必ず次で検査し、該当行があればその行だけ消してから連結する:
  ```bash
  grep -n -i -E 'claude code|claude -p|サブエージェント|opus' <astra-out>
  ```

```bash
S=<scratchpad>/relay
# 1巡目: Neon → Astra（head.md + neon-out-1.md + ask-astra.md を連結）
/Users/fukadasho/.config/agent-harness/claude/bin/neon-ro <リポジトリの絶対パス> $S/neon-prompt-1.md $S/neon-out-1.md
cat $S/head-1.md $S/neon-out-1.md $S/ask-astra-1.md > $S/astra-prompt-1.md
codex exec -m gpt-6.2-astra -s read-only -C <リポジトリの絶対パス> -o $S/astra-out-1.md - < $S/astra-prompt-1.md 2> $S/astra-err-1.txt
```
（git外の案件フォルダ等を対象にするときは`codex exec`に`--skip-git-repo-check`を足す。枠切れやtimeout時はリトライせず途中までの出力パスを添えて「往復は未完了」と戻す）

## 回し方と止め方（最大2巡＝Neon 2回・Astra 2回まで）

1. **1巡目**: Neonに視点と仮説を出させ、原文を添えてAstraに壊れるシナリオを出させる（ただし認証・権限・課金・データモデル・公開API・不可逆なインフラ設計では、独立案を保つため1巡目はNeonとAstraに別々に聞き、2巡目から相手の答えを渡す）
2. **採否判定**: `codex-review`の採否基準1〜3で判定する（Neonの賛成は根拠にせず、反対意見と仮説だけを拾う）
3. **終了条件**: 重い指摘が残らないとき、2巡終えたとき、または**NeonとAstraが前提から割れたとき**（2巡目を待たず即座に止め、前提判断を深田に戻す）。重い指摘が残ったときだけ1巡目の採否（不採用理由1行付き）を添えて2巡目を回す

深田への報告には「結論（1〜3文）・採否一覧と理由1行・割れた点と各巡の出力ファイルパス・回した巡数」を並べる。

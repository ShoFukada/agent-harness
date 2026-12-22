# 仕上げ（Gemini 4 Neon、頼まれたときだけ）

深田がNeonでの日本語の仕上げを明示的に頼んだときと、`polish.py`・`yomiyasu`を保守するときに読む。通常の文書作成や指示文の編集では通さない。

## 手で通す手順

1. 本文を完成させてから`--diff`で差分を得る（元ファイルは書き換わらない。`polish.py file > file`はファイルを空にするので使わない）
   ```bash
   # sandbox の外（窓口・担当）
   python3 ~/.config/agent-harness/claude/skills/ja-writing/polish.py --diff <file>
   python3 ~/.config/agent-harness/claude/skills/ja-writing/polish.py --audience client --doc-type proposal --diff <file>

   # worker（sandbox の中。/tmp/claude-<uid> に写して他のコマンドとつながず1行で呼ぶ）
   /Users/fukadasho/.config/agent-harness/claude/bin/neon-polish /tmp/claude-501/<名前>.md --diff
   ```
2. stderrの`yomiyasu_diff`警告と差分を確認し、事実・数値・固有名詞・引用・識別子・敬体と常体・許可と禁止・Markdown構造が変わった箇所を捨てて、自然な言い換えだけを元ファイルに反映する

## 保守メモ

- `polish.py`は実行時に`SKILL.md`の`# 書き方の規則`節と`~/.local/share/yomiyasu`（1章「基本原則」と`doc-type` / `audience: client`に応じた参照）を読み込んで`gemini-4-neon-high`に渡す
- `yomiyasu`を上げるときは`nix flake update yomiyasu`のあと`JA_YOMIYASU_DIR=$(nix flake archive --json | jq -r .inputs.yomiyasu.path) python3 ~/.config/agent-harness/claude/hooks/ja-review_test.py`を通し、`darwin-rebuild switch`で反映する

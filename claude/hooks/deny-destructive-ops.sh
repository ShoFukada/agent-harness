#!/bin/bash
# PreToolUse(Bash・Backlog MCP)。agy-hook.py も Claude の matcher とこの入口を使う。
# orca-launch は worker だけに ORCA_WORKER=1 を渡す。Codex と agy の入力には agent_id がない。
# サブエージェントは agent_id で見分ける。agent_type は --agent 起動のメインにも付く。
input=$(cat)
cmd=$(printf '%s' "$input" | jq -r --arg worker "${ORCA_WORKER:-}" '
  select((.tool_name // "Bash") == "Bash" and ($worker == "1" or (.agent_id // "") != "")) | .tool_input.command // empty')
if printf '%s\n' "$cmd" | grep -qiE \
  -e 'terraform +(apply|destroy)' \
  -e '\baws +\S+ +(delete|terminate|remove)-' \
  -e '\baws +s3 +(rm|rb)\b' \
  -e 'drop +(schema|database|table)\b' \
  -e '\btruncate\s' \
  -e '\bdropdb\b' \
  -e 'docker +volume +(rm|prune)\b' \
  -e 'docker( +|-)compose +down.*(-v\b|--volumes)'; then
  cat <<'EOF'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"worker とサブエージェントによる破壊的コマンド（terraform apply/destroy・AWS削除系・DROP/TRUNCATE・dropdb・dockerボリューム削除）はフックでブロックされています。必要な場合はメインセッションまたはユーザーが実行してください。"}}
EOF
elif [[ ( "$input" == *orca* && "$input" == *browser* ) || "$input" == *[Bb][Aa][Cc][Kk][Ll][Oo][Gg]* ]]; then
  # 入口の失敗で許可にならないようにする。引数や標準エラーには入力を出さない。
  if ! printf '%s' "$input" | python3 "$(dirname "$0")/browser_backlog_guard.py"; then
    echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Orca・Backlog の操作を確認できませんでした。担当に知らせてください。"}}'
  fi
fi
exit 0

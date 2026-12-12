#!/bin/bash
# PreToolUse(Bash) で worker とサブエージェントの破壊的コマンドを止める。
# orca-launch は worker だけに ORCA_WORKER=1 を渡す。Codex と agy の入力には agent_id がない。
# サブエージェントは agent_id で見分ける。agent_type は --agent 起動のメインにも付く。
cmd=$(jq -r --arg worker "${ORCA_WORKER:-}" '
  select($worker == "1" or (.agent_id // "") != "") | .tool_input.command // empty')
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
fi
exit 0

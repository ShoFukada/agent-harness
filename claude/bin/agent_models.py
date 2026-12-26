"""起動時のモデル名と役割ごとの既定（R294・R309）。役割に対応しない agent はそのキーを持たない。"""

ASTRA = "gpt-6.3-astra"
OPUS = "claude-opus-5-6"
CARBON = "gemini-4-carbon-high"
NEON = "gemini-4-neon-high"

CLAUDE_RO = OPUS
CODEX_RO = ASTRA
AGY_DEFAULT = NEON

DEFAULT_AGENT = {"worker": "codex", "cowork": "antigravity", "delegate": "claude"}
CLAUDE = {"worker": "opus", "cowork": OPUS, "delegate": OPUS}
CODEX = {"worker": ASTRA}
ANTIGRAVITY = {"worker": CARBON, "cowork": CARBON, "delegate": AGY_DEFAULT}

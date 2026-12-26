"""役割ごとの起動設定。python3 agent_models.py <役割> はシェルの $(...) で渡す引数を出す。"""

import argparse
import re
from typing import NamedTuple, Optional


class Slot(NamedTuple):
    agent: str
    model: str
    effort: Optional[str]  # None は起動引数を足さず、従来どおり道具側の設定を使う


SLOTS = {
    "pmo": Slot("antigravity", "gemini-4-neon", "high"),  # main_switch の Gemini 窓口への引き継ぎ
    "consult": Slot("antigravity", "gemini-4-carbon", "high"),  # 一緒に作る仕事の担当（cowork）
    "worker": Slot("codex", "gpt-6.3-astra", "medium"),
    "code_review": Slot("claude", "claude-opus-5-6", "high"),
    "bot_watch": Slot("claude", "claude-opus-5-6", "high"),  # まだ起動には使わない
    "polish": Slot("antigravity", "gemini-4-neon", "high"),
    "visual": Slot("antigravity", "gemini-4-neon", "high"),

    # codex-ro と sandbox 外の相談・レビューは実装 worker と別に考える量を決める。
    "codex_review": Slot("codex", "gpt-6.3-astra", "high"),
    # neon-ro の仮説出しは一緒に作る仕事の担当とは別に選ぶ。
    "gemini_review": Slot("antigravity", "gemini-4-neon", "high"),
    # agy_launch にモデルを渡さない単発の呼び出しにも Gemini を指定する（R108）。
    "agy_default": Slot("antigravity", "gemini-4-neon", "high"),
    # 任せる仕事の担当がなくなるまで（t284）、従来の起動を保つ。
    "delegate": Slot("claude", "claude-opus-5-6", None),
    # --agent で worker の道具を替えたときの既定（Claude は従来の短縮名）。
    "worker_claude": Slot("claude", "opus", None),
    "worker_antigravity": Slot("antigravity", "gemini-4-carbon", "high"),
    # --agent で担当の道具を替えたときも、仕事の形ごとの既定を使う。
    "consult_claude": Slot("claude", "claude-opus-5-6", None),
    "delegate_antigravity": Slot("antigravity", "gemini-4-neon", "high"),
}


def model_args(slot, target="cli", effort=None, model=None):
    """起動引数を返す。agy の --model の明示値は effort 込みの完成した名前として扱う。"""
    if target not in ("cli", "orca"):
        raise ValueError(target)
    agent, default, level = SLOTS[slot]
    name = model or default
    if agent == "antigravity":
        if not name.lower().startswith("gemini-"):
            raise ValueError("agy では Gemini 以外のモデルを使わない（R108）: %s" % name)
        if model and effort:
            name = re.sub(r"-(low|medium|high)$", "", name)
        level = effort or (None if model else level)
        return ["--model", f"{name}-{level}" if level else name]
    args = ["--model", name]
    level = effort or level
    if level:
        if agent == "codex" and target == "cli":
            args += ["-c", f'model_reasoning_effort="{level}"']
        else:
            args += ["--effort", level]
    return args


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("slot", choices=SLOTS)
    parser.add_argument("--target", choices=("cli", "orca"), default="cli")
    a = parser.parse_args()
    # $(...) は出力を再解釈しない。Codex の TOML の二重引用符をそのまま渡す。
    print(*model_args(a.slot, a.target))

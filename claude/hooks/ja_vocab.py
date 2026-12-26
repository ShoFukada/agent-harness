"""post の差分と語彙の検査、polish の読み手の判定で使う ja-vocab-lint。"""

import importlib.util
import os


def _load_vocab_lint():
    # 単語表は dev-standards プラグインが持つ。マーケットプレイスの取り込み先は、プラグインのバージョンが変わっても同じ
    path = os.path.expanduser("~/.claude/plugins/marketplaces/medurance-dev-standards/hooks/ja-vocab-lint.py")
    try:
        spec = importlib.util.spec_from_file_location("ja_vocab_lint", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    except Exception:
        return None


VOCAB = _load_vocab_lint()

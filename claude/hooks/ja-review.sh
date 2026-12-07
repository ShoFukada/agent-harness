#!/bin/bash
# 書いた直後の日本語と英数字の間の空白詰めと静的 lint（post）。手動の書き直しと旧 pre / stop も引数を渡せば動く
# JA_REVIEW_SKIP=1 を環境に置くと黙る。JA_REVIEW_ACTIVE=1 は書き直し役の中からの再入を止める
[ -n "${JA_REVIEW_SKIP-}" ] && exit 0
[ -n "${JA_REVIEW_ACTIVE-}" ] && exit 0
here=$(cd "$(dirname "$0")" && pwd)
exec /usr/bin/env python3 "$here/ja-review.py" --hook "${1:-post}"

#!/bin/bash
# ja-review.sh post は書き込んだ行の日本語と英数字の間の空白を詰め、静的な lint の候補を知らせる。
[ -n "${JA_REVIEW_SKIP-}" ] && exit 0
[ -n "${JA_REVIEW_ACTIVE-}" ] && exit 0
here=$(cd "$(dirname "$0")" && pwd)
exec /usr/bin/env python3 "$here/ja-review.py" --hook "${1:-post}"

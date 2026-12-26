"""日本語の仕上げで使う読み手の判定、語調の指示と書き方の規則。"""

import os
import re

import client_leak
import ja_yomiyasu
from ja_vocab import VOCAB

SECTION_HEADING = "# 書き方の規則"
RULES_MD = os.path.join(
    os.path.dirname(os.path.dirname(os.path.realpath(__file__))),
    "skills", "ja-writing", "SKILL.md")

# 読み手の印。顧客向けの文書が軽い言い方のまま残らないよう、印か本文の手がかりで語調の扱いを切り替える。
# 判定は dev-standards の ja-vocab-lint.py の audience() とそろえる（frontmatter は先頭のブロックの中、
# meta とコメントはコード・引用の外だけを読む）。deck の data-audience は ja-vocab-lint が読まないが、client_leak と同じ読み替えでこちらは読む
FRONTMATTER_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)^---[ \t]*$", re.S | re.M)
FRONTMATTER_AUDIENCE_RE = re.compile(r"(?m)^audience:[ \t]*[\"']?(client|internal)[\"']?[ \t]*\r?$")
META_RE = re.compile(r"<meta\b[^>]*>", re.I)
ATTR_RE = re.compile(r"([\w-]+)\s*=\s*[\"']([^\"']*)[\"']")
COMMENT_AUDIENCE_RE = re.compile(r"<!--\s*audience:\s*(client|internal)\s*-->")
TONE = {
    "client": "書き手は受託開発の会社、読み手は取引先の担当者（社外の特定の相手）です。この本文は顧客・社外の読み手に渡す業務文書です。話し言葉・口語の言い回しは、規則の「業務文書の語調」に従って業務文書の語に直してください。文の働き（相談・依頼・提案・宣言）・言い切りの強さ・文書の用語は変えず、敬体と常体も変えないでください。",
    "internal": "元の語調を保ち、業務文書を口語に崩したり、口語の文章を業務文書に硬くしたりしないでください。",
    None: "読み手を本文から判断してください。宛名の「様」・御社・貴社や、提案・報告・定義書・操作マニュアルのように顧客・社外に渡す業務文書なら、話し言葉・口語の言い回しを規則の「業務文書の語調」に従って業務文書の語に直してください（文の働き・言い切りの強さ・文書の用語は変えない）。社内向けや個人の文章なら元の語調を保ち、口語の文章を業務文書に硬くしないでください。どちらでも敬体と常体は変えないでください。",
}


def audience(text):
    """本文に付いた読み手の印（client / internal）。印が無ければ None。"""
    text = text or ""
    block = FRONTMATTER_RE.match(text)
    if block:
        m = FRONTMATTER_AUDIENCE_RE.search(block.group(1))
        if m:
            return m.group(1)
    # 手順書のコード例や引用に書いた印を、その文書の印と取り違えない
    prose = VOCAB.mask_non_prose(text) if VOCAB is not None else text
    for tag in META_RE.finditer(prose):
        attrs = {k.lower(): v for k, v in ATTR_RE.findall(tag.group(0))}
        if attrs.get("name", "").lower() == "audience" and attrs.get("content") in ("client", "internal"):
            return attrs["content"]
    m = COMMENT_AUDIENCE_RE.search(prose)
    return m.group(1) if m else client_leak.deck_audience(prose)


def rules():
    """ja-writing skill の「書き方の規則」節。読めなければ空文字（規則なしで書き直させる）。"""
    try:
        with open(RULES_MD, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return ""
    heads = [i for i, line in enumerate(lines) if line.startswith(SECTION_HEADING)]
    if not heads:
        return ""
    body = lines[heads[0] + 1:]
    end = [i for i, line in enumerate(body) if line.startswith("# ")]
    if end:
        body = body[:end[0]]
    return "\n".join(body).strip()


def prompt_rules(aud=None, doc_type=None):
    """(プロンプトに挟む規則, 同梱できなかった理由の一覧)。読めない規則は外して残りで書き直させる。"""
    problems = []
    section = rules()
    if not section:
        problems.append("%s の「%s」節を読めない" % (RULES_MD, SECTION_HEADING))
    block = "" if not section else "\n次の規則に従ってください。\n%s\n" % section
    try:
        block += ja_yomiyasu.gemini_block(doc_type, aud == "client")
    except ja_yomiyasu.Unavailable as error:
        problems.append("yomiyasu: %s" % error)
    return block, problems

// 判断の記録（rulings.jsonl）から引く道具: 一任された許可の単位と、質問の語に当たる判断。
import type { Ruling } from './model.ts'

/**
 * その案件で一任された許可の単位（R95・R173）。深田が「この案件では一任する」を押して窓口が記録した、有効な（置き換えられていない）
 * permission の判断（allow が true）の scope。cockpit skill の card-cases.md の「一任とpushの許可」 と同じ見分け方。
 */
export const delegatedScopes = (rulings: Ruling[]): Set<string> => {
  const replaced = new Set(rulings.flatMap((r) => r.supersedes ?? []))
  return new Set(rulings.filter((r) => !replaced.has(r.id) && r.kind === 'permission' && r.allow === true && typeof r.scope === 'string').map((r) => r.scope!.trim()))
}

/** 引かない種類（撤回そのものと、残す判断の無いカードの記録）。 */
const NO_LOOKUP = new Set(['revoke', 'none'])

/**
 * 質問の語の候補: 漢字の続き（3 字以上は 2 字ずつにも割る）・カタカナの続き・英数字の語（2 字以上）・判断の番号（R12）。
 * ひらがなは助詞や語尾なので語にしない。
 */
export function lookupTerms(q: string, split = true): string[] {
  const out = new Set<string>()
  for (const m of q.matchAll(/(?<![A-Za-z0-9])R\d+(?![A-Za-z0-9])/gi)) out.add(m[0].toUpperCase())
  for (const m of q.matchAll(/[\p{Script=Han}々]{2,}/gu)) {
    out.add(m[0])
    if (split && m[0].length > 2) for (let i = 0; i + 2 <= m[0].length; i++) out.add(m[0].slice(i, i + 2))
  }
  for (const m of q.matchAll(/[\p{Script=Katakana}ー]{2,}/gu)) out.add(m[0])
  for (const m of q.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]+/g)) if (!/^R\d+$/i.test(m[0])) out.add(m[0].toLowerCase())
  return [...out]
}

/**
 * 判断の記録から、質問の語を含む有効な判断（撤回・置き換えされていないもの）を引く。埋め込みや LLM は使わない（担当の指示）。
 * 番号を書いた質問はその番号を、それ以外は当たった語が 2 つ以上（語が 1 つしか無い質問は 1 つ）のものを、当たりの多い順・新しい順に max 件。
 */
export function matchRulings(rows: Ruling[], q: string, max = 3): Ruling[] {
  const terms = lookupTerms(q)
  if (!terms.length) return []
  const gone = new Set(rows.flatMap((r) => r.supersedes ?? []))
  const live = rows.filter((r) => r.id && r.text && !gone.has(r.id) && !NO_LOOKUP.has(r.kind ?? ''))
  const ids = terms.filter((t) => /^R\d+$/.test(t))
  if (ids.length) return live.filter((r) => ids.includes(r.id)).slice(0, max)
  // 割った 2 字の語は数えず、質問の語の続きが 1 つなら 1 つ当たればよい。
  const need = lookupTerms(q, false).length === 1 ? 1 : 2
  return live
    .map((r) => {
      const hay = [r.text, r.quote, r.dec].filter(Boolean).join('\n').toLowerCase()
      // 2 字に割った語は、元の続きが当たったら重ねて数えない。
      const hit = terms.filter((t) => hay.includes(t))
      const score = hit.filter((t) => !hit.some((u) => u !== t && u.length > t.length && u.includes(t))).length
      return { r, score }
    })
    .filter((x) => x.score >= need)
    .sort((a, b) => b.score - a.score || ruleNum(b.r.id) - ruleNum(a.r.id))
    .slice(0, max)
    .map((x) => x.r)
}
const ruleNum = (id: string) => Number(/\d+/.exec(id)?.[0] ?? 0)

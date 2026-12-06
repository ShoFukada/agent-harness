// 相談と質問の返しが、判断の記録と帳簿に反映されたかの判定。
import { RETURN_ID, unanswered, type AskMark, type AskThread, type Cockpit, type ConsultMemo, type ReturnMark, type Ruling, type UserLog } from './model.ts'

/**
 * 相談・質問の返しで反映された発言の id。決まったこと（decisions[].utterance）は判断の記録にその返しの from_return があれば、
 * 依頼（requests[].utterance）は帳簿の依頼にその返しの from_return があれば、仕分け済みとみなす（追加 32）。
 */
export function returnedUtterances(c: Cockpit, rulings: Ruling[], memos: ConsultMemo[], asks: AskThread[]): string[] {
  const inRulings = new Set(rulings.map((r) => r.from_return).filter(Boolean))
  const inRequests = new Set((c.requests ?? []).map((r) => r.from_return).filter(Boolean))
  const rets = [...memos.flatMap((m) => m.returns), ...asks.flatMap((a) => a.returns)]
  const ids = (xs: unknown) => (Array.isArray(xs) ? xs.map((x) => x?.utterance).filter((x): x is string => typeof x === 'string') : [])
  return [...new Set(rets.flatMap((r) => [...(inRulings.has(r.return_id) ? ids(r.decisions) : []), ...(inRequests.has(r.return_id) ? ids(r.requests) : [])]))]
}

/** conflict_of は、切り替え前のメモで同じ番号の別の返しとぶつかったため compaction-keep.py が取り込むときに新しい番号を付けた返しの元の番号（反映し終えるまで missing に「番号の衝突」）。 */
export type Unreflected = { id: string; card: unknown; missing: ('判断の記録' | '帳簿' | '保留' | '番号の衝突')[]; memo: string | null; returns: string | null; conflict_of?: string }
/**
 * 窓からの質問の返しの未反映。id のある行は返し、id が null の行は返しの無い「これで決める」。
 * missing は 判断の記録・帳簿（asks[].from_returns）・保留（asks[].held_returns）・担当への通知（asks[].notify[] の message_id の無い行）・返し。
 */
export type AskUnreflected = { id: string | null; ask: string; op?: unknown; missing: string[]; memo: string; returns?: string | null; tasks?: unknown[] }

/**
 * カードの相談の返しの記録にあって、判断の記録の from_return か帳簿のカード（片付けて移したものも）の from_returns のどちらかに無い返しと、
 * カードの held_returns に残る返し。返しの未反映の判定はここだけに置く。compaction-keep.py（unreflected と、開始・圧縮のあとの組み直し）も
 * window/state.ts の出力の checks.unreflected_returns を読む。
 */
export function unreflectedReturns(cards: ReturnMark[], rulings: Ruling[], memos: ConsultMemo[], asks?: AskSide): (Unreflected | AskUnreflected)[] {
  const inRulings = new Set<unknown>(rulings.map((r) => r.from_return))
  const inLedger = new Set(cards.flatMap((x) => x.from_returns ?? []))
  const held = new Map<unknown, unknown>()
  for (const x of cards) for (const id of x.held_returns ?? []) held.set(id, x.id)
  const out: Unreflected[] = []
  for (const m of memos)
    for (const v of m.returns) {
      const missing: Unreflected['missing'] = [...(inRulings.has(v.return_id) ? [] : ['判断の記録' as const]), ...(inLedger.has(v.return_id) ? [] : ['帳簿' as const]), ...(held.has(v.return_id) ? ['保留' as const] : [])]
      const clash = typeof v.conflict_of === 'string' && v.conflict_of ? v.conflict_of : undefined
      if (missing.length) out.push({ id: v.return_id, card: typeof v.card === 'string' && v.card ? v.card : m.card, missing: clash ? [...missing, '番号の衝突'] : missing, memo: m.path, returns: m.returnsPath, ...(clash && { conflict_of: clash }) })
    }
  // 返しの記録に無い返しでも、保留にしたものは相談が返し直すまで名指しする。
  const named = new Set(out.map((x) => x.id))
  const rest = [...held].filter(([id]) => !named.has(id as string)).sort(([a], [b]) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))
  return [...out, ...rest.map(([id, card]): Unreflected => ({ id: id as string, card, missing: ['保留'], memo: null, returns: null })), ...(asks ? unreflectedAsks(asks, inRulings) : [])]
}

/**
 * 写しのタブを閉じてよい質問（R180）: 返しが全部帳簿に反映され（unreflected_returns に無い）、返しの無い「この答えを窓口に返す」も無く、
 * 最後の質問に答えが届いているもの。返しが 1 件も無い質問も、ほかの条件を満たせば入る。時間の条件（最後の質問か答えから 1 時間）は呼ぶ側が見る。
 */
export function settledAsks(s: AskSide, rulings: Ruling[]): string[] {
  const open = new Set(unreflectedAsks(s, new Set(rulings.map((r) => r.from_return))).map((x) => x.ask))
  return s.threads.filter((a) => !open.has(a.id) && a.entries.some((e) => e.kind === 'q') && !unanswered(a.entries)).map((a) => a.id)
}

/** 質問の返しの照合に要るもの。root は控えと返しの記録の絶対パスを作るのに使う。 */
export type AskSide = { root: string; threads: AskThread[]; marks: AskMark[]; log: UserLog; applied: number[] }

const strArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/**
 * 質問の返しのうち、窓口が反映し終えていないもの: 返しの記録にあって判断の記録か帳簿（asks[].from_returns）に無い返し・保留（asks[].held_returns）・
 * 担当への通知（asks[].notify[] の message_id の無い行）と、返しの無い「この答えを窓口に返す」（ask_decide の op。取り消し・applied_ops のものは除く）。
 */
export function unreflectedAsks(s: AskSide, inRulings: Set<unknown>): AskUnreflected[] {
  const memo = (id: string) => `${s.root}/.orca/consult/ask-${id}.md`
  const asks = new Map<string, AskMark>()
  for (const a of s.marks) asks.set(a.id, a)
  const reflected = new Set([...asks.values()].flatMap((a) => strArr(a.from_returns).filter((x) => typeof x === 'string')))
  const held = new Map<string, string>()
  for (const a of asks.values()) for (const x of strArr(a.held_returns)) if (typeof x === 'string') held.set(x, a.id)
  const found = new Map<string, AskUnreflected>()
  const bound = new Set<string>()
  for (const t of s.threads)
    for (const v of t.returns) {
      const rid = v.return_id
      if (!(typeof rid === 'string' && RETURN_ID.test(rid))) continue
      if (v.op !== undefined && v.op !== null) bound.add(`${t.id}\n${opKey(v.op)}`)
      const missing = [...(inRulings.has(rid) ? [] : ['判断の記録']), ...(reflected.has(rid) ? [] : ['帳簿'])]
      const x = found.get(rid) ?? { id: rid, ask: t.id, missing: [], memo: memo(t.id), returns: t.returnsPath }
      x.missing = missing
      found.set(rid, x)
    }
  for (const [rid, id] of held) {
    const x = found.get(rid) ?? { id: rid, ask: id, missing: [], memo: memo(id), returns: null }
    x.missing.push('保留')
    found.set(rid, x)
  }
  // 窓口が担当・worker に伝え損ねた返し（帳簿の notify[] の message_id の有無で見る）。
  for (const a of asks.values())
    for (const n of strArr(a.notify) as Record<string, unknown>[]) {
      if (!(typeof n === 'object' && n !== null && !Array.isArray(n) && typeof n.return_id === 'string' && !n.message_id)) continue
      const x = found.get(n.return_id) ?? { id: n.return_id, ask: a.id, missing: [], memo: memo(a.id), returns: null }
      if (!x.missing.includes('担当への通知')) x.missing.push('担当への通知')
      ;(x.tasks ??= []).push(n.task ?? null)
      found.set(n.return_id, x)
    }
  const out = [...found.values()].filter((x) => x.missing.length)
  const applied = new Set(s.applied.map(opKey))
  const undone = new Set(s.log.ops.filter((o) => o?.type === 'undo').map((o) => opKey(o.undo_of)))
  for (const o of s.log.ops) {
    if (!(o && o.type === 'ask_decide' && String(o.item_id ?? '').startsWith('#ask:'))) continue
    const op = opKey(o.op_id)
    const id = o.item_id.slice('#ask:'.length)
    if (!bound.has(`${id}\n${op}`) && !applied.has(op) && !undone.has(op)) out.push({ id: null, ask: id, op: o.op_id ?? null, missing: ['返し'], memo: memo(id) })
  }
  return out
}

/** op の id を比べる鍵。返しの記録・操作のログ・applied_ops は同じ op を数でも文字列でも書くので、文字列にそろえる。 */
const opKey = (v: unknown) => String(v ?? '')

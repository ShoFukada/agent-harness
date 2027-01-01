// worker が返すデータ。描画や押す操作の種類には依存しない。
import { issues } from './issues.ts'
import { DAY } from './dates.ts'
import { isCleanupOp, openTidyOps, type Card, type Cockpit, type UserLog } from './model.ts'
import type { BoardSummary, CardDetail, CockpitView, Summary } from './protocol.ts'
import { CLOSED_DAYS, derive, dueDays, requestMissing, type OrcaFacts } from './state.ts'
import type { Ws } from '../window/boards.ts'

export function summaryOf(ws: Ws, facts: OrcaFacts, now: number): BoardSummary {
  const { cockpit, log, archive, errors, missing } = ws.files
  const d = cockpit && derive(cockpit, log, archive, ws.root, { ...facts, live: ws.files.live }, now)
  return {
    root: ws.root, name: cockpit?.workspace.name ?? ws.root.split('/').at(-1) ?? ws.root,
    ...(!missing && !cockpit && { unreadable: true }),
    dueDays: d && dueDays(d.queue),
    state: missing ? 'missing' : 'ok', total: d?.total ?? 0, replies: d?.replies ?? 0, counts: d?.counts ?? {}, errors
  }
}

/** 担当と相談のタブは全案件共通の一覧から、この案件が参照する行だけを渡す。 */
export function related(c: Cockpit | undefined, log: UserLog, facts: OrcaFacts): OrcaFacts {
  const sessions = new Set(c?.owners?.map((o) => o.session))
  for (const f of Object.values(facts.dispatches ?? {})) if (f?.session) sessions.add(f.session)
  const handles = new Set(log.ops.map((o) => o.terminal))
  return {
    ...facts,
    owners: facts.owners?.filter((x) => sessions.has(x.session)),
    terminals: facts.terminals?.filter((x) => handles.has(x))
  }
}

const figureOf = (c: Card) => c.figure ?? (typeof c.compare === 'string' ? c.compare : undefined)

// パネルと窓で同じ期間を使う。窓は依頼の証拠も見るため、期間外のカードの id を追加で渡す。
export function compact(c: Cockpit | undefined, past: Card[], now: number, proof = new Set<string>(), facts?: Pick<OrcaFacts, 'current' | 'dispatches'>) {
  const since = now - CLOSED_DAYS * DAY
  const live = new Set(c?.tasks.filter((t) => t.state !== 'ok').map((t) => t.id))
  // 古い手順も、進行中の列に限り番号の計算に残す。
  const steps = new Set<string>()
  if (c?.cards.some((x) => x.state !== 'done' && x.after_card)) {
    const cards = new Map([...past, ...c.cards].map((x) => [x.id, x]))
    for (const card of c.cards) {
      if (card.state === 'done') continue
      let id = card.after_card
      while (id && !steps.has(id)) {
        steps.add(id)
        id = cards.get(id)?.after_card
      }
    }
  }
  const keep = (x: Card) => steps.has(x.id) || Date.parse(x.resolved_at ?? '') > since || proof.has(x.id) || x.tasks?.some((id) => live.has(id))
  function links(sources?: string[], extra?: string) {
    const urls = issues(extra ? [...(sources ?? []), extra] : sources).map((i) => i.url)
    return urls.length ? { sources: urls } : {}
  }
  const cockpit = c && {
    ...c,
    streams: c.streams.map(({ sources, ...s }) => ({ ...s, ...links(sources) })),
    tasks: c.tasks.map(({ done: _done, sources, ...t }) => {
      const id = t.worker && facts?.current?.[t.id]
      return { ...t, ...links(sources, id ? facts?.dispatches?.[id]?.issueUrl : undefined) }
    }),
    cards: c.cards.filter((x) => x.state !== 'done' || !x.resolved_at || keep(x))
  }
  return { cockpit, archive: past.filter(keep) }
}

/** 依頼は記入漏れの表示に使うものだけ。案件の詳細や操作の判定に使わない窓専用の記録は載せない。 */
export function forBoard(v: CockpitView, now: number): CockpitView {
  const { state, root, log, errors, notifiedOp, handoff, drafts, workers, owners, ownersStale, current, dispatches, questions, coordinating, terminals, terminalsPartial } = v
  const { cockpit: c, archive } = compact(v.cockpit, v.archive, now, undefined, v)
  const cockpit: Cockpit | undefined = c && {
    version: c.version, workspace: c.workspace, main: c.main, streams: c.streams, routes: c.routes, owners: c.owners,
    applied_ops: c.applied_ops, tasks: c.tasks, cards: c.cards,
    requests: c.intake && c.requests?.filter((r) => !r.legacy && requestMissing(r).length), intake: c.intake
  }
  const cards = [...(cockpit?.cards ?? []), ...archive]
  const ids = new Set(cards.map((x) => x.id))
  const figuresUsed = new Set(cards.map(figureOf))
  const figures = Object.fromEntries(Object.entries(v.figures).filter(([id]) => figuresUsed.has(id)))
  // 承認・取り消しと「済ませた」は状態の計算に、末尾の番号は操作直後の「元に戻す」に使う。
  // 片付けを頼んだあとは、別の操作が続いても窓口の反映までボタンを戻さない。
  const pending = new Set(openTidyOps(cockpit, log).filter(isCleanupOp))
  const ops = log.ops.filter((o, i) => i === log.ops.length - 1 || ids.has(o.item_id) || pending.has(o) || o.type === 'undo' || o.type === 'dismiss')
  return {
    root, state, live: v.live, here: v.here, worktreeName: v.worktreeName, noBrowserProfile: v.noBrowserProfile, cockpit, archive, errors, notifiedOp, handoff, figures, drafts, log: { ops },
    ...related(cockpit, log, { workers, owners, ownersStale, current, dispatches, questions, coordinating, terminals, terminalsPartial })
  }
}

/** Host API はバイト数のほか、入れ子の深さと配列を含むオブジェクト数にも上限がある。
 * 返事の外枠と説明の分を空ける。undefined は送れないので JSON に揃えてから検査する。 */
const LIMIT = 1024 * 1024
export function bounded<T extends { errors: string[] }>(value: T, fallback: (reason: string) => T): T {
  const text = JSON.stringify(value)
  const bytes = Buffer.byteLength(text)
  const copy = JSON.parse(text) as T
  let count = 0
  let depth = 0
  function visit(x: unknown, level: number): void {
    if (!x || typeof x !== 'object' || level > 100 || count >= 9900) return
    count++
    depth = Math.max(depth, level)
    for (const v of Object.values(x)) visit(v, level + 1)
  }
  visit(copy, 1)
  if (bytes >= LIMIT - 8192 || count >= 9900 || depth >= 98)
    return fallback(`Orca の返事の上限に近いため表示できません（${bytes} / ${LIMIT} バイト、要素 ${count} / 10000、深さ ${depth} / 100）。操縦席の窓で確認してください`)
  if (bytes >= LIMIT * 0.9 || count >= 9000 || depth >= 90)
    copy.errors.push(`Orca の返事の上限に近づいています（${bytes} / ${LIMIT} バイト、要素 ${count} / 10000、深さ ${depth} / 100）`)
  return copy
}

export const summaryReply = (summary: Summary) => bounded(summary, (reason) => ({ boards: [], errors: [reason] }))

export function boardReply(v: CockpitView): CockpitView {
  return bounded(forBoard(v, Date.now()), (reason) => {
    // 操作直後の返事でも「元に戻す」に必要な番号を失わない。
    const last = v.log.ops.at(-1)
    const ops = last ? [{ op_id: last.op_id, type: last.type, item_id: last.item_id, item_rev: last.item_rev, at: last.at }] : []
    return { state: v.state, ...(v.root && { root: v.root }), errors: [reason], log: { ops }, archive: [], workers: [], figures: {}, notifiedOp: v.notifiedOp }
  })
}

export function cardReply(v: CockpitView, id: string): CardDetail {
  const card = v.cockpit?.cards.find((c) => c.id === id) ?? v.archive.find((c) => c.id === id)
  if (!card) return { errors: ['カードが見つかりません'] }
  const figure = figureOf(card)
  return bounded<CardDetail>({ card, figure: figure && v.figures[figure], draft: v.drafts?.[id], errors: v.errors }, (reason) => ({ errors: [reason] }))
}

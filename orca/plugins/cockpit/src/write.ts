// 帳簿（cockpit.json）を書く道具の中身。窓口は Write・Edit で cockpit.json を書かず、この検査を通した変更だけを書く（R47-1）。
// ファイルに触らない純粋な関数で、CLI（window/write.ts）が読み書きとロックを受け持つ。
import { fileURLToPath } from 'node:url'
import { issues } from './issues.ts'
import {
  ASK_ID, cleanupText, isCleanupOp, badFields, CHAT_HANDLE, busyDispatch, CARD_SHAPE, returnId, tidyOpsOf, cardHeadError, DRAFT_FORMATS, draftRoute, FORMAT_LABEL, FORMS, INTAKE_SHAPE, LEGACY_TASK_KEYS, isNewCard, OPTION_COLUMNS, missingFields, overlay, parseCockpit, REQUEST_SHAPE, RUN_ID, STATUS_MAX, TASK_MARKS, TASK_SHAPE, timeOf, unmappedElements, upgradeCard, WATCH_SHAPE, WORKER_SHAPE,
  type AskRecord, type Card, type CardView, type Cockpit, type DraftCheck, type DraftFormat, type Intake, type Op, type Owner, type Request, type Ruling, type Stream, type StreamForm, type Task, type TaskMark, type TaskWorker, type UserLog, type Utterance
} from './model.ts'
import type { DispatchFact } from './protocol.ts'
import type { DeferCheck, DeferItem } from './defer.ts'
import { workspaceNameCheck } from './names.ts'
import { basisChanges, outsideOnly, judgeTasks, openOutsideWaits, sortedForWaits, streamBasis, type TaskView } from './state.ts'

/**
 * 書く変更。どの欄も id 単位の追加と置き換えで、全体を置き換える入口は作らない（ほかの行を書き間違いで消さないため）。
 * applied_ops は足すだけ。intake は渡した欄だけを置き換える。
 */
export type Change = {
  cards?: Card[]
  tasks?: Task[]
  requests?: Request[]
  streams?: Stream[]
  owners?: Owner[]
  intake?: Intake
  applied_ops?: number[]
  /**
   * 窓口の Run・種類・端末を、渡した欄だけ置き換える（渡さない欄は今の値を保つ）。Run は消せない（書いた結果に Run が要る）。
   * 種類と端末は窓口を替える道具（compaction-keep.py switch）が書く。terminal の空文字はチャットの窓口（端末が無い）。
   */
  main?: { run_id?: string | null; agent?: string; terminal?: string }
  /** 窓からの質問の返しを反映した印（質問 id ごとの追加と置き換え。cockpit skill の「窓から質問する」）。 */
  asks?: AskRecord[]
  /** 案件の名前だけを置き換える（「顧客｜案件」の形のものだけ。R165）。milestones は今の値を保つ。 */
  workspace?: { name: string }
  /**
   * 済になったタスクの見直しで「関係ない」と確かめたタスクの id（R204。保存しない）。同じ仕事の開いたタスクと、after・next・goal で済になったタスクを指すタスクは、
   * この書き込みで直す（行を渡して中身を変える）か、ここに並べる。
   */
  unaffected?: string[]
}
const KEYS = ['cards', 'tasks', 'requests', 'streams', 'owners', 'intake', 'applied_ops', 'main', 'asks', 'workspace', 'unaffected']

export type WriteResult = { next?: Cockpit; errors: string[]; warnings: string[] }

/**
 * applyChange に渡す、帳簿の外から読んだもの。どれも省けて、省いた欄は空として扱う。
 * - utterances・notices・rulings は発言・知らせ・判断の記録、log は窓の操作の記録（cockpit.user.json）、archive は控え（cockpit.archive.json）のカード
 * - lint は draftsToLint の文面を書式の検査にかけた結果（カード id ごと）、defer は deferToCheck の文を先送りの検査にかけた結果（id.欄ごと）、
 *   close は closeTargets の Dispatch を Orca で読んだ結果（workerKey ごと）
 * - now は待ちと済の判定に使う時刻。省くと入口で 1 回だけ読む（帳簿全体の検査どうしで時刻をずらさないため）
 */
export type ApplyInput = {
  lead?: Owner | null
  rulings?: Ruling[]
  utterances?: Utterance[]
  notices?: Utterance[]
  log?: UserLog
  archive?: Card[]
  lint?: Record<string, DraftCheck>
  defer?: Record<string, DeferCheck>
  close?: Record<string, CloseCheck>
  now?: number
}
/** 省いた欄を埋め、時刻を決めた ApplyInput。 */
type Input = Required<ApplyInput>
/** 書いたあとの行（帳簿の行に変更の行を id ごとに足すか置き換えたもの）。参照の検査はこちらを見る。 */
type Rows = { streams: Stream[]; owners: Owner[]; tasks: Task[]; requests: Request[]; cards: Card[] }
/** 参照の欄が空か、行のどれかの id を指しているか。 */
const has = <T extends { id: string }>(rows: T[], id: string | undefined) => id === undefined || rows.some((r) => r.id === id)

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** 欄の順に依らずに同じ中身か（窓口が欄の順を変えて書き戻しても、中身を変えたことにしない）。 */
const stable = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(stable) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v
const same = (a: unknown, b: unknown) => JSON.stringify(stable(a)) === JSON.stringify(stable(b))
/** 片付ける・顧客待ちにする書き換えで動く欄。rev を上げずに書いてよい（上げると「これでよい」の版の照合から外れる）。 */
const CLOSING_FIELDS = new Set(['state', 'resolved_by', 'resolved_at', 'resolved_option', 'resolved_text', 'resolved_at_inferred', 'closed_without_review', 'awaiting', 'why', 'element_map', 'from_returns', 'held_returns'])
/**
 * 承認を取り込むときに書く要素の行き先と、カードの相談の返しを反映した・保留にした印。承認した版の中身ではないので、開いたままでも rev を上げずに書ける
 * （上げると承認が外れ、相談が前提にした版とも食い違う）。
 */
const INTAKE_FIELDS = new Set(['element_map', 'from_returns', 'held_returns'])

/**
 * 書ける欄の名前。読み込みは知らない欄を読み飛ばすので、書き間違い（through を throug と書くなど）は黙って効かなくなる。書く道具は変更の行だけを検査し、
 * 既にある行はそのまま保つ。nested は入れ子のオブジェクト（配列ならその要素）の欄。
 */
type Keys = { top: string[]; nested: Record<string, string[]> }
const CARD_KEYS: Keys = {
  top: ['id', 'rev', 'kind', 'title', 'state', ...Object.keys(CARD_SHAPE)],
  nested: {
    from: ['who', 'via', 'at', 'href'], draft: ['to', 'via', 'text', 'href', 'format', 'attachments'], context: ['what', 'now', 'how', 'gain', 'cost'],
    situation: ['prior', 'problem', 'ask'], options: ['id', 'label', 'recommended', 'example', 'body', ...OPTION_COLUMNS], compare: ['columns', 'rows'], background: ['text', 'quote', 'date'],
    last: ['text', 'at', 'by'], done: ['what', 'why', 'undo', 'task'], awaiting: ['who', 'what', 'since', 'resumes', 'remind_at'],
    links: ['label', 'href'], manual: ['where', 'command', 'steps', 'check', 'why_human', 'time', 'hold', 'targets'], elements: ['n', 'text'], element_map: ['n', 'task', 'request', 'skip']
  }
}
// 廃止した欄は「書けない欄」でなく taskErrors の廃止の文で断る（何に書き換えるかを返すため）。
const TASK_KEYS: Keys = { top: ['id', 'title', 'phase', 'state', 'worker', ...Object.keys(TASK_SHAPE), ...LEGACY_TASK_KEYS], nested: { worker: ['task_id', 'run_id', 'dispatch_id'], done: ['text', 'at'], wait: ['kind', 'who', 'what', 'where', 'since', 'on', 'why', 'probe', 'need', 'met'] } }
const REQUEST_KEYS: Keys = {
  top: ['id', 'deliverables', ...Object.keys(REQUEST_SHAPE)],
  nested: { utterances: ['id', 'quote'], evidence: ['when', 'kind', 'ref', 'card', 'rev'], source: ['session', 'at', 'quote'] }
}
const STREAM_KEYS: Keys = { top: ['id', 'title', 'summary', 'status', 'status_basis', 'lead_basis', 'sources', 'form', 'watch'], nested: { watch: ['automation', 'targets', 'to'] } }
const OWNER_KEYS: Keys = { top: ['id', 'title', 'stream', 'agent', 'session', 'terminal', 'worker', 'state', 'closed_by'], nested: { worker: ['task_id', 'run_id'] } }
const INTAKE_KEYS: Keys = { top: ['through', 'none', 'checked_through', 'notices_through', 'no_wait'], nested: {} }
const ASK_KEYS: Keys = { top: ['id', 'card', 'task', 'stream', 'memo', 'from_returns', 'held_returns', 'notify'], nested: { notify: ['return_id', 'task', 'message_id'] } }

/** asks[] の 1 行の形の誤り。返しの id はその質問のもの（ask3-1）だけを受ける（compaction-keep.py の照合で別の質問の返しと取り違えないため）。 */
function askErrors(a: Record<string, unknown>): string[] {
  const id = String(a.id)
  const own = (v: unknown) => typeof v === 'string' && returnId(v) && v.slice(0, v.lastIndexOf('-')) === id
  const errs: string[] = []
  if (!ASK_ID.test(id)) errs.push('id は ask<数>')
  for (const k of ['card', 'task', 'stream', 'memo'] as const) if (a[k] !== undefined && (typeof a[k] !== 'string' || !a[k])) errs.push(`${k} は文字列`)
  for (const k of ['from_returns', 'held_returns'] as const) if (a[k] !== undefined && !(Array.isArray(a[k]) && (a[k] as unknown[]).every(own))) errs.push(`${k} は ${id}-<数> の配列`)
  if (a.notify !== undefined && !(Array.isArray(a.notify) && a.notify.every((n) => isObj(n) && own(n.return_id) && (n.task === undefined || typeof n.task === 'string') && (n.message_id === undefined || (typeof n.message_id === 'string' && n.message_id)))))
    errs.push(`notify は { return_id: ${id}-<数>, task?, message_id? } の配列`)
  return errs
}

function strayKeys(row: object, spec: Keys): string[] {
  const rec = row as Record<string, unknown>
  const out = Object.keys(rec).filter((k) => !spec.top.includes(k))
  for (const [k, keys] of Object.entries(spec.nested)) {
    const v = rec[k]
    const items: [string, unknown][] = Array.isArray(v) ? v.map((x, i) => [`${k}[${i}]`, x]) : [[k, v]]
    for (const [at, x] of items) if (isObj(x)) out.push(...Object.keys(x).filter((j) => !keys.includes(j)).map((j) => `${at}.${j}`))
  }
  return out
}

/**
 * 窓口・担当が書く人の読む欄で断る柔らかい言い回し（R84。カードと報告は業務文書の語調にする）。
 * draft の本文・quote・request・reason・background.quote・深田さんの last は相手か深田さんの言葉なので見ない。
 */
const SOFT: [string, RegExp][] = [
  ...['ておきました', 'でおきました', 'ですね', 'ますね', 'ですよね', 'しちゃ', 'ちゃいました', 'ちゃった', 'シームレス', '包括的', 'しましょう'].map((w): [string, RegExp] => [w, new RegExp(w)]),
  // 「誰が承認するかも記録する」の「かも」は推量ではないので、文末・「かもしれ」「かもです」の形だけを見る。
  ['かも', /かも(?=しれ|です|ね|$|[。、！!？?\s」）)])/]
]
const CARD_PROSE: Keys = {
  top: ['title', 'purpose', 'asked', 'routed', 'why', 'fallback', 'look_for', 'evidence', 'target', 'effect', 'undo', 'unblock', 'issue', 'stance', 'known', 'undecided', 'next', 'compare'],
  nested: {
    last: ['text'], context: ['what', 'now', 'how', 'gain', 'cost'], options: ['label', 'body', 'example', ...OPTION_COLUMNS], compare: ['columns', 'rows'], done: ['what', 'why', 'undo'], awaiting: ['what', 'resumes'],
    situation: ['prior', 'problem', 'ask'], draft: ['to', 'via', 'attachments'], from: ['who', 'via'],
    background: ['text'], elements: ['text'], manual: ['where', 'steps', 'check', 'why_human', 'time', 'hold', 'targets']
  }
}
const TASK_PROSE: Keys = { top: ['title', 'goal', 'next', 'done'], nested: { done: ['text'], wait: ['who', 'what', 'why'] } }
/** status が長すぎるときの断りの文。窓では切らないので、書き直してもらう。 */
const statusError = (who: string, v: unknown) =>
  typeof v === 'string' && [...v.trim()].length > STATUS_MAX ? `${who}: status は ${STATUS_MAX} 字まで（今 ${[...v.trim()].length} 字）。窓では切らずに出すので、今どうなっていて次に何を待つかに絞って書き直す` : undefined
const USER_BY = new Set(['私', '深田', 'user'])

function prose(row: object, spec: Keys, includeUser = false): Map<string, string> {
  const rec = row as Record<string, unknown>
  const out = new Map<string, string>()
  const put = (at: string, v: unknown) => {
    if (typeof v === 'string') out.set(at, v)
    else if (Array.isArray(v)) v.forEach((x, i) => put(`${at}[${i}]`, x))
    else if (at === 'manual.targets' && isObj(v)) {
      put('manual.targets.columns', v.columns)
      put('manual.targets.rows', v.rows)
    }
  }
  for (const k of spec.top) put(k, rec[k])
  for (const [k, keys] of Object.entries(spec.nested)) {
    const v = rec[k]
    if (!includeUser && k === 'last' && isObj(v) && USER_BY.has(String(v.by))) continue
    const items: [string, unknown][] = Array.isArray(v) ? v.map((x, i) => [`${k}[${i}]`, x]) : [[k, v]]
    for (const [at, x] of items) if (isObj(x)) for (const j of keys) put(`${at}.${j}`, x[j])
  }
  return out
}

/** 新しく書く・書き換える文に柔らかい言い回しがあれば、欄と語を並べた理由を返す。元の行にそのままある文は断らない（片付けるだけの書き戻しを止めないため）。 */
function softError(name: string, row: object, old: object | undefined, spec: Keys): string | undefined {
  const before = old ? prose(old, spec) : new Map<string, string>()
  const hits = [...prose(row, spec)].filter(([at, s]) => before.get(at) !== s).flatMap(([at, s]) => SOFT.filter(([, re]) => re.test(s)).map(([w]) => `${at}「${w}」`))
  return hits.length ? `${name}: 柔らかい言い回し ${hits.join('・')}。業務文書の語調（体言止め・短い動詞）に直す（R84）` : undefined
}

/**
 * 書式を検査する文面か: 開いたカードの draft のうち、新しい・開き直した・本文か宛先（format・via・href）を変えたもの。
 * 返しの反映や片付けだけの書き戻しは、前からある文面（format の無い版や、決まりより前の書き方）でも止めない。
 */
function draftTouched(x: Record<string, unknown>, prev: Card | undefined): boolean {
  if (x.state !== 'open' || !isObj(x.draft)) return false
  if (!prev || prev.state !== 'open' || !prev.draft) return true
  const d = x.draft
  return (['text', 'format', 'via', 'href'] as const).some((k) => d[k] !== prev.draft![k])
}

/**
 * 書く前に書式の検査（draft-format-lint）に渡す文面: 変更のカードのうち、開いていて format が書式の名前の draft。帳簿を読まずに決める
 * （検査を帳簿のロックの外で済ませるため）。前と同じ文面も渡すが、applyChange は検査する文面（draftTouched）の結果だけを見る。
 * 変更の形は検査の前なので、どんな値でも落ちない。
 */
export function draftsToLint(change: unknown): { id: string; to: DraftFormat; text: string }[] {
  const cards = isObj(change) && Array.isArray(change.cards) ? change.cards : []
  // 同じ id の行が並べば、書くのは後の行（upsert）なので、後の行の文面だけを検査する。
  const last = new Map(cards.filter((x: unknown) => isObj(x) && typeof x.id === 'string').map((x: Record<string, unknown>) => [x.id as string, x]))
  return [...last.values()].flatMap((x) => {
    if (x.state !== 'open' || !isObj(x.draft)) return []
    const d = x.draft
    return typeof d.text === 'string' && DRAFT_FORMATS.includes(d.format as DraftFormat) ? [{ id: x.id as string, to: d.format as DraftFormat, text: d.text }] : []
  })
}

/**
 * 片付けを確かめる worker・担当の Dispatch の様子（書く道具が Orca から読む）。キーは受け取りの workerKey（受け取りを替えた書き込みが、
 * 前の受け取りを読んだ結果を使わないため）。dispatch は今の Dispatch（Run の Task の続きをたどった先）、fact が null なら Orca に無い。error は Orca を読めなかった理由。
 */
export type CloseCheck = { dispatch?: string; fact: DispatchFact | null } | { error: string }
export type CloseTarget = { key: string; worker: TaskWorker }
export const workerKey = (w: TaskWorker) => `${w.run_id}/${w.task_id}`

/** 受け取りの並びから、形の合うものを重ねずに取り出す。 */
const workersOf = (...ws: unknown[]): TaskWorker[] =>
  [...new Map(ws.filter((w): w is TaskWorker => WORKER_SHAPE(w)).map((w) => [workerKey(w), w])).values()]

type ClosingRow = { row: Record<string, unknown>; old: Task; closing: boolean; workers: TaskWorker[] }
/**
 * 変更のタスクの行（同じ id は後の行）のうち、片付けを確かめるもの。
 * - closing: 新しく済になる（元の行が済でなく、変更の行が済）。済の行を初めて足すのは過去の記録の書き写しなので含めない。変更の行と元の行の両方の worker を見る
 * - 外す・替える: 済にしないが、元の行の worker を消すか別の受け取りに替える（先に記録を外してから済にして、検査を抜けさせない）。元の行の worker を見る
 */
function closingRows(c: Cockpit, tasks: unknown): ClosingRow[] {
  const rows = Array.isArray(tasks) ? tasks.filter((x): x is Record<string, unknown> => isObj(x) && typeof x.id === 'string') : []
  return [...new Map(rows.map((x) => [x.id as string, x])).values()].flatMap((row): ClosingRow[] => {
    const old = c.tasks.find((t) => t.id === row.id)
    if (!old || old.state === 'ok') return []
    if (row.state === 'ok') return [{ row, old, closing: true, workers: workersOf(row.worker, old.worker) }]
    const was = workersOf(old.worker)
    return was.length && !same(row.worker, old.worker) ? [{ row, old, closing: false, workers: was }] : []
  })
}

/** 新しく済になるタスクの仕事（行を別の仕事に移したなら、移す前の仕事も）。 */
const closedStreams = (rows: ReturnType<typeof closingRows>) =>
  new Set(rows.filter((x) => x.closing).flatMap(({ row, old }) => [typeof row.stream === 'string' ? row.stream : old.stream, old.stream]))

/** 変更の担当の行（同じ id は後の行）のうち、元の行の受け取りを消すか別の受け取りに替えるもの（先に受け取りを外してから済にして、検査を抜けさせない）。 */
function unboundOwners(c: Cockpit, owners: unknown): { o: Owner; workers: TaskWorker[] }[] {
  const rows = Array.isArray(owners) ? owners.filter((x): x is Owner => isObj(x) && typeof x.id === 'string') : []
  return [...new Map(rows.map((x) => [x.id, x])).values()].flatMap((o) => {
    const was = c.owners?.find((x) => x.id === o.id)
    const ws = workersOf(was?.worker)
    return ws.length && !same(o.worker, was!.worker) ? [{ o, workers: ws }] : []
  })
}

/** 仕事の担当（変更の行と元の行）。変更の行が受け取りを省いても、元の行の受け取りを見る。 */
const ownersIn = (c: Cockpit, incoming: Owner[], streams: Set<string>) =>
  upsert(c.owners ?? [], incoming).filter((o) => o.stream && streams.has(o.stream)).map((o) => ({ o, workers: workersOf(o.worker, c.owners?.find((x) => x.id === o.id)?.worker) }))

/**
 * 済にする前に Orca で様子を確かめる受け取り: closingRows の worker と、新しく済になるタスクの仕事の担当の受け取り。帳簿はロックの外で読んだものでよい
 * （書くときに足りない・替わったものは applyChange が「確かめていない」で断る）。変更の形は検査の前なので、どんな値でも落ちない。
 */
export function closeTargets(c: Cockpit, change: unknown): CloseTarget[] {
  const ch = isObj(change) ? change : {}
  const rows = closingRows(c, ch.tasks)
  const incoming = Array.isArray(ch.owners) ? ch.owners.filter((x): x is Owner => isObj(x) && typeof x.id === 'string') : []
  const ws = workersOf(...rows.flatMap((x) => x.workers), ...ownersIn(c, incoming, closedStreams(rows)).flatMap((x) => x.workers), ...unboundOwners(c, ch.owners).flatMap((x) => x.workers))
  return ws.map((worker) => ({ key: workerKey(worker), worker }))
}

const releaseHint = (d: string | undefined, w: TaskWorker | undefined) =>
  d ? `orca orchestration worker-release --dispatch ${d}（worker_done を返していなければ worker-stop --dispatch ${d}）で片付け`
    : w ? `受け取り ${w.task_id} の Dispatch（orca orchestration dispatch-show --task ${w.task_id} で引く）を worker-release（worker_done を返していなければ worker-stop）で片付け`
      : '担当のチャットか端末を閉じて片付け'

/** 片付けの根拠は同じ案件の記録で照合する。担当の行からの操作は、別の担当に流用できない。 */
function closeEvidence(input: Input, owner: Owner, by?: string): boolean | 'relay' {
  if (!by) return false
  if (by.startsWith('u-')) {
    const row = input.utterances.find((x) => x.id === by)
    return row?.relay ? 'relay' : !!row
  }
  if (/^R[0-9]+$/.test(by)) return input.rulings.some((x) => x.id === by)
  const op = input.log.ops.find((x) => `op:${x.op_id}` === by)
  if (!op || op.type === 'undo' || input.log.ops.some((x) => x.type === 'undo' && x.undo_of === op.op_id)) return false
  return !isCleanupOp(op) || op.text === cleanupText(owner)
}

/**
 * 済んだ仕事のworkerと担当（R240・t168）:
 * - 新しく済にするタスクの worker、記録を外す・替えるタスクの元の worker の Dispatch がまだ動いていれば断る（worker_done を待つか止める）
 * - 担当の受け取りを外す・替えるなら、元の受け取りの Dispatch が動いているか端末が残っていれば断る
 * - 一緒に作る担当は深田さんの指示か交代まで残す。ほかの仕事でタスクが全部済になるなら、開いた担当を断る（片付けて state を done にする）。done の担当でも、Dispatch が動いているか
 *   端末が生きている（worker_done のあと worker-release していない）なら断る
 * 終わった worker の記録（task の worker 欄）は履歴として残したまま済にしてよい。
 */
function closeErrors(c: Cockpit, next: Cockpit, ch: Change, input: Input, after: () => Judged): string[] {
  const checks = input.close
  const rows = closingRows(c, ch.tasks)
  const unbound = unboundOwners(c, ch.owners)
  if (!rows.length && !unbound.length && !ch.owners?.length) return []
  const errors: string[] = []
  // 形や所属を同時に変えても、書き込み前に一緒に作っていた担当には根拠が要る。
  for (const o of next.owners ?? []) {
    if (o.state !== 'done' || !ch.owners?.some((x) => x.id === o.id)) continue
    const old = c.owners?.find((x) => x.id === o.id)
    if (old?.state === 'done' && old.closed_by === o.closed_by) continue
    if (!c.streams.some((s) => s.id === old?.stream && s.form === 'cowork') &&
        !next.streams.some((s) => s.id === o.stream && s.form === 'cowork')) continue
    // orca-launch --replace は旧担当のstateだけを変え、同じ仕事に別の受け取りの新しい担当を足す。
    const replaced = old && old.state !== 'done' && same(o, { ...old, state: 'done' }) && next.owners?.some((n) =>
      n.stream === o.stream && n.state !== 'done' && n.worker && n.worker.task_id !== old.worker?.task_id &&
      (n.session || n.terminal) !== (old.session || old.terminal) && !c.owners?.some((x) => x.id === n.id))
    if (replaced) continue
    const by = o.closed_by
    const evidence = closeEvidence(input, old ?? o, by)
    if (evidence === 'relay')
      errors.push(`担当${o.id}「${o.title}」の closed_by「${by}」: 担当や worker の知らせは根拠に使えない`)
    else if (!evidence) errors.push(`担当${o.id}「${o.title}」: 一緒に作る担当を片付けるには、深田さんの指示の根拠をclosed_byに書く（発言u-…・取り消していない操作op:…・判断R…）。${by ? `「${by}」は根拠に使えない` : '完了報告だけでは片付けない'}`)
  }
  const look = (w: TaskWorker, what: string): { dispatch?: string; fact: DispatchFact | null } | string => {
    const x = checks[workerKey(w)]
    if (!x) return `${what}: Dispatch が動いているかを確かめていない（cockpit-write を通して書き直す）`
    return 'error' in x ? `${what}: Dispatch が動いているかを確かめられない（${x.error}）` : x
  }
  const state = (f: DispatchFact) => [f.state, f.liveness].filter(Boolean).join('・')
  for (const { old, closing, workers } of rows)
    for (const w of workers) {
      const x = look(w, `タスク ${old.id}`)
      if (typeof x === 'string') errors.push(x)
      else if (x.fact && busyDispatch(x.fact))
        errors.push(`タスク ${old.id}: worker の Dispatch ${x.dispatch} がまだ動いている（${state(x.fact)}）。worker_done を待って取り込むか、止めるなら orca-launch --stop ${x.dispatch}（worker-stop と、Orca が閉じない端末の片付け）で止めてから${closing ? '済にする（済んだ仕事に worker を残さない）' : 'worker の記録を外す・替える'}`)
    }
  for (const { o, workers } of unbound)
    for (const w of workers) {
      const x = look(w, `担当 ${o.id}`)
      if (typeof x === 'string') errors.push(x)
      else if (x.fact && (busyDispatch(x.fact) || x.fact.liveness === 'live'))
        errors.push(`担当 ${o.id}「${o.title}」: 外す受け取りの Dispatch ${x.dispatch} が${busyDispatch(x.fact) ? 'まだ動いている' : '終わったが端末が残っている'}（${state(x.fact)}）。${releaseHint(x.dispatch, w)}てから受け取りを外す・替える`)
    }
  if (!rows.length) return errors
  const { judged } = after()
  const streams = [...closedStreams(rows)].filter((id) => !next.tasks.some((t) => t.stream === id && judged.get(t.id)?.state !== 'ok'))
  for (const { o, workers } of ownersIn(c, ch.owners ?? [], new Set(streams))) {
    if (o.state !== 'done' && next.streams.some((s) => s.id === o.stream && s.form === 'cowork')) continue
    const facts = workers.map((w) => look(w, `担当 ${o.id}`))
    if (o.state !== 'done') {
      const d = facts.map((x) => (typeof x === 'string' ? undefined : x.dispatch)).find(Boolean)
      const title = next.streams.find((s) => s.id === o.stream)?.title ?? ''
      errors.push(`仕事 ${o.stream}「${title}」: この書き込みでタスクが全部済になるが、担当 ${o.id}「${o.title}」が開いたまま。${releaseHint(d, workers[0])}、同じ書き込みで担当の state を done にする（済んだ仕事に担当を残さない）`)
      continue
    }
    for (const x of facts) {
      if (typeof x === 'string') errors.push(x)
      else if (x.fact && (busyDispatch(x.fact) || x.fact.liveness === 'live'))
        errors.push(`担当 ${o.id}「${o.title}」: Dispatch ${x.dispatch} が${busyDispatch(x.fact) ? 'まだ動いている' : '終わったが端末が残っている'}（${state(x.fact)}）。${releaseHint(x.dispatch, o.worker)}てから済にする`)
    }
  }
  return errors
}

/** 待ちの理由を書く欄。先送りの検査は、開いた待ちのあるタスクのこの欄を見る（R193）。 */
const DEFER_FIELDS = ['wait.who', 'wait.what', 'wait.why', 'next'] as const
const field = (t: Record<string, unknown>, f: string): unknown => f.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), t)
/**
 * 日付・期間だけの待ちの文（何を待つかが無い）。日まで決まった日付も、出来事が無ければ同じく断る。
 * 全角の数字と、数字と単位のあいだの空白（「１２月」「12 月」）を均してから当てる。
 */
const DATE_ONLY = /^(?:(?:\d{4}[-/年])?\d{1,2}(?:月(?:\d{1,2}日)?|[-/]\d{1,2}日?)|\d{4}[-/年]\d{1,2}月?|今週末|来週末|週末|来週|再来週|来月|再来月|月末|月初|週明け|年明け|年末)(?:上旬|中旬|下旬|ごろ|頃|以降|まで|中|の?うち)?$/
const dateOnly = (s: string) => DATE_ONLY.test(s.normalize('NFKC').replace(/\s+/g, ''))
const TASK_REF = /\bt\d+\b/g
/** 深田さんを指す語。深田さんを待つものはカードから決まるので、待ちの相手には書かない。 */
const USER_NAME = /深田|^私$|^user$/

/**
 * 先送りの検査（defer-guard.py）にかける文: 変更のうち、待ち（wait）のある開いたタスクの wait.who・what・why と next。
 * 元の行にそのままある文も含める（どれを断るかは applyChange が元の行と比べて決める）。
 */
export function deferToCheck(change: unknown): DeferItem[] {
  const tasks = isObj(change) && Array.isArray(change.tasks) ? change.tasks : []
  const last = new Map(tasks.filter((x: unknown) => isObj(x) && typeof x.id === 'string').map((x: Record<string, unknown>) => [x.id as string, x]))
  return [...last.values()].filter((t) => t.state !== 'ok' && isObj(t.wait)).flatMap((t) =>
    DEFER_FIELDS.flatMap((f) => {
      const v = field(t, f)
      return typeof v === 'string' && v.trim() ? [{ key: `${t.id as string}.${f}`, text: v }] : []
    }))
}

/**
 * タスクの行の断り（R193・R204）。題と工程・仕事の参照・語調・古い欄・state・済のタスクの待ちと次・待ちの相手と文・前提・解いた事実の出どころ・欄の形・受け取りを見る。
 * 元の行と同じ文は先送りの検査にかけない（書く道具を通らずに残った古い行は state.ts の checks が拾う）。
 */
function taskErrors(t: Task, c: Cockpit, rows: Rows, x: Input): string[] {
  const out: string[] = []
  const old = c.tasks.find((y) => y.id === t.id)
  if (typeof t.title !== 'string' || !t.title.trim() || typeof t.phase !== 'string') out.push(`タスク ${t.id}: title・phase が無い`)
  if (!has(rows.streams, t.stream)) out.push(`タスク ${t.id}: 仕事 ${t.stream} が無い`)
  const soft = softError(`タスク ${t.id}`, t, old, TASK_PROSE)
  if (soft) out.push(soft)
  const rec = t as unknown as Record<string, unknown>
  const legacy = LEGACY_TASK_KEYS.filter((k) => rec[k] !== undefined)
  if (legacy.length) out.push(`タスク ${t.id}: ${legacy.join('・')} は廃止した（R204）。外の待ちは wait（person・event・date・slot）、前提は after、状況は仕事の status に書く。深田さんの待ちはカードの tasks から決まる`)
  if (!TASK_MARKS.includes(t.state as TaskMark)) out.push(`タスク ${t.id}: state は open か ok（動いている・待ち・止まりは state.ts が事実から決める。R204）`)
  const w = t.wait
  if (t.state === 'ok' && w) out.push(`タスク ${t.id}: 済のタスクに待ちは書かない。残りの確認があるなら別のタスクにする（R204）`)
  if (t.state === 'ok' && t.next?.trim() && (old?.next ?? '') !== t.next)
    out.push(`タスク ${t.id}: 済にするタスクに next を書かない。済んだことは done[] に、残りの確認は別のタスクにする（R204）`)
  if (w) {
    if (w.who && USER_NAME.test(w.who.trim())) out.push(`タスク ${t.id}.wait.who: 深田さんを待つものは書かない。頼むカードを作り、カードの tasks から指す`)
    const cardIds = new Set(rows.cards.map((y) => y.id))
    const named = [w.who, w.what, w.why].flatMap((y) => (y ?? '').match(/\b[a-z]\d+\b/g) ?? []).filter((y) => cardIds.has(y))
    if (named.length) out.push(`タスク ${t.id}.wait: カード ${named.join('・')} を待ちに書かない。カードを待つものはカードの tasks から決まる（同じ事実を 2 か所に書かない）`)
    const what = (w.what ?? w.why ?? '').trim()
    if (what && dateOnly(what) && JSON.stringify(old?.wait ?? null) !== JSON.stringify(w))
      out.push(`タスク ${t.id}.wait: 日付・期間だけ（「${what}」）では何を待つかが分からない。日付で確かめるなら kind: date の on と what に確かめることを書く（R193）`)
    const by = (w.met ?? []).map((m) => m.by)
    if (new Set(by).size !== by.length) out.push(`タスク ${t.id}.wait.met: 同じ証拠を 2 回書かない（届いた件数は証拠の数で数える）`)
    for (const m of w.met ?? []) {
      const ok = /^u-/.test(m.by) ? x.utterances.some((u) => u.id === m.by && !u.relay) : /^n-/.test(m.by) ? x.notices.some((u) => u.id === m.by)
        : /^op:/.test(m.by) ? x.log.ops.some((o) => `op:${o.op_id}` === m.by) : true
      if (!ok) out.push(`タスク ${t.id}.wait.met: ${m.by} が発言・知らせ・操作の記録に無い`)
    }
  }
  for (const id of t.after ?? []) if (id === t.id || !rows.tasks.some((y) => y.id === id)) out.push(`タスク ${t.id}.after: ${id === t.id ? '自分自身を前提にしない' : `タスク ${id} が無い`}`)
  // 元の行も待っていて同じ文なら見ない。待ちを新しく書いた行は、持ち越した next も見る（追加 48 の Codex 必須 1）。
  const wasWaiting = !!old && old.state !== 'ok' && !!old.wait
  if (t.state !== 'ok' && w)
    for (const f of DEFER_FIELDS) {
      const v = field(rec, f)
      if (!(typeof v === 'string' && v.trim()) || (wasWaiting && field(old as unknown as Record<string, unknown>, f) === v)) continue
      const d = x.defer[`${t.id}.${f}`]
      if (!d || d.error) out.push(`タスク ${t.id}.${f}: 都合での先送りかを確かめられない（${d?.error ?? '先送りの検査をしていない'}）`)
      else if (d.hit) out.push(`タスク ${t.id}.${f}: 都合での先送り「${d.hit}」。外の理由（人の返事・承認、日付で初めて取れるデータ・出来事、利用枠）を書くか、今進める（R193）`)
    }
  // null は、その行に元から null で書かれていた欄だけ書き戻してよい（読み込みは null の欄を無いものとして読む）。
  const was = old as unknown as Record<string, unknown> | undefined
  const bad = Object.keys(TASK_SHAPE).filter((k) => rec[k] !== undefined && !(rec[k] === null && was?.[k] === null) && !TASK_SHAPE[k]!(rec[k]))
  if (bad.length) out.push(`タスク ${t.id}: ${bad.join('・')} の形が違う（done は文字列か { text, at } の配列、reviewed_for・sources・after は文字列の配列、wait は { kind: person（who・what）・event（what）・date（on: YYYY-MM-DD・what）・slot（why）, since?, where?, probe?, need?, met?: [{ by, at, note? }] }、ほかは文字列）`)
  if (t.worker !== undefined) {
    if (t.worker?.dispatch_id !== undefined && !same(t.worker, old?.worker)) out.push(`タスク ${t.id}: worker は { run_id, task_id } で書く（dispatch_id は書かない。今の Dispatch は窓が引く）`)
    else if (!WORKER_SHAPE(t.worker)) out.push(`タスク ${t.id}: worker は { run_id, task_id }`)
  }
  return out
}

/** 読み込みと同じ形（形の誤りの除外）にした帳簿。書く道具の判定は窓・hook と同じこの形で行う。 */
const asRead = (c: Cockpit) => parseCockpit(JSON.stringify(c))
/** 読み込みと同じ形にした帳簿と、窓と同じ判定で決めたカードの見え方・タスクの状態。 */
type Judged = { read: Cockpit; views: CardView[]; judged: Map<string, TaskView> }
function judge(c: Cockpit, log: UserLog, archive: Card[], now: number): Judged {
  const read = asRead(c)
  const views = overlay(read, log, archive)
  return { read, views, judged: judgeTasks(read, log, views, undefined, now) }
}

/**
 * 仕事の形と担当・worker の食い違い（t159）。書いたあとの帳簿で、この書き込みが触れた仕事（渡した仕事、渡したタスク・担当の仕事）だけを見る。
 * - 形の無い仕事のタスク・担当は書かない（形を先に決める）。見張る仕事に担当は置かない
 * - 1 つの仕事に開いた担当は 1 人まで
 * - 担当の受け取り（owners[].worker）をタスクの worker に書かない（タスクの worker は worker だけ。担当を worker の停止・取り込み・片付けに数えないため）
 * - 一緒に作る仕事に作業が残る間は開いた担当を置く（R145 の「共同作業中」の行は担当から作る。担当なしで worker を立てる・担当だけ外すと行が消える）
 * 済は窓と同じ判定で決める（確認の承認で済になったタスクは数えない）。
 */
function formErrors(before: Cockpit, next: Cockpit, ch: Change, after: () => Judged): string[] {
  // 行を別の仕事に移したときは、移す前の仕事も見る（担当だけ移して、元の一緒に作る仕事から担当が消えるのを止める）。
  const was = [...(ch.owners ?? []).map((o) => before.owners?.find((x) => x.id === o.id)?.stream), ...(ch.tasks ?? []).map((t) => before.tasks.find((x) => x.id === t.id)?.stream)]
  const touched = new Set<string>([...(ch.streams ?? []).map((s) => s.id), ...(ch.tasks ?? []).map((t) => t.stream), ...(ch.owners ?? []).flatMap((o) => (o.stream ? [o.stream] : [])), ...was.filter((x): x is string => !!x)])
  if (!touched.size) return []
  const { judged } = after()
  const owners = next.owners ?? []
  const errors: string[] = []
  for (const id of touched) {
    const s = next.streams.find((x) => x.id === id)
    if (!s) continue
    const open = owners.filter((o) => o.stream === id && o.state !== 'done')
    const left = next.tasks.filter((t) => t.stream === id && judged.get(t.id)?.state !== 'ok')
    if (!s.form && (ch.tasks ?? []).some((t) => t.stream === id && judged.get(t.id)?.state !== 'ok'))
      errors.push(`仕事 ${id}: 形（form）が無いので、タスクを結べない。先に仕事の form を delegate・cowork・watch から決めて同じ書き込みで渡す`)
    if (!s.form && open.length) errors.push(`仕事 ${id}: 形（form）が無いので、担当を置けない。先に仕事の form を決める`)
    if (s.form === 'watch' && open.length) errors.push(`仕事 ${id}: 見張る仕事に担当（${open.map((o) => o.id).join('・')}）は置かない。担当が要るなら任せるか一緒に作る仕事を別に作る`)
    if (open.length > 1) errors.push(`仕事 ${id}: 開いた担当が ${open.map((o) => o.id).join('・')} の ${open.length} 人いる。1 つの仕事の担当は 1 人にし、前の担当は state を done にする`)
    // 外の待ちを引き継いだ仕事では、待ちが解けて作業が再開するまで担当を立て直さない。
    if (s.form === 'cowork' && left.length && !open.length &&
        !(owners.some((o) => o.stream === id && o.state === 'done' && o.closed_by) && outsideOnly(judged, id)))
      errors.push(`仕事 ${id}: 一緒に作る仕事に済んでいないタスク（${left.map((t) => t.id).join('・')}）があるのに、開いた担当がいない。orca-launch --lead ${id} で担当を立てて受け取りを同じ書き込みで owners に足すか、form を delegate に変える（worker を直接立てない）`)
  }
  const leads = new Map(owners.flatMap((o) => (o.worker?.task_id ? [[o.worker.task_id, o.id] as const] : [])))
  const shared = next.tasks.filter((t) => t.worker && leads.has(t.worker.task_id) && ((ch.tasks ?? []).some((x) => x.id === t.id) || (ch.owners ?? []).some((o) => o.id === leads.get(t.worker!.task_id))))
  for (const t of shared) errors.push(`タスク ${t.id}: worker が担当 ${leads.get(t.worker!.task_id)} の受け取りと同じ。担当の受け取りは owners[].worker だけに書き、タスクの worker は消す`)
  return errors
}

/**
 * 事実の変化に追いつかない書き込みを断る（R204）。c は書く前、next は書いたあとの帳簿（どちらも生の形）。
 * - 仕事の状況の文: 元の事実（streamBasis）が控え（status_basis）と違う仕事は、この書き込みで status を書き直す。前に控えがあれば文も変える
 *   （同じ文を渡し直すだけで古い説明を確定させない。Astra 3 の重大 1）。控えが無い（移し替えのあと初めて）なら、照合した同じ文でもよい
 * - 新しく済になったタスク（控えで済でなかったか、控えのあとにできて済のもの。カードの承認で済になったものも）があれば、同じ仕事の開いたタスクと、
 *   after・next・goal で済になったタスクを指す開いたタスクを、この書き込みで直すか unaffected に並べる（Astra 3 の重大 2・小 3）
 * 書いたあとの帳簿に、控えを書き直した status_basis を返す。facts_since の無い帳簿（移し替えの前）は何もしない。
 */
function basisErrors(c: Cockpit, next: Cockpit, ch: Change, after: () => Judged, warnings: string[]): { errors: string[]; streams: Stream[] } {
  if (!next.facts_since) return { errors: [], streams: next.streams }
  const { read, views, judged } = after()
  const errors: string[] = []
  const passed = new Set((ch.streams ?? []).map((s) => s.id))
  const changedTask = (id: string) => {
    const row = ch.tasks?.find((x) => x.id === id)
    const old = c.tasks.find((x) => x.id === id)
    return !!row && (!old || !same(old, row))
  }
  const unaffected = new Set(ch.unaffected ?? [])
  const streams = next.streams.map((s) => {
    const basis = streamBasis(read, judged, views, s.id)
    const was = c.streams.find((x) => x.id === s.id)
    const stored = was?.status_basis
    if (s.lead_basis) {
      s = { ...s }
      delete s.lead_basis
    }
    // 控えを省いて渡した行（題だけの直しなど）でも、保存済みの控えを戻す（行の置き換えで控えが消えると、次の書き込みが初回扱いになる。Astra 4 の重大 3）。
    if (stored && stored.length === basis.length && stored.every((x, i) => x === basis[i])) return { ...s, status_basis: stored }
    // 新しく済になったタスク。控えの無い仕事は、どれが新しいか分からないので見ない（移し替えのあとの最初の書き直しで控える）。
    const doneNow = basis.filter((x) => /^t[^:]*:ok$/.test(x)).map((x) => x.split(':')[0]!)
    const fresh = stored ? doneNow.filter((id) => !stored.includes(`${id}:ok`)) : []
    for (const id of fresh) {
      const mention = new RegExp(`\\b${id}\\b`)
      const targets = [...judged.values()].filter((t) => t.state !== 'ok' && t.task.id !== id
        && (t.task.stream === s.id || t.task.after?.includes(id) || mention.test(`${t.task.next ?? ''}\n${t.task.goal ?? ''}`)))
      const missed = targets.filter((t) => !changedTask(t.task.id) && !unaffected.has(t.task.id))
      if (missed.length) errors.push(`${id}「${judged.get(id)?.task.title ?? ''}」が済になった。前提が変わったかを見直す: ${missed.map((t) => `${t.task.id}「${t.task.title}」（次: ${t.task.next?.trim() || '—'}）`).join('・')}。直すなら行を渡して next などを書き換え、関係ないなら unaffected に id を並べる（R204）`)
    }
    if (s.form === 'watch') return { ...s, status_basis: basis }
    if (same(was?.lead_basis, basis) && was && was.status === s.status) {
      warnings.push(`仕事 ${s.id}「${s.title}」の担当がカードを変更しました。status を見直してください`)
      return { ...s, status_basis: stored, lead_basis: basis }
    }
    const changes = basisChanges(stored, basis, judged).join('／')
    if (!passed.has(s.id)) {
      errors.push(`仕事 ${s.id}「${s.title}」の状況の文が古くなった（${changes}）。この書き込みで仕事の行を渡し、status を今の事実に合わせて書き直す（R204）`)
      return s
    }
    if (stored && (was?.status ?? '').trim() === (s.status ?? '').trim())
      errors.push(`仕事 ${s.id}「${s.title}」: status が前と同じ文。元の事実が変わったので（${changes}）、今どうなっていて次に何を待つかを書き直す（R204）`)
    else if (!s.status?.trim()) errors.push(`仕事 ${s.id}「${s.title}」: status が無い。今どうなっていて次に何を待つかを書く（R204）`)
    return { ...s, status_basis: basis }
  })
  return { errors, streams }
}

/**
 * 発言と知らせの仕分けで待ちを解く（R204）。intake.through か notices_through を進める書き込みで、開いた相手・出来事の待ちがあれば、
 * 越えた発言・知らせ（待ちを始めた時刻より後のもの）を 1 件ずつ、どれかの待ちの met.by で指すか、intake.no_wait に入れる（Astra 3 の重大 3）。
 */
function waitSortErrors(c: Cockpit, next: Cockpit, utterances: Utterance[], notices: Utterance[], done: Set<string>): string[] {
  const waits = openOutsideWaits(c, done)
  if (!waits.length) return []
  const from = Math.min(...waits.map((w) => w.from))
  const crossed = (list: Utterance[], was: string | undefined, now: string | undefined) => {
    const at = (id: string | undefined) => (id ? list.findIndex((u) => u.id === id) : -1)
    return at(now) > at(was) ? list.slice(at(was) + 1, at(now) + 1).filter((u) => u.id && !u.relay && timeOf(u.at) >= from) : []
  }
  const seen = sortedForWaits(next)
  const loose = [...crossed(utterances, c.intake?.through, next.intake?.through), ...crossed(notices, c.intake?.notices_through, next.intake?.notices_through)].filter((u) => !seen.has(u.id!))
  if (!loose.length) return []
  const open = waits.map((w) => `${w.task}（${w.wait.kind === 'person' ? `${w.wait.who}: ${w.wait.what}` : w.wait.what}）`).join('・')
  return [`開いた待ち ${open} と照らしていない発言・知らせがある: ${loose.map((u) => `${u.id}「${(u.prompt ?? '').replace(/\s+/g, ' ').slice(0, 40)}」`).join('・')}。待ちを解くなら、そのタスクの wait.met に { by: <id>, at, note } を足す。どの待ちも解かないなら intake.no_wait に id を足す（R204）`]
}

const QUOTE_MAX = 40
const clip = (s: string) => (s.length > QUOTE_MAX ? `${s.slice(0, QUOTE_MAX)}…` : s)

/** 検査する文面の format・宛先との食い違い・書式の違反。check は書く道具が CLI で検査した結果（無ければ検査できなかったとして断る）。 */
function draftErrors(x: Card, prev: Card | undefined, check: DraftCheck | undefined): string[] {
  if (!x.draft || !draftTouched(x as unknown as Record<string, unknown>, prev)) return []
  const d = x.draft
  const route = draftRoute(d)
  if (!d.format) {
    const hint = route ? `（${draftRoute({ via: d.via }) ? 'via' : 'href'} から推した候補: ${route}）` : ''
    return [`カード ${x.id}: draft.format が無い。draft.format を ${DRAFT_FORMATS.join('・')} のどれかで書く${hint}`]
  }
  // 書式の名前でない format は形の検査（badFields）が断る。
  if (!DRAFT_FORMATS.includes(d.format)) return []
  if (route && route !== d.format) return [`カード ${x.id}: draft.format は ${d.format} だが、宛先（via・href）は ${route}。宛先に合わせて format か via・href を修正する`]
  if (!check || check.format !== d.format) return [`カード ${x.id}: 文面の書式を検査していない（書く道具の検査を通して書く）`]
  if ('error' in check) return [`カード ${x.id}: ${check.error}。書式を確認できないので書かない（draft-format-lint を入れるか、COCKPIT_DRAFT_LINT で場所を指す）`]
  if (!check.violations.length) return []
  const rules = [...new Map(check.violations.map((v) => [v.rule, v.fix])).entries()]
  const hits = rules.map(([rule, fix]) => `${check.violations.filter((v) => v.rule === rule).map((v) => `${v.line} 行目「${clip(v.text)}」`).join('・')}（${rule}: ${fix}）`)
  return [`カード ${x.id}: ${FORMAT_LABEL[d.format]}の書式に合わない行 ${hits.join('／')}。宛先の書式（dev-standards の message-formats.md）に修正する`]
}

function upsert<T extends { id: string }>(rows: T[], incoming: T[]): T[] {
  const out = [...rows]
  for (const x of incoming) {
    const i = out.findIndex((r) => r.id === x.id)
    if (i >= 0) out[i] = x
    else out.push(x)
  }
  return out
}

/** 形の検査: 変更の欄の名前と、欄ごとの値の形。どれかが通らなければ、行の中身は見ずに断る。 */
function shapeErrors(c: Cockpit, change: Record<string, unknown>): string[] {
  const errors: string[] = []
  const extra = Object.keys(change).filter((k) => !KEYS.includes(k))
  if (extra.length) errors.push(`書けない欄: ${extra.join('・')}（書けるのは ${KEYS.join('・')}）`)
  for (const k of ['cards', 'tasks', 'requests', 'streams', 'owners', 'asks'])
    if (change[k] !== undefined && (!Array.isArray(change[k]) || (change[k] as unknown[]).some((x) => !isObj(x) || typeof x.id !== 'string' || !x.id)))
      errors.push(`${k} は id のある行の配列で渡す`)
  if (change.applied_ops !== undefined && !(Array.isArray(change.applied_ops) && change.applied_ops.every((n) => Number.isInteger(n) && n > 0)))
    errors.push('applied_ops は op_id（正の整数）の配列で渡す')
  if (change.main !== undefined && !mainShape(change.main))
    errors.push(`main は { run_id・agent・terminal } のうち変える欄だけを渡す（run_id は run_ で始まる文字列、agent は ${MAIN_AGENTS.join('・')}、terminal は term_ で始まる handle かチャットなら空文字）`)
  if (change.workspace !== undefined) {
    if (!(isObj(change.workspace) && Object.keys(change.workspace).join() === 'name')) errors.push('workspace は { name } だけを渡す')
    else {
      const bad = workspaceNameCheck(change.workspace.name)
      if (bad) errors.push(bad.message)
    }
  }
  if (change.intake !== undefined && !(INTAKE_SHAPE(change.intake) && ((change.intake as Intake).no_wait == null || isStrs((change.intake as Intake).no_wait))))
    errors.push('intake は { through, none, checked_through, notices_through, no_wait } の形で渡す（none・no_wait は id の配列）')
  if (change.unaffected !== undefined && !(Array.isArray(change.unaffected) && change.unaffected.every((x) => typeof x === 'string'))) errors.push('unaffected はタスクの id の配列で渡す')
  // 帳簿から写した行の控えはそのまま受ける（書いたあとに道具が押し直す）。控えを手で変えて古さの検査を抜けるのは断る。
  for (const s of Array.isArray(change.streams) ? change.streams : [])
    if (isObj(s) && s.status_basis !== undefined && JSON.stringify(s.status_basis) !== JSON.stringify(c.streams.find((x) => x.id === s.id)?.status_basis))
      errors.push(`仕事 ${String(s.id)}: status_basis は書く道具が書く。帳簿の値から変えない`)
  return errors
}

const isStr = (v: unknown) => typeof v === 'string'
const isStrs = (v: unknown) => Array.isArray(v) && v.every(isStr)
const isObjs = (v: unknown): v is Record<string, unknown>[] => Array.isArray(v) && v.every(isObj)
/** 欄の名前（入れ子は a.b）、期待する型の言い方、型の判定。 */
type FieldType = [path: string, label: string, ok: (v: unknown) => boolean]
/**
 * 種類ごとの検査が中を読む欄（配列として回す・文字列として切る・オブジェクトとして読む欄）の型。型が違うと検査が理由を返せずに落ちるので、形の検査で先に断る。
 * 型が合っていて中身の違うもの（種類の名前・番号の範囲など）は、今までどおり種類ごとの検査が「形が違う」で断る。値が無い（undefined・null）欄は見ない。
 */
const FIELD_TYPES: Record<'cards' | 'tasks' | 'requests', [string, FieldType[]]> = {
  cards: ['カード', [
    ['tasks', '文字列の配列', isStrs], ['options', '{ id, label } の配列', isObjs], ['elements', '{ n, text } の配列', isObjs],
    ['element_map', '{ n, task・request・skip のどれか（文字列） } の配列', (v) => isObjs(v) && v.every((m) => ['task', 'request', 'skip'].every((k) => m[k] === undefined || isStr(m[k])))]
  ]],
  tasks: ['タスク', [
    ['next', '文字列', isStr], ['after', '文字列の配列', isStrs],
    ['wait.who', '文字列', isStr], ['wait.what', '文字列', isStr], ['wait.why', '文字列', isStr], ['wait.met', '{ by, at, note? } の配列', isObjs]
  ]],
  requests: ['依頼', [['tasks', '文字列の配列', isStrs], ['utterances', '{ id, quote } の配列', isObjs], ['evidence', '{ when, kind, ref } の配列', isObjs]]]
}

/** 形の検査の続き: 種類ごとの検査が中を読む欄の型（FIELD_TYPES）。違えば欄と期待する型を名指しする。 */
function typeErrors(ch: Change): string[] {
  return (Object.keys(FIELD_TYPES) as (keyof typeof FIELD_TYPES)[]).flatMap((k) => {
    const [name, types] = FIELD_TYPES[k]
    return ((ch[k] ?? []) as { id: string }[]).flatMap((row) => types.flatMap(([path, label, ok]) => {
      const v = field(row as Record<string, unknown>, path)
      return v === undefined || v === null || ok(v) ? [] : [`${name} ${row.id}: ${path} は${label.startsWith('{') ? ' ' : ''}${label}にする`]
    }))
  })
}

/** 形の検査の続き: 行と intake の知らない欄、質問の行の形。 */
function strayErrors(c: Cockpit, ch: Change): string[] {
  const errors: string[] = []
  const NAMES = { cards: ['カード', CARD_KEYS], tasks: ['タスク', TASK_KEYS], requests: ['依頼', REQUEST_KEYS], streams: ['仕事', STREAM_KEYS], owners: ['担当', OWNER_KEYS] } as const
  for (const [k, [name, spec]] of Object.entries(NAMES))
    for (const row of (ch[k as keyof typeof NAMES] ?? []) as { id: string }[]) {
      // その行に元からある欄（版 2 の仕事の background・担当の note など）は書き戻してよい。新しく足す知らない欄だけを断る。
      const old = ((c as unknown as Record<string, { id: string }[] | undefined>)[k] ?? []).find((x) => x.id === row.id)
      const had = new Set(old ? strayKeys(old, spec) : [])
      const stray = strayKeys(row, spec).filter((x) => !had.has(x))
      if (stray.length) errors.push(`${name} ${row.id}: 書けない欄 ${stray.join('・')}${k === 'cards' ? CARDS_GUIDE : ''}`)
    }
  for (const a of ch.asks ?? []) {
    const stray = strayKeys(a, ASK_KEYS)
    const errs = [...askErrors(a as unknown as Record<string, unknown>), ...(stray.length ? [`書けない欄 ${stray.join('・')}`] : [])]
    if (errs.length) errors.push(`質問 ${a.id}: ${errs.join('・')}`)
  }
  if (ch.intake) {
    const stray = strayKeys(ch.intake, INTAKE_KEYS).filter((x) => !(c.intake && strayKeys(c.intake, INTAKE_KEYS).includes(x)))
    if (stray.length) errors.push(`intake: 書けない欄 ${stray.join('・')}`)
  }
  return errors
}

/** 仕事の行の断り: 題・欄の型・status の長さと語調・形（form）と見張りの設定。 */
function streamErrors(s: Stream, c: Cockpit): string[] {
  const out: string[] = []
  if (typeof s.title !== 'string' || !s.title.trim()) out.push(`仕事 ${s.id}: title が無い`)
  if ((s.summary !== undefined && typeof s.summary !== 'string') || (s.status !== undefined && typeof s.status !== 'string') || (s.sources !== undefined && !(Array.isArray(s.sources) && s.sources.every((x) => typeof x === 'string'))))
    out.push(`仕事 ${s.id}: summary・status は文字列、sources は文字列の配列`)
  const long = statusError(`仕事 ${s.id}`, s.status)
  if (long) out.push(long)
  // 状況の文は仕事にだけ書くので、タスクの status で見ていた語調も仕事で見る（R84・R204）。
  const soft = softError(`仕事 ${s.id}`, s, c.streams.find((x) => x.id === s.id), { top: ['status'], nested: {} })
  if (soft) out.push(soft)
  if (s.form !== undefined && !FORMS.includes(s.form as StreamForm)) out.push(`仕事 ${s.id}: form は ${FORMS.join('・')} のどれか`)
  // 形を決めずに仕事を書かせない（R51）。形の無い仕事に担当・worker を立てると、窓とサイドバーが別々の形を言い出す（t159）。
  if (s.form === undefined) out.push(`仕事 ${s.id}: form（delegate・cowork・watch）が無い。先に形を決めて書く（cockpit skill の「仕事の形」）`)
  if (s.form === 'watch' ? !WATCH_SHAPE(s.watch) : s.watch !== undefined)
    out.push(`仕事 ${s.id}: ${s.form === 'watch' ? '見張る仕事は watch を { automation（orca automations の id）, targets（見張る対象の名前の配列、1 件以上）, to（送り先） } で書く' : 'watch は見張る仕事（form: watch）だけに書く'}`)
  return out
}

/** 担当の行の断り: 題・欄の型・仕事の参照・居場所（session か terminal）・受け取りの形。 */
function ownerErrors(o: Owner, rows: Rows): string[] {
  const out: string[] = []
  if (typeof o.title !== 'string' || !o.title.trim()) out.push(`担当 ${o.id}: title が無い`)
  if (['stream', 'agent', 'session', 'terminal'].some((k) => o[k as keyof Owner] !== undefined && typeof o[k as keyof Owner] !== 'string') || (o.state !== undefined && o.state !== 'open' && o.state !== 'done'))
    out.push(`担当 ${o.id}: stream・agent・session・terminal は文字列、state は open か done`)
  if (o.closed_by !== undefined && (typeof o.closed_by !== 'string' || o.state !== 'done')) out.push(`担当${o.id}: closed_byは片付けるときに文字列で書く`)
  if (!has(rows.streams, o.stream)) out.push(`担当 ${o.id}: 仕事 ${o.stream} が無い`)
  // 空の session は「チャットの担当だが session が分からない」と区別できず、窓が Dispatch から引き直す道も塞ぐ。
  if (o.session === '') out.push(`担当 ${o.id}: session が空。分からなければ session の欄ごと書かない`)
  // orca agent launch --surface chat が返す handle はチャットのもので、terminal（端末の term_…）ではない。読み書きともに session を案内する。
  if (typeof o.terminal === 'string' && o.terminal.startsWith(CHAT_HANDLE)) out.push(`担当 ${o.id}: terminal の ${o.terminal} はチャットの handle。terminal を書かず、session に ${o.terminal.slice(CHAT_HANDLE.length)} を書く`)
  // チャットか端末の居場所が無い担当は、窓の「共同作業中」の行も「担当と協議」も開けない。orca-launch --lead が session を出す。
  if (o.state !== 'done' && !o.session && !o.terminal) out.push(`担当 ${o.id}: session（チャットの担当）か terminal（端末の担当）が無い。orca-launch --lead が出した担当の行をそのまま書く`)
  if (o.worker !== undefined && !WORKER_SHAPE(o.worker)) out.push(`担当 ${o.id}: worker は { run_id, task_id }（orca-launch --lead の受け取り）`)
  return out
}

/** 依頼の行の断り: 欄の形・題と日時・タスクの参照・legacy と state・発言か出どころ・済の条件・種類・証拠の番号と操作。 */
function requestErrors(r: Request, c: Cockpit, rows: Rows, x: Input): string[] {
  const out: string[] = []
  const old = c.requests?.find((y) => y.id === r.id)
  const rec = r as unknown as Record<string, unknown>
  const bad = Object.keys(REQUEST_SHAPE).filter((k) => rec[k] !== undefined && !REQUEST_SHAPE[k]!(rec[k]))
  if (bad.length) out.push(`依頼 ${r.id}: ${bad.join('・')} の形が違う`)
  if (typeof r.title !== 'string' || typeof r.at !== 'string') out.push(`依頼 ${r.id}: title・at が無い`)
  for (const t of r.tasks ?? []) if (!has(rows.tasks, t)) out.push(`依頼 ${r.id}: タスク ${t} が無い`)
  if (r.legacy && !old?.legacy) out.push(`依頼 ${r.id}: legacy は移し替え（migrate-v3）だけが付ける`)
  if (r.legacy) return out
  if (r.state !== undefined) out.push(`依頼 ${r.id}: state は書かない（state.ts が証拠から決める）`)
  if (!r.utterances?.length && !r.source) out.push(`依頼 ${r.id}: utterances（発言の id と引用）か source（session・at・quote）が無い`)
  if (!r.done_when?.length) out.push(`依頼 ${r.id}: done_when（済の条件 1〜3）が無い`)
  else if (r.done_when.length > 3) out.push(`依頼 ${r.id}: done_when は 3 つまで`)
  if (!r.kind) out.push(`依頼 ${r.id}: kind（work・question・decide・send）が無い`)
  for (const u of r.utterances ?? []) {
    const row = x.utterances.find((x) => x.id === u.id)
    if (x.utterances.length && !row) out.push(`依頼 ${r.id}: 発言 ${u.id} が発言の記録に無い`)
    // 修正前からの引用をそのまま残している依頼は、別の欄の更新を妨げない。
    if (row?.relay && !old?.utterances?.some((v) => same(u, v))) out.push(`依頼 ${r.id}: 知らせ ${u.id} は深田さんの発言に結べない`)
  }
  for (const e of r.evidence ?? []) {
    if (e.when < 1 || e.when > (r.done_when?.length ?? 0)) out.push(`依頼 ${r.id}: 証拠の when ${e.when} に当たる済の条件が無い（番号は 1 から）`)
    if (e.kind === 'op') {
      const o: Op | undefined = x.log.ops.find((y) => String(y.op_id) === e.ref)
      if (!o) out.push(`依頼 ${r.id}: 証拠の操作 ${e.ref} が cockpit.user.json に無い`)
      else if (e.card !== undefined && (o.item_id !== e.card || (e.rev !== undefined && o.item_rev !== e.rev))) out.push(`依頼 ${r.id}: 証拠の操作 ${e.ref} はカード ${o.item_id} の版 ${o.item_rev} に押したもの`)
    }
  }
  return out
}

const utteranceIds = (utterances: Utterance[]) => utterances.map((u) => u.id).filter((x): x is string => !!x)

/** 依頼を書き換えたら、その依頼を指す既にあるカードの行き先も確かめる（済の条件を減らして「r1#2」を宙に浮かせない）。 */
function staleMapErrors(c: Cockpit, ch: Change, rows: Rows): string[] {
  const out: string[] = []
  const touched = new Set((ch.requests ?? []).map((r) => r.id))
  const incomingCards = new Set((ch.cards ?? []).map((x) => x.id))
  for (const x of c.cards) {
    if (incomingCards.has(x.id) || !Array.isArray(x.element_map)) continue
    for (const m of x.element_map) {
      const [rid, w] = String(m?.request ?? '').split('#')
      if (!touched.has(rid!) || w === undefined) continue
      const before = c.requests?.find((r) => r.id === rid)?.done_when?.[Number(w) - 1]
      const after = rows.requests.find((r) => r.id === rid)?.done_when?.[Number(w) - 1]
      // 番号は同じでも中身が変われば（条件を削って後ろが詰まったなど）、カードの行き先は黙って別の条件を指す。
      if (before !== after) out.push(`カード ${x.id}: 要素 ${m.n} の行き先 ${m.request} の済の条件が${after === undefined ? '無くなる' : '変わる'}（依頼の書き換えで外れる）。同じ変更でカードの element_map も書き直す`)
    }
  }
  return out
}

/** 要素の行き先（element_map）が、書いたあとの帳簿のタスク・依頼の済の条件を指しているか。 */
const mapErrors = (card: Card, rows: Rows): string[] => (card.element_map ?? []).flatMap((m) => {
  const out: string[] = []
  if (!card.elements?.some((e) => e.n === m.n)) out.push(`カード ${card.id}: element_map の ${m.n} に当たる要素が無い`)
  if (m.task !== undefined && !has(rows.tasks, m.task)) out.push(`カード ${card.id}: 要素 ${m.n} の行き先のタスク ${m.task} が無い`)
  if (m.request !== undefined) {
    const [rid, w] = m.request.split('#')
    const req = rows.requests.find((x) => x.id === rid)
    if (!req) out.push(`カード ${card.id}: 要素 ${m.n} の行き先の依頼 ${rid} が無い`)
    else if (w !== undefined && !(Number.isInteger(Number(w)) && Number(w) >= 1 && Number(w) <= (req.done_when?.length ?? 0))) out.push(`カード ${card.id}: 要素 ${m.n} の行き先 ${m.request} に当たる済の条件が無い`)
  }
  return out
})

/**
 * カードの版（rev）の断り。raw は帳簿にある元の行（無ければ新しいカード）。開いたままなら全部の欄、片付ける・顧客待ちにするなら片付けで動く欄の外を
 * 「中身」とし、中身を変えたら 1 つ上げ、片付けるだけなら動かさない。
 */
function contentChanged(card: Card, raw: Card): boolean {
  const old = upgradeCard({ ...raw })
  const strip = (y: Card) => Object.fromEntries(Object.entries(y).filter(([k]) => k !== 'rev' && !CLOSING_FIELDS.has(k)))
  const body = (y: Card) => Object.fromEntries(Object.entries(y).filter(([k]) => k !== 'rev' && !INTAKE_FIELDS.has(k)))
  return card.state === 'open' ? !same(body(old), body(card)) : !same(strip(old), strip(card))
}

function revError(card: Card, old: Card | undefined): string | undefined {
  if (card.write_seq !== old?.write_seq) return `カード ${card.id}: 書き込みの版が違います。最新のカードを読み直してください`
  if (!old) return card.rev < 1 ? `カード ${card.id}: rev は 1 から` : undefined
  const changed = contentChanged(card, old)
  if (card.rev < old.rev) return `カード ${card.id}: rev を下げない（今 ${old.rev}）`
  // 開いたカードを閉じるときは版を動かさない（承認した版のまま閉じる）。中身も直すなら、先に rev を上げて書き、別に閉じる。
  if (old.state === 'open' && card.state !== 'open' && (changed || card.rev !== old.rev))
    return `カード ${card.id}: 片付けるときは rev を ${old.rev} のまま、中身を変えない${changed ? '（中身を直すなら、開いたまま rev を上げて書いてから片付ける）' : '（上げると「これでよい」の版の照合から外れる）'}`
  if (changed && card.rev !== old.rev + 1) return `カード ${card.id}: 中身を変えたら rev を ${old.rev + 1} にする（古い版に押された操作を効かせないため）`
  if (!changed && card.rev > old.rev + 1) return `カード ${card.id}: rev は 1 ずつ上げる（今 ${old.rev}）`
  if (!changed && card.rev !== old.rev && card.state !== 'open') return `カード ${card.id}: 片付けるだけなら rev は ${old.rev} のまま（上げると「これでよい」の版の照合から外れる）`
  return undefined
}

const CARDS_GUIDE = '（cockpit skillの references/cards.md）'

/** 変更後の帳簿でたどる。一度に前後のカードを書く場合も、片方だけを書き換える場合もある。 */
function afterError(card: Card, cards: Map<string, Card>): string | undefined {
  if (card.after_card === card.id) return 'after_card に自分自身は指定できない'
  const seen = new Set([card.id])
  let id = card.after_card
  while (id != null) {
    if (seen.has(id)) return `after_card が ${id} で輪になる`
    seen.add(id)
    const before = cards.get(id)
    if (!before) return `after_card のカード「${id}」が無い`
    id = before.after_card
  }
}

/** 新規と改訂だけ。返しの反映や、窓口が結果を why に追記して閉じる操作は通す。 */
function contentErrors(card: Card, rows: Rows, input: Input): string[] {
  const out: string[] = []
  const cards = new Map([...input.archive, ...rows.cards].map((x) => [x.id, x]))
  const after = afterError(card, cards)
  if (after) out.push(after)
  if (['decide', 'permit', 'stuck'].includes(card.kind) && !isNewCard(card)) {
    const fields = card.kind === 'permit' && card.manual ? 'manual.why_human・manual.time'
      : card.kind === 'stuck' ? 'situation.problem' : 'situation.problem・situation.ask'
    out.push(`前の形のカード。新しい形で ${fields} を書く`)
  }
  if (card.kind === 'review') {
    const missing = (['purpose', 'next'] as const).filter((k) => !card[k]?.trim())
    if (missing.length) out.push(`確認に ${missing.join('・')} が無い。目的と承認後の工程を書く`)
  }
  if (card.kind === 'decide' && card.state === 'open' && isNewCard(card)) {
    const retired = (['context', 'compare', 'why'] as const).filter((k) => card[k] != null)
    if (retired.length) out.push(`${retired.join('・')} は廃止。判断材料は situation と options の3列に書く`)
  }
  const tasks = new Map(rows.tasks.map((t) => [t.id, t.title]))
  for (const [at, text] of prose(card, CARD_PROSE, true)) {
    // 日本語の助詞に続く番号も拾い、t3.medium などの英数字の語は丸ごと照合する。
    // 「R7年度」は令和の年なので、番号と読まない。
    const words = text.replace(/(`+)[\s\S]*?\1/g, ' ').match(/\w+(?:[.-]\w+)*(?!\w|年)/g) ?? []
    for (const id of new Set(words)) {
      const title = cards.get(id)?.title ?? tasks.get(id)
      if (title != null) out.push(`${at} の「${id}」は番号を使わず題「${title}」で書く`)
      else if (/^R\d+$/.test(id)) {
        const decision = input.rulings.find((r) => r.id === id)
        out.push(`${at} の「${id}」は番号を使わず「${decision?.text || decision?.dec || '前に決めたこと'}」を文で書く`)
      }
    }
  }
  card.options?.forEach((o, i) => {
    for (const key of OPTION_COLUMNS) {
      const value = o[key]?.trim()
      // 「前」の最長は「約1,400行が残る」「切り替えのたびに確認」の10字。空欄は必須欄の警告に任せる。
      if (value && [...value.replace(/\s/g, '')].length <= 10)
        out.push(`options[${i}].${key} の「${value}」は短すぎる。何が無いかも含め、対象・条件・手間を11字以上で書く`)
    }
  })
  return out.map((s) => `カード ${card.id}: ${s}${CARDS_GUIDE}`)
}

const controlChar = /[\x00-\x1f\u2028\u2029]/

function linkTarget(field: string, value: string): boolean {
  if (controlChar.test(value) || value.trim() !== value) return false
  if (field === 'from.href' && value.startsWith(CHAT_HANDLE))
    return /^[\w-]+$/.test(value.slice(CHAT_HANDLE.length))
  if (field === 'draft.href' && /^mailto:/i.test(value)) {
    const recipients = value.slice('mailto:'.length).split('?', 1)[0]!
    return !/\s/.test(value) && recipients.split(',').every((address) => /^[^@:/#]+@(?:[\w-]+\.)+[a-z0-9-]+$/i.test(address))
  }
  if (/^https?:\/\//i.test(value)) {
    const url = URL.parse(value)
    return !!url && !/\s/.test(value) && !url.username && !url.password
  }
  if (/https?:\/\//i.test(value)) return false
  // file URL は開くときと同じく復号してから、末尾のファイル名を見る。
  let file: string
  if (value.startsWith('file://')) {
    try { file = fileURLToPath(value) } catch { return false }
  } else {
    if (/^[a-z][\w+.-]*:(?!\d+$)/i.test(value)) return false
    file = value
  }
  file = file.replace(/:\d+$/, '')
  if (file.length > 1024 || file.includes('。') || controlChar.test(file)) return false
  const base = file.slice(file.lastIndexOf('/') + 1)
  if (/^.+\.(?:[a-z][a-z0-9_-]*|7z)$/i.test(base)) return true
  // 拡張子が無いときは「配色/hover」のような説明を避けるため、ディレクトリ名も見る。
  return !!base && file.includes('/') && /^(?:~\/)?[\w.@+/-]+$/.test(file)
}

function linkErrors(card: Card, prev: Card | undefined): string[] {
  const errors: string[] = []
  function check(field: string, value?: string, old?: string) {
    if (value === undefined || value === old || (value === '' && !field.startsWith('links['))) return
    if (typeof value === 'string' && linkTarget(field, value)) return
    const hint = field === 'diff'
      ? '差分ページの URL（PR・compare）か差分ファイルのパスを書く（変更の説明は purpose・look_for・evidence に書く）'
      : '開く先の URL（http・https・file）かファイルのパスを書く'
    const preview = String(value).replace(/^https?:\/\/[^/]*@/i, '…@').replace(/\s+/g, ' ')
    errors.push(`カード ${card.id}: ${field} は${hint}。入力「${clip(preview)}」`)
  }
  check('diff', card.diff, prev?.diff)
  check('href', card.href, prev?.href)
  check('draft.href', card.draft?.href, prev?.draft?.href)
  check('from.href', card.from?.href, prev?.from?.href)
  const previous = new Set(Array.isArray(prev?.links) ? prev.links.map((link) => link?.href) : [])
  card.links?.forEach(({ href }, i) => {
    if (!previous.has(href)) check(`links[${i}].href`, href)
  })
  return errors
}

/**
 * カードの行の断り: 頭の形・語調・文面の書式・欄の形・参照・整理の指示・要素と行き先・版。開いたカードで必須の欄が欠けていれば warning で名指しする。
 * 語調と文面は渡された形で見てから、変更の行そのものを読み込みと同じ形に直す（upgradeCard。書く行も、このあとの検査もこの形を使う）。
 */
function cardErrors(x: Card, c: Cockpit, rows: Rows, input: Input): { errors: string[]; warning?: string } {
  const head = cardHeadError(x)
  if (head) return { errors: [`カード ${x.id}: ${head}`] }
  const out: string[] = []
  const prev = c.cards.find((y) => y.id === x.id)
  const writing = !prev || x.rev > prev.rev
  const soft = writing && softError(`カード ${x.id}`, x, prev, CARD_PROSE)
  if (soft) out.push(soft + CARDS_GUIDE)
  out.push(...draftErrors(x, prev, input.lint[x.id]))
  const card = upgradeCard(x)
  // 返しの印は読むときは配列なら受ける（python の照合と同じ）が、書くときは return_id の形だけにする。
  const bad = [...badFields(card), ...(['from_returns', 'held_returns'] as const).filter((k) => Array.isArray(card[k]) && !card[k]!.every(returnId))]
  if (bad.length) out.push(`カード ${card.id}: ${bad.join('・')} の形が違う${CARDS_GUIDE}`)
  if (!bad.length) out.push(...linkErrors(card, prev))
  if (!has(rows.streams, card.stream)) out.push(`カード ${card.id}: 仕事 ${card.stream} が無い`)
  for (const t of card.tasks ?? []) {
    if (!has(rows.tasks, t)) out.push(`カード ${card.id}: タスク ${t} が無い`)
    // 窓口が結んだ別の仕事のタスクは残せる。担当が新しく結ぶのを断る。
    else if (input.lead && !c.cards.find((y) => y.id === card.id)?.tasks?.includes(t) && rows.tasks.find((row) => row.id === t)?.stream !== input.lead.stream)
      out.push(`カード ${card.id}: タスク ${t} は仕事 ${input.lead.stream} のタスクではありません`)
  }
  if (!has(rows.owners, card.owner)) out.push(`カード ${card.id}: 担当 ${card.owner} が無い`)
  if (!has(rows.requests, card.request_id)) out.push(`カード ${card.id}: 依頼 ${card.request_id} が無い`)
  // 前の形（tidy_op）は、帳簿にある値のまま書き戻すときだけ受ける（閉じる・既読にする）。新しく書くなら tidy_ops に並べる。
  if (card.tidy_op !== undefined && prev?.tidy_op !== card.tidy_op) out.push(`カード ${card.id}: tidy_op は前の形。tidy_ops: [${card.tidy_op}] で書く`)
  for (const n of tidyOpsOf(card))
    if (!input.log.ops.some((o) => o.op_id === n && o.type === 'tidy')) out.push(`カード ${card.id}: tidy_ops の ${n} は cockpit.user.json の整理・棚卸しの指示（type が tidy の操作）に無い`)
  if (tidyOpsOf(card).length && card.kind !== 'report') out.push(`カード ${card.id}: tidy_ops は結果の報告（kind: report）にだけ書く`)
  for (const e of card.elements ?? []) if (e.n < 1) out.push(`カード ${card.id}: 要素の番号は 1 から（${e.n}）`)
  out.push(...mapErrors(card, rows))
  const rev = revError(card, prev)
  if (rev) out.push(rev)
  if (writing && !rev && !bad.length) out.push(...contentErrors(card, rows, input))
  const miss = writing && card.state === 'open' && !bad.length && !out.length ? missingFields(card) : []
  return { errors: out, ...(miss.length > 0 && { warning: `カード ${card.id}: 必須の欄が欠けているので窓に出ない（${miss.map((m) => m.key).join('・')}）。30 分のうちに埋める${CARDS_GUIDE}` }) }
}

/** 要素のあるカードへの「これでよい」は、全部の要素に行き先を書いてから取り込む（一部だけタスクにして通るのを防ぐ。9.2）。 */
function appliedOpsErrors(ids: number[], rows: Rows, log: UserLog): string[] {
  const out: string[] = []
  for (const id of ids) {
    const o = log.ops.find((x) => x.op_id === id)
    // 無い op を先に消し込むと、あとで押された操作にその番号が付き、未反映の知らせから消える。
    if (!o) {
      out.push(`applied_ops の ${id} は cockpit.user.json に無い操作`)
      continue
    }
    const card = o.type === 'accept' ? rows.cards.find((x) => x.id === o.item_id) : undefined
    const miss = card ? unmappedElements(card) : []
    if (miss.length) out.push(`カード ${card!.id}: 「これでよい」の op ${id} を取り込む前に、要素 ${miss.join('・')} の行き先を element_map に書く（task・request・skip のどれか）`)
  }
  return out
}

/**
 * 書いたあとの反映済み（applied_ops）と、整理・棚卸しの指示の断り。指示は報告のカードと反映済みの印を同じ書き込みで持たせる（t163）。報告に並べた番号は
 * この書き込みで反映済みにし、報告の無い番号を反映済みにする書き込みと、反映済みの指示の報告を書き換えで無くす書き込みを断る。取り消した指示は報告なしで反映済みにしてよい。
 */
function tidyApplied(c: Cockpit, ch: Change, rows: Rows, x: Input): { applied: number[]; errors: string[] } {
  const { log } = x
  const errors: string[] = []
  const applied = [...new Set([...(c.applied_ops ?? []), ...(ch.applied_ops ?? []), ...(ch.cards ?? []).flatMap((y) => tidyOpsOf(y as Card))])]
  const undone = new Set(log.ops.filter((o) => o.type === 'undo' && o.undo_of != null).map((o) => o.undo_of!))
  // 指示とその取り消しは組で反映済みにする（片方だけ残ると、窓の合図が残った方を取り消しの組と見ずに窓口へ送る）。
  // 窓は猶予の 10 秒のうちしか指示を取り消させないので、組は必ず窓口が実行する前のもの。
  const undos = log.ops.filter((u) => u.type === 'undo' && log.ops.some((o) => o.op_id === u.undo_of && o.type === 'tidy'))
  const paired = new Set(undos.filter((u) => applied.includes(u.op_id) || applied.includes(u.undo_of!)).map((u) => u.undo_of!))
  for (const id of [...paired, ...undos.filter((u) => paired.has(u.undo_of!)).map((u) => u.op_id)]) if (!applied.includes(id)) applied.push(id)
  const reported = (xs: Card[]) => new Set([...xs, ...x.archive].filter((y) => y.kind === 'report').flatMap(tidyOpsOf))
  const [before, after] = [reported(c.cards), reported(rows.cards)]
  const was = new Set(c.applied_ops ?? [])
  for (const id of applied) {
    if (after.has(id) || undone.has(id) || log.ops.find((o) => o.op_id === id)?.type !== 'tidy') continue
    if (!was.has(id)) errors.push(`applied_ops の ${id} は整理・棚卸しの指示。結果の報告のカード（kind: report、tidy_ops に ${id}）を同じ書き込みで書く（何も無かったときも「見つけたもの 0 件」の報告。cockpit skill の references/tidy.md）`)
    else if (before.has(id)) errors.push(`整理・棚卸しの指示 ${id} の報告がこの書き込みで無くなる。報告のカードの tidy_ops に ${id} を残す`)
  }
  return { applied, errors }
}

/** 書いたあとの仕分けの位置（intake）と、その断り。結ばれていない発言をまたいで仕分けの位置を進めない（またぐと、その発言が仕分けの検査から消える）。 */
function intakeOf(c: Cockpit, ch: Change, rows: Rows, x: Input): { intake: Intake | undefined; errors: string[] } {
  if (!ch.intake) return { intake: c.intake, errors: [] }
  const intake = { ...c.intake, ...ch.intake }
  const ids = utteranceIds(x.utterances)
  const bound = new Set([...(intake.none ?? []), ...rows.requests.flatMap((r) => (r.utterances ?? []).map((u) => u.id))])
  const at = (id: string | undefined) => (id ? ids.indexOf(id) : -1)
  if (intake.through && at(intake.through) < 0) return { intake, errors: [`intake.through ${intake.through} が発言の記録に無い`] }
  for (const u of x.utterances) if (u.id && u.relay) bound.add(u.id)
  const skipped = ids.slice(at(c.intake?.through) + 1, at(intake.through) + 1).filter((id) => !bound.has(id))
  return { intake, errors: skipped.length ? [`intake.through を進める前に、発言 ${skipped.join('・')} を依頼か none に結ぶ`] : [] }
}

function backlogChecks(tasks: Map<string, TaskView>, cards: Card[], changed: Card[], warnings: string[]): string[] {
  const groups = new Map<string, { key: string; rows: TaskView[] }>()
  for (const row of tasks.values()) {
    for (const { provider, key, url } of issues(row.task.sources)) {
      if (provider !== 'backlog') continue
      const group = groups.get(url) ?? { key, rows: [] }
      group.rows.push(row)
      groups.set(url, group)
    }
  }
  const errors: string[] = []
  for (const [url, { key, rows }] of groups) {
    const match = new RegExp(`(?:^|[^A-Z0-9_])${key}(?![A-Z0-9_])`)
    // 同じ課題に触れた別の許可（本番への反映など）は数えない。
    const open = cards.filter((c) => {
      const text = [c.title, c.target, c.situation?.ask].join(' ')
      return c.kind === 'permit' && c.state !== 'done' && /処理済み|完了に/.test(text) && (issues([c.href ?? ''])[0]?.url === url || match.test(text))
    })
    if (open.length > 1 && open.some((c) => changed.some((x) => x.id === c.id)))
      errors.push(`Backlog ${key} の許可カードは1枚にまとめる（${open.map((c) => c.id).join('、')}）`)
    if (rows.some((r) => r.state !== 'ok')) continue
    const text = `Backlog照合 ${key}`
    const checked = rows.some(({ task }) => task.done?.some((d) =>
      typeof d !== 'string' && d.text === text && d.at && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(d.at) && Number.isFinite(Date.parse(d.at))))
    if (checked) continue
    const action = open.length ? `許可カード ${open[0]!.id} があるので追加しない`
      : `未更新なら「${key} を処理済みに更新しますか」の許可カードを1枚出す（kind: permit、stream、href に課題URL、situation.problem・situation.ask・target・effect・undo・fallback を書く）`
    warnings.push(`窓口は Backlog で ${key} の状態を確認する（${url}）。${action}。確認後にタスク ${rows[0]!.task.id} の done に {"text":"${text}","at":"確認日時（ISO 8601）"} を追記する`)
  }
  return errors
}

/** 書いたあとの帳簿全体の断り: 仕分けと待ち・仕事の形と担当・済んだ仕事の worker と担当・状況の文の古さ。返す streams は控え（status_basis）を押し直した仕事。 */
function ledgerErrors(c: Cockpit, next: Cockpit, ch: Change, x: Input, warnings: string[]): { errors: string[]; streams: Stream[] } {
  const before = judge(c, x.log, x.archive, x.now)
  // カードの承認で済になったタスクの待ちは、もう仕分けを求めない（窓と同じ判定。Astra 4 の中 2）。
  const doneBefore = new Set([...before.judged.values()].filter((t) => t.state === 'ok').map((t) => t.task.id))
  // 書いたあとの判定は、要る検査が出たときに 1 回だけ行い、検査どうしで同じものを見る。
  let judged: Judged | undefined
  const after = () => (judged ??= judge(next, x.log, x.archive, x.now))
  const errors = [
    ...waitSortErrors(before.read, asRead(next), x.utterances, x.notices, doneBefore),
    ...formErrors(c, next, ch, after),
    ...closeErrors(c, next, ch, x, after)
  ]
  if (next.tasks.some((t) => t.sources?.length)) {
    const { judged, read } = after()
    errors.push(...backlogChecks(judged, read.cards, ch.cards ?? [], x.lead ? [] : warnings))
  }
  // 相談役は状況の文を書けない。元の控えを残し、窓口が見直すまで古さの判定を保つ。
  // status を書いた時点の控えとは別に、担当だけが変えた直後の事実を記録する。
  if (x.lead && next.facts_since) {
    const result = after()
    const streams = next.streams.map((s) => {
      if (s.id !== x.lead?.stream) return s
      const prior = streamBasis(before.read, before.judged, before.views, s.id)
      const current = streamBasis(result.read, result.judged, result.views, s.id)
      if (same(prior, current) || !(same(prior, s.status_basis) || same(prior, s.lead_basis))) return s
      return { ...s, lead_basis: current }
    })
    return { errors, streams }
  }
  const basis = basisErrors(c, next, ch, after, warnings)
  return { errors: [...errors, ...basis.errors], streams: basis.streams }
}

/**
 * 変更を検査して、書いたあとの帳簿を返す。形・参照・版・依頼の欄・仕分けの位置のどれかが通らなければ next を返さず、理由を errors に並べる。
 * 必須の欄が欠けた確認依頼は書く（窓には出ず、窓口が 30 分のうちに埋める）が、warnings で名指しする。
 * 形の検査 → 種類ごとの検査 → 帳簿全体の検査 → 組み立ての順に見て、どの段でも断る理由があればそこで返す。
 * 外の検査（書式・先送り・Orca の Dispatch）は入出力の境界（window/write.ts）が行い、ここは input で結果だけを受ける。
 */
export function applyChange(c: Cockpit, change: unknown, input: ApplyInput = {}): WriteResult {
  const x: Input = {
    lead: input.lead ?? null,
    rulings: input.rulings ?? [], utterances: input.utterances ?? [], notices: input.notices ?? [], log: input.log ?? { ops: [] }, archive: input.archive ?? [],
    lint: input.lint ?? {}, defer: input.defer ?? {}, close: input.close ?? {}, now: input.now ?? Date.now()
  }
  if (!isObj(change)) return { errors: ['変更は JSON のオブジェクトで渡す'], warnings: [] }
  const shape = shapeErrors(c, change)
  if (shape.length) return { errors: shape, warnings: [] }
  const ch: Change = { ...change }
  if (ch.cards) ch.cards = ch.cards.map(({ by: _, ...card }) => {
    const old = c.cards.find((y) => y.id === card.id)
    return old?.by ? { ...card, by: old.by } : card
  })
  if (x.lead) {
    const errors = Object.keys(ch).filter((k) => !['cards', 'applied_ops'].includes(k)).map((k) => `相談役は ${k} を書けません。窓口に送ってください`)
    const own = (id: string) => c.cards.find((y) => y.id === id)?.stream === x.lead?.stream
    for (const card of ch.cards ?? [])
      if (card.stream !== x.lead.stream || (c.cards.some((y) => y.id === card.id) && !own(card.id)))
        errors.push(`カード ${card.id}: 仕事 ${x.lead.stream} のカードだけを書けます。stream は付け替えられません`)
    for (const id of [...(ch.applied_ops ?? []), ...(ch.cards ?? []).flatMap(tidyOpsOf)]) {
      const op = x.log.ops.find((o) => o.op_id === id)
      if (!op || !own(op.item_id)) errors.push(`applied_ops の ${id} は仕事 ${x.lead.stream} のカードへの操作ではありません`)
    }
    if (errors.length) return { errors, warnings: [] }
  }
  const stray = strayErrors(c, ch)
  if (stray.length) return { errors: stray, warnings: [] }
  const types = typeErrors(ch)
  if (types.length) return { errors: types, warnings: [] }

  const rows: Rows = {
    streams: upsert(c.streams, ch.streams ?? []), owners: upsert(c.owners ?? [], ch.owners ?? []), tasks: upsert(c.tasks, ch.tasks ?? []),
    requests: upsert(c.requests ?? [], ch.requests ?? []), cards: upsert(c.cards, ch.cards ?? [])
  }
  const kinds = [
    ...(ch.streams ?? []).flatMap((s) => streamErrors(s, c)),
    ...(ch.owners ?? []).flatMap((o) => ownerErrors(o, rows)),
    ...(ch.tasks ?? []).flatMap((t) => taskErrors(t, c, rows, x)),
    ...(ch.requests ?? []).flatMap((r) => requestErrors(r, c, rows, x)),
    ...staleMapErrors(c, ch, rows)
  ]
  // カードの検査は変更の行を読み込みと同じ形に直すので、カードを見るあとの検査（反映済み・整理の指示）より先に行う。
  const cards = (ch.cards ?? []).map((y) => cardErrors(y, c, rows, x))
  const warnings = cards.flatMap((y) => (y.warning ? [y.warning] : []))
  for (const card of ch.cards ?? []) {
    const old = c.cards.find((y) => y.id === card.id)
    // 承認に使う rev を保った変更でも、古い写しでの上書きは止める。
    const changed = !old || contentChanged(card, old)
    if (old && old.rev === card.rev && !same(upgradeCard({ ...old }), card)) card.write_seq = (old.write_seq ?? 0) + 1
    if (changed) {
      if (x.lead) card.by = x.lead.id
      else delete card.by
    }
  }
  const accepts = appliedOpsErrors(ch.applied_ops ?? [], rows, x.log)
  const tidy = tidyApplied(c, ch, rows, x)
  const intake = intakeOf(c, ch, rows, x)
  // push(...) で足さない（引数の数の上限を超える数の理由でも落ちないため）。
  const errors = [
    ...kinds,
    ...cards.flatMap((y) => y.errors),
    ...accepts,
    ...tidy.errors,
    ...intake.errors,
    ...(ch.unaffected ?? []).filter((id) => !rows.tasks.some((t) => t.id === id)).map((id) => `unaffected: タスク ${id} が無い`),
    ...(ch.intake?.notices_through && !x.notices.some((n) => n.id === ch.intake!.notices_through) ? [`intake.notices_through ${ch.intake.notices_through} が知らせの記録に無い`] : [])
  ]
  if (errors.length) return { errors, warnings }

  const next: Cockpit = {
    ...c, streams: rows.streams, tasks: rows.tasks, cards: rows.cards, ...(c.owners || ch.owners ? { owners: rows.owners } : {}), ...(c.requests || ch.requests ? { requests: rows.requests } : {}),
    ...(intake.intake ? { intake: intake.intake } : {}),
    ...(ch.main ? { main: withMain(c.main, ch.main) } : {}),
    ...(ch.workspace ? { workspace: { ...c.workspace, name: ch.workspace.name } } : {}),
    ...(c.asks || ch.asks ? { asks: upsert(c.asks ?? [], ch.asks ?? []) } : {}),
    applied_ops: tidy.applied
  }
  // Run だけの main を消したら、空の main を残さない（main の無い帳簿に戻す）。
  if (next.main && !Object.keys(next.main).length) delete next.main
  const ledger = ledgerErrors(c, next, ch, x, warnings)
  if (ledger.errors.length) return { errors: ledger.errors, warnings }
  next.streams = ledger.streams
  // 窓の合図は窓口の Run にだけ送る（R191）。Run の無い帳簿は、窓で押しても窓口に届かない。
  if (!RUN_ID(next.main?.run_id)) return { errors: ['main.run_id が無い。窓口の Run を { "main": { "run_id": "run_…" } } で一緒に書く（窓の合図は窓口の Run にだけ送る）'], warnings }
  // 形の外れた古い名前は、ほかの書き込みを止めずに名指しする（名前は見出しで、合図の届き先と違い、外れても知らせは失われない）。
  // ただし intake を初めて付ける書き込みは版 3 への移し替えに当たるので、migrate-v3 と同じく断る（Codex 43 必須 1）。
  const name = workspaceNameCheck(next.workspace?.name)
  if (name && !c.intake && next.intake) return { errors: [name.message], warnings }
  if (name) warnings.push(name.message)
  return { next, errors: [], warnings }
}

/** 窓口の種類。Orca の agent launch の --agent の名前（窓口を替える道具と、引き継ぎで新しい窓口を起こす hook が読む）。 */
export const MAIN_AGENTS = ['claude', 'antigravity', 'codex']
const MAIN_KEYS = ['run_id', 'agent', 'terminal']

function mainShape(v: unknown): boolean {
  if (!isObj(v) || !Object.keys(v).length || Object.keys(v).some((k) => !MAIN_KEYS.includes(k))) return false
  if (v.run_id !== undefined && !(v.run_id === null || RUN_ID(v.run_id))) return false
  if (v.agent !== undefined && !MAIN_AGENTS.includes(v.agent as string)) return false
  return v.terminal === undefined || v.terminal === '' || (typeof v.terminal === 'string' && /^term_\S+$/.test(v.terminal))
}

function withMain(main: Cockpit['main'], ch: NonNullable<Change['main']>): NonNullable<Cockpit['main']> {
  const { run_id: _, ...rest } = main ?? {}
  const run = ch.run_id === undefined ? main?.run_id : ch.run_id
  return { ...rest, ...(ch.agent !== undefined && { agent: ch.agent }), ...(ch.terminal !== undefined && { terminal: ch.terminal }), ...(run != null && { run_id: run }) }
}

export type SortRow = { id: string; title: string; tasks: string; last?: string }
export type MigrateV3 = { next: Cockpit; summary: string[]; /** 窓口が仕分ける古い依頼（済と照合できなかったもの）。 */ sort: SortRow[] }

/** 片付けた・済ませた・返事を決めた・話した・直しを頼んだ、の深田さんの操作。見てがこれ無しで閉じていたら「確認なしで閉じた」。 */
const USER_TOUCH = new Set(['decide', 'accept', 'sent', 'skip', 'delegate', 'talk', 'ack'])
/** 依頼を済と照合できる深田さんの返答。 */
const ANSWER = new Set(['decide', 'accept', 'sent', 'delegate'])

/**
 * 版 2 の帳簿を版 3 の形に移す（migrate-v3）。
 * - at の無いカードに created_at を写す
 * - 今ある依頼に legacy: true。結ばれたタスクが全部済で、結ばれたカードも全部閉じ、そのうち 1 枚以上に深田さんの返答
 *   （これでよい・決めた・済ませた・許して任せた、か resolved_by: user）が残るものだけ state を done にする（照合できたものだけ）。
 *   ほかは窓口が仕分ける一覧に出す
 * - intake.through: 発言に id があれば最後の行、無ければ空（id の無い行は仕分けの検査に入らない）
 * - resolved_at の無い閉じたカードに、操作 → created_at → at → 移し替えの時刻の順で補い、resolved_at_inferred を付ける
 * - 深田さんが片付けた印（resolved_by: user）も最後の版への操作も無いまま閉じた見てに closed_without_review を付ける
 *   （前の版に「これでよい」を押したあと、窓口が直して rev を上げ、そのまま閉じたものを含む）
 */
export function migrateV3(raw: Cockpit, log: UserLog, utterances: Utterance[], now: number): MigrateV3 {
  const c = structuredClone(raw)
  const summary: string[] = []
  const noAt = c.cards.filter((x) => !x.at && x.created_at)
  for (const x of noAt) upgradeCard(x)
  summary.push(`at を created_at から補った: ${noAt.map((x) => x.id).join('・') || 'なし'}`)

  const undone = new Set(log.ops.filter((o) => o.type === 'undo' && o.undo_of != null).map((o) => o.undo_of!))
  const opsOf = (x: Card) => log.ops.filter((o) => o.item_id === x.id && o.item_rev === x.rev && !undone.has(o.op_id) && o.type !== 'undo')
  // 版 2 の窓口は返答を反映するときに rev を上げていたので、返答はどの版に押したものでも数える。
  const answered = (x: Card) => x.resolved_by === 'user' || log.ops.some((o) => o.item_id === x.id && ANSWER.has(o.type) && !undone.has(o.op_id))
  const byId = new Map(c.tasks.map((t) => [t.id, t]))
  const closedNow: string[] = []
  const sort: SortRow[] = []
  for (const r of c.requests ?? []) {
    r.legacy = true
    if (r.state === 'done') continue
    const ts = (r.tasks ?? []).map((id) => byId.get(id)).filter((t): t is Task => !!t)
    const cards = c.cards.filter((x) => (x.tasks ?? []).some((t) => r.tasks?.includes(t)))
    if (ts.length && ts.every((t) => t.state === 'ok') && cards.every((x) => x.state === 'done') && cards.some(answered)) {
      r.state = 'done'
      closedNow.push(r.id)
      continue
    }
    // 移し替えは読み込みを通す前の中身を扱うので、Bash で書かれた形の違う done（数など）も通す。
    const last = [...ts.flatMap((t) => (Array.isArray(t.done) ? t.done : []).map((d) => (typeof d === 'string' ? undefined : d?.at))), ...cards.map((x) => x.resolved_at ?? x.at)]
      .filter((x): x is string => !!x).sort((a, b) => timeOf(a) - timeOf(b)).at(-1)
    sort.push({ id: r.id, title: r.title, tasks: ts.map((t) => `${t.id} ${t.state}`).join('・') || 'タスクなし', last })
  }
  summary.push(`依頼 ${(c.requests ?? []).length} 件に legacy を付けた。タスクとカードが全部済で深田さんの返答が残るので済にした: ${closedNow.join('・') || 'なし'}。窓口が仕分ける: ${sort.length} 件`)

  const ids = utteranceIds(utterances.filter((u) => !u.relay))
  c.intake = { through: ids.at(-1) ?? '', none: [] }
  summary.push(ids.length ? `仕分けの位置: ${ids.at(-1)}（それまでの発言は仕分け済みとする）` : '発言の記録に id が無いので、仕分けの位置は空（id の付いた発言から検査する）')
  if (!RUN_ID(c.main?.run_id)) summary.push('main.run_id が無い。窓口の Run を cockpit-write の { "main": { "run_id": "run_…" } } で書く（Run が無いと窓の合図が届かず、cockpit-write はほかの書き込みも断る）')

  const inferred: string[] = []
  const unreviewed: string[] = []
  for (const x of c.cards) {
    if (x.state !== 'done') continue
    if (!x.resolved_at) {
      x.resolved_at = log.ops.filter((o) => o.item_id === x.id && USER_TOUCH.has(o.type) && !undone.has(o.op_id)).at(-1)?.at ?? x.created_at ?? x.at ?? new Date(now).toISOString()
      x.resolved_at_inferred = true
      inferred.push(x.id)
    }
    if (x.kind === 'review' && x.resolved_by !== 'user' && !opsOf(x).some((o) => USER_TOUCH.has(o.type))) {
      x.closed_without_review = true
      unreviewed.push(x.id)
    }
  }
  summary.push(`resolved_at を補った閉じたカード: ${inferred.length} 件`, `深田さんの操作の無いまま閉じた見て: ${unreviewed.join('・') || 'なし'}`)
  return { next: c, summary, sort }
}

/** 検査を始める前に窓口が照合する行。 */
export type FactsRow = { id: string; title: string; before: string; after: string; why: string }
export type MigrateFacts = { next: Cockpit; rows: FactsRow[]; summary: string[] }

/** 帳簿の今の事実で、全部の仕事の状況の文の控え（status_basis）を押す。初めて作る帳簿（init）が使う。 */
export function withBasis(c: Cockpit, log: UserLog, archive: Card[], now: number): Cockpit {
  const { read, views, judged } = judge(c, log, archive, now)
  return { ...c, streams: c.streams.map((s) => ({ ...s, status_basis: streamBasis(read, judged, views, s.id) })) }
}

/** 済のタスクの next のうち、残りの確認らしい文。 */
const LEFTOVER = /確か|見る|待つ|次の/

/**
 * facts_since を書き、状況の文と済にした後の見直しの検査を始める（R204）。
 * カードは触らない（rev を上げると開いたカードに押された操作が旧版扱いになる。Astra 2 の 4）。仕事の status_basis は書かない
 * （照合する前の状況の文に控えを押さない。移し替えのあとの最初の書き込みで、窓口が文を照合して書き直す。Astra 3 の中 3）。
 */
export function migrateFacts(raw: Cockpit, log: UserLog, archive: Card[], now: number): MigrateFacts {
  if (raw.facts_since) throw new Error(`すでに事実から決める形（facts_since: ${raw.facts_since}）`)
  const next = structuredClone(raw)
  // 残りの確認らしい next を持つ済のタスクは next を空にする（残りの確認は別のタスクに移っていることを窓口が照合した。t122 の照合 2）。
  // ほかの済のタスクの next は残す（窓は済のタスクの next を出さない）。元の文は cockpit.v3.json に残る。
  const cleared = new Set<string>()
  for (const t of next.tasks) {
    if (t.state !== 'ok' || !t.next || !LEFTOVER.test(t.next)) continue
    cleared.add(t.id)
    t.next = ''
  }
  next.facts_since = new Date(now).toISOString()
  const { judged } = judge(next, log, archive, now)
  const WORD: Record<string, string> = { stop: '止まっている', run: '作業中', wait: '待ち', idle: '未着手', ok: '完了', open: '開いている' }
  const rows: FactsRow[] = []
  for (const t of raw.tasks) {
    const j = judged.get(t.id)
    if (!j) continue
    const before = WORD[t.state]!
    const after = `${WORD[j.state]}・${j.label}${j.done === 'card' ? '（カードの承認で済）' : ''}`
    const why: string[] = []
    if (t.state !== j.state) why.push(`手書きの ${t.state} が、事実から ${j.state} になる`)
    const day = t.state !== 'ok' && t.next ? /(\d{1,2})\/(\d{1,2})/.exec(t.next) : null
    if (day) why.push(`next に日付（${day[0]}）がある。その日にならないと確かめられないなら kind: date（on: ${new Date(now).getFullYear()}-${day[1]!.padStart(2, '0')}-${day[2]!.padStart(2, '0')}・what に確かめること）にする`)
    if (cleared.has(t.id)) why.push('済のタスクの next に残りの確認らしい文がある。移し替えで next を空にする（残っている確認があれば別のタスクにする）')
    if (j.done === 'card' && t.state !== 'ok') why.push('結んだ確認のカードが承認されているので済になる')
    if (!why.length) continue
    rows.push({ id: t.id, title: t.title, before, after, why: why.join('。') })
  }
  const live = judged.size - [...judged.values()].filter((x) => x.state === 'ok').length
  const summary = [
    `タスク ${raw.tasks.length} 件（済んでいない ${live} 件）のうち照合する行 ${rows.length} 件`,
    `仕事 ${raw.streams.filter((s) => s.form !== 'watch').length} 件の状況の文は、移し替えのあとの最初の書き込みで照合して書き直す（status_basis はまだ書かない）`,
    `済のタスク ${cleared.size} 件の next を空にした（済んだ事実は done[] に残る）`,
    'カードと操作の記録は変えていない（rev はそのまま）'
  ]
  return { next, rows, summary }
}

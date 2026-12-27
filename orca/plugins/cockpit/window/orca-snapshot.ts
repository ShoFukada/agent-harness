// 窓の常駐のプロセスが Orca から読む事実（OrcaSnapshot）と、その読み方（readSnapshot）。
// 1 回の読み直しは、Orca の一覧を読んだところと、Dispatch まで読み終えたところの 2 度、その時点でそろった値を丸ごと公開する（途中の値を見せない）。
import { issues } from '../src/issues.ts'
import { readTurns } from './turns.ts'
import type { Files } from '../src/store.ts'
import type { Ask, AutomationFact, AutomationRun, DispatchFact, OwnerLive, QuestionFact } from '../src/protocol.ts'
import { coworkIdle, coworkSessions } from '../src/state.ts'
import {
  carryLast, CHAT_HANDLE, chatHandles, coordinating, currentDispatches, failuresOf, liveChats, openQuestions, orcaAgents, orcaDispatches, ownerPaths, pluginProblem, questionFacts, readRuns, screenAsk, terminalPaths,
  type Failure, type OpenQuestion, type PsRow, type TaskLink, type WorkerShow
} from './orca-state.ts'
import { readStuckBand } from './undelivered.ts'
import type { AutomationRow, Orca, RepoRow } from './orca-cli.ts'

export function linkedIssue(row: PsRow | undefined, repos?: RepoRow[]) {
  if (!row?.linkedIssue || !Number.isSafeInteger(row.linkedIssue)) return
  const repo = repos?.find((r) => r.id === row.repoId)?.gitRemoteIdentity?.canonicalKey
  if (!repo?.startsWith('github.com/')) return
  return issues([`https://${repo}/issues/${row.linkedIssue}`])[0]?.url
}

export type OrcaSnapshot = {
  at: number
  error?: string
  pluginNote?: string
  ps: PsRow[]
  repos?: RepoRow[]
  terms: Map<string, string>
  /** 開いているチャットの相談の handle。 */
  chats: Set<string>
  owners: OwnerLive[]
  /** 案件の root → 一覧にいない担当の最初の Task → 今の作業場所。 */
  ownerPaths: Map<string, Map<string, string>>
  /** orca agent list を読めなかった。チャットが「無い」と言い切らないために持つ。 */
  ownersStale: boolean
  /** 見張る仕事の Bot（読めていなければ undefined）と、automation の id → 最後の実行（読んだときの lastRunAt を添える）。 */
  autos?: AutomationRow[]
  autoRuns: Map<string, { at: number | undefined; run: AutomationRun | null }>
  /** Orca が止まったチャットに残した理由（orca-state.ts の Failure）。 */
  failures: Record<string, Failure>
  /** 答えの無い orchestration の question（全案件）。 */
  questions: OpenQuestion[]
  /** 端末の画面から読んだ問い（「handle@止まった時刻」→ 問い）。読めなかった回は同じ停止の前の問いを使う。 */
  screens: Map<string, Ask>
  /** 案件の root → worker の記録の Dispatch の様子。読めなかった案件は前の回のまま。 */
  facts: Map<string, Record<string, DispatchFact | null>>
  /** 案件の root → タスクの id → 今の Dispatch。 */
  currents: Map<string, Record<string, string>>
  /** 案件の root → 答えの無い question のうちその案件に結んだもの。 */
  questionsBy: Map<string, QuestionFact[]>
  /** 案件の root → 一緒に作る仕事の担当の id → その担当の Run で終わっていない worker の Dispatch。 */
  coordinatingBy: Map<string, Record<string, string[]>>
  /** 案件の root → 窓口に届いていない知らせの帯（undelivered.ts）。その回に確かめられたものだけ。 */
  stuckBy: Map<string, string>
}

export const emptySnapshot = (): OrcaSnapshot => ({
  at: 0, ps: [], terms: new Map(), chats: new Set(), autoRuns: new Map(), owners: [], ownerPaths: new Map(), ownersStale: false, failures: {}, questions: [], screens: new Map(),
  facts: new Map(), currents: new Map(), questionsBy: new Map(), coordinatingBy: new Map(), stuckBy: new Map()
})

/**
 * 窓に渡す Bot の今。読んだ実行（cached、読んだときの lastRunAt を添える）が今の lastRunAt のものだけを前回として渡す
 * （読み直しに失敗したとき、前の実行を最新として出さない。Codex 3）。Orca に無い id は name の無い行。
 */
export function automationFact(id: string, a: AutomationRow | undefined, cached: { at: number | undefined; run: AutomationRun | null } | undefined): AutomationFact {
  if (!a) return { id }
  const fresh = cached !== undefined && cached.at === a.lastRunAt
  return { id, name: a.name, rrule: a.rrule, timezone: a.timezone, enabled: a.enabled, nextRunAt: a.nextRunAt, last: fresh ? cached.run ?? undefined : undefined, ...(a.lastRunAt && !fresh ? { lastUnread: true as const } : {}) }
}
export type SnapshotCache = {
  /** Orca のタスク → その Dispatch と、何の続きか。 */
  links: Map<string, TaskLink>
  /** Run → それを作った担当の handle。 */
  runsBy: Map<string, string | null>
  /** 閉じたと分かったチャットの相談（問い合わせ直さない）。 */
  closedChats: Set<string>
  lasts: Map<string, string>
}

export const emptyCache = (): SnapshotCache => ({ links: new Map(), runsBy: new Map(), closedChats: new Set(), lasts: new Map() })

export type SnapshotWs = { root: string; files: Files; warnings?: string[] }
export type SnapshotDeps<W extends SnapshotWs> = {
  dir?: string
  orca: Orca
  cache: SnapshotCache
  /** Orca の一覧を読み終えた時点の値を公開する。sync より前に呼ぶ（新しく見張る案件の行が先にそろうように）。 */
  publish: (s: OrcaSnapshot) => void
  sync: (ps: PsRow[]) => Promise<void>
  workspaces: () => Iterable<W>
}

export const agentsIn = (s: OrcaSnapshot, root: string, files: Files) => orcaAgents(root, s.ps, s.terms, files.cockpit, s.facts.get(root), s.currents.get(root), s.failures)

/** 案件ごとの CLI 呼び出しを同時に最大 4 案件まで進める。 */
async function eachWorkspace<T>(items: Iterable<T>, read: (item: T) => Promise<void>) {
  const queue = [...items].values()
  async function run() {
    for (const item of queue) await read(item)
  }
  await Promise.all(Array.from({ length: 4 }, run))
}

/** Orca を 1 回読む。prev は前の回で、読めなかった事実は前の回の値を引き継ぐ。 */
export async function readSnapshot<W extends SnapshotWs>(d: SnapshotDeps<W>, prev: OrcaSnapshot): Promise<OrcaSnapshot> {
  const { orca, cache } = d
  const next: OrcaSnapshot = { ...prev, facts: new Map(prev.facts), currents: new Map(prev.currents), questionsBy: new Map(prev.questionsBy) }
  try {
    const [rowsNow, tl, plugins, ags, repos] = await Promise.all([orca.ps(), orca.terminals(), orca.plugins().catch(() => undefined), orca.agents().catch(() => undefined), orca.repos().catch(() => undefined)])
    const terms = new Map(tl.map((t) => [`${t.tabId}:${t.leafId}`, t.handle]))
    if (d.dir) await readTurns(d.dir, rowsNow)
    const chats = new Set(await liveChats([...new Set([...prev.chats, ...chatHandles([...d.workspaces()].flatMap((ws) => ws.files.log.ops))])], orca.chatOpen, cache.closedChats))
    // 失敗の理由と答えの無い question は inbox にしかない。読めなければ前のまま（失敗の理由は文から推す）。
    const inbox = await orca.inbox?.().catch((e: Error) => void console.error(`inbox: ${e.message}`))
    Object.assign(next, {
      // 窓には深田さんの手が要るもの（承認待ち・入っていない・止まった）だけを出す。写しの入れ直しと開発用の読み込みは窓口の仕事（初見 8）。
      pluginNote: plugins && pluginProblem(plugins, true),
      owners: ags ? carryLast(ags, prev.owners) : prev.owners,
      ownersStale: !ags,
      ps: rowsNow, repos, terms, chats,
      ...(inbox && { failures: failuresOf(inbox), questions: openQuestions(inbox, prev.questions) }),
      screens: await readScreens(orca, rowsNow, terms, prev.screens),
      error: undefined
    })
  } catch (e) {
    next.error = 'Orca に繋がりません'
    console.error(`orca: ${(e as Error).message}`)
  }
  next.at = Date.now()
  d.publish({ ...next })
  next.facts = new Map(next.facts)
  next.currents = new Map(next.currents)
  next.questionsBy = new Map(next.questionsBy)
  next.ownerPaths = new Map(next.ownerPaths)
  await d.sync(next.ps)
  // 帳簿を読んだあとに読む（見張る仕事のある案件だけ問い合わせるため）。
  if (!next.error) Object.assign(next, await readAutomations(orca, d.workspaces(), next.autoRuns))
  // 1 回の読み直しの中では、同じ Dispatch の worker-show を案件ごとに問い合わせ直さない。
  const shown = new Map<string, Promise<WorkerShow | null>>()
  const showOnce = (id: string) => shown.get(id) ?? (shown.set(id, orca.show(id)), shown.get(id)!)
  const termAt = terminalPaths(next.ps, next.terms)
  const ended = new Set<string>()
  const stuck = new Map<string, string>()
  if (!next.error)
    // Map は root ごとに独立し、ended は追加のみ。全案件が終わってから質問を絞る。
    await eachWorkspace(d.workspaces(), async ws => {
      const c = ws.files.cockpit
      if (!c) return
      const chain = { tasks: orca.runTasks, link: orca.taskLink }
      try {
        if (!next.ownersStale) next.ownerPaths.set(ws.root, await ownerPaths(c, next.owners, termAt, chain, cache.links, showOnce))
      } catch (e) {
        console.error(`担当の作業場所: ${(e as Error).message}`)
      }
      try {
        const { current, status } = await currentDispatches(c, chain, cache.links)
        next.currents.set(ws.root, current)
        const facts = await orcaDispatches(c, showOnce, current, status)
        for (const fact of Object.values(facts)) {
          if (!fact) continue
          const path = fact.worktree ?? termAt.get(fact.terminal ?? '') ?? next.owners.find((a) => a.session === fact.session)?.worktree
          const url = linkedIssue(next.ps.find((r) => r.path === path), next.repos)
          if (url) fact.issueUrl = url
        }
        next.facts.set(ws.root, facts)
        next.questionsBy.set(ws.root, await questionFacts(c, ws.root, next.ps, next.questions, next.facts.get(ws.root)!, current, next.owners, showOnce, termAt, ended, next.ownerPaths.get(ws.root)))
      } catch (e) {
        console.error(`orchestration: ${(e as Error).message}`)
      }
      // 読めなければ readStuckBand が理由をログに出し、帯は出さない。
      const band = orca.runInbox && (await readStuckBand({ runInbox: orca.runInbox }, ws.root, c, Date.now(), ws.warnings))
      if (band) stuck.set(ws.root, band)
    })
  next.stuckBy = stuck
  if (ended.size) next.questions = next.questions.filter((q) => !ended.has(q.id))
  if (!next.error) next.coordinatingBy = await readCoordinating(orca, cache, next, d.workspaces())
  if (!next.error && !next.ownersStale) next.owners = await withLast(orca, cache, next, d.workspaces())
  return next
}

/**
 * 許可待ち・返事待ちの端末の問いを、画面の末尾から読む（AskUserQuestion は道具の欄に本文が無く、許可の確認は選択肢の文が画面にしか無い）。
 * 読めた問いは ps の行に足す（orca-state.ts の toAgent が使う）。チャットは画面を読めないので、読めなかったと出す。
 */
async function readScreens(orca: Orca, ps: PsRow[], terms: Map<string, string>, prev: Map<string, Ask>): Promise<Map<string, Ask>> {
  const next = new Map<string, Ask>()
  // 毎回読み直す（AskUserQuestion の 2 問目に進んでも止まった時刻は変わらない）。読めなかった回は、同じ停止の前の問いを使う。
  // 端末ごとに並べて読み、1 本が 15 秒待たせても他の端末の分を待たせない。
  await Promise.all(ps.flatMap((r) => r.agents).map(async (a) => {
    const handle = terms.get(a.paneKey)
    if ((a.state !== 'blocked' && a.state !== 'waiting') || !handle || !orca.screen) return
    const key = `${handle}@${a.stateStartedAt}`
    const ask = screenAsk(await orca.screen(handle).catch(() => []), a.state === 'blocked' ? 'permit' : 'question') ?? prev.get(key)
    if (ask) next.set(key, (a.screen = ask))
  }))
  return next
}

/** 見張る仕事のある案件があるときだけ automations を読み、前の実行から変わった（lastRunAt が進んだ）ものだけ最後の実行を読み直す。 */
async function readAutomations(orca: Orca, wss: Iterable<SnapshotWs>, prev: OrcaSnapshot['autoRuns']): Promise<Pick<OrcaSnapshot, 'autos' | 'autoRuns'>> {
  const ids = new Set([...wss].flatMap((ws) => (ws.files.cockpit?.streams ?? []).flatMap((s) => (s.form === 'watch' && s.watch ? [s.watch.automation] : []))))
  if (!ids.size || !orca.automations) return { autos: undefined, autoRuns: prev }
  const autos = await orca.automations().catch((e: Error) => void console.error(`automations: ${e.message}`))
  const autoRuns = new Map(prev)
  await Promise.all((autos ?? []).filter((a) => ids.has(a.id) && orca.automationRun && prev.get(a.id)?.at !== a.lastRunAt).map(async (a) => {
    const run = await orca.automationRun!(a.id).catch((e: Error) => void console.error(`automations runs: ${e.message}`))
    if (run !== undefined) autoRuns.set(a.id, { at: a.lastRunAt, run })
  }))
  return { autos: autos ?? undefined, autoRuns }
}

/**
 * 一緒に作る仕事の担当が worker を待っているか（担当の Run の worker-list）。
 * run-list を読めなければ覚えている Run で決める。Dispatch を読んだあとに呼ぶ（担当の handle を済んでいないタスクの Dispatch から引くため）。
 */
async function readCoordinating(orca: Orca, cache: SnapshotCache, s: OrcaSnapshot, wss: Iterable<SnapshotWs>): Promise<Map<string, Record<string, string[]>>> {
  const idle = [...wss].map((ws) => [ws, coworkIdle(ws.files.cockpit, { workers: agentsIn(s, ws.root, ws.files).workers, dispatches: s.facts.get(ws.root), current: s.currents.get(ws.root), owners: s.owners })] as const)
  const next = new Map<string, Record<string, string[]>>()
  if (idle.some(([, o]) => o.length) && orca.runs && orca.runWorkers) {
    await readRuns(orca.runs, cache.runsBy).catch((e: Error) => console.error(`run-list: ${e.message}`))
    const runWorkers = orca.runWorkers
    await eachWorkspace(idle, async ([ws, o]) => {
      if (o.length) next.set(ws.root, await coordinating(o, cache.runsBy, runWorkers, ws.files.cockpit?.main?.run_id))
    })
  }
  return next
}

/**
 * 一緒に作る仕事の担当がターンを終えたときの最後の返事（R128）。同じターン（session と updatedAt）は問い合わせ直さない（本文の無い返事も空として覚える）。
 * 読めなかった回は覚えず、次の読み直しで聞き直す。担当は Dispatch から引くこともあるので、Dispatch を読んだあとに呼ぶ。
 */
async function withLast(orca: Orca, cache: SnapshotCache, s: OrcaSnapshot, wss: Iterable<SnapshotWs>): Promise<OwnerLive[]> {
  if (!orca.chatLast) return s.owners
  const cowork = new Set([...wss].flatMap((ws) => coworkSessions(ws.files.cockpit, { workers: agentsIn(s, ws.root, ws.files).workers, dispatches: s.facts.get(ws.root), current: s.currents.get(ws.root) })))
  const next = new Map<string, string>()
  const out = await Promise.all(s.owners.map(async (a) => {
    if (a.state !== 'done' || !cowork.has(a.session)) return a
    const k = `${a.session}@${a.updatedAt}`
    const last = cache.lasts.get(k) ?? (await orca.chatLast!(`${CHAT_HANDLE}${a.session}`).then((x) => x ?? '', () => undefined))
    if (last === undefined) return a
    // 空の返事と時刻の無いターンは覚えず、次の読み直しで聞き直す（返事を読めないと返事待ちに倒すので、取り違えを長引かせない）。
    if (last && a.updatedAt !== undefined) next.set(k, last)
    return last ? { ...a, last } : a
  }))
  cache.lasts = next
  return out
}

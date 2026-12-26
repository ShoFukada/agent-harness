// 状態の CLI（window/state.ts）が出す窓口向けの報告。derive の結果から、hook とメインが読む検査（checks）と 1 行の要約を作る。
import { busyDispatch, isNewCard, isSynthetic, missingFields, stageOf, timeOf, unappliedOps, openTidyOps, UNDO_GRACE_MS, unmappedElements, type Card, type CardKind, type CardView, type Cockpit, type TaskShown, type TaskState, type UserLog, type Utterance } from './model.ts'
import type { StopReason } from './protocol.ts'
import { fmtDate, isOver } from './dates.ts'
import { NAME_MAX, ownerName, streamName, workerName, workspaceNameCheck } from './names.ts'
import { delegatedScopes } from './rulings-lookup.ts'
import { basisChanges, countedRow, countsText, currentDispatch, derive, openOutsideWaits, routeProblem, sortedForWaits, type Counts, type Derived, type DeriveOpts, type JobState, type OrcaFacts, type RequestState, type TaskView } from './state.ts'
import { unreflectedReturns, type AskUnreflected, type Unreflected } from './unreflected.ts'

/**
 * Orca のサイドバーの作業場所の状態。窓の「案件の今」と同じ判定から決め、窓口が orca worktree set でそろえる
 * （窓とサイドバーで同じ仕事が違う状態に見えないように）。私待ちは in-review にし、未読の印も付ける。
 */
export type OrcaStatus = 'todo' | 'in-progress' | 'in-review' | 'completed'
export const ORCA_STATUS: Record<JobState, OrcaStatus> = { mine: 'in-review', stopped: 'in-progress', working: 'in-progress', customer: 'in-progress', outside: 'in-progress', idle: 'todo', done: 'completed' }

/** 状態の CLI（window/state.ts）の出力。hook（periodic-reminder.sh）は workspace・overview・checks を読む。 */
export type StateReport = {
  workspace: string
  orca: 'ok' | 'skipped' | 'error'
  counts: Counts & { total: number }
  next?: { id: string; kind: CardKind; title: string; due?: string; step?: string }
  /** 私の番のカード（件数に数えるもの）を急ぐ順に。操作を重ね、Orca で止まった worker の詰まりを足したあと。desk の朝の見回りが読む。 */
  mine: { id: string; kind: CardKind; title: string; due?: string; step?: string }[]
  /** 順番待ち。 */
  standby: { id: string; title: string; after_card: string; step?: string }[]
  overdue: string[]
  /** 「担当と話す」を押して、同じ版のまま私の番に残っているカード（with は話し相手）。 */
  talking: { id: string; since: string; with: string }[]
  /** 見てで直しを頼み、直した版を待っているカード。 */
  fixing: string[]
  waiting: { id: string; who: string; what: string; since: string; remind_at?: string }[]
  /** orca は Orca のサイドバーに出す形（表示名・状態・未読の印）。担当の作業場所に当てる。 */
  jobs: { id: string; title: string; state: JobState; label: string; next?: string; orca: { display_name: string; status: OrcaStatus; unread: boolean } }[]
  /** dispatch は今の Dispatch の id（最初の Task から続きをたどった先。worker の無いタスクは null）。担当と hook はこれで今の Dispatch を引く。 */
  tasks: { id: string; title: string; state: TaskState; label: string; from: TaskShown['why']; dispatch: string | null }[]
  /** 依頼の帳簿の今（受けた順）。state は証拠から決めたもの。 */
  requests: { id: string; title: string; state: RequestState; legacy: boolean }[]
  workers: { task?: string; job?: string; state: string; stop?: StopReason }[]
  checks: {
    pending_ops: number
    lead_ops?: number[]
    /** 取り消しの猶予を過ぎ、窓口がまだ反映していない整理・棚卸しの指示の op_id。Stop の hook が、残したままターンを終えないよう差し戻す（t163）。 */
    unapplied_tidy: number[]
    /** 決めるのに「これは何か」など 5 欄が欠けたカード。 */
    missing_context: string[]
    /** 手作業を頼むのに、打つコマンドも手順も書いていない許す（manual）。 */
    empty_manual: string[]
    /** 催促の日を過ぎた顧客待ち（担当が「送る前」に催促の下書きを出す）。 */
    remind_due: string[]
    /** 仕事にも担当にもつながらない開いたカード。 */
    orphan_cards: string[]
    /** 成果物（href・links）が一時フォルダのファイルのままの、開いた見て・報告（artifact の URL か ~/orca-pages の HTML にして渡す）。 */
    local_deliverables: string[]
    intake: string[]
    missing_workers: string[]
    /** 進行中のタスクが無く、push の許すも開いておらず、push も一任されていない（hook が git を見て、残りがあれば push の許すを出させる）。 */
    push_check: boolean
    /** 進行中のタスクが無く、この案件の push が一任されている（hook が git を見て、残りがあれば窓口に自分で push させる。許すは出さない）。 */
    push_delegated: boolean
    plugin: string | null
    /** 「顧客｜案件」の形になっていない案件の名前（workspace.name、R165）と、窓口に流す 1 文。形が合っていれば null。hook は message をそのまま流す。 */
    workspace_name: { name: string; message: string } | null
    /** 済んでいない仕事で、状況の文（status、R188）が無いものの id。見張る仕事は除く（状況は Bot の前回の結果を窓が Orca から読む）。 */
    status_missing: string[]
    /** 状況の文が、書いたときの元の事実（status_basis）と食い違う仕事（R204）。changes は変わった事実（人が読む 1 行ずつ）。次の書き込みで書き直す。 */
    stale_status: { id: string; changes: string[] }[]
    /** 開いた相手・出来事の待ちがあるのに、待ちと照らしていない Orca の知らせ（notices.jsonl の n-…。待ちを始めた時刻より後のもの。R204）。 */
    unsorted_notices: string[]
    /** 読めていない経路。 */
    routes: string[]
    /** サイドバーで切れる長さの仕事・担当・タスクの名前（NAME_MAX を超える）。 */
    long_names: string[]
    /** 必須の欄が欠けて窓に出していない確認依頼（R46-4）。窓口が埋める。30 分を過ぎると窓の「抜けている」に出る。 */
    incomplete_cards: { id: string; missing: string[] }[]
    /** 発言と済の条件の欠けた依頼（移し替えのあとに受けた行）。 */
    incomplete_requests: { id: string; missing: string[] }[]
    /** 仕分けていない発言の id（R33）。窓口がそのターンのうちに依頼か none に結ぶ。 */
    unsorted: string[]
    /**
     * 済にし忘れたタスク。今の Dispatch が済んで Orca のタスクも終わったのに手書きの state が run のままのもの（id だけ）と、
     * 結んだカードが全部閉じたのに済でないもの（「t12（結んだカードが全部閉じた）」の形。closedCardTasks）。
     */
    stale_tasks: string[]
    /** 線を越えて動いていないタスク（R170）。hook は「task@since」ごとに最初の 1 回だけ窓口に流す（since は動くたびに変わる）。 */
    idle_tasks: { task: string; since: string; hours: number }[]
    /** 仕事（streams）に入っていない、済んでいないタスク。 */
    loose_tasks: string[]
    /** 5 段（STAGES）のどれにも寄せられない工程名の、済んでいないタスク（「t12（作る）」の形）。 */
    unknown_phase: string[]
    /** 形（form: delegate・cowork・watch）の書かれていない、済んでいない仕事（R51）。 */
    no_form: string[]
    /** watch（{ automation, targets, to }）の書かれていない見張る仕事（R152）。 */
    watch_missing: string[]
    /** watch の automation が Orca の automations に無い見張る仕事（「s3（4f1ce9db…）」の形）。Orca を読めなかったときは空。 */
    watch_unknown: string[]
    /** 「これでよい」の op が来ているのに、要素（elements）の行き先（element_map）が欠けたカードと欠けた番号（9.2）。 */
    unmapped_elements: { card: string; missing: number[] }[]
    /** 結ばれたタスクが全部済なのに、証拠の無い済の条件（done_when の番号、1 始まり）が残る依頼（9.4）。 */
    unproven: { request: string; when: number[] }[]
    /** 判断（rulings.jsonl）の affects に挙がったのに、reviewed_for にその判断の無いタスク（9.5）。 */
    affected_tasks: { ruling: string; task: string }[]
    /** カードの相談と質問の返しの記録にあって判断の記録か帳簿に入っていない返しと、保留の返し（設計 10.7 の 1）。 */
    unreflected_returns: (Unreflected | AskUnreflected)[]
    /** カードが片付いたのに Orca に残っている相談のタブ（10.7 の 8）。 */
    stale_consults: { id: string; terminal: string }[]
  }
  /** 全体の 1 行（hook が発言のたびにメインに流す）。 */
  overview: string
  /** ワークスペースのカードのコメント（orca worktree set --comment）。 */
  card: string
}

/** カードが片付いた（帳簿から消えたものも）のに、Orca に残っている相談のタブ。端末の一覧を読めていなければ言い切らない。 */
export function staleConsults(views: CardView[], log: UserLog, terminals: string[] | undefined): { id: string; terminal: string }[] {
  if (!terminals) return []
  const live = new Set(terminals)
  // 協議を取り消してもタブは閉じないので、取り消した記録の handle も探す。
  const status = new Map(views.map((v) => [v.card.id, v.status]))
  const out = new Map<string, { id: string; terminal: string }>()
  for (const o of log.ops)
    if (o.type === 'talk' && o.terminal && live.has(o.terminal) && (status.get(o.item_id) ?? 'closed') === 'closed')
      out.set(`${o.item_id}\n${o.terminal}`, { id: o.item_id, terminal: o.terminal })
  return [...out.values()]
}

/** 開いた相手・出来事の待ちがあるのに、まだ照らしていない知らせ（待ちを始めた時刻より後で、notices_through より後のもの）。待ちが無ければ空（Astra 3 の小 2）。 */
export function unsortedNotices(c: Cockpit, notices: Utterance[], done: Set<string>): string[] {
  const waits = openOutsideWaits(c, done)
  if (!waits.length) return []
  const from = Math.min(...waits.map((w) => w.from))
  const at = notices.findIndex((n) => n.id === c.intake?.notices_through)
  const seen = sortedForWaits(c)
  return notices.filter((n, i) => i > at && n.id && timeOf(n.at) >= from && !seen.has(n.id)).map((n) => n.id!)
}

export const CARDS_CLOSED = '結んだカードが全部閉じた'

/**
 * 結んだカード（tasks に持つカード。帳簿から退いたものも）が 1 枚以上あり、その全部が閉じたのに済でないタスク（t208）。12/6 の棚卸しで、
 * 深田さんが確認を済ませたページのタスクが 2 週間 open のまま残っていたため。judgeTasks が「着手できる」まで落ちたもの（開いたカード・
 * 解けていない wait・済んでいない after・worker の取り込み待ちや停止が無い）だけを見る。日付の待ちは日が来ても「確かめる日が来た」で
 * 出るので除く。worker の記録があるものは、Orca で今の Dispatch が終わっていると分かるときだけ出す（担当の受け取りとして読むものも）。
 */
export function closedCardTasks(d: Derived, facts: OrcaFacts | undefined): string[] {
  const cards = new Map<string, CardView[]>()
  for (const v of d.views) {
    if (isSynthetic(v.card.id)) continue
    for (const id of v.card.tasks ?? []) cards.set(id, [...(cards.get(id) ?? []), v])
  }
  const idle = (t: TaskView) => {
    if (!t.task.worker) return true
    const fact = facts?.dispatches?.[currentDispatch(t.task, facts) ?? '']
    return !!facts?.dispatches && (!fact || !busyDispatch(fact))
  }
  return [...d.tasks.values()]
    .filter((t) => t.state === 'run' && t.why === 'record' && !t.hold && t.task.wait?.kind !== 'date' && idle(t))
    .filter((t) => (cards.get(t.task.id) ?? []).length && cards.get(t.task.id)!.every((v) => v.status === 'closed'))
    .map((t) => `${t.task.id}（${CARDS_CLOSED}）`)
}

const INTAKE_GRACE_MS = 10 * 60_000
const PUSH_LATER_MS = 12 * 3_600_000
const CONTEXT_KEYS = ['what', 'now', 'how', 'gain', 'cost'] as const
const TMP = /^(file:\/\/)?(\/private)?\/(tmp|var\/folders)\//

export function report(c: Cockpit, log: UserLog, archive: Card[], facts: OrcaFacts | undefined, orcaState: StateReport['orca'], now: number, plugin?: string, opts: DeriveOpts & { leadTimes?: Record<number, number> } = {}): StateReport {
  const d = derive(c, log, archive, '', facts, now, opts)
  const tasks = [...d.tasks.values()]
  const running = tasks.filter((t) => t.why === 'working')
  const names = (xs: string[]) => (xs.length ? `（${xs.join(' / ')}）` : '')
  const mine = d.queue.filter(countedRow)
  const cards = mine.map(({ card, step }) => ({ id: card.id, kind: card.kind, title: card.title, due: card.due, ...(step && { step }) }))
  const next = cards[0]
  const intake = tasks.filter((t) => t.why === 'intake' && now - (t.settledAt ?? 0) >= INTAKE_GRACE_MS)
  const pushDelegated = delegatedScopes(opts.rulings ?? []).has('push')
  // 見張る仕事はタスクを持たないことが多く、仕事の今は「完了」になるので、済んだかでは絞らない。
  const watching = c.streams.filter((s) => s.form === 'watch')
  const pushOpen = c.cards.some((x) => x.kind === 'permit' && x.scope === 'push' && (x.state === 'open' || (x.resolved_option === 'later' && now - Date.parse(x.resolved_at ?? '0') < PUSH_LATER_MS)))
  const open = c.cards.filter((x) => x.state === 'open')
  const live = c.tasks.filter((t) => d.tasks.get(t.id)?.state !== 'ok')
  const undone = new Set(log.ops.filter((o) => o.type === 'undo' && o.undo_of != null).map((o) => o.undo_of!))
  const pending = unappliedOps(c, log)
  const leadOps = pending.filter((o) => (opts.leadTimes?.[o.op_id] ?? -Infinity) > now - 600_000).map((o) => o.op_id)
  return {
    workspace: c.workspace.name,
    orca: orcaState,
    counts: { ...d.counts, total: d.total },
    next,
    mine: cards,
    standby: d.standby.map(({ card, step }) => ({ id: card.id, title: card.title, after_card: card.after_card!, ...(step && { step }) })),
    overdue: d.queue.filter((r) => isOver(r.card.due, now)).map((r) => r.card.id),
    talking: d.talking.map((r) => ({ id: r.card.id, since: r.talking!.since, with: r.talking!.terminal ? 'カードの相談' : r.owner.title })),
    fixing: d.fixing.map((r) => r.card.id),
    waiting: d.waiting.map((r) => ({ id: r.card.id, who: r.card.awaiting?.who ?? '', what: r.card.awaiting?.what ?? r.card.title, since: r.card.awaiting?.since ?? '', remind_at: r.card.awaiting?.remind_at })),
    jobs: d.jobs.map((j) => ({ id: j.id, title: j.title, state: j.state, label: j.label, next: j.next, orca: { display_name: streamName({ title: j.title, form: c.streams.find((s) => s.id === j.id)?.form }), status: ORCA_STATUS[j.state], unread: j.state === 'mine' } })),
    tasks: tasks.map((t) => ({ id: t.task.id, title: t.task.title, state: t.state, label: t.label, from: t.why, dispatch: currentDispatch(t.task, facts) ?? null })),
    requests: d.requests.map((r) => ({ id: r.req.id, title: r.req.title, state: r.state, legacy: r.legacy })),
    workers: (facts?.workers ?? []).map((w) => ({ task: w.task, job: w.job, state: w.state, stop: w.stop })),
    checks: {
      pending_ops: pending.length - leadOps.length,
      ...(leadOps.length && { lead_ops: leadOps }),
      unapplied_tidy: openTidyOps(c, log).filter((o) => Date.parse(o.at) + UNDO_GRACE_MS <= now).map((o) => o.op_id),
      missing_context: open.filter((x) => x.kind === 'decide' && !isNewCard(x) && CONTEXT_KEYS.some((k) => !String(x.context?.[k] ?? '').trim())).map((x) => x.id),
      empty_manual: open.filter((x) => x.manual && !x.manual.command?.trim() && !x.manual.steps?.some((s) => s.trim())).map((x) => x.id),
      remind_due: d.waiting.filter((r) => r.card.awaiting?.remind_at && Date.parse(r.card.awaiting.remind_at) < now).map((r) => r.card.id),
      orphan_cards: open.filter((x) => x.kind !== 'inbox' && !x.stream && !x.owner && !x.tasks?.length).map((x) => x.id),
      local_deliverables: open.filter((x) => (x.kind === 'review' || x.kind === 'report') && [x.href, ...(x.links ?? []).map((l) => l.href)].some((h) => h && TMP.test(h))).map((x) => x.id),
      intake: intake.map((t) => t.task.id),
      missing_workers: tasks.filter((t) => t.why === 'missing').map((t) => t.task.id),
      push_check: !tasks.some((t) => t.state === 'run') && !pushOpen && !pushDelegated,
      push_delegated: !tasks.some((t) => t.state === 'run') && pushDelegated,
      plugin: plugin ?? null,
      workspace_name: workspaceNameCheck(c.workspace.name),
      status_missing: c.streams.filter((x) => x.form !== 'watch' && !x.status?.trim() && d.jobs.find((j) => j.id === x.id)?.state !== 'done').map((x) => x.id),
      stale_status: [...d.stale].map(([id, x]) => ({ id, changes: basisChanges(x.was, x.basis, d.tasks) })),
      unsorted_notices: unsortedNotices(c, opts.notices ?? [], new Set(tasks.filter((t) => t.state === 'ok').map((t) => t.task.id))),
      routes: (c.routes ?? []).map((r) => routeProblem(r, now)).filter((x): x is string => !!x),
      // 頭の語（一緒に｜・任せる｜・作業｜ など。R146）も含めて数える。サイドバーに出るのはその名前のため。
      long_names: [
        ...c.streams.filter((x) => !d.jobs.find((j) => j.id === x.id && j.state === 'done')).map((x) => [x.id, streamName(x)] as const),
        ...(c.owners ?? []).filter((o) => o.state !== 'done').map((o) => [o.id, ownerName(c, o)] as const),
        ...live.map((t) => [t.id, workerName(t.title)] as const)
      ].filter(([, name]) => [...name].length > NAME_MAX).map(([id, name]) => `${id}（${[...name].length} 字）`),
      incomplete_cards: d.incomplete.map((g) => ({ id: g.id, missing: missingFields(c.cards.find((x) => x.id === g.id)!).map((m) => m.key) })),
      incomplete_requests: d.requests.filter((r) => r.missing.length).map((r) => ({ id: r.req.id, missing: r.missing })),
      unsorted: d.unsorted.map((g) => g.id),
      idle_tasks: d.idle.map((x) => ({ task: x.task, since: x.since, hours: x.hours })),
      stale_tasks: [
        ...tasks.filter((t) => t.task.state !== 'ok' && t.why === 'intake' && facts?.dispatches?.[currentDispatch(t.task, facts) ?? '']?.taskStatus === 'completed').map((t) => t.task.id),
        ...closedCardTasks(d, facts)
      ],
      loose_tasks: live.filter((t) => !c.streams.some((s) => s.id === t.stream)).map((t) => t.id),
      unknown_phase: live.filter((t) => !stageOf(t.phase)).map((t) => `${t.id}（${t.phase}）`),
      no_form: d.jobs.filter((j) => j.state !== 'done' && !c.streams.find((s) => s.id === j.id)?.form).map((j) => j.id),
      watch_missing: watching.filter((s) => !s.watch).map((s) => s.id),
      watch_unknown: facts?.automations ? watching.filter((s) => s.watch && !facts.automations!.some((a) => a.id === s.watch!.automation)).map((s) => `${s.id}（${s.watch!.automation}）`) : [],
      unmapped_elements: c.cards
        .filter((x) => x.elements?.length && log.ops.some((o) => o.type === 'accept' && o.item_id === x.id && o.item_rev === x.rev && !undone.has(o.op_id)))
        .map((x) => ({ card: x.id, missing: unmappedElements(x) }))
        .filter((x) => x.missing.length),
      unproven: d.requests
        .filter((r) => r.state !== '済' && r.tasks.length && r.tasks.every((t) => t.state === 'ok') && r.covered.some((x) => !x))
        .map((r) => ({ request: r.req.id, when: r.covered.flatMap((x, i) => (x ? [] : [i + 1])) })),
      affected_tasks: (opts.rulings ?? []).flatMap((ru) => (ru.affects ?? [])
        .filter((id) => c.tasks.some((t) => t.id === id && !t.reviewed_for?.includes(ru.id)))
        .map((task) => ({ ruling: ru.id, task }))),
      unreflected_returns: unreflectedReturns(opts.marks ?? [...c.cards, ...archive], opts.rulings ?? [], opts.consults ?? [],
        opts.root ? { root: opts.root, threads: opts.asks ?? [], marks: opts.askMarks ?? [], log, applied: c.applied_ops ?? [] } : undefined),
      stale_consults: staleConsults(d.views, log, facts?.terminals)
    },
    overview: `全体: ${countsText(d.counts, d.total)}・話し中 ${d.talking.length}・顧客待ち ${d.waiting.length}・動いている worker ${running.length}${names(running.map((t) => t.task.title))}`,
    card: `${countsText(d.counts, d.total)}${next?.due ? `・最短 ${fmtDate(next.due)}` : ''}`
  }
}

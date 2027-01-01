// 常駐のプロセスとプラグインが使う Orca の入出力。HTTP サーバーは起動しない。
import { execFile } from 'node:child_process'
import path from 'node:path'
import type { AutomationRun, OwnerLive } from '../src/protocol.ts'
import { CHAT_HANDLE, PLUGIN_KEY, SHORT, type InboxMessage, type PluginRow, type PsRow, type RunPage, type RunTask, type RunWorker, type TaskLink, type WorkerShow } from './orca-state.ts'
import { RUN_INBOX_LIMIT, type RunMail } from './undelivered.ts'

export type TerminalRow = { handle: string; tabId: string; leafId: string }
/** orca automations list の 1 件のうち窓が使う欄。 */
export type AutomationRow = { id: string; name: string; rrule: string; timezone?: string; enabled: boolean; nextRunAt?: number; lastRunAt?: number }
/** 端末の一覧を読む上限。上限まで返ったら一覧が切れているかもしれないので、無い handle を「閉じた」と言い切らない。 */
export const TERMINAL_LIMIT = 500
export const MAILBOX_TITLE = '操縦席｜郵便受け'

export type RepoRow = { gitRemoteIdentity?: { canonicalKey: string } | null; id: string; path: string; browserProfileId?: string | null }
export type Orca = {
  repos(): Promise<RepoRow[]>
  browser(args: string[]): Promise<Record<string, unknown>>
  openDefault?(target: string): Promise<void>
  chrome(target: string): Promise<void>
  reveal?(): Promise<void>
  ps(): Promise<PsRow[]>
  terminals(): Promise<TerminalRow[]>
  plugins(): Promise<PluginRow[]>
  /** チャットも含めた全エージェント（orca agent list）。担当の今を出す。 */
  agents(): Promise<OwnerLive[]>
  /** orchestration worker-show --full。Dispatch が Orca に無ければ null。 */
  show(dispatch: string): Promise<WorkerShow | null>
  currentRun?(): Promise<string | undefined>
  /** orchestration task-list --run。Run のタスクと状態。 */
  runTasks(run: string): Promise<RunTask[]>
  /** orchestration dispatch-show --task。タスクの Dispatch と、それが何の続きか。 */
  taskLink(task: string): Promise<TaskLink>
  /** orchestration run-list --full の 1 ページ（新しい順）。Run と、それを作った担当の handle。 */
  runs?(cursor?: string): Promise<RunPage>
  /** orchestration worker-list --run --full。その Run の worker の Dispatch・状態・受け口とチャットのセッション（新しい順に全ページ）。 */
  runWorkers?(run: string): Promise<RunWorker[]>
  /** orchestration inbox の新しい 300 通。止まった理由（escalation の failureKind）と、答えの無い question を読む。 */
  inbox?(): Promise<InboxMessage[]>
  /** worktree のタブ（tabsOf）。窓からの質問のタブを題で探す（タブの題は --title で付けたまま残る）。 */
  tabs?(root: string): Promise<AskTabRow[]>
  /** チャットが Orca に開いているか（orca agent show の result.places が空でない）。無い session は false、読めなければ投げる。 */
  chatOpen?(handle: string): Promise<boolean>
  /** チャットの最後の返事の全文（orca agent show の lastAssistantMessage）。無ければ null、読めなければ投げる。 */
  chatLast?(handle: string): Promise<string | null>
  automations?(): Promise<AutomationRow[]>
  /** その automation の最後の実行（orca automations runs --limit 1）。まだ無ければ null。 */
  automationRun?(id: string): Promise<AutomationRun | null>
  /** 端末の今の画面の行（terminal read --screen）。AskUserQuestion の問いは画面にしか無い。 */
  screen?(terminal: string): Promise<string[]>
  send(terminal: string, text: string): Promise<void>
  /** 端末にキーをそのまま送る（terminal send の --enter 無し。改行は \r で送る）。端末の選択肢を窓から選ぶ。 */
  keys?(terminal: string, text: string): Promise<void>
  /** orchestration の問いに返事を送る（orchestration reply --id --from <郵便受け>）。 */
  reply?(from: string, id: string, body: string): Promise<void>
  /** orchestration の知らせを宛先（run:…・dispatch:…）に送る。Orca の注意書き（受け取りが遅れるなど）を返す。 */
  sendTo?(from: string, to: string, subject: string, body: string): Promise<string[]>
  /** チャットの会話に、深田さんの発言として文を送る（agent send）。作業中で順番待ちになったら true を返す。 */
  tell?(session: string, text: string): Promise<boolean>
  /** 窓口の Run に orchestration の知らせを送る（orchestration send --from <郵便受け> --to run:<id>）。Orca の注意書きを返す。 */
  notifyRun?(from: string, runId: string, subject: string, body: string): Promise<string[]>
  /** Run の受け口（run:<id>）宛ての新しい知らせ（orchestration inbox --terminal --full。既読にしない）。 */
  runInbox?(run: string): Promise<RunMail[]>
  /** 窓の郵便受け（AI を動かさない端末）をその worktree に作り、handle を返す。 */
  mailbox?(root: string): Promise<string>
  activate(root: string): Promise<void>
  switchTerminal(terminal: string): Promise<void>
  /** 端末を閉じる（orca terminal close）。答えの済んだ質問のタブを閉じる（R180）。 */
  closeTerminal?(terminal: string): Promise<void>
  openFile(root: string, abs: string, line?: number): Promise<void>
}

const openApp = (...args: string[]) =>
  new Promise<void>((resolve, reject) => execFile('/usr/bin/open', args, { timeout: 15_000 }, (err) => (err ? reject(err) : resolve())))

export function orcaCli(bin = 'orca', signal?: AbortSignal): Orca {
  // input は標準入力に渡す（深田さんの書いた文を引数にせず --body-file - で渡し、引用符・改行・「--」で始まる文でも壊さない）。
  const spawn = (args: string[], input?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      signal?.throwIfAborted()
      // 窓を立てた端末のタブを分割の起点にしない。
      const browser = args[0] === 'browser'
      const env = { ...process.env }
      if (browser) delete env.ORCA_TAB_ID
      const child = execFile(bin, [...args, '--json'], { signal, env, timeout: browser ? 60_000 : 15_000, maxBuffer: 64 << 20 }, (err, out) => {
        if (err?.killed) return reject(Object.assign(err, { code: 'ETIMEDOUT' }))
        let json: { ok?: boolean; result?: Record<string, unknown>; error?: { message?: string; code?: string } } | undefined
        try {
          json = JSON.parse(out)
        } catch {
          return reject(new Error(err?.message ?? 'orca の出力を読めません'))
        }
        if (err || json?.ok === false) return reject(Object.assign(new Error(json?.error?.message ?? err?.message ?? 'orca が失敗しました'), { code: json?.error?.code }))
        resolve(json?.result ?? {})
      })
      if (input !== undefined) {
        // 子が本文を読む前に終わると EPIPE が stdin に出て、拾わなければ窓のプロセスごと落ちる。失敗の理由は上の終わりの知らせが返す。
        child.stdin?.on('error', () => {})
        child.stdin?.end(input)
      }
    })
  // パネルが初回に Run の続きをまとめて引くと、同時に数百個の子プロセスが立ち得る。
  // 開いている間の要求には signal が付く。閉じた後は待っていた分も spawn の前で止める。
  const waiting: (() => void)[] = []
  let active = 0
  async function run(args: string[], input?: string) {
    if (!signal) return spawn(args, input)
    if (active >= 4) await new Promise<void>((resolve) => waiting.push(resolve))
    else active++
    try {
      return await spawn(args, input)
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
  return {
    ps: async () =>
      ((await run(['worktree', 'ps', '--limit', '500'])).worktrees as (PsRow & { hostId?: string })[]).filter((r) => !r.hostId || r.hostId === 'local').map((r) => ({
        worktreeId: r.worktreeId, path: r.path, parentWorktreeId: r.parentWorktreeId, repoId: r.repoId, isMainWorktree: r.isMainWorktree,
        displayName: r.displayName, comment: r.comment, linkedIssue: r.linkedIssue,
        agents: r.agents.map((a) => ({
          paneKey: a.paneKey, state: a.state, agentType: a.agentType, conversationName: a.conversationName,
          displayName: a.displayName, taskTitle: a.taskTitle, stateStartedAt: a.stateStartedAt, ...(a.turnStartedAt && { turnStartedAt: a.turnStartedAt }), interrupted: a.interrupted,
          hasLivePty: a.hasLivePty, mainAgent: a.mainAgent ? { outcome: a.mainAgent.outcome } : null, orcaSessionId: a.orcaSessionId ?? null,
          toolName: a.toolName ?? null, toolInput: a.toolInput ? a.toolInput.slice(0, SHORT) : null,
          lastAssistantMessage: (a.lastAssistantMessage ?? '').length <= SHORT ? a.lastAssistantMessage : null
        }))
      })),
    agents: async () => {
      type Listed = { orcaSessionId: string; kind: string; state: OwnerLive['state']; title?: string | null; worktreeId?: string; updatedAt?: number; turnStartedAt?: number }
      return ((await run(['agent', 'list'])).agents as Listed[]).map((a) => ({
        session: a.orcaSessionId, kind: a.kind === 'chat' ? 'chat' : 'terminal', state: a.state, title: a.title ?? undefined,
        // worktreeId は「リポジトリの id::パス」の形。開くのはパス。
        worktree: a.worktreeId?.split('::').slice(1).join('::') || undefined, updatedAt: a.updatedAt, ...(a.turnStartedAt && { turnStartedAt: a.turnStartedAt })
      }))
    },
    automations: async () =>
      ((await run(['automations', 'list'])).automations as AutomationRow[]).map(({ id, name, rrule, timezone, enabled, nextRunAt, lastRunAt }) => ({ id, name, rrule, timezone, enabled, nextRunAt, lastRunAt })),
    automationRun: async (id) => {
      type Run = { status: string; scheduledFor: number; outputSnapshot?: { content?: string } | null; error?: string | null; chatSessionId?: string | null }
      const r = ((await run(['automations', 'runs', '--id', id, '--limit', '1'])).runs as Run[])[0]
      return r ? { status: r.status, at: r.scheduledFor, content: r.outputSnapshot?.content ?? undefined, error: r.error ?? undefined, chat: r.chatSessionId ? `${CHAT_HANDLE}${r.chatSessionId}` : undefined } : null
    },
    terminals: async () =>
      ((await run(['terminal', 'list', '--limit', String(TERMINAL_LIMIT)])).terminals as TerminalRow[]).map(({ handle, tabId, leafId }) => ({ handle, tabId, leafId })),
    plugins: async () => {
      type Listed = PluginRow & { source?: { kind?: string; reference?: string | null; contentHash?: string | null } | null }
      const rows: (PluginRow & { kind?: string })[] = ((await run(['plugin', 'list'])).plugins as Listed[]).map(({ pluginKey, status, needsReconsent, isDev, source }) => ({
        pluginKey, status, needsReconsent, isDev, kind: source?.kind,
        source: source && { reference: source.reference, contentHash: source.contentHash }
      }))
      // フォルダから入れた操縦席だけ、今のフォルダの中身の hash を取る（入れた写しが古いかを見るため）。
      const mine = rows.find((r) => r.pluginKey === PLUGIN_KEY && !r.isDev && r.kind === 'local-path' && r.source?.reference)
      if (mine) mine.folderHash = ((await run(['plugin', 'inspect', mine.source!.reference!]).catch(() => ({}))) as { contentHash?: string }).contentHash ?? null
      return rows.map(({ kind: _kind, ...r }) => r)
    },
    show: (dispatch) =>
      run(['orchestration', 'worker-show', '--dispatch', dispatch, '--full']).then(
        (r) => r as WorkerShow,
        (e: Error & { code?: string }) => {
          if (e.code === 'dispatch_not_found') return null
          throw e
        }
      ),
    currentRun: async () => (await run(['orchestration', 'run-current'])).runId as string | undefined,
    runTasks: async (runId) => ((await run(['orchestration', 'task-list', '--run', runId])).tasks as RunTask[]).map(({ id, status, dispatchId }) => ({ id, status, dispatchId })),
    taskLink: async (task) => {
      const d = (await run(['orchestration', 'dispatch-show', '--task', task])).dispatch as { id?: string; follow_up_of_dispatch_id?: string | null; retry_of_dispatch_id?: string | null } | null
      // やり直し（retry_of）も続きとしてたどる。落ちた元の Dispatch を今の Dispatch と読むと、動いているやり直しを見落とす。
      return { dispatch: d?.id ?? null, followUpOf: d?.follow_up_of_dispatch_id ?? d?.retry_of_dispatch_id ?? null }
    },
    runs: async (cursor) => {
      const r = await run(['orchestration', 'run-list', '--full', '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])])
      const rows = (r.runs ?? []) as { id: string; coordinator_handle?: string | null }[]
      return { runs: rows.map((x) => ({ id: x.id, coordinator: x.coordinator_handle ?? null })), ...(typeof r.nextCursor === 'string' && { next: r.nextCursor }) }
    },
    runWorkers: async (runId) => {
      type Listed = { dispatchId: string; workerState: string; agentTerminalHandle?: string | null; resource?: { endpointIncarnation?: string | null } | null; projection?: { liveness?: { verdict?: string } | null } | null }
      const out: RunWorker[] = []
      let cursor: string | undefined
      // 1 ページは新しい 100 件。窓口の Run は担当の Dispatch が古いページに沈むので、続きも読む。
      for (let i = 0; ; i++) {
        // 途中で切った一覧を「worker はいない」と読ませない（読めなかった担当は返事待ちに倒れる）。
        if (i >= 20) throw new Error(`worker-list --run ${runId} が 20 ページで終わらない`)
        const r = await run(['orchestration', 'worker-list', '--run', runId, '--limit', '100', '--full', ...(cursor ? ['--cursor', cursor] : [])])
        for (const w of (r.workers ?? []) as Listed[]) {
          const inc = w.resource?.endpointIncarnation
          out.push({
            dispatchId: w.dispatchId, state: w.workerState, liveness: w.projection?.liveness?.verdict,
            ...(w.agentTerminalHandle && { handle: w.agentTerminalHandle }), ...(inc?.startsWith('structured:') && { session: inc.slice('structured:'.length) })
          })
        }
        const page = r.page as { hasMore?: boolean; nextCursor?: string } | undefined
        if (!page?.hasMore || !page.nextCursor) break
        cursor = page.nextCursor
      }
      return out
    },
    inbox: async () => ((await run(['orchestration', 'inbox', '--full', '--limit', '300'])).messages ?? []) as InboxMessage[],
    tabs: async (root) => tabsOf(await run(['terminal', 'list', '--worktree', `path:${root}`, '--include-visual-layouts']), root),
    chatLast: async (handle) => ((await run(['agent', 'show', handle])).places as { lastAssistantMessage?: string | null }[] | undefined)?.[0]?.lastAssistantMessage ?? null,
    chatOpen: (handle) =>
      run(['agent', 'show', handle]).then(
        (r) => Array.isArray(r.places) && r.places.length > 0,
        (e: Error & { code?: string }) => {
          if (e.code === 'agent_unknown') return false
          throw e
        }
      ),
    screen: async (terminal) => (((await run(['terminal', 'read', '--terminal', terminal, '--screen'])).terminal as { tail?: string[] } | undefined)?.tail ?? []),
    send: async (terminal, text) => void (await run(['terminal', 'send', '--terminal', terminal, '--text=' + text, '--enter'])),
    keys: async (terminal, text) => void (await run(['terminal', 'send', '--terminal', terminal, '--text', text])),
    reply: async (from, id, body) => void (await run(['orchestration', 'reply', '--id', id, '--from', from, '--body-file', '-'], body)),
    sendTo: async (from, to, subject, body) =>
      ((await run(['orchestration', 'send', '--from', from, '--to', to, '--type', 'status', '--subject', subject, '--body-file', '-'], body)).warnings as string[] | undefined) ?? [],
    // 本文をファイルで渡す口が無い。「--」で始まる文を旗と読まれないよう = でつなぐ。
    tell: async (session, text) => {
      const r = await run(['agent', 'send', '--id', `${CHAT_HANDLE}${session}`, `--text=${text}`]) as { status?: string; code?: string; message?: string; receipt?: { delivery?: string } }
      // チャットが断ったときも、コマンドは成功の形で返る。
      if (r.status !== 'accepted') throw Object.assign(new Error(r.message ?? 'チャットが受け取りませんでした'), { code: r.code })
      return r.receipt?.delivery === 'admitted_queued'
    },
    notifyRun: async (from, runId, subject, body) =>
      ((await run(['orchestration', 'send', '--from', from, '--to', `run:${runId}`, '--type', 'status', '--subject', subject, '--body-file', '-'], body)).warnings as string[] | undefined) ?? [],
    runInbox: async (id) => {
      const m = (await run(['orchestration', 'inbox', '--terminal', `run:${id}`, '--full', '--limit', String(RUN_INBOX_LIMIT)])).messages
      if (!Array.isArray(m)) throw new Error('inbox の結果に messages が無い')
      return m as RunMail[]
    },
    mailbox: async (root) => {
      const r = await run(['terminal', 'create', '--worktree', `path:${root}`, '--title', MAILBOX_TITLE, '--command', 'tail -f /dev/null'])
      const handle = (r.terminal as { handle?: string } | undefined)?.handle
      if (!handle) throw new Error('郵便受けの端末を作れませんでした')
      return handle
    },
    activate: async (root) => void (await run(['worktree', 'activate', '--worktree', `path:${root}`])),
    switchTerminal: async (terminal) => void (await run(['terminal', 'switch', '--terminal', terminal])),
    closeTerminal: async (terminal) => void (await run(['terminal', 'close', '--terminal', terminal])),
    openFile: async (root, abs, line) =>
      void (await run(['file', 'open', abs, '--worktree', `path:${root}`, '--focus', ...(line ? ['--line', String(line)] : [])])),
    repos: async () => {
      const { repos } = await run(['repo', 'list'])
      if (!Array.isArray(repos)) throw new Error('案件の一覧を取得できません')
      return repos
    },
    browser: (args) => run(['browser', ...args]),
    openDefault: (target) => openApp(target),
    chrome: (target) => openApp('-a', 'Google Chrome', target),
    reveal: () => openApp('-a', 'Orca')
  }
}

/**
 * worktree のタブ（題と、その中の繋がっている端末の handle）。loose は、題をタブ名ではなく端末の題（terminals[].title）から読んだもの。
 * 端末の題は中の Claude・シェルが書き換えうるので、題が合わなくても端末が無いとは言い切れない。
 */
export type AskTabRow = { title: string; handles: string[]; loose?: true }

/**
 * terminal list --include-visual-layouts の結果から、root の worktree のタブを抜く。visualLayouts（consult の live_thread と同じ読み方）を先に使い、
 * その worktree の layouts が無いとき（Orca を開き直したあと、画面がまだその worktree を開いていない）だけ、terminals[] の同じ worktree の端末を 1 つずつタブとして返す。
 */
export function tabsOf(list: unknown, root: string): AskTabRow[] {
  const rec = (n: unknown): n is Record<string, unknown> => typeof n === 'object' && n !== null && !Array.isArray(n)
  const terms = (n: unknown): string[] =>
    Array.isArray(n) ? n.flatMap(terms) : rec(n)
      ? [...(n.type === 'terminal' && typeof n.handle === 'string' && n.connected !== false ? [n.handle] : []), ...Object.values(n).flatMap(terms)]
      : []
  const tabs = (n: unknown): Record<string, unknown>[] =>
    Array.isArray(n) ? n.flatMap(tabs) : rec(n)
      ? [...(Array.isArray(n.tabs) ? (n.tabs as Record<string, unknown>[]) : []), ...Object.values(n).flatMap(tabs)]
      : []
  const here = (x: unknown): x is Record<string, unknown> => rec(x) && path.resolve(String(x.worktreePath ?? '/')) === path.resolve(root)
  const r = rec(list) ? list : {}
  const mine = (Array.isArray(r.visualLayouts) ? r.visualLayouts : []).filter(here)
  if (mine.length) return tabs(mine).filter((t) => typeof t.title === 'string').map((t) => ({ title: t.title as string, handles: [...new Set(terms(t.panes))] }))
  return (Array.isArray(r.terminals) ? r.terminals : [])
    .filter((t): t is Record<string, unknown> => here(t) && typeof t.title === 'string' && typeof t.handle === 'string' && t.connected !== false)
    .map((t) => ({ title: t.title as string, handles: [t.handle as string], loose: true as const }))
}

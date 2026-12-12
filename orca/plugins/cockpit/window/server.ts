// 操縦席の窓の常駐のプロセス。127.0.0.1 だけで待ち受けてページを配り、focus.json（パネルの worker が書く）と、
// 操縦席のあるワークスペースの .orca/ を見張って、変わったらページに SSE で送る。launchd が起動する（configuration.nix）。
import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, promises as fsp, watch, type FSWatcher } from 'node:fs'
import http from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { requestCards, type AskThread, type Card, type Cockpit, type ConsultMemo } from '../src/model.ts'
import type { clipDraft } from '../src/clip.ts'
import { draftLinter } from '../src/lint.ts'
import type { AutomationFact, AutomationRun, CockpitView, OwnerLive, WindowView } from '../src/protocol.ts'
import { returnedUtterances } from '../src/unreflected.ts'
import { CHAT_HANDLE, descendants, PLUGIN_KEY, SHORT, type InboxMessage, type PluginRow, type PsRow, type RunPage, type RunTask, type RunWorker, type TaskLink, type WorkerShow } from './orca-state.ts'
export { jobOf, stopReason, type PluginRow, type PsAgent, type PsRow } from './orca-state.ts'
import { createApi, HttpError } from './api.ts'
import { askTabs, type AskWs } from './ask-tabs.ts'
import { signals, type SignalWs } from './notify.ts'
import { agentsIn, automationFact, emptyCache, emptySnapshot, readSnapshot, type OrcaSnapshot } from './orca-snapshot.ts'
import { RUN_INBOX_LIMIT, type RunMail } from './undelivered.ts'
import { emptyFiles, loadFiles, readAskSent, readNotified, recordFirstSeen, recordTaskSeen, type Files } from '../src/store.ts'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const SERVED = new Set(['window/page.ts', 'src/controller.ts', 'src/controller-acts.ts', 'src/controller-asks.ts', 'src/controller-copy.ts', 'src/controller-ctx.ts', 'src/controller-nav.ts', 'src/controller-tidy.ts', 'src/dates.ts', 'src/model.ts', 'src/morph.ts', 'src/sanitize.ts', 'src/state.ts', 'src/style.ts', 'src/unreflected.ts', 'src/view.ts', 'src/window-view.ts', 'src/window-asks.ts', 'src/window-answer.ts', 'src/window-tidy.ts', 'src/window-parts.ts', 'src/markdown.ts', 'src/since.ts'])
/** カードの詳細に出す、相談で決まったことの件数（window-view.ts の consultHtml と同じ）。 */
const SHOWN_DECISIONS = 3
/** 窓に送る、質問 1 つの控えの節の数と 1 節の字数（長い答えを毎回の配信に載せない）。 */
const ASK_ENTRIES = 6
const ASK_TEXT = 6000
const ASK_FIRST = 200
/** 窓に送る片付いたカードの日数。古いものは cockpit.archive.json に移っている。 */
const CLOSED_DAYS = 14
/** ページが表示されている間に Orca の状態を確かめる間隔。プロセスが落ちた worker は Orca から知らせが来ないため。 */
const POLL_MS = 60_000
const REFRESH_GAP_MS = 5_000

export type TerminalRow = { handle: string; tabId: string; leafId: string }
/** orca automations list の 1 件のうち窓が使う欄。 */
export type AutomationRow = { id: string; name: string; rrule: string; timezone?: string; enabled: boolean; nextRunAt?: number; lastRunAt?: number }
/** 端末の一覧を読む上限。上限まで返ったら一覧が切れているかもしれないので、無い handle を「閉じた」と言い切らない。 */
export const TERMINAL_LIMIT = 500
export const MAILBOX_TITLE = '操縦席｜郵便受け'

export type Orca = {
  ps(): Promise<PsRow[]>
  terminals(): Promise<TerminalRow[]>
  plugins(): Promise<PluginRow[]>
  /** チャットも含めた全エージェント（orca agent list）。担当の今を出す。 */
  agents(): Promise<OwnerLive[]>
  /** orchestration worker-show --full。Dispatch が Orca に無ければ null。 */
  show(dispatch: string): Promise<WorkerShow | null>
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
  /** 既定のブラウザで開く。http(s) かどうかは呼ぶ側が確かめる。 */
  openUrl(url: string): Promise<void>
}

export function orcaCli(bin = 'orca'): Orca {
  // input は標準入力に渡す（深田さんの書いた文を引数にせず --body-file - で渡し、引用符・改行・「--」で始まる文でも壊さない）。
  const run = (args: string[], input?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = execFile(bin, [...args, '--json'], { timeout: 15_000, maxBuffer: 64 << 20 }, (err, out) => {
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
  return {
    ps: async () =>
      ((await run(['worktree', 'ps', '--limit', '500'])).worktrees as PsRow[]).map((r) => ({
        worktreeId: r.worktreeId, path: r.path, parentWorktreeId: r.parentWorktreeId, displayName: r.displayName, comment: r.comment,
        agents: r.agents.map((a) => ({
          paneKey: a.paneKey, state: a.state, agentType: a.agentType, conversationName: a.conversationName,
          displayName: a.displayName, taskTitle: a.taskTitle, stateStartedAt: a.stateStartedAt, interrupted: a.interrupted,
          hasLivePty: a.hasLivePty, mainAgent: a.mainAgent ? { outcome: a.mainAgent.outcome } : null, orcaSessionId: a.orcaSessionId ?? null,
          toolName: a.toolName ?? null, toolInput: a.toolInput ? a.toolInput.slice(0, SHORT) : null,
          lastAssistantMessage: (a.lastAssistantMessage ?? '').length <= SHORT ? a.lastAssistantMessage : null
        }))
      })),
    agents: async () => {
      type Listed = { orcaSessionId: string; kind: string; state: OwnerLive['state']; title?: string | null; worktreeId?: string; updatedAt?: number }
      return ((await run(['agent', 'list'])).agents as Listed[]).map((a) => ({
        session: a.orcaSessionId, kind: a.kind === 'chat' ? 'chat' : 'terminal', state: a.state, title: a.title ?? undefined,
        // worktreeId は「リポジトリの id::パス」の形。開くのはパス。
        worktree: a.worktreeId?.split('::').slice(1).join('::') || undefined, updatedAt: a.updatedAt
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
      const rows = ((await run(['plugin', 'list'])).plugins as Listed[]).map(({ pluginKey, status, needsReconsent, isDev, source }) => ({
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
    send: async (terminal, text) => void (await run(['terminal', 'send', '--terminal', terminal, '--text', text, '--enter'])),
    keys: async (terminal, text) => void (await run(['terminal', 'send', '--terminal', terminal, '--text', text])),
    reply: async (from, id, body) => void (await run(['orchestration', 'reply', '--id', id, '--from', from, '--body-file', '-'], body)),
    sendTo: async (from, to, subject, body) =>
      ((await run(['orchestration', 'send', '--from', from, '--to', to, '--type', 'status', '--subject', subject, '--body-file', '-'], body)).warnings as string[] | undefined) ?? [],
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
    openUrl: (url) =>
      new Promise<void>((resolve, reject) => execFile('/usr/bin/open', [url], { timeout: 15_000 }, (err) => (err ? reject(err) : resolve())))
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

/** 案件ごとの見張り（watcher・timer）と、合図（notify.ts）・質問のタブ（ask-tabs.ts）が案件に持つ様子。 */
export type Ws = SignalWs & AskWs & { watcher?: FSWatcher; timer?: ReturnType<typeof setTimeout> }

type Focus = { path?: string; agents_at?: number }

/**
 * カードの相談のタブを立てる（開いていれば前に出す）道具。返すのはタブの端末の handle。失敗は理由を message に持つ例外。
 * 渡さなければ、担当のいないカードも今どおり窓口に回す。
 */
export type Consult = (root: string, card: string) => Promise<string>
/** 窓からの質問のタブを立てる（開いていれば前に出して質問を送る）道具。返すのはタブの端末の handle。 */
export type AskCmd = (root: string, id: string, o: { card?: string; task?: string; stream?: string; question?: string }) => Promise<string>
/**
 * clip はテストで差し替える（既定は clip-draft を呼ぶ）。tailnetHosts は tailscale serve が HTTPS で渡す Host（例: mac.tail1234.ts.net）で、
 * その Host と Origin（https://<Host>）も許す。待ち受けは 127.0.0.1 のまま（serve が Mac の中から繋ぐ）。
 * pagesDir（既定は ~/orca-pages）と openPage（既定は Chrome で開く）はテストで差し替える。
 */
export type Options = { port: number; dir: string; orca: Orca; host?: string; clip?: typeof clipDraft; lint?: ReturnType<typeof draftLinter>; consult?: Consult; ask?: AskCmd; tailnetHosts?: string[]; pagesDir?: string; openPage?: (file: string) => Promise<void> }

/** COCKPIT_TAILNET_HOSTS（カンマ区切り）を読む。ホスト名[:ポート] の形でないものは捨てて理由を出す（ワイルドカードや URL を許す一覧に入れない）。 */
export function parseTailnetHosts(v: string | undefined): string[] {
  return (v ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean).flatMap((h) => {
    const m = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+)\.?(?::(\d{1,5}))?$/.exec(h)
    if (!m) {
      console.error(`COCKPIT_TAILNET_HOSTS: ホスト名の形でないので許さない: ${h}`)
      return []
    }
    // ブラウザは https の 443 を Host と Origin から省くので、設定の :443 も外す。
    return [m[5] && m[5] !== '443' ? `${m[1]}:${m[5]}` : m[1]!]
  })
}

/** nix-darwin の consult --card。標準出力の 1 行目が端末の handle、失敗は 0 以外の終了と標準エラーの理由。 */
export function consultCli(cmd: string): Consult {
  return (root, card) =>
    new Promise((resolve, reject) =>
      execFile(cmd, ['--card', root, card], { timeout: 60_000 }, (err, out, errOut) => {
        const handle = String(out).split('\n')[0]?.trim()
        if (!err && handle) return resolve(handle)
        const why = String(errOut).trim() || err?.message || 'consult が端末の handle を返しませんでした'
        reject(new Error(why.length > 300 ? `${why.slice(0, 300)}…` : why))
      })
    )
}

/** nix-darwin の consult --ask。標準出力の 1 行目が端末の handle、失敗は 0 以外の終了と標準エラーの理由（「窓口の会話が分かりません…」など）。 */
export function askCli(cmd: string): AskCmd {
  return (root, id, o) =>
    new Promise((resolve, reject) =>
      execFile(cmd, ['--ask', root, id, ...(o.card ? ['--on-card', o.card] : []), ...(o.task ? ['--on-task', o.task] : []), ...(o.stream ? ['--on-stream', o.stream] : []), ...(o.question ? [`--question=${o.question}`] : [])], { timeout: 60_000 }, (err, out, errOut) => {
        const handle = String(out).split('\n')[0]?.trim()
        if (!err && handle) return resolve(handle)
        // consult の理由の頭の「consult: 」は深田さんに要らないので外す。
        const why = (String(errOut).trim() || err?.message || 'consult が端末の handle を返しませんでした').replace(/^consult: /, '')
        reject(new Error(why.length > 300 ? `${why.slice(0, 300)}…` : why))
      })
    )
}

export function slimAsks(xs: AskThread[]): AskThread[] {
  return xs.map((a) => ({
    ...a,
    ...(a.first && { first: a.first.length > ASK_FIRST ? `${a.first.slice(0, ASK_FIRST)}…` : a.first }),
    ...(a.entries.length > ASK_ENTRIES && { omitted: a.entries.length - ASK_ENTRIES }),
    entries: a.entries.slice(-ASK_ENTRIES).map((e) => ({ ...e, text: e.text.length > ASK_TEXT ? `${e.text.slice(0, ASK_TEXT)}…` : e.text })),
    returns: a.returns.map((r) => ({
      return_id: r.return_id, ...(r.op !== undefined && { op: r.op }),
      decisions: (Array.isArray(r.decisions) ? r.decisions : []).filter((d) => typeof d?.text === 'string' && d.text.trim()).slice(0, 5).map((d) => ({ text: d.text }))
    }))
  }))
}

export function createServer(opts: Options) {
  const token = randomBytes(24).toString('base64url')
  const { orca } = opts
  let port = opts.port
  const wss = new Map<string, Ws>()
  /** Orca から読んだ事実（読み終えた回）。読み直しは丸ごと差し替える（orca-snapshot.ts）。 */
  let snap = emptySnapshot()
  const cache = emptyCache()
  /** 案件ごとの、質問 id を採って consult --ask を呼ぶ順番（同じ id を 2 つの質問に付けない）。 */
  const asking = new Map<string, Promise<unknown>>()
  /** 同じ案件の質問の処理（聞く・続けて聞く・窓口に返す・タブを閉じる）を 1 本の順番に並べる。 */
  const inQueue = <T>(root: string, fn: () => Promise<T>): Promise<T> => {
    const run = (asking.get(root) ?? Promise.resolve()).then(fn)
    asking.set(root, run.catch(() => undefined))
    return run
  }
  /** stallwatch が書く alerts.json の、Orca の監督の外で止まったもの。 */
  let alerts: string[] = []
  let focus: Focus = {}
  const clients = new Set<http.ServerResponse>()
  let poll: ReturnType<typeof setInterval> | undefined
  let focusWatcher: FSWatcher | undefined
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  let sendTimer: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let askSweep: ReturnType<typeof setInterval> | undefined
  // close() のあとに、Orca の返事を待っていた回が端末を閉じに進まないようにする。
  let stopped = false
  let refreshing: Promise<void> | undefined
  const jsCache = new Map<string, { mtime: number; code: string }>()
  const sig = signals({ orca, dir: opts.dir, broadcast })
  const asks = askTabs<Ws>({ orca, dir: opts.dir, workspaces: () => wss.values(), inQueue, reload, broadcast, stopped: () => stopped })

  const hasCockpit = (root: string) => !!wss.get(root)?.files.cockpit || existsSync(path.join(root, '.orca', 'cockpit.json'))

  /** Orca の前面に当たる行。前面が担当や worker の worktree（窓口の子・孫）なら、操縦席のある祖先。 */
  function followRoot(): string | undefined {
    const p = focus.path
    if (!p) return undefined
    const { ps } = snap
    const owner = ps.find((r) => !r.parentWorktreeId && hasCockpit(r.path) && descendants(ps, r).some((x) => x.path === p))
    return owner?.path ?? p
  }

  function autoFacts(c: Cockpit | undefined): AutomationFact[] | undefined {
    const ids = [...new Set((c?.streams ?? []).flatMap((s) => (s.form === 'watch' && s.watch ? [s.watch.automation] : [])))]
    const { autos } = snap
    if (!autos || !ids.length) return undefined
    return ids.map((id) => automationFact(id, autos.find((x) => x.id === id), snap.autoRuns.get(id)))
  }

  const workersOf = (root: string, files: Files) => agentsIn(snap, root, files).workers

  const lint = opts.lint ?? draftLinter()
  async function cockpitView(root: string | undefined, slim = false): Promise<CockpitView> {
    const ws = root ? wss.get(root) : undefined
    const files = ws?.files ?? emptyFiles()
    // 検査する文面は、送る帳簿と同じ時点のもの（lint は呼んだその場で文面を取り出す）。
    const drafts = lint(files.cockpit?.cards ?? [])
    const since = Date.now() - CLOSED_DAYS * 86_400_000
    // 依頼の今は証拠の「これでよい」が指すカードの版と、依頼に結ばれたカードで決めるので、表示の期間を過ぎても送る（CLI と窓で食い違わないように）。
    const proof = files.cockpit ? requestCards(files.cockpit, files.log) : new Set<string>()
    const recent = (x: Card) => x.state !== 'done' || !x.resolved_at || Date.parse(x.resolved_at) > since || proof.has(x.id)
    // 済んでいないタスクに結ばれたカードは、期間を過ぎても送る（タスクの詳細から開くため）。
    const live = new Set(files.cockpit?.tasks.filter((t) => t.state !== 'ok').map((t) => t.id))
    const tied = (x: Card) => !!x.tasks?.some((t) => live.has(t))
    const keep = (x: Card) => recent(x) || tied(x)
    const cockpit = slim && files.cockpit ? slimmed(files.cockpit, keep) : files.cockpit
    const archive = slim ? files.archive.filter((c) => Date.parse(c.resolved_at ?? '') > since || proof.has(c.id) || tied(c)) : files.archive
    return {
      state: !root ? 'no-workspace' : files.missing ? 'missing' : 'ok',
      root, cockpit, log: files.log, figures: files.figures, errors: files.errors,
      archive,
      workers: root ? workersOf(root, files) : [], dispatches: root ? snap.facts.get(root) : undefined, current: root ? snap.currents.get(root) : undefined, owners: snap.owners, ownersStale: snap.ownersStale || undefined,
      notifiedOp: root ? await readNotified(opts.dir, root) : 0, askSent: root ? await readAskSent(opts.dir).then((v) => v[root] ?? [], () => undefined) : undefined, signal: ws?.signal, handoff: files.handoff,
      // 仕分けの検査は intake の位置より後と結ばれていない行だけを見るので、本文は頭だけ送る。
      utterances: files.utterances.map((u) => ({ ...u, prompt: u.prompt?.slice(0, 80) })), firstSeen: files.firstSeen, taskSeen: files.taskSeen,
      returned: files.cockpit ? returnedUtterances(files.cockpit, files.rulings, files.consults, files.asks) : undefined,
      terminals: snap.at && !snap.error ? [...snap.terms.values(), ...snap.chats] : undefined, terminalsPartial: snap.terms.size >= TERMINAL_LIMIT || undefined,
      consults: consultsFor(files.consults, cockpit, archive), questions: root ? snap.questionsBy.get(root) : undefined, coordinating: root ? snap.coordinatingBy.get(root) : undefined, automations: autoFacts(files.cockpit),
      asks: slimAsks(files.asks), drafts: await drafts
    }
  }

  /**
   * 窓に送るカードの相談。送るカードのものだけにし、返しは窓が出す分（新しい返しから、選んだ案と決まったことの文を 3 件まで）に絞る
   * （返しは相談が書くので、知らない欄や長い返しを毎回の配信に載せない）。
   */
  function consultsFor(memos: ConsultMemo[], c: Cockpit | undefined, archive: Card[]): ConsultMemo[] {
    const ids = new Set([...(c?.cards ?? []), ...archive].map((x) => x.id))
    return memos.filter((m) => ids.has(m.card)).map((m) => {
      const out: ConsultMemo['returns'] = []
      let left = SHOWN_DECISIONS
      for (const x of [...m.returns].reverse()) {
        if (left <= 0) break
        const choice = typeof x.choice === 'string' && x.choice ? x.choice : undefined
        if (choice) left--
        const decisions = (Array.isArray(x.decisions) ? x.decisions : []).filter((d) => typeof d?.text === 'string' && d.text.trim()).slice(0, Math.max(left, 0)).map((d) => ({ text: d.text }))
        left -= decisions.length
        if (choice || decisions.length) out.unshift({ return_id: x.return_id, ...(choice && { choice }), decisions })
      }
      return { ...m, returns: out }
    })
  }

  /** 窓に送る量を減らす。片付いて日のたったカードと、タスクの済んだ作業の記録は画面に出さない。 */
  function slimmed(c: NonNullable<Files['cockpit']>, keep: (x: Card) => boolean): NonNullable<Files['cockpit']> {
    return { ...c, cards: c.cards.filter(keep), tasks: c.tasks.map(({ done: _d, sources: _s, ...t }) => t) }
  }

  async function windowView(): Promise<WindowView> {
    const { ps } = snap
    // ターンを終えたエージェントは、端末が開いたままでも動いているに数えない（済んだ worker が残るたびに数が増え、動いているものが読めなくなった。t176）。
    const live = ps.flatMap((r) => r.agents).filter((a) => a.hasLivePty !== false && a.state !== 'done').length
    const boards = await Promise.all([...wss.values()].filter((ws) => ws.files.cockpit || ws.files.errors.length).map((ws) => cockpitView(ws.root, true)))
    // Orca にある本線のうち、操縦席の無いもの（見ていない案件）。worker の worktree と、操縦席の窓のある本線は除く。
    const unseen = ps.filter((r) => !r.parentWorktreeId && !hasCockpit(r.path)).map((r) => ({ name: r.displayName?.trim() || path.basename(r.path), path: r.path }))
    return { focused: followRoot(), boards, unseen, live, errors: [snap.error, snap.pluginNote, ...alerts, ...[...wss.keys()].map((r) => snap.stuckBy.get(r))].filter((e): e is string => !!e) }
  }

  function broadcast(): void {
    if (!clients.size) return
    clearTimeout(sendTimer)
    sendTimer = setTimeout(async () => {
      const data = `data: ${JSON.stringify(await windowView())}\n\n`
      for (const res of clients) res.write(data)
    }, 30)
  }

  async function reload(ws: Ws): Promise<void> {
    ws.files = await loadFiles(ws.root, ws.files)
    // at の無い開いたカードは、ここで最初に見つけた時刻を覚え、抜けの 30 分を数える（常駐のプロセスだけが書く）。
    ws.files.firstSeen = await recordFirstSeen(ws.root, ws.files, Date.now()).catch((e: Error) => (console.error(`firstseen.json: ${e.message}`), ws.files.firstSeen))
    ws.files.taskSeen = await recordTaskSeen(ws.root, ws.files, Date.now()).catch((e: Error) => (console.error(`taskseen.json: ${e.message}`), ws.files.taskSeen))
  }

  function watchWs(ws: Ws): void {
    if (ws.watcher) return
    try {
      ws.watcher = watch(path.join(ws.root, '.orca'), { recursive: true }, () => {
        clearTimeout(ws.timer)
        ws.timer = setTimeout(() => void reload(ws).then(() => sig.auto(ws)).then(broadcast, (e) => console.error(e)), 80)
      })
      ws.watcher.on('error', () => {
        ws.watcher?.close()
        ws.watcher = undefined
      })
    } catch {
      // .orca がまだ無い。次に Orca の状態を確かめたときにもう一度見張る。
    }
  }

  /** 見張る案件を Orca の本線の行に合わせる。 */
  async function sync(ps: PsRow[]): Promise<void> {
    const want = new Set(ps.filter((r) => !r.parentWorktreeId && hasCockpit(r.path)).map((r) => r.path))
    for (const [root, ws] of wss)
      if (!want.has(root)) {
        ws.watcher?.close()
        clearTimeout(ws.timer)
        clearTimeout(ws.signalTimer)
        wss.delete(root)
      }
    await Promise.all([...want].map(async (root) => {
      let ws = wss.get(root)
      if (ws?.watcher) return
      ws ??= { root, files: emptyFiles() }
      wss.set(root, ws)
      watchWs(ws)
      await reload(ws)
      // 見張り始めた案件にも、猶予の過ぎた未送の操作があれば合図を送る（起動し直したときに取りこぼさない）。
      sig.soon(ws)
    }))
  }

  async function readAlerts(): Promise<void> {
    let next: string[] = []
    try {
      const d = JSON.parse(await fsp.readFile(path.join(opts.dir, 'alerts.json'), 'utf8')) as { alerts?: { text?: unknown }[] }
      next = (d.alerts ?? []).map((a) => a.text).filter((t): t is string => typeof t === 'string').map((t) => `止まっている: ${t}`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return void console.error(`alerts.json: ${(e as Error).message}`)
    }
    if (next.join('\n') === alerts.join('\n')) return
    alerts = next
    broadcast()
  }

  /**
   * Orca を読み直す（readSnapshot が、そろった値を 2 度に分けて公開する）。読んでいるあいだに開いたチャットの相談（talk）は、公開したあとも残す。
   */
  function refreshOrca(): Promise<void> {
    return (refreshing ??= (async () => {
      const base = snap
      const publish = (next: OrcaSnapshot) => {
        const opened = [...snap.chats].filter((h) => !base.chats.has(h))
        snap = opened.length ? { ...next, chats: new Set([...next.chats, ...opened]) } : next
      }
      publish(await readSnapshot({ orca, cache, publish, sync, workspaces: () => wss.values() }, base))
      broadcast()
    })().finally(() => {
      refreshing = undefined
    }))
  }

  const background = () => void refreshOrca().catch((e) => console.error(`refresh: ${(e as Error).message}`))

  function refreshSoon(): void {
    if (!clients.size || refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      if (clients.size) background()
    }, Math.max(0, snap.at + REFRESH_GAP_MS - Date.now()))
  }

  async function readFocus(): Promise<void> {
    let next: Focus = {}
    try {
      next = JSON.parse(await fsp.readFile(path.join(opts.dir, 'focus.json'), 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`focus.json: ${(e as Error).message}`)
      return
    }
    const moved = next.path !== focus.path
    const agents = next.agents_at !== focus.agents_at
    focus = next
    if (moved) broadcast()
    if (agents) {
      refreshSoon()
      // メインが作業中で合図を待たせていたら、入力待ちになったかを確かめて送る。
      for (const ws of wss.values()) if (ws.signal) sig.soon(ws)
    }
  }

  function startPolling(): void {
    if (poll) return
    background()
    poll = setInterval(background, POLL_MS)
  }
  function stopPolling(): void {
    clearInterval(poll)
    clearTimeout(refreshTimer)
    poll = undefined
    refreshTimer = undefined
  }

  const tailnet = opts.tailnetHosts ?? []
  const hosts = () => [`127.0.0.1:${port}`, `localhost:${port}`, ...tailnet]
  const origins = () => [`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...tailnet.map((h) => `https://${h}`)]
  const tokenOk = (got: unknown) =>
    typeof got === 'string' && got.length === token.length && timingSafeEqual(Buffer.from(got), Buffer.from(token))

  function page(): string {
    return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="cockpit-token" content="${token}"><title>操縦席</title></head><body><script type="module" src="/window/page.ts"></script></body></html>`
  }

  async function js(rel: string): Promise<string> {
    const file = path.join(PLUGIN, rel)
    const mtime = (await fsp.stat(file)).mtimeMs
    const hit = jsCache.get(rel)
    if (hit?.mtime === mtime) return hit.code
    const code = stripTypeScriptTypes(await fsp.readFile(file, 'utf8'))
    jsCache.set(rel, { mtime, code })
    return code
  }

  async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    let size = 0
    const chunks: Buffer[] = []
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > 64 * 1024) throw new HttpError(413, '大きすぎます')
      chunks.push(c as Buffer)
    }
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new HttpError(400, 'JSON のオブジェクトを送ってください')
    return v as Record<string, unknown>
  }

  function knownWs(root: unknown): Ws {
    const ws = typeof root === 'string' ? wss.get(root) : undefined
    if (!ws) throw new HttpError(409, '表示中のワークスペースが変わりました。もう一度押してください')
    return ws
  }

  /** 窓のブラウザが開いていない間も、質問のタブを閉じるために案件の一覧を Orca から読んで見張る（開いている間は読み直しの見張りが読む）。 */
  let ticking: Promise<void> | undefined
  function sweepTick(now = Date.now()): Promise<void> {
    return (ticking ??= (async () => {
      if (!clients.size) {
        // 読み直しの途中なら終えてから読む（読み直しの公開が、ここで差し替えた行を古い行で上書きしないように）。
        await refreshing?.catch(() => undefined)
        const at = snap.at
        const rows = await orca.ps()
        if (stopped) return
        // 読むあいだに読み直しが始まった・済んだなら、この古い行で見張る案件を減らさない。
        if (!refreshing && snap.at === at) {
          snap = { ...snap, ps: rows }
          await sync(rows)
        }
      }
      if (stopped) return
      await asks.resend().catch((e: Error) => console.error(`質問のタブへの送り直し: ${e.message}`))
      if (!stopped) await asks.sweep(now)
    })().finally(() => (ticking = undefined)))
  }

  const liveTerminal = (t: string | null | undefined): t is string => !!t && (t.startsWith(CHAT_HANDLE) ? snap.chats.has(t) : [...snap.terms.values()].includes(t))

  const api = createApi({
    opts, snap: () => snap, knownWs, cockpitView, broadcast, background, reload, inQueue, liveTerminal, sig, asks,
    stale: () => !!refreshing || Date.now() - snap.at > REFRESH_GAP_MS,
    refresh: refreshOrca,
    openedChat: (handle) => {
      cache.closedChats.delete(handle)
      snap = { ...snap, chats: new Set([...snap.chats, handle]) }
    }
  })

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, type: string, text: string) => {
      res.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"
      })
      res.end(text)
    }
    const json = (status: number, v: unknown) => reply(status, 'application/json; charset=utf-8', JSON.stringify(v))
    // 名前を 127.0.0.1 に向けた別のサイト（DNS rebinding）からの要求を断る。
    if (!hosts().includes(req.headers.host ?? '')) return json(403, { error: 'host が違います' })
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`)

    if (req.method === 'GET') {
      if (url.pathname === '/') return reply(200, 'text/html; charset=utf-8', page())
      if (url.pathname === '/favicon.ico') return reply(204, 'image/x-icon', '')
      const rel = url.pathname.slice(1)
      if (SERVED.has(rel)) return reply(200, 'text/javascript; charset=utf-8', await js(rel))
      if (url.pathname === '/events') {
        if (!tokenOk(url.searchParams.get('token'))) return json(403, { error: 'トークンが違います' })
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        req.socket.setTimeout(0)
        clients.add(res)
        req.on('close', () => {
          clients.delete(res)
          if (!clients.size) stopPolling()
        })
        res.write(`data: ${JSON.stringify(await windowView())}\n\n`)
        startPolling()
        return
      }
      return json(404, { error: 'ありません' })
    }

    const name = url.pathname.startsWith('/api/') ? url.pathname.slice(5) : ''
    if (req.method !== 'POST' || !Object.hasOwn(api, name)) return json(404, { error: 'ありません' })
    if (!origins().includes(req.headers.origin ?? '')) return json(403, { error: 'origin が違います' })
    if (!tokenOk(req.headers['x-cockpit-token'])) return json(403, { error: 'トークンが違います' })
    if (!String(req.headers['content-type']).startsWith('application/json')) return json(415, { error: 'JSON で送ってください' })
    try {
      return json(200, await api[name]!(await body(req)))
    } catch (e) {
      const err = e as Error & { code?: string; status?: number }
      const status = err instanceof HttpError ? err.status : err.code === 'conflict' ? 409 : err.code === 'invalid_params' ? 400 : err instanceof SyntaxError ? 400 : 500
      if (status === 500) console.error(err)
      return json(status, { error: err.message })
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e)
      if (!res.headersSent) res.writeHead(500).end()
    })
  })

  return {
    token,
    async listen(): Promise<number> {
      await fsp.mkdir(opts.dir, { recursive: true })
      // focus.json は rename で置き換わるので、ファイルではなく置き場所を見張る。
      focusWatcher = watch(opts.dir, (_ev, name) => {
        if (name === 'alerts.json') return void readAlerts()
        if (name !== 'focus.json') return
        clearTimeout(focusTimer)
        focusTimer = setTimeout(() => void readFocus(), 30)
      })
      // 見張れないとき（ファイルの見張りの上限など）も、常駐のプロセスは落とさず、前面の切り替えだけを止める。
      focusWatcher.on('error', (e) => console.error(`focus.json を見張れません: ${e.message}`))
      await readFocus()
      await readAlerts()
      await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? '127.0.0.1', resolve))
      port = (server.address() as { port: number }).port
      askSweep = setInterval(() => void sweepTick().catch((e) => console.error(`質問のタブ: ${(e as Error).message}`)), POLL_MS)
      return port
    },
    /** 答えの済んだ質問のタブを閉じる（常駐のプロセスが POLL_MS ごとに呼ぶ。試験は時刻を渡して呼ぶ）。 */
    sweepAsks: sweepTick,
    async close(): Promise<void> {
      stopped = true
      clearInterval(askSweep)
      // 回っている回の sync が作った見張りも、下で閉じる。
      await ticking?.catch(() => undefined)
      stopPolling()
      focusWatcher?.close()
      for (const t of [focusTimer, sendTimer, refreshTimer]) clearTimeout(t)
      for (const ws of wss.values()) {
        ws.watcher?.close()
        clearTimeout(ws.timer)
        clearTimeout(ws.signalTimer)
      }
      for (const res of clients) res.end()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

if (import.meta.main) {
  const dir = process.env.COCKPIT_DIR ?? path.join(os.homedir(), 'Library/Application Support/cockpit')
  const port = Number(process.env.COCKPIT_PORT ?? 47231)
  const cmd = process.env.COCKPIT_CONSULT_CMD ?? path.join(os.homedir(), '.config/nix-darwin/claude/bin/consult')
  const tailnetHosts = parseTailnetHosts(process.env.COCKPIT_TAILNET_HOSTS)
  const s = createServer({ port, dir, orca: orcaCli(process.env.COCKPIT_ORCA ?? 'orca'), consult: consultCli(cmd), ask: askCli(cmd), tailnetHosts })
  s.listen().then((p) => console.error(`cockpit window: http://127.0.0.1:${p}${tailnetHosts.map((h) => `  https://${h}`).join('')}`))
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void s.close().then(() => process.exit(0)))
}

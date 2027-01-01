// 全案件の帳簿と Orca の事実。窓と worker がそれぞれ持ち、書き込みの必要な仕事は常駐側だけが渡す。
import { existsSync, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { requestCards, type AskThread, type Card, type Cockpit, type ConsultMemo } from '../src/model.ts'
import { draftLinter } from '../src/lint.ts'
import type { AutomationFact, CockpitView, WindowView } from '../src/protocol.ts'
import { returnedUtterances } from '../src/unreflected.ts'
import { emptyFiles, loadFiles, readAskSent, readNotified, type Files } from '../src/store.ts'
import { resolveWorkspace, workspaceMap } from './workspace.ts'
import { CHAT_HANDLE, type PsRow } from './orca-state.ts'
import { TERMINAL_LIMIT, type Orca } from './orca-cli.ts'
import { agentsIn, automationFact, emptyCache, emptySnapshot, readSnapshot, type OrcaSnapshot } from './orca-snapshot.ts'
import type { AskWs } from './ask-tabs.ts'
import type { SignalWs } from './notify.ts'
import { unsortedRows } from '../src/state.ts'
import { compact, forBoard } from '../src/delivery.ts'
import { projectRepo } from './open.ts'
import { HttpError } from './actions.ts'

/** カードの詳細に出す、相談で決まったことの件数（window-view.ts の consultHtml と同じ）。 */
const SHOWN_DECISIONS = 3
/** 窓に送る、質問 1 つの控えの節の数と 1 節の字数（長い答えを毎回の配信に載せない）。 */
const ASK_ENTRIES = 6
const ASK_TEXT = 6000
const ASK_FIRST = 200

/** 案件ごとの見張り（watcher・timer）と、合図（notify.ts）・質問のタブ（ask-tabs.ts）が案件に持つ様子。 */
export type Ws = SignalWs & AskWs & { loading?: Promise<void>; watcher?: FSWatcher; timer?: ReturnType<typeof setTimeout>; told?: Files }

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

export function createBoards(opts: {
  dir: string
  orca: Orca
  lint?: ReturnType<typeof draftLinter>
  loaded?: (ws: Ws) => Promise<void>
  added?: (ws: Ws) => void
  changed: (ws: Ws) => Promise<void>
  refreshed?: () => void
  /** パネルの案件一覧はローカルの workspace.list が持つ。 */
  roots?: () => Set<string>
}) {
  const { orca } = opts
  let stopped = false
  let refreshing: Promise<void> | undefined
  const wss = new Map<string, Ws>()
  /** Orca から読んだ事実（読み終えた回）。読み直しは丸ごと差し替える（orca-snapshot.ts）。 */
  let snap = emptySnapshot()
  const cache = emptyCache()
  const hasCockpit = (root: string) => !!wss.get(root)?.files.cockpit || existsSync(path.join(root, '.orca', 'cockpit.json'))

  const mapping = workspaceMap(opts.dir)
  function followRoot(p?: string, rows = snap.ps): string | undefined {
    if (!p) return undefined
    const roots = new Set([...wss.values()].filter((ws) => !ws.files.missing).map((ws) => ws.root))
    return resolveWorkspace(p, rows, roots, mapping)?.root ?? p
  }

  // sync 直後は emptyFiles のため followRoot では親の案件をまだ引けない。
  function initialLoad(at: string) {
    const roots = new Set([...wss.values()].filter(ws => !ws.told || !ws.files.missing).map(ws => ws.root))
    const root = resolveWorkspace(at, snap.ps, roots, mapping)?.root
    const ws = root && wss.get(root)
    return ws && !ws.told ? ws.loading : undefined
  }

  function autoFacts(c: Cockpit | undefined): AutomationFact[] | undefined {
    const ids = [...new Set((c?.streams ?? []).flatMap((s) => (s.form === 'watch' && s.watch ? [s.watch.automation] : [])))]
    const { autos } = snap
    if (!autos || !ids.length) return undefined
    return ids.map((id) => automationFact(id, autos.find((x) => x.id === id), snap.autoRuns.get(id)))
  }

  function facts(ws: Ws) {
    const { root, files } = ws
    const repo = projectRepo(snap.repos, root, snap.ps)
    return {
      live: files.live, noBrowserProfile: repo && repo.browserProfileId == null,
      workers: agentsIn(snap, root, files).workers, dispatches: snap.facts.get(root), current: snap.currents.get(root),
      owners: snap.owners, ownersStale: snap.ownersStale || undefined,
      terminals: snap.at && !snap.error ? [...snap.terms.values(), ...snap.chats] : undefined, terminalsPartial: snap.terms.size >= TERMINAL_LIMIT || undefined,
      questions: snap.questionsBy.get(root), coordinating: snap.coordinatingBy.get(root)
    }
  }

  const lint = opts.lint ?? draftLinter()
  /** lint とファイルの読み込みを待つ間に別の版の中身を混ぜない。 */
  async function board(root: string | undefined, ws: Ws | undefined, files: Files): Promise<CockpitView> {
    const drafts = lint(files.cockpit?.cards ?? [])
    return {
      state: !root ? 'no-workspace' : files.missing ? 'missing' : 'ok',
      root, cockpit: files.cockpit, log: files.log, figures: files.figures, errors: files.errors,
      archive: files.archive, ...(ws ? facts(ws) : { workers: [], live: files.live }),
      notifiedOp: root ? await readNotified(opts.dir, root) : 0, signal: ws?.signal, handoff: files.handoff, drafts: await drafts
    }
  }

  async function cockpitView(root: string | undefined, slim: boolean | 'panel' = false): Promise<CockpitView> {
    const ws = root ? wss.get(root) : undefined
    const files = ws?.files ?? emptyFiles()
    const base = await board(root, ws, files)
    if (!slim) return base
    // 依頼や相談を絞る前に仕分ける。残るのは未仕分けだけなので、through が落ちても再検査の結果は同じ。
    const c = files.cockpit
    const returned = c ? returnedUtterances(c, files.rulings, files.consults, files.asks) : undefined
    const rows = c ? unsortedRows(c, files.utterances, new Set(returned)) : []
    const checks = {
      utterances: rows.map(({ id, at, prompt }) => ({ id, at, prompt: prompt?.slice(0, 80) })),
      returned, firstSeen: files.firstSeen, taskSeen: files.taskSeen, automations: autoFacts(c)
    }
    if (slim === 'panel') return { ...forBoard(base, Date.now()), ...checks, signal: base.signal }
    const proof = files.cockpit ? requestCards(files.cockpit, files.log) : new Set<string>()
    const { cockpit, archive } = compact(files.cockpit, files.archive, Date.now(), proof, base)
    const askSent = root ? await readAskSent(opts.dir).then((v) => v[root] ?? [], () => undefined) : undefined
    return {
      ...base, cockpit, archive, askSent,
      ...checks,
      consults: consultsFor(files.consults, cockpit, archive), asks: slimAsks(files.asks)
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

  async function windowView(focused: string | undefined, alerts: string[]): Promise<WindowView> {
    const { ps } = snap
    // ターンを終えたエージェントは、端末が開いたままでも動いているに数えない（済んだ worker が残るたびに数が増え、動いているものが読めなくなった。t176）。
    const live = ps.flatMap((r) => r.agents).filter((a) => a.hasLivePty !== false && a.state !== 'done').length
    const boards = await Promise.all([...wss.values()].filter((ws) => ws.files.cockpit || ws.files.errors.length).map((ws) => cockpitView(ws.root, true)))
    // Orca にある本線のうち、操縦席の無いもの（見ていない案件）。worker の worktree と、操縦席の窓のある本線は除く。
    const unseen = ps.filter((r) => !r.parentWorktreeId && !hasCockpit(r.path)).map((r) => ({ name: r.displayName?.trim() || path.basename(r.path), path: r.path }))
    return { focused: followRoot(focused), boards, unseen, live, errors: [snap.error, snap.pluginNote, ...alerts, ...[...wss.keys()].map((r) => snap.stuckBy.get(r))].filter((e): e is string => !!e) }
  }

  // 読み込みを案件内で直列化する。待つ間に操作を追記したら、古いログで上書きしない。
  function reload(ws: Ws): Promise<void> {
    const run = async () => {
      const prev = ws.files
      const files = await loadFiles(ws.root, prev)
      if (stopped || wss.get(ws.root) !== ws) return
      if (ws.files !== prev && (ws.files.log.ops.at(-1)?.op_id ?? 0) > (files.log.ops.at(-1)?.op_id ?? 0)) files.log = ws.files.log
      ws.files = files
      await opts.loaded?.(ws)
    }
    const loading = (ws.loading ?? Promise.resolve()).then(run, run)
    ws.loading = loading
    return loading
  }

  function watchWs(ws: Ws, parent = false): void {
    if (ws.watcher) return
    const change = () => {
      clearTimeout(ws.timer)
      ws.timer = setTimeout(() => {
        if (wss.get(ws.root) !== ws) return
        void reload(ws).then(() => {
          // 見張る直前の書き込みや、同じ中身の書き直しでも通知は届く。直前の中身と比べると、知らせずに読み直した分（ask-tabs.ts）を落とす。
          if (wss.get(ws.root) !== ws || isDeepStrictEqual(ws.told, ws.files)) return
          ws.told = ws.files
          return opts.changed(ws)
        }).catch((e) => console.error(e))
      }, 80)
    }
    try {
      ws.watcher = parent
        ? watch(ws.root, (_event, name) => {
            if (name !== '.orca') return
            ws.watcher?.close()
            ws.watcher = undefined
            watchWs(ws)
            change()
          })
        : watch(path.join(ws.root, '.orca'), { recursive: true }, change)
      ws.watcher.on('error', () => {
        ws.watcher?.close()
        ws.watcher = undefined
      })
    } catch {
      // 前面の案件には .orca が後からできることがある。
      if (!parent && !existsSync(path.join(ws.root, '.orca'))) watchWs(ws, true)
    }
  }

  /** 見張る案件を Orca にある帳簿に合わせる。 */
  async function sync(ps: PsRow[]): Promise<void> {
    return syncRoots(opts.roots?.() ?? new Set(ps.filter((r) => hasCockpit(r.path)).map((r) => r.path)))
  }

  async function syncRoots(want: Set<string>): Promise<void> {
    if (stopped) return
    for (const [root, ws] of wss)
      if (!want.has(root)) {
        ws.watcher?.close()
        clearTimeout(ws.timer)
        clearTimeout(ws.signalTimer)
        wss.delete(root)
      }
    await Promise.all([...want].map(async (root) => {
      let ws = wss.get(root)
      if (ws) {
        if (!ws.watcher) watchWs(ws)
        return ws.loading
      }
      ws = { root, files: emptyFiles() }
      wss.set(root, ws)
      watchWs(ws)
      await reload(ws)
      ws.told = ws.files
      // 見張り始めた案件にも、猶予の過ぎた未送の操作があれば合図を送る（起動し直したときに取りこぼさない）。
      if (wss.get(root) === ws) opts.added?.(ws)
    }))
  }

  /**
   * Orca を読み直す（readSnapshot が、そろった値を 2 度に分けて公開する）。読んでいるあいだに開いたチャットの相談（talk）は、公開したあとも残す。
   */
  function refreshOrca(source: Orca = orca): Promise<void> {
    return (refreshing ??= (async () => {
      const base = snap
      const publish = (next: OrcaSnapshot) => {
        const opened = [...snap.chats].filter((h) => !base.chats.has(h))
        snap = opened.length ? { ...next, chats: new Set([...next.chats, ...opened]) } : next
      }
      publish(await readSnapshot({ dir: opts.dir, orca: source, cache, publish, sync, workspaces: () => wss.values() }, base))
      opts.refreshed?.()
    })().finally(() => {
      refreshing = undefined
    }))
  }

  function knownWs(root: unknown): Ws {
    const ws = typeof root === 'string' ? wss.get(root) : undefined
    if (!ws) throw new HttpError(409, '表示中のワークスペースが変わりました。もう一度押してください')
    return ws
  }

  const liveTerminal = (t: string | null | undefined): t is string => !!t && (t.startsWith(CHAT_HANDLE) ? snap.chats.has(t) : [...snap.terms.values()].includes(t))

  return {
    wss, knownWs, reload, sync, syncRoots, facts, cockpitView, windowView, refreshOrca, liveTerminal, followRoot, initialLoad,
    get snap() { return snap },
    get refreshing() { return refreshing },
    replacePs(ps: PsRow[]) { snap = { ...snap, ps } },
    openedChat(handle: string) {
      cache.closedChats.delete(handle)
      snap = { ...snap, chats: new Set([...snap.chats, handle]) }
    },
    close() {
      stopped = true
      for (const ws of wss.values()) {
        ws.watcher?.close()
        clearTimeout(ws.timer)
        clearTimeout(ws.signalTimer)
      }
      wss.clear()
    }
  }
}

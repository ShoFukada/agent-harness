// 全案件の帳簿と Orca の事実。窓と worker がそれぞれ持ち、書き込みの必要な仕事は常駐側だけが渡す。
import { existsSync, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { requestCards, type AskThread, type Card, type Cockpit, type ConsultMemo } from '../src/model.ts'
import { draftLinter } from '../src/lint.ts'
import type { AutomationFact, CockpitView, WindowView } from '../src/protocol.ts'
import { returnedUtterances } from '../src/unreflected.ts'
import { emptyFiles, loadFiles, readAskSent, readNotified, type Files } from '../src/store.ts'
import { CHAT_HANDLE, descendants, type PsRow } from './orca-state.ts'
import { TERMINAL_LIMIT, type Orca } from './orca-cli.ts'
import { agentsIn, automationFact, emptyCache, emptySnapshot, readSnapshot, type OrcaSnapshot } from './orca-snapshot.ts'
import type { AskWs } from './ask-tabs.ts'
import type { SignalWs } from './notify.ts'
import { HttpError } from './actions.ts'

/** カードの詳細に出す、相談で決まったことの件数（window-view.ts の consultHtml と同じ）。 */
const SHOWN_DECISIONS = 3
/** 窓に送る、質問 1 つの控えの節の数と 1 節の字数（長い答えを毎回の配信に載せない）。 */
const ASK_ENTRIES = 6
const ASK_TEXT = 6000
const ASK_FIRST = 200
/** 窓に送る片付いたカードの日数。古いものは cockpit.archive.json に移っている。 */
const CLOSED_DAYS = 14

/** 案件ごとの見張り（watcher・timer）と、合図（notify.ts）・質問のタブ（ask-tabs.ts）が案件に持つ様子。 */
export type Ws = SignalWs & AskWs & { loading?: Promise<void>; watcher?: FSWatcher; timer?: ReturnType<typeof setTimeout> }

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
  refreshed: () => void
}) {
  const { orca } = opts
  let stopped = false
  let refreshing: Promise<void> | undefined
  const wss = new Map<string, Ws>()
  /** Orca から読んだ事実（読み終えた回）。読み直しは丸ごと差し替える（orca-snapshot.ts）。 */
  let snap = emptySnapshot()
  const cache = emptyCache()
  const hasCockpit = (root: string) => !!wss.get(root)?.files.cockpit || existsSync(path.join(root, '.orca', 'cockpit.json'))

  /** Orca の前面に当たる行。前面が担当や worker の worktree（窓口の子・孫）なら、操縦席のある祖先。 */
  function followRoot(p?: string): string | undefined {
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
          if (wss.get(ws.root) === ws) return opts.changed(ws)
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

  /** 見張る案件を Orca の本線の行に合わせる。 */
  async function sync(ps: PsRow[]): Promise<void> {
    return syncRoots(new Set(ps.filter((r) => !r.parentWorktreeId && hasCockpit(r.path)).map((r) => r.path)))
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
      if (ws?.watcher) return ws.loading
      ws ??= { root, files: emptyFiles() }
      wss.set(root, ws)
      watchWs(ws)
      await reload(ws)
      // 見張り始めた案件にも、猶予の過ぎた未送の操作があれば合図を送る（起動し直したときに取りこぼさない）。
      opts.added?.(ws)
    }))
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
      opts.refreshed()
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
    wss, knownWs, reload, sync, syncRoots, cockpitView, windowView, refreshOrca, liveTerminal, followRoot,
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

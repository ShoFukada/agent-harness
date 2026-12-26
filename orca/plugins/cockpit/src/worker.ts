// 前面に帳簿が無いときは worktree ps で親を引く。Dispatch などの読み直しはパネルからの要求の間だけ。
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { polishJobs } from './polish.ts'
import { clipDraft, clipText, isDraftFormat } from './clip.ts'
import { COUNTED, overlay, type UserLog } from './model.ts'
import type { AgentRow, CockpitView, TalkResult } from './protocol.ts'
import { isHot } from './dates.ts'
import { ownerName } from './names.ts'
import { countsText, derive, ownerOf, type OrcaFacts } from './state.ts'
import { appendOpOnce, writeAtomic } from './store.ts'
import { boardReply, cardReply, related, summaryOf, summaryReply } from './delivery.ts'
import { openTarget } from '../window/open.ts'
import { createBoards, type Ws } from '../window/boards.ts'
import { workspaceStreams, type PsRow } from '../window/orca-state.ts'
import { mailboxOf, type MailOrca } from '../window/mail.ts'
import { answers, recordOp } from '../window/actions.ts'
import { orcaCli, type Orca } from '../window/orca-cli.ts'

export const cockpitDir = () => process.env.COCKPIT_DIR ?? path.join(os.homedir(), 'Library/Application Support/cockpit')
export type Focus = { workspace_id?: string; path?: string; active?: string; main_terminal?: string; at: string; agents_at?: number }

const bundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
const cli = (signal?: AbortSignal) => orcaCli(process.env.COCKPIT_ORCA ?? (existsSync(bundled) ? bundled : 'orca'), signal)
let close: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi): void {
  close = startWorker(orca, cli)
}

export function deactivate(): void {
  close?.()
  close = undefined
}

export function startWorker(orca: OrcaWorkerApi, source: (signal?: AbortSignal) => Orca) {
  let workspaceId: string | undefined
  let active: string | undefined // 実際に開いている作業場所
  let focused: string | undefined // 表示する案件。見つからなければ active
  // 切り替え時の親子関係。端末の一覧や画面と対で読んだ snap.ps は上書きしない。
  let worktrees: PsRow[] = []
  let allTotal: number | undefined
  let agentsAt: number | undefined
  let truncated = false
  let disposed = false
  const agentVersion = new Map<string, number>()
  const ids = new Map<string, string>()
  const hostAgents = new Map<string, AgentRow[]>()
  const roots = () => new Set([...ids.keys()].filter((root) => root === active || existsSync(path.join(root, '.orca/cockpit.json'))))
  const boards = createBoards({
    dir: cockpitDir(), orca: source(), roots,
    async changed(ws) {
      await ready
      const changed = await follow()
      announce(ws.root, changed)
      if (changed || ws.root === focused || missing()) await status()
    }
  })

  // 連続した変更を 100 ms ごとにまとめる。中身は送らず、要求中の変更も後で取り直せるよう案件を知らせる。
  const pending = new Set<string>()
  let moved = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function announce(root?: string, focus = false) {
    if (disposed) return
    if (root) pending.add(root)
    moved ||= focus
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      // 長いパスが重なっても投稿の上限（256 KiB）を越えないよう、残りは次の回に回す。
      const roots: string[] = []
      let size = 0
      for (const path of pending) {
        size += Buffer.byteLength(JSON.stringify(path)) + 1
        if (size > 240 * 1024) break
        pending.delete(path)
        roots.push(path)
      }
      orca.panels.post('cockpit.changed', {
        roots, ...(moved && { focused: focused ?? null }), ...(allTotal !== undefined && { allTotal })
      })
      moved = false
      if (pending.size) announce()
    }, 100)
  }

  function facts(ws: Ws): OrcaFacts {
    const { root, files } = ws
    const workers = hostAgents.get(root)?.filter((a) => a.terminalId !== files.cockpit?.main?.terminal)
    if (!boards.snap.at) return { live: files.live, workers: workers ?? [], owners: undefined }
    const f = boards.facts(ws)
    // 直近の Host の知らせは、次の CLI の読み直しよりも新しい。子の worktree の行は残す。
    // Host の一覧にはチャットの session と許可の問いが無い。共同作業では窓と同じ読み取りを使う。
    if (workers && !files.cockpit?.streams.some((s) => s.form === 'cowork')) f.workers = [...workers, ...f.workers.filter((a) => a.worktree && a.worktree !== root)]
    return related(files.cockpit, files.log, f)
  }

  async function view(root: string | undefined, log?: UserLog): Promise<CockpitView> {
    if (!root) return boards.cockpitView(undefined)
    const ws = boards.knownWs(root)
    const f = facts(ws)
    const v = await boards.cockpitView(root)
    const here = root === focused && active && active !== root && v.cockpit
      ? workspaceStreams(v.cockpit, root, active, worktrees, boards.snap.terms, f, boards.snap.ownerPaths.get(root)) : undefined
    const worktreeName = here && active ? worktrees.find((r) => r.path === active)?.displayName || path.basename(active) : undefined
    return { ...v, ...f, here, worktreeName, log: log ?? v.log }
  }

  const missing = () => !focused || !!boards.wss.get(focused)?.files.missing
  function summaries() {
    const now = Date.now()
    return [...boards.wss.values()].filter((ws) => ws.files.cockpit || ws.files.errors.length).map((ws) => summaryOf(ws, facts(ws), now))
  }

  async function status() {
    try {
      if (missing()) {
        const n = summaries().reduce((n, b) => n + b.total, 0)
        // 日付だけが変わったときもパネルへ帯と同じ数を渡す。
        if (n !== allTotal) announce()
        allTotal = n
        await orca.host.call('statusBar.update', {
          id: 'mine', visible: true, text: `全案件の私の番 ${n}`, tone: n ? 'warning' : 'neutral',
          tooltip: `この作業場所には操縦席がありません。全案件の私の番 ${n} 件`
        })
        return
      }
      allTotal = undefined
      const ws = focused && boards.wss.get(focused)
      if (!ws || !ws.files.cockpit) return void (await orca.host.call('statusBar.update', { id: 'mine', visible: false }))
      const now = Date.now()
      const { cockpit, log, archive } = ws.files
      const d = derive(cockpit, log, archive, ws.root, facts(ws), now)
      const hot = d.queue.some((r) => COUNTED.includes(r.card.kind) && isHot(r.card.due, now))
      await orca.host.call('statusBar.update', {
        id: 'mine', visible: true, text: d.total ? `私の番 ${d.total}` : '私の番なし',
        tone: hot ? 'danger' : d.total ? 'warning' : 'neutral', tooltip: `${cockpit.workspace.name}: ${countsText(d.counts, d.total)}`
      })
    } catch (e) {
      orca.log(`statusBar.update failed: ${(e as Error).message}`)
    }
  }

  // 帳簿の追加・削除や親の付け替えでも、開いている作業場所から引き直す。
  async function follow() {
    const next = boards.followRoot(active, worktrees)
    if (next === focused) return false
    focused = next
    await writeFocus()
    return true
  }

  async function writeFocus() {
    const focus: Focus = {
      workspace_id: workspaceId, path: focused, active, main_terminal: focused ? boards.wss.get(focused)?.files.cockpit?.main?.terminal : undefined,
      at: new Date().toISOString(), agents_at: agentsAt
    }
    try {
      await writeAtomic(path.join(cockpitDir(), 'focus.json'), JSON.stringify(focus) + '\n')
    } catch (e) {
      orca.log(`focus.json を書けません: ${(e as Error).message}`)
    }
  }

  async function refreshAgents(root: string) {
    const id = ids.get(root)
    if (!id) return
    try {
      const version = (agentVersion.get(root) ?? 0) + 1
      agentVersion.set(root, version)
      const { agents } = await orca.host.call('agents.list', { workspaceId: id })
      if (ids.get(root) !== id || agentVersion.get(root) !== version) return
      hostAgents.set(root, agents.map((a) => ({
        terminalId: a.terminalId, title: a.title, agent: a.agent, state: a.state, since: a.stateStartedAt,
        stop: a.state === 'blocked' || a.state === 'waiting' ? a.state : undefined
      })))
    } catch (e) {
      orca.log(`agents.list failed: ${(e as Error).message}`)
    }
  }

  // 操作の root はパネルから受け取ったパスで新設しない。Orca が列挙したローカルの案件だけを受け付ける。
  async function sync(id: string | undefined) {
    const list = await orca.host.call('workspace.list')
    if (disposed) return
    truncated = list.truncated
    ids.clear()
    for (const w of list.workspaces) if (w.path && (!w.hostId || w.hostId === 'local')) ids.set(w.path, w.id)
    workspaceId = id
    active = [...ids].find(([, key]) => key === id)?.[0]
    const want = roots()
    const added = [...want].filter((r) => !boards.wss.has(r))
    for (const root of hostAgents.keys()) if (!want.has(root)) hostAgents.delete(root)
    await boards.syncRoots(want)
    // workspace.list には親が無い。下の帯と窓はパネルを閉じていても追従させる。
    if (active && boards.wss.get(active)?.files.missing && want.size > 1) {
      try {
        worktrees = await source(AbortSignal.timeout(3000)).ps()
      } catch (e) {
        orca.log(`worktree ps failed: ${(e as Error).message}`)
      }
    }
    focused = boards.followRoot(active, worktrees)
    for (const root of new Set([...added, ...(focused ? [focused] : [])]))
      if (!boards.wss.get(root)?.files.missing) await refreshAgents(root)
  }

  let ready: Promise<void> | undefined
  function focus(id: Promise<string | undefined> | string | undefined) {
    const run = async () => {
      await sync(await id)
      if (!disposed) {
        await writeFocus()
        await status()
      }
    }
    ready = (ready ?? Promise.resolve()).then(run, run)
    return ready
  }
  const ensure = () => ready ?? focus(orca.host.call('workspace.readContext').then((ctx) => ctx?.workspaceId))

  // 作業場所やエージェントが変わらない間も、前面を確認できた時刻を残す。
  const heartbeat = setInterval(async () => {
    try {
      const before = ready
      const ctx = await orca.host.call('workspace.readContext')
      if (disposed || before !== ready) return
      if (!ready || ctx?.workspaceId !== workspaceId) await focus(ctx?.workspaceId)
      else await writeFocus()
    } catch { /* 確認できない間は古い時刻を更新しない */ }
  }, 30_000)

  orca.events.on('workspace.changed', async ({ context }) => {
    await focus(context?.workspaceId)
    announce(undefined, true)
  })
  // 1 回で Orca の CLI を十数回呼ぶので、知らせが続いても 15 秒に 1 回にまとめ、最後の変化は必ず読む。
  let coworkAt = -Infinity
  let coworkTimer: ReturnType<typeof setTimeout> | undefined
  const coworkRoots = new Set<string>()
  async function refreshCowork(root: string) {
    coworkRoots.add(root)
    if (coworkTimer) return
    const wait = coworkAt + 15_000 - Date.now()
    if (wait > 0) {
      coworkTimer = setTimeout(() => {
        coworkTimer = undefined
        void readCowork().catch((e: Error) => orca.log(`agent status: ${e.message}`))
      }, wait)
      return
    }
    await readCowork()
  }
  async function readCowork() {
    coworkAt = Date.now()
    await boards.refreshing
    if (disposed) return
    const roots = [...coworkRoots]
    coworkRoots.clear()
    await boards.refreshOrca({ ...source(), plugins: async () => [], runInbox: undefined, automations: undefined })
    if (disposed) return
    for (const root of roots) announce(root)
    if (missing() || roots.includes(focused!)) await status()
  }

  orca.events.on('agent.status.changed', async (event) => {
    await ensure()
    const root = [...ids].find(([, id]) => id === event.workspaceId)?.[0]
    const board = root && boards.followRoot(root, worktrees)
    if (board && boards.wss.get(board)?.files.cockpit?.streams.some((s) => s.form === 'cowork')) {
      const known = boards.snap.ps.flatMap((r) => r.agents).find((a) => a.paneKey === event.paneKey)?.state
      if (known !== event.state) await refreshCowork(board)
    } else if (root && boards.wss.has(root)) {
      await refreshAgents(root)
      announce(root)
      if (root === focused || missing()) await status()
    }
    agentsAt = Date.now()
    await writeFocus()
  })

  orca.panels.handle('cockpit.summary', async () => {
    await ensure()
    return summaryReply({
      focused, boards: summaries(),
      errors: truncated ? ['Orca の案件一覧が上限で切れています'] : []
    })
  })

  let last = -Infinity
  orca.panels.handle('cockpit.refresh', async (_, { signal }) => {
    await ensure()
    if (!boards.refreshing && Date.now() - last >= 60_000) {
      last = Date.now()
      const prev = new Map([...boards.wss].map(([root, ws]) => [root, facts(ws)]))
      const versions = new Map(agentVersion)
      const before = worktrees
      const cli = source(signal)
      // 窓だけが使う承認の案内・Bot の出力・未配達の帯のための問い合わせを省く。
      await boards.refreshOrca({ ...cli, plugins: async () => [], runInbox: undefined, automations: undefined })
      if (!disposed && !signal.aborted) {
        // CLI の応答を待つ間に Host から届いた新しい状態は消さない。
        if (!boards.snap.error) {
          if (worktrees === before) worktrees = boards.snap.ps
          for (const root of hostAgents.keys()) if (versions.get(root) === agentVersion.get(root)) hostAgents.delete(root)
        }
        await ensure()
        if (await follow()) announce(undefined, true)
        // 親子関係だけ変わっても、先頭に出す仕事を引き直す。
        else if (active !== focused) announce(focused)
        for (const [root, ws] of boards.wss) if (!isDeepStrictEqual(prev.get(root), facts(ws))) announce(root)
        await status()
      }
    } else await boards.refreshing
    return { errors: boards.snap.error ? [boards.snap.error] : [] }
  })

  orca.panels.handle('cockpit.get', async (input) => {
    await ensure()
    return boardReply(await view(input?.root ?? focused))
  })
  orca.panels.handle('cockpit.card', async ({ root, id }) => {
    await ensure()
    return cardReply(await view(root), id)
  })
  const sender = source()
  const answer = answers({
    orca: sender, snap: () => boards.snap, knownWs: boards.knownWs,
    from: (root) => mailboxOf(sender as MailOrca, cockpitDir(), root),
    stale: () => !!boards.refreshing || Date.now() - boards.snap.at > 5000,
    refresh: () => boards.refreshOrca(),
    background: () => void boards.refreshOrca().then(() => announce(focused)),
    recorded: (ws) => announce(ws.root)
  })
  orca.panels.handle('cockpit.answer', (input) => answer(input))
  orca.panels.handle('cockpit.op', async (input) => {
    await ensure()
    const ws = boards.knownWs(input.root)
    const log = await recordOp(ws, input)
    announce(ws.root)
    if (ws.root === focused || missing()) await status()
    return { view: boardReply(await view(ws.root, log)) }
  })
  orca.panels.handle('cockpit.notify', async () => ({ sent: false, reason: '窓口への合図は操縦席の窓から送ります' }))
  orca.panels.handle('cockpit.open', async (input, { signal }) => {
    await ensure()
    const ws = boards.knownWs(input.root)
    return openTarget({
      ws, active, dir: cockpitDir(), rows: worktrees, orca: source(signal),
      async roots(file) {
        // 絶対パスなら同じプロジェクトの担当の worktree も許す。
        const roots = [ws.root]
        if (path.isAbsolute(file)) {
          const { workspaces } = await orca.host.call('workspace.list')
          const project = workspaces.find((w) => w.id === ids.get(ws.root))?.projectId
          if (project) roots.push(...workspaces.filter((w) => w.kind === 'worktree' && w.projectId === project && ids.get(w.path) === w.id).map((w) => w.path))
        }
        return roots
      },
      async editor(root, path) {
        await orca.host.call('editor.open', { workspaceId: ids.get(root)!, path })
      }
    }, input)
  })

  async function openWorkspace(root?: string) {
    const id = root && ids.get(root)
    return !!id && await orca.host.call('workspace.open', { workspaceId: id }).then((x) => x.opened, () => false)
  }
  orca.panels.handle('cockpit.talk', async ({ root, item_id, item_rev }) => {
    await ensure()
    const ws = boards.knownWs(root)
    const c = ws.files.cockpit
    const card = c?.cards.find((x) => x.id === item_id)
    const conflict = (msg: string) => Object.assign(new Error(msg), { code: 'conflict' })
    if (!c || !card) throw conflict('カードが見つかりません')
    if (card.rev !== item_rev) throw conflict(`「${card.title}」は担当が書き換えました。読み直してからもう一度押してください`)
    const o = ownerOf(c, card, facts(ws))
    const name = o.how === 'main' ? '窓口' : o.title
    let res: TalkResult
    if (o.terminal) {
      const { focused } = await orca.host.call('terminal.focus', { terminalId: o.terminal }).catch(() => ({ focused: false }))
      res = focused ? { opened: true, how: `${name}の端末` }
        : { opened: false, how: `${name}の端末`, reason: `${o.how === 'main' ? '窓口' : `担当「${name}」`}の端末を Orca が前に出せませんでした。窓の「担当と話す」か、Orca の作業場所から開いてください` }
    } else {
      const chat = o.session && boards.snap.owners.find((x) => x.session === o.session)
      const target = chat && chat.worktree || root
      const tab = (chat && chat.title) || (o.how === 'main' ? '窓口' : o.owner ? ownerName(c, o.owner) : o.title)
      res = target === active ? { opened: false, how: 'このワークスペース', tab }
        : await openWorkspace(target) ? { opened: true, how: '作業場所', tab }
        : { opened: false, how: '作業場所', reason: 'チャットの作業場所を開けませんでした' }
    }
    const now = overlay(c, ws.files.log).find((v) => v.card.id === card.id)
    if (!res.reason && now?.status === 'mine' && !now.talking && card.kind !== 'report') {
      const { log } = await appendOpOnce(root, c, { root, item_id: card.id, item_rev: card.rev, type: 'talk' })
      ws.files = { ...ws.files, log }
      announce(root)
    }
    return res
  })
  orca.panels.handle('cockpit.focus', async ({ terminalId, worktree }) => {
    await ensure()
    if (terminalId) {
      const { focused } = await orca.host.call('terminal.focus', { terminalId }).catch(() => ({ focused: false }))
      if (focused) return { focused: true, how: '端末' }
    }
    return { focused: await openWorkspace(worktree), how: '作業場所' }
  })
  orca.panels.handle('cockpit.polish', polishJobs())
  orca.panels.handle('cockpit.copy', async ({ text }) =>
    typeof text === 'string' ? clipText(text) : { copied: false, reason: '本文の形が違います' })
  orca.panels.handle('cockpit.clip', async ({ text, format }) =>
    typeof text === 'string' && isDraftFormat(format) ? clipDraft(text, format) : { copied: false, reason: '本文か書式の形が違います' })

  return () => {
    disposed = true
    clearInterval(heartbeat)
    clearTimeout(timer)
    clearTimeout(coworkTimer)
    boards.close()
  }
}

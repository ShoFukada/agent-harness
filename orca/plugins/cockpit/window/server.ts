// 操縦席の窓の常駐のプロセス。127.0.0.1 だけで待ち受けてページを配り、focus.json（パネルの worker が書く）と、
// 操縦席のあるワークスペースの .orca/ を見張って、変わったらページに SSE で送る。launchd が起動する（configuration.nix）。
import { execFile } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { promises as fsp, watch, type FSWatcher } from 'node:fs'
import http from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { clipDraft } from '../src/clip.ts'
import type { draftLinter } from '../src/lint.ts'
import { related, summaryOf } from '../src/delivery.ts'
import { terminalPaths, workspaceStreams } from './orca-state.ts'
import type { Theme } from '../src/protocol.ts'
import { listMemos } from './memo.ts'
import { recordFirstSeen, recordTaskSeen, writeAtomic } from '../src/store.ts'
import { orcaCli, type Orca } from './orca-cli.ts'
import { arranger, seatHost } from './arrange.ts'
import { createApi } from './api.ts'
import { HttpError } from './actions.ts'
import { createBoards, type Ws } from './boards.ts'
import { askTabs } from './ask-tabs.ts'
import { signals } from './notify.ts'
export { jobOf, stopReason, type PluginRow, type PsAgent, type PsRow } from './orca-state.ts'
export { slimAsks, type Ws } from './boards.ts'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const SERVED = new Set(['window/page.ts', 'src/memo.ts', 'src/memo-view.ts', 'src/controller-memo.ts', 'src/names.ts', 'src/controller.ts', 'src/controller-acts.ts', 'src/controller-asks.ts', 'src/controller-copy.ts', 'src/controller-ctx.ts', 'src/controller-nav.ts', 'src/controller-tidy.ts', 'src/dates.ts', 'src/issues.ts', 'src/model.ts', 'src/morph.ts', 'src/sanitize.ts', 'src/state.ts', 'src/style.ts', 'src/unreflected.ts', 'src/view.ts', 'src/window-view.ts', 'src/window-asks.ts', 'src/window-answer.ts', 'src/window-tidy.ts', 'src/window-parts.ts', 'src/markdown.ts', 'src/since.ts'])
/** ページが表示されている間に Orca の状態を確かめる間隔。プロセスが落ちた worker は Orca から知らせが来ないため。 */
const POLL_MS = 60_000
const REFRESH_GAP_MS = 5_000

export * from './orca-cli.ts'

type Focus = { path?: string; active?: string; agents_at?: number }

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
 * home（~/orca-pages と ~/drafts のあるホーム）はテストで差し替える。
 */
export type Options = { rpc?: Parameters<typeof arranger>[0]['rpc']; port: number; dir: string; orca: Orca; host?: string; clip?: typeof clipDraft; lint?: ReturnType<typeof draftLinter>; consult?: Consult; ask?: AskCmd; tailnetHosts?: string[]; home?: string }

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

async function activeProfile(index: string): Promise<string> {
  try {
    const id = JSON.parse(await fsp.readFile(index, 'utf8'))?.activeProfileId
    if (typeof id === 'string' && id && id !== '.' && id !== '..' && !/[\\/\0]/.test(id)) return id
  } catch {
    // プロファイルを選んでいない環境では既定を使う。
  }
  return 'local-default'
}

function zoomScale(level: number) {
  const zoom = Math.round(Math.pow(1.2, level) * 10000) / 10000
  return zoom >= 0.5 && zoom <= 2 ? zoom : undefined
}

function profileZoom(file: string) {
  try {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const row = db.prepare("SELECT payload FROM profile_state_documents WHERE domain = 'ui'").get()
      if (typeof row?.payload !== 'string') return
      const level = JSON.parse(row.payload)?.uiZoomLevel
      if (Number.isFinite(level)) return zoomScale(level) ?? 1
    } finally {
      db.close()
    }
  } catch {
    // 古い形式や読み取り失敗時は Preferences を参照する。
    return undefined
  }
}

async function preferencesZoom(file: string) {
  try {
    const prefs = JSON.parse(await fsp.readFile(file, 'utf8'))
    for (const hosts of Object.values(prefs?.partition?.per_host_zoom_levels ?? {})) {
      for (const [key, level] of Object.entries(hosts ?? {})) {
        if (!key.endsWith('/renderer/index.html') || typeof level !== 'number') continue
        const scale = zoomScale(level)
        if (scale !== undefined) return scale
      }
    }
  } catch {
    return 1
  }
  return 1
}

export function createServer(opts: Options) {
  const token = randomBytes(24).toString('base64url')
  const { orca } = opts
  let port = opts.port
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
  const clients = new Map<http.ServerResponse, string | null>()
  const lastSent = new WeakMap<http.ServerResponse, string>()
  function sendView(res: http.ServerResponse, data: string) {
    if (res.destroyed || lastSent.get(res) === data) return
    res.write(data)
    lastSent.set(res, data)
  }
  let arrangement: ReturnType<typeof setInterval> | undefined
  let warning = ''
  let shown: string[] | undefined
  const visible = (at: string | null) => at === null || (shown ? shown.includes(at) : at === (focus.active ?? focus.path))
  const watching = () => [...clients.values()].some(visible)
  const arrange = arranger({
    dir: opts.dir, port: () => port, browser: orca.browser, rpc: opts.rpc,
    displayed(roots) {
      if (JSON.stringify(shown) === JSON.stringify(roots)) return
      shown = roots
      broadcast()
      // 裏にいた間は読み直していない。
      if ([...clients.values()].some((at) => at !== null && visible(at)) && Date.now() - boards.snap.at >= POLL_MS) background()
    },
    measure(root) {
      for (const [res, at] of clients) if (at === root) res.write('event: measure\ndata: {}\n\n')
    },
    warn(message) {
      warning = message
      if (message) console.error(message)
      broadcast()
    }
  })
  let poll: ReturnType<typeof setInterval> | undefined
  let focusWatcher: FSWatcher | undefined
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  let sendTimer: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let askSweep: ReturnType<typeof setInterval> | undefined
  // close() のあとに、Orca の返事を待っていた回が端末を閉じに進まないようにする。
  let stopped = false
  const jsCache = new Map<string, { etag: string; code: string }>()
  const sig = signals({ orca, dir: opts.dir, broadcast })
  const boards = createBoards({
    ...opts, refreshed: () => {
      broadcast()
      if (!boards.snap.error) void arrange.prune(boards.snap.ps.map(r => r.path)).catch(() => console.error('タブの一覧を整理できません'))
    }, added: sig.soon,
    changed: async (ws) => {
      await sig.auto(ws)
      broadcast()
    },
    loaded: async (ws) => {
      // at の無い開いたカードは、ここで最初に見つけた時刻を覚え、抜けの 30 分を数える（常駐のプロセスだけが書く）。
      ws.files.firstSeen = await recordFirstSeen(ws.root, ws.files, Date.now()).catch((e: Error) => (console.error(`firstseen.json: ${e.message}`), ws.files.firstSeen))
      ws.files.taskSeen = await recordTaskSeen(ws.root, ws.files, Date.now()).catch((e: Error) => (console.error(`taskseen.json: ${e.message}`), ws.files.taskSeen))
    }
  })
  const { wss, reload, sync, cockpitView, knownWs, refreshOrca, liveTerminal, openedChat } = boards
  const knownPath = (at: string) => boards.snap.ps.some(r => r.path === at)
  const summaryBoards = () => [...wss.values()].filter(ws => ws.files.cockpit || ws.files.errors.length)
  const fixedRoot = (at: string) => {
    if (!knownPath(at)) return
    const root = boards.followRoot(at)
    return root && wss.get(root)?.files.cockpit ? root : undefined
  }
  const factsOf = (ws: Ws) => related(ws.files.cockpit, ws.files.log, boards.facts(ws))
  async function panelView(root: string, at: string) {
    const { ps, terms, ownerPaths } = boards.snap
    const ws = wss.get(root)
    const facts = ws && factsOf(ws)
    const v = await cockpitView(root, 'panel')
    const here = at !== root && v.cockpit && facts ? workspaceStreams(v.cockpit, root, at, ps, terms, facts, ownerPaths.get(root)) : undefined
    const worktreeName = here && (ps.find(row => row.path === at)?.displayName || path.basename(at))
    return { ...v, ...facts, here, worktreeName }
  }
  const uiFile = path.join(opts.dir, 'ui.json')
  let theme: Theme = 'auto'
  let memos: Awaited<ReturnType<typeof listMemos>> = []
  let memoError = ''
  let revision = 0
  async function readMemos() {
    const current = ++revision
    try {
      const rows = await listMemos(opts.dir)
      if (current !== revision) return
      memos = rows
      memoError = ''
    } catch (e) {
      if (current !== revision) return
      memoError = 'メモを読めません。' + (e as Error).message
    }
    broadcast(true)
  }

  const orcaRoot = path.join(opts.home ?? os.homedir(), 'Library/Application Support/Orca')
  const index = path.join(orcaRoot, 'orca-profile-index.json')
  const preferences = path.join(orcaRoot, 'Preferences')
  let zoomCache: { key: string; scale: number } | undefined
  async function orcaZoom() {
    const id = await activeProfile(index)
    const file = path.join(orcaRoot, 'profiles', id, 'profile-state.db')
    // チェックポイントまでは DB 本体が変わらず、WAL だけが更新される。
    const stamps = await Promise.all([index, file, file + '-wal', preferences].map(async name => {
      const stat = await fsp.stat(name).catch(() => undefined)
      return stat && [stat.mtimeMs, stat.size]
    }))
    const key = JSON.stringify([id, ...stamps])
    if (zoomCache?.key === key) return zoomCache.scale
    const own = stamps[1] ? profileZoom(file) : undefined
    const scale = own ?? await preferencesZoom(preferences)
    // ロックが外れてもファイル情報は変わらないので、DB が読めなければ次回も試す。
    if (own !== undefined || !stamps[1]) zoomCache = { key, scale }
    return scale
  }
  async function windowView(at: string | null) {
    const view = await boardView(at)
    if (memoError) view.errors.push(memoError)
    return { ...view, theme, memos, orcaZoom: at === null ? undefined : await orcaZoom() }
  }
  async function boardView(at: string | null) {
    const errors = warning ? [warning] : []
    if (at === null) return boards.windowView(focus.path, [...alerts, ...errors])
    const { error, pluginNote } = boards.snap
    if (error) errors.push(error)
    if (pluginNote) errors.push(pluginNote)
    if (!knownPath(at)) return { boards: [], unseen: [], live: 0, errors: error ? errors : ['この作業場所の操縦席が見つかりません', ...errors] }
    const root = boards.followRoot(at) ?? at
    const now = Date.now()
    const summaries = summaryBoards().map(ws => summaryOf(ws, factsOf(ws), now))
    const v = await panelView(root, at)
    if (!v.cockpit) errors.push(...v.errors)
    return { focused: root, summaries, boards: [v], unseen: [], live: 0, errors }
  }
  const asks = askTabs<Ws>({ orca, dir: opts.dir, workspaces: () => wss.values(), inQueue, reload, broadcast, stopped: () => stopped })

  let shareAll = false
  function broadcast(all = false): void {
    if (!clients.size) return
    shareAll ||= all
    clearTimeout(sendTimer)
    sendTimer = setTimeout(async () => {
      const sendAll = shareAll
      shareAll = false
      for (const at of new Set(clients.values())) {
        if (!sendAll && !visible(at)) continue
        const data = `data: ${JSON.stringify(await windowView(at))}\n\n`
        for (const [res, target] of clients) if (target === at && (sendAll || visible(at))) sendView(res, data)
      }
    }, 30)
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

  const background = () => void refreshOrca().catch((e) => console.error(`refresh: ${(e as Error).message}`))

  function refreshSoon(): void {
    if (!watching() || refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      if (watching()) background()
    }, Math.max(0, boards.snap.at + REFRESH_GAP_MS - Date.now()))
  }

  async function readFocus(): Promise<Focus> {
    let next: Focus = {}
    try {
      next = JSON.parse(await fsp.readFile(path.join(opts.dir, 'focus.json'), 'utf8'))
      if (!next || typeof next !== 'object' || Array.isArray(next)) return {}
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`focus.json: ${(e as Error).message}`)
      return {}
    }
    const moved = next.path !== focus.path || next.active !== focus.active
    const agents = next.agents_at !== focus.agents_at
    focus = next
    if (moved) broadcast()
    if (agents) {
      refreshSoon()
      // メインが作業中で合図を待たせていたら、入力待ちになったかを確かめて送る。
      for (const ws of wss.values()) if (ws.signal) sig.soon(ws)
    }
    return { active: next.active ?? next.path, path: next.path }
  }

  function startPolling(): void {
    poll ??= setInterval(() => {
      // 表示が変わらない間も切断を検知する。コメントは EventSource の message にはならない。
      for (const res of clients.keys()) if (!res.destroyed) res.write(': ping\n\n')
      if (watching()) background()
    }, POLL_MS)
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
  // 固定ページのトークンでは他案件のカードや端末を直接操作できない。全案件で共有するのは外観とメモだけ。
  const pageToken = (at: string | null) => at === null ? token : createHmac('sha256', token).update(at).digest('base64url')
  const tokenOk = (got: unknown, at: string | null) => {
    const expected = pageToken(at)
    return typeof got === 'string' && Buffer.byteLength(got) === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected))
  }

  function page(at: string | null, nonce?: string): string {
    // 相対 import は親のクエリを継がない。依存先にも同じ at を付けて Host と照合する。
    const query = nonce ? '?' + new URLSearchParams({ at: at! }) : ''
    const imports = nonce && Object.fromEntries([...SERVED].map(rel => ['/' + rel, '/' + rel + query]))
    const map = nonce ? `<script type="importmap" nonce="${nonce}">${JSON.stringify({ imports })}</script>` : ''
    return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:#f8f8f8;color:#1f1f1f}@media(prefers-color-scheme:dark){html,body{background:#141414;color:#ebebeb}}</style>
<meta name="cockpit-token" content="${pageToken(at)}"><title>操縦席</title><link rel="icon" href="/favicon.ico${query}"></head><body><div id="loading" role="status" style="padding:12px;font:14px system-ui;opacity:.7">操縦席を読み込んでいます…</div>${map}<script type="module" src="/window/page.ts${query}"></script></body></html>`
  }

  async function js(rel: string) {
    const file = path.join(PLUGIN, rel)
    const { mtimeMs, size } = await fsp.stat(file)
    const etag = `W/"${mtimeMs}-${size}"`
    const hit = jsCache.get(rel)
    if (hit?.etag === etag) return hit
    const code = stripTypeScriptTypes(await fsp.readFile(file, 'utf8'))
    const entry = { etag, code }
    jsCache.set(rel, entry)
    return entry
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

  /** 窓も固定ページも見えていない間も、質問のタブを閉じるために案件の一覧を Orca から読んで見張る（開いている間は読み直しの見張りが読む）。 */
  let ticking: Promise<void> | undefined
  function sweepTick(now = Date.now()): Promise<void> {
    return (ticking ??= (async () => {
      if (!watching()) {
        // 読み直しの途中なら終えてから読む（読み直しの公開が、ここで差し替えた行を古い行で上書きしないように）。
        await boards.refreshing?.catch(() => undefined)
        const at = boards.snap.at
        const rows = await orca.ps()
        if (stopped) return
        // 読むあいだに読み直しが始まった・済んだなら、この古い行で見張る案件を減らさない。
        if (!boards.refreshing && boards.snap.at === at) {
          boards.replacePs(rows)
          await sync(rows)
          await arrange.prune(rows.map(r => r.path))
        }
      }
      if (stopped) return
      await asks.resend().catch((e: Error) => console.error(`質問のタブへの送り直し: ${e.message}`))
      if (!stopped) await asks.sweep(now)
    })().finally(() => (ticking = undefined)))
  }

  const api = createApi({
    opts, workspaces: summaryBoards, active: readFocus, snap: () => boards.snap, openedChat, knownWs, broadcast, background, reload, inQueue, liveTerminal, sig, asks,
    opView: (root, at) => at === null ? cockpitView(root, true) : panelView(root, at),
    stale: () => !!boards.refreshing || Date.now() - boards.snap.at > REFRESH_GAP_MS,
    refresh: refreshOrca,
  })

  api.theme = async b => {
    const next = b.theme
    if (next !== 'auto' && next !== 'dark' && next !== 'light') throw new HttpError(400, '外観の指定が違います')
    await writeAtomic(uiFile, JSON.stringify({ theme: next }) + '\n')
    theme = next
    broadcast(true)
    return {}
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const at = url.searchParams.get('at')
    const host = req.headers.host ?? ''
    const fixed = at !== null && host === seatHost(at, port)
    const nonce = fixed && url.pathname === '/' ? randomBytes(16).toString('base64') : undefined
    const reply = (status: number, type: string, text: string, etag?: string) => {
      res.writeHead(status, {
        'content-type': type, ...(etag ? { etag, 'cache-control': 'no-cache' } : { 'cache-control': 'no-store' }), 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" + (nonce ? `; script-src 'self' 'nonce-${nonce}'` : '')
      })
      res.end(text)
    }
    const json = (status: number, v: unknown) => reply(status, 'application/json; charset=utf-8', JSON.stringify(v))
    // 名前を 127.0.0.1 に向けた別のサイト（DNS rebinding）からの要求を断る。
    if (!fixed && !hosts().includes(host)) return json(403, { error: 'host が違います' })
    if (req.method === 'GET') {
      if (url.pathname === '/') return reply(200, 'text/html; charset=utf-8', page(at, nonce))
      if (url.pathname === '/favicon.ico') return reply(204, 'image/x-icon', '')
      const rel = url.pathname.slice(1)
      if (SERVED.has(rel)) {
        const { etag, code } = await js(rel)
        const match = req.headers['if-none-match']?.split(',').some(tag => tag.trim() === '*' || tag.trim() === etag || tag.trim() === etag.slice(2))
        return reply(match ? 304 : 200, 'text/javascript; charset=utf-8', match ? '' : code, etag)
      }
      if (url.pathname === '/events') {
        if (!tokenOk(url.searchParams.get('token'), at)) return json(403, { error: 'トークンが違います' })
        if (at !== null) {
          if (!knownPath(at)) {
            if (boards.refreshing) await boards.refreshing
            if (!knownPath(at)) await refreshOrca()
          }
          const initial = boards.initialLoad(at)
          if (initial) await initial
          if (stopped || res.destroyed) return void res.end()
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        res.flushHeaders()
        req.socket.setTimeout(0)
        const openWindow = at === null && ![...clients.values()].includes(null)
        clients.set(res, at)
        req.on('close', () => {
          clients.delete(res)
          if (!clients.size) stopPolling()
        })
        sendView(res, `data: ${JSON.stringify(await windowView(at))}\n\n`)
        if (stopped || res.destroyed) return
        if (openWindow || (at !== null && Date.now() - boards.snap.at >= POLL_MS)) background()
        startPolling()
        return
      }
      return json(404, { error: 'ありません' })
    }

    const name = url.pathname.startsWith('/api/') ? url.pathname.slice(5) : ''
    if (req.method !== 'POST' || (!Object.hasOwn(api, name) && !(at !== null && name === 'width'))) return json(404, { error: 'ありません' })
    if (!(fixed && req.headers.origin === 'http://' + host) && !origins().includes(req.headers.origin ?? '')) return json(403, { error: 'origin が違います' })
    if (!tokenOk(req.headers['x-cockpit-token'], at)) return json(403, { error: 'トークンが違います' })
    if (!String(req.headers['content-type']).startsWith('application/json')) return json(415, { error: 'JSON で送ってください' })
    try {
      const b = await body(req)
      if (name === 'theme' || name === 'memo') {
        const result = await api[name]!(b)
        if (name === 'memo') await readMemos()
        return json(200, result)
      }
      if (at !== null) {
        if (name === 'width') {
          if (typeof b.width === 'number') arrange.width(at, b.width)
          return json(200, {})
        }
        const root = fixedRoot(at)
        const deny = () => json(403, { error: 'この操縦席の案件ではありません' })
        // 帳簿がない場所からも「ほかの案件」の本線を開ける。端末やカードの操作は許さない。
        if (name === 'focus' && b.terminalId == null && knownPath(at) && summaryBoards().some(ws => ws.root === b.worktree))
          return json(200, await api.focus!(b))
        if (!root) return deny()
        if (name === 'focus') {
          const ws = knownWs(root)
          if (b.worktree && (typeof b.worktree !== 'string' || fixedRoot(b.worktree) !== root)) {
            const { ps, terms, owners } = boards.snap
            const paths = terminalPaths(ps, terms)
            if (typeof b.worktree !== 'string' || !ws.files.cockpit?.owners?.some(o =>
              (o.session && owners.some(x => x.session === o.session && x.worktree === b.worktree)) ||
              (o.terminal && paths.get(o.terminal) === b.worktree))) return deny()
          }
          if (b.terminalId && b.terminalId !== ws.files.cockpit?.main?.terminal &&
            !ws.files.cockpit?.owners?.some(owner => owner.terminal === b.terminalId) &&
            !boards.facts(ws).workers.some(w => w.terminalId === b.terminalId)) return deny()
        } else if (name !== 'clip' && name !== 'polish' && b.root !== root) return deny()
        if (name === 'open' || name === 'openurl') {
          const { cockpit, archive } = knownWs(root).files
          if (b.cardId && ![...cockpit!.cards, ...archive].some(c => c.id === b.cardId)) return deny()
          b.at = at
        }
      } else delete b.at
      const result = await api[name]!(b, at)
      json(200, result)
      if (name === 'op') {
        // 操作の返事で画面が案件を置き換える。返事を待つ間に配信済みでも最新の状態をもう一度送る。
        for (const [client, target] of clients) if (target === at) lastSent.delete(client)
        broadcast()
      }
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
        if (name === 'memo.md' || !name) return void readMemos()
        if (name === 'alerts.json') return void readAlerts()
        if (name !== 'focus.json') return
        clearTimeout(focusTimer)
        focusTimer = setTimeout(() => void readFocus(), 30)
      })
      // 見張れないとき（ファイルの見張りの上限など）も、常駐のプロセスは落とさず、前面の切り替えだけを止める。
      focusWatcher.on('error', (e) => console.error(`focus.json を見張れません: ${e.message}`))
      await readFocus()
      await readAlerts()
      try {
        const value = JSON.parse(await fsp.readFile(uiFile, 'utf8')).theme
        if (value === 'dark' || value === 'light') theme = value
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('ui.json:', (e as Error).message)
      }
      await readMemos()
      await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? '127.0.0.1', resolve))
      port = (server.address() as { port: number }).port
      arrangement = setInterval(arrange.tick, 1000)
      askSweep = setInterval(() => void sweepTick().catch((e) => console.error(`質問のタブ: ${(e as Error).message}`)), POLL_MS)
      return port
    },
    /** 答えの済んだ質問のタブを閉じる（常駐のプロセスが POLL_MS ごとに呼ぶ。試験は時刻を渡して呼ぶ）。 */
    sweepAsks: sweepTick,
    async close(): Promise<void> {
      stopped = true
      clearInterval(askSweep)
      clearInterval(arrangement)
      await arrange.stop()
      // 回っている回の sync が作った見張りも、下で閉じる。
      await ticking?.catch(() => undefined)
      stopPolling()
      focusWatcher?.close()
      for (const t of [focusTimer, sendTimer, refreshTimer]) clearTimeout(t)
      boards.close()
      for (const res of clients.keys()) res.end()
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

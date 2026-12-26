// Orca の非公開の口はここだけで使う。返事・例外は秘密やページの内容を含み得るので外に出さない。
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { writeAtomic } from '../src/store.ts'
import { arrangeEnabled, requestedPage } from './open.ts'
import type { Orca } from './orca-cli.ts'

type Rpc = (method: string, params: Record<string, unknown>) => Promise<unknown>
export function seatHost(root: string, port: number) {
  return 'w' + createHash('sha256').update(root).digest('hex').slice(0, 8) + '.localhost:' + port
}

async function foreground(call: Rpc) {
  type Window = { focused: boolean; view?: { activeWorkspace?: { hostId: string; workspaceKey: string } } }
  const result = await call('window.list', {}) as { windows: Window[] }
  check(Array.isArray(result?.windows) && result.windows.every(w => typeof w?.focused === 'boolean'))
  const active = result.windows.find(w => w.focused)?.view?.activeWorkspace
  if (!active || active.hostId !== 'local') return ''
  const match = id(active.workspaceKey) && /^[^:]+::(\/.*)$/.exec(active.workspaceKey)
  check(match)
  return match[1]!
}

const runtime = path.join(os.homedir(), 'Library/Application Support/orca/orca-runtime.json')
async function rpc(method: string, params: Record<string, unknown>, file = runtime): Promise<unknown> {
  const meta = JSON.parse(await fs.readFile(file, 'utf8'))
  const unix = (meta.transports ?? [meta.transport]).find((t: { kind?: string }) => t?.kind === 'unix')
  if (!path.isAbsolute(unix.endpoint) || !id(meta.authToken)) throw Error()
  return new Promise((resolve, reject) => {
    const key = randomUUID()
    const socket = net.createConnection(unix.endpoint)
    const fail = () => { socket.destroy(); reject(Error()) }
    const timer = setTimeout(fail, 4000)
    socket.once('close', () => { clearTimeout(timer); reject(Error()) })
    socket.once('error', fail)
    socket.once('connect', () => socket.write(JSON.stringify({ id: key, authToken: meta.authToken, method, params }) + '\n'))
    let buf = ''
    socket.setEncoding('utf8').on('data', chunk => {
      buf += chunk
      if (buf.length > (16 << 20)) return fail()
      const lines = buf.split('\n')
      buf = lines.pop()!
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id !== key || msg._keepalive) continue
          if (msg.ok !== true || !Object.hasOwn(msg, 'result') || msg.result?.ok === false) return fail()
          resolve(msg.result)
          socket.destroy()
          return
        } catch { return fail() }
      }
    })
  })
}

type Tab = { id: string; type: string; parentTabId?: string; url?: string; browserPageId?: string; filePath?: string; relativePath?: string; mode?: string }
type Group = { id: string; activeTabId: string; tabOrder: string[]; recentTabIds?: string[] }
type Layout = { type: 'leaf'; groupId: string } | { type: 'split'; direction: string; ratio?: number; first: Layout; second: Layout }
type Snapshot = { worktree: string; activeGroupId: string; tabs: Tab[]; tabGroups: Group[]; tabGroupLayout: Layout }
type Role = 'seat' | 'talk' | 'docs'
type Seen = { root: string; tabs: Record<string, Role>; chat?: string }
const id = (s: unknown): s is string => typeof s === 'string' && !!s
const talking = (t: Tab) => ['terminal', 'agent-session', 'chat'].includes(t.type)
class Problem extends Error {}
const skip = Symbol()
const shape = 'Orca の返事の形が変わりました'
const layout = '枠の並びを判別できません'
function check(ok: unknown, why = shape): asserts ok {
  if (!ok) throw new Problem(why)
}

function inspect(raw: unknown, url: string, old: Seen | null | undefined) {
  const s = raw as Snapshot
  check(id(s?.worktree) && Array.isArray(s.tabs) && Array.isArray(s.tabGroups))
  const tabs = new Map<string, Tab>()
  for (const t of s.tabs) {
    check(id(t?.id) && (talking(t) || ['markdown', 'file', 'diff', 'browser'].includes(t.type)))
    check(t.type !== 'browser' || id(t.url))
    const key = t.type === 'terminal' ? t.parentTabId : t.id
    check(id(key) && (!tabs.has(key) || (t.type === 'terminal' && tabs.get(key)?.type === 'terminal')))
    tabs.set(key, t)
  }
  if (![...tabs.values()].some(talking)) throw skip
  const groups: Group[] = []
  const used = new Set<string>()
  function visit(n: Layout, depth = 0) {
    check(n && depth <= 2, layout)
    if (n.type === 'split') {
      check(n.direction === 'horizontal', layout)
      check(n.ratio === undefined || (typeof n.ratio === 'number' && n.ratio > 0 && n.ratio < 1))
      visit(n.first, depth + 1)
      visit(n.second, depth + 1)
      return
    }
    check(n.type === 'leaf' && id(n.groupId))
    const g = s.tabGroups.find(x => x?.id === n.groupId)
    check(g && !groups.includes(g) && Array.isArray(g.tabOrder) && g.tabOrder.includes(g.activeTabId))
    for (const key of g.tabOrder) {
      check(tabs.has(key) && !used.has(key))
      used.add(key)
    }
    groups.push(g)
  }
  visit(s.tabGroupLayout)
  check(groups.length === s.tabGroups.length && used.size === tabs.size && groups.some(g => g.id === s.activeGroupId))
  const expected = new URL(url)
  const seats = [...tabs].filter(([, t]) => {
    if (t.type !== 'browser') return false
    const u = URL.parse(t.url!)
    if (!u || (u.origin !== expected.origin && u.origin !== `http://127.0.0.1:${expected.port}`) || u.pathname !== '/' || !u.searchParams.has('at')) return false
    check(u.searchParams.get('at') === expected.searchParams.get('at'), layout)
    return true
  })
  const seatId = seats[0]?.[0]
  const seat = groups.find(g => seatId && g.tabOrder.includes(seatId))
  // 作成直後は資料と同居したり、会話と資料の間に単独で入ったりする。
  const hasChat = (g: Group) => g.tabOrder.some(k => talking(tabs.get(k)!))
  const left = seat && seat === groups[0] && !hasChat(seat)
  check(seats.length <= 1, layout)
  if (seatId && !left && old?.tabs[seatId] === 'seat') throw skip
  const ownGroup = left || seat?.tabOrder.length === 1
  const rest = ownGroup ? groups.filter(g => g !== seat) : groups
  const [talk, docs] = rest
  check(talk && rest.length <= 2 && Array.isArray(talk.recentTabIds ?? []), layout)
  const chats = talk.tabOrder.filter(k => talking(tabs.get(k)!))
  check(chats.length && !(docs && hasChat(docs)), layout)
  return { s, tabs, seat, seatId, talk, docs, chats, left }
}

// 左から (操縦席, (会話, 資料)) と ((操縦席, 会話), 資料) の両方を扱う。
function ratios(tree: Layout, width: number) {
  check(tree.type === 'split', layout)
  const nested = tree.first.type === 'split'
  const child = nested ? tree.first : tree.second
  check(child.type === 'split', layout)
  const share = (tree.ratio ?? .5) * (nested ? child.ratio ?? .5 : 1)
  const seat = Math.min(.8, Math.max(.05, 390 * share / width))
  const lead = (n: Layout): string => n.type === 'leaf' ? n.groupId : lead(n.first)
  const entry = (n: typeof tree, path: string, ratio: number) => ({
    path, ratio, split: { direction: n.direction, first: lead(n.first), second: lead(n.second) }
  })
  return [entry(tree, '', nested ? (1 + seat) / 2 : seat), entry(child, nested ? 'first' : 'second', nested ? 2 * seat / (1 + seat) : .5)]
}

async function previous(file: string, root: string): Promise<Seen | null | undefined> {
  try {
    const v: Seen = JSON.parse(await fs.readFile(file, 'utf8'))
    if (v.root === root && v.tabs && typeof v.tabs === 'object' && !Array.isArray(v.tabs) &&
      Object.values(v.tabs).every(x => ['talk', 'seat', 'docs'].includes(x)) && (v.chat === undefined || id(v.chat))) return v
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
  }
  return null
}

type Options = {
  dir: string; port(): number; browser: Orca['browser']; warn(message: string): void
  measure?(root: string): void
  foreground?(root: string | undefined): void; rpc?: Rpc; runtimeFile?: string
}
export function arranger(o: Options) {
  const folder = path.join(o.dir, 'seen')
  const name = (root: string) => createHash('sha256').update(root).digest('hex') + '.json'
  const call: Rpc = o.rpc ?? ((method, params) => rpc(method, params, o.runtimeFile))
  let last = '', warning = '', stopped = false
  let pending: { root: string; groups: string; width?: number } | undefined
  let running: Promise<void> | undefined
  const changed = Symbol()
  const writeFailed = Symbol()
  function warn(message = '') {
    if (message === warning) return
    warning = message
    o.warn(message)
  }
  let blocked = ''
  async function active() {
    if (stopped || !await arrangeEnabled(o.dir)) {
      o.foreground?.(undefined)
      return ''
    }
    const root = await foreground(call).catch(e => { o.foreground?.(''); throw e })
    o.foreground?.(root)
    return root
  }
  async function tickOnce() {
    const root = await active()
    if (!root) {
      blocked = last = ''
      pending = undefined
      if (warning && !await arrangeEnabled(o.dir)) warn()
      return
    }
    const guard = async () => {
      if (await active() !== root || stopped) throw changed
    }
    const url = new URL(`http://${seatHost(root, o.port())}/?at=${encodeURIComponent(root)}`).href
    const file = path.join(folder, name(root))
    const old = await previous(file, root)
    const page = await requestedPage(o.dir, root)
    const list = async () => inspect(await call('session.tabs.list', { worktree: root }), url, old)
    let view = await list()
    const fingerprint = () => JSON.stringify([root, view.s.tabGroupLayout, view.s.tabGroups, page?.id])
    if (blocked === fingerprint()) return
    blocked = ''
    const workspace = view.s.worktree
    const reload = async () => {
      view = await list()
      check(view.s.worktree === workspace)
    }
    const write = async (method: string, params: Record<string, unknown>) => {
      await guard()
      try { await call(method, params) }
      catch { blocked = fingerprint(); throw writeFailed }
    }
    const apply = (command: Record<string, unknown>) => write('layout.apply', { command: { workspace, ...command } })
    const activate = (tabId: string) => write('session.tabs.activate', { worktree: root, tabId })
    const entering = last !== root
    if (entering) pending = undefined
    let created = false
    if (!view.seat && entering) {
      const { profiles } = await o.browser(['tab', 'profile', 'list'])
      check(Array.isArray(profiles))
      const matches = profiles.filter(p => p?.label === '確認専用')
      const profile = matches[0]?.id
      check(matches.length === 1 && id(profile) && profile !== 'default', '確認専用のプロファイルを確認できません')
      await guard()
      blocked = fingerprint()
      await o.browser(['tab', 'create', '--worktree', 'path:' + root, '--profile', profile, '--url', url, '--split', 'left'])
      await reload()
      check(view.seat, '操縦席のタブを確認できません')
      blocked = ''
      created = true
    }
    if (!created && old === null && view.seat && !view.left) return warn()
    if (view.seat && (!view.left || view.seat.tabOrder.length > 1) &&
      (created || (old !== null && !old?.tabs[view.seatId!]))) {
      const restore = view.s.tabGroups.find(g => g.id === view.s.activeGroupId)!.activeTabId
      await write('session.tabs.move', { worktree: root, tabId: view.seatId, targetGroupId: view.talk.id, kind: 'split', splitDirection: 'left' })
      await reload()
      check(view.left && view.seat?.tabOrder.length === 1, layout)
      if (view.s.activeGroupId === view.seat.id && restore !== view.seatId && view.tabs.has(restore)) await activate(restore)
      created = true
    }
    if (!view.docs && (entering || page)) {
      await guard()
      const md = path.join(o.dir, '資料.md')
      await fs.writeFile(md, '# 資料\n\n開いたファイルや Web ページがここに集まります。\n', { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e })
      await apply({ type: 'openEditorTab', tabId: randomUUID(), fileId: md, contentType: 'editor',
        file: { filePath: md, relativePath: md, language: 'markdown' }, groupId: randomUUID(),
        split: { besideGroupId: view.talk.id, direction: 'right' }, createdAt: Date.now() })
      await reload()
      check(view.docs, '資料の枠を確認できません')
      created = true
    }
    last = root
    const { seat, talk, docs, tabs, chats, seatId } = view
    // 待っている間に人が境界を動かしたら、その幅を残す。
    const signature = JSON.stringify(view.s.tabGroupLayout)
    if (created && seat && docs) {
      pending = { root, groups: signature }
      o.measure?.(root)
    }
    if (pending?.groups !== signature) pending = undefined
    if (pending?.width) {
      await apply({ type: 'setGroupRatios', ratios: ratios(view.s.tabGroupLayout, pending.width) })
      pending = undefined
    }
    const recent = talk.recentTabIds?.findLast(k => chats.includes(k))
    const chat = chats.includes(talk.activeTabId) ? talk.activeTabId : recent ?? (old?.chat && chats.includes(old.chat) ? old.chat : chats[0]!)
    const roles: Record<string, Role> = Object.create(null)
    const move: string[] = []
    let show: string | undefined
    for (const [role, g] of [['seat', seat], ['talk', talk], ['docs', docs]] as const) {
      for (const key of g?.tabOrder ?? []) {
        const t = tabs.get(key)!
        // 枠を閉じている間に開いたものは、移せるようになるまで未処理のままにする。
        const known = old && Object.hasOwn(old.tabs, key)
        if (!docs && key !== seatId && !talking(t) && old !== null && !known) continue
        roles[key] = role
        if (key === seatId || talking(t) || !docs) continue
        if (role === 'docs' || old === null || known) continue
        move.push(key)
        if (key === g?.activeTabId && (!show || g.id === view.s.activeGroupId)) show = key
      }
    }
    const explicit = page && [...tabs].find(([, t]) => t.browserPageId === page.id)?.[0]
    if (explicit && (move.includes(explicit) || roles[explicit] === 'docs')) show = explicit
    const fileOf = (key: string) => {
      const t = tabs.get(key)!
      if (!['file', 'markdown', 'diff'].includes(t.type)) return
      const file = t.filePath || t.relativePath
      if (file) return JSON.stringify([file, t.mode === 'diff' || t.type === 'diff'])
    }
    const files = new Map<string, string>()
    for (const key of docs?.tabOrder ?? []) {
      const file = fileOf(key)
      if (file) files.set(file, key)
    }
    let failed = false
    for (const tabId of move) {
      const file = fileOf(tabId)
      const duplicate = file && files.get(file)
      if (duplicate) {
        if (show === tabId) show = duplicate
        continue
      }
      try {
        await write('session.tabs.move', { worktree: root, tabId, targetGroupId: docs!.id, kind: 'move-to-group' })
        roles[tabId] = 'docs'
        if (file) files.set(file, tabId)
      } catch (e) {
        if (e !== writeFailed) throw e
        delete roles[tabId]
        failed = true
      }
    }
    if (move.length) {
      await reload()
      for (const k of move) if (roles[k] === 'docs' && !view.docs?.tabOrder.includes(k)) {
        delete roles[k]
        failed = true
      }
      if (move.includes(talk.activeTabId) && roles[talk.activeTabId] && view.talk.activeTabId !== chat && view.chats.includes(chat)) await activate(chat)
    }
    if (show && view.docs?.tabOrder.includes(show) && view.docs.activeTabId !== show) await activate(show)
    if (failed) {
      await reload()
      blocked = fingerprint()
    }
    if (page && explicit && (await requestedPage(o.dir, root))?.id === page.id) await fs.rm(page.file, { force: true })
    const next = JSON.stringify({ root, tabs: roles, chat })
    if (JSON.stringify(old) !== next) await writeAtomic(file, next)
    warn(failed ? '並びを整えられません: 資料を移せませんでした' : '')
  }
  return {
    tick() {
      return running ??= tickOnce().catch(e => {
        if (e === changed || e === skip) { blocked = last = ''; return warn() }
        warn('並びを整えられません: ' + (e instanceof Problem ? e.message : 'Orca との通信に失敗しました'))
      }).finally(() => { running = undefined })
    },
    width(root: string, px: number) {
      if (pending?.root === root && Number.isFinite(px) && px > 0) pending.width = px
    },
    async prune(roots: string[]) {
      if (!roots.length || !await arrangeEnabled(o.dir)) return
      const live = new Set(roots.map(name))
      for (const file of await fs.readdir(folder).catch(() => [] as string[]))
        if (/^[a-f0-9]{64}\.json$/.test(file) && !live.has(file)) await fs.rm(path.join(folder, file), { force: true })
    },
    async stop() { stopped = true; await running }
  }
}

import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { promises as fsp, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, test, type TestContext } from 'node:test'
import { ASK_SCREEN, PERMIT_SCREEN, sampleBrowser, writeSample } from '../fixtures/demo.ts'
import { FAKE_LINT, OLD_M1 } from '../fixtures/drafts.ts'
import { sample, sampleChain } from '../fixtures/sample.ts'
import { draftLinter } from '../src/lint.ts'
import { boardsOf, keyOf, newUi, ROW_ACTS, rowSource, talkVia, type Board, type VRow } from '../src/view.ts'
import { renderWindow, todoRows, todoSections } from '../src/window-view.ts'
import type { AutomationRun, OwnerLive, WindowView } from '../src/protocol.ts'
import { createBoards } from './boards.ts'
import { unreflectedReturns } from '../src/unreflected.ts'
import { emptyFiles, SIGNAL } from '../src/store.ts'
import { automationFact, emptyCache, emptySnapshot, readSnapshot } from './orca-snapshot.ts'
import { askCli, createServer, orcaCli, parseTailnetHosts, stopReason, tabsOf, type AskCmd, type Consult, type Options, type Orca, type PluginRow, type PsAgent, type PsRow } from './server.ts'
import { askMessage, askNotice, askTitle } from './ask-tabs.ts'
import type { WorkerShow } from './orca-state.ts'
import type { Op } from '../src/model.ts'
import { countedRow } from '../src/state.ts'

const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p))

function workspace(name: string, files: Record<string, string> = {}): string {
  const root = tmp(`cockpit-${name}-`)
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  return root
}
/** 見本の青葉物流（架空）を、名前とメインの端末を替えて使う。 */
const cockpit = (name: string, over: Record<string, unknown> = {}) => {
  const c = structuredClone(sample()[0]!.cockpit) as unknown as Record<string, unknown>
  ;(c.workspace as { name: string }).name = name
  c.main = { agent: 'claude', terminal: 'term_main', run_id: 'run_main' }
  return JSON.stringify({ ...c, ...over })
}
const agent = (paneKey: string, over: Partial<PsAgent> = {}): PsAgent => ({ paneKey, state: 'working', stateStartedAt: 1, hasLivePty: true, ...over })

function fakeOrca(rows: PsRow[], plugins: PluginRow[] = [{ pluginKey: 'local.cockpit', status: 'running', needsReconsent: false, isDev: false }], owners: OwnerLive[] = [], shows: Record<string, WorkerShow> = {}, showDelay = 0, extraTerms: string[] = []) {
  const calls: string[][] = []
  const showCalls: string[] = []
  const boxes: string[] = []
  const orca: Orca = {
    ps: async () => rows,
    terminals: async () => [
      ...boxes.map((h) => ({ handle: h, tabId: 't', leafId: h })),
      { handle: 'term_main', tabId: 't', leafId: 'main' },
      { handle: 'term_w1', tabId: 't', leafId: 'w1' },
      { handle: 'term_aoba_w1', tabId: 't', leafId: 'aw1' },
      ...extraTerms.map((h) => ({ handle: h, tabId: 't', leafId: h }))
    ],
    plugins: async () => plugins,
    agents: async () => owners,
    show: async (dispatch) => {
      showCalls.push(dispatch)
      if (showDelay) await new Promise((r) => setTimeout(r, showDelay))
      return shows[dispatch] ?? null
    },
    send: async (t, text) => void calls.push(['send', t, text]),
    notifyRun: async (from, id, subject, body) => (calls.push(['run', from, id, subject, body]), []),
    mailbox: async (root) => {
      boxes.push(`term_box${boxes.length + 1}`)
      calls.push(['mailbox', root])
      return boxes.at(-1)!
    },
    activate: async (root) => void calls.push(['activate', root]),
    switchTerminal: async (t) => void calls.push(['switch', t]),
    closeTerminal: async (t) => void calls.push(['close', t]),
    openFile: async (root, abs, line) => void calls.push(line ? ['open', root, abs, String(line)] : ['open', root, abs]),
    ...sampleBrowser(rows, calls),
    ...sampleChain
  }
  return { orca, calls, showCalls }
}

const servers: { close(): Promise<void> }[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
})

async function start(rows: PsRow[], focusPath?: string, plugins?: PluginRow[], owners?: OwnerLive[], shows?: Record<string, WorkerShow>, showDelay?: number, more: { rpc?: Options['rpc']; consult?: Consult; terms?: string[]; ask?: AskCmd; tabs?: Orca['tabs']; chatOpen?: Orca['chatOpen']; chatLast?: Orca['chatLast']; notifyRun?: Orca['notifyRun']; mailbox?: Orca['mailbox']; mailboxFile?: string; tailnetHosts?: string[]; lint?: Options['lint']; runs?: Orca['runs']; runWorkers?: Orca['runWorkers']; home?: string; runInbox?: Orca['runInbox'] } = {}) {
  const dir = tmp('cockpit-dir-')
  const setFocus = (p: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(path.join(dir, 'focus.json'), JSON.stringify({ path: p, at: new Date().toISOString(), ...extra }))
  if (focusPath) setFocus(focusPath)
  const fake = fakeOrca(rows, plugins, owners, shows, showDelay, more.terms)
  if (more.tabs) fake.orca.tabs = more.tabs
  if (more.chatOpen) fake.orca.chatOpen = more.chatOpen
  if (more.chatLast) fake.orca.chatLast = more.chatLast
  if (more.notifyRun) fake.orca.notifyRun = more.notifyRun
  if (more.mailbox) fake.orca.mailbox = more.mailbox
  if (more.runs) fake.orca.runs = more.runs
  if (more.runWorkers) fake.orca.runWorkers = more.runWorkers
  if (more.runInbox) fake.orca.runInbox = more.runInbox
  if (more.mailboxFile) writeFileSync(path.join(dir, 'mailbox.json'), more.mailboxFile)
  const s = createServer({ port: 0, dir, orca: fake.orca, rpc: more.rpc, consult: more.consult, ask: more.ask, tailnetHosts: more.tailnetHosts, lint: more.lint, home: more.home })
  servers.push(s)
  const port = await s.listen()
  const origin = `http://127.0.0.1:${port}`
  const post = async (name: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${origin}/api/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'x-cockpit-token': s.token, ...headers },
      body: JSON.stringify(body)
    })
    return { status: r.status, body: await r.json() }
  }
  return { s, port, origin, post, setFocus, dir, orca: fake.orca, calls: fake.calls, showCalls: fake.showCalls }
}

function listen(port: number, token: string) {
  const got: WindowView[] = []
  const ping = Promise.withResolvers<void>()
  let buf = ''
  const req = http.get({ host: '127.0.0.1', port, path: `/events?token=${token}` }, (res) => {
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        if (line === ': ping') ping.resolve()
        if (line.startsWith('data: ')) got.push(JSON.parse(line.slice(6)))
      }
    })
  })
  servers.push({ close: async () => void req.destroy() })
  // 上限は回数でなく時刻で持ち、広く取る。待つ条件は出来事なので、通る回は速さが変わらず、重い機械（ほかの試験と同時）でだけ長く待つ（追加 43）。
  const until = async (ok: (v: WindowView) => boolean): Promise<WindowView> => {
    for (const end = Date.now() + 20_000; Date.now() < end; ) {
      const v = got.findLast(ok)
      if (v) return v
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error(`届きませんでした: ${JSON.stringify(got.at(-1)?.boards.map((b) => b.root))}`)
  }
  return { got, until, ping: ping.promise, disconnect: () => req.destroy() }
}
const board = (v: WindowView, root: string) => v.boards.find((b) => b.root === root)

/** 操縦席のある本線 3 つ（a に worker の子）、操縦席の無い本線 1 つ。 */
function workspaces() {
  const a = workspace('a', { '.orca/cockpit.json': cockpit('案件A') })
  const b = workspace('b', { '.orca/cockpit.json': cockpit('案件B', { cards: [] }) })
  const c = workspace('c', { '.orca/cockpit.json': cockpit('案件C', { cards: [] }) })
  const bare = workspace('bare')
  const child = workspace('a-w1')
  const rows: PsRow[] = [
    { worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [agent('t:main')] },
    { worktreeId: 'r::b', path: b, parentWorktreeId: null, agents: [] },
    { worktreeId: 'r::c', path: c, parentWorktreeId: null, agents: [agent('t:c')] },
    { worktreeId: 'r::c-w1', path: workspace('c-w1'), parentWorktreeId: 'r::c', agents: [agent('t:c1', { hasLivePty: false }), agent('t:c2', { state: 'done' })] },
    { worktreeId: 'r::a-w1', path: child, parentWorktreeId: 'r::a', agents: [agent('t:w1', { state: 'blocked', conversationName: 'w1' })] },
    { worktreeId: 'r::bare', path: bare, parentWorktreeId: null, displayName: '操縦席の無い案件', agents: [] }
  ]
  return { a, b, c, bare, child, rows }
}
const ready = (w: WindowView) => w.boards.length === 3

test('トークンが無い・Origin が違う・Host が違う書き込みを断る', async () => {
  const { a, rows } = workspaces()
  const { post, origin, port } = await start(rows, a)
  const op = { root: a, item_id: 'r5', item_rev: 1, type: 'accept' }
  assert.equal((await post('op', op, { 'x-cockpit-token': 'x' })).status, 403)
  assert.equal((await post('op', op, { origin: 'https://evil.example' })).status, 403)
  const rebound = await new Promise<number>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/op', method: 'POST', headers: { host: `evil.example:${port}`, origin } }, (res) => resolve(res.statusCode!))
    req.end('{}')
  })
  assert.equal(rebound, 403)
  assert.equal((await fetch(`${origin}/events?token=bad`)).status, 403)
  assert.throws(() => readFileSync(path.join(a, '.orca/cockpit.user.json')))
})

/** Host を指定して送る（fetch は Host を変えられない）。tailscale serve は元の Host のまま 127.0.0.1 に繋ぐ。 */
function viaHost(port: number, method: string, p: string, headers: Record<string, string>, body?: unknown) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers } }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => {
        text += c
        // SSE は閉じないので、最初の 1 通で切る。
        if (res.headers['content-type']?.startsWith('text/event-stream') && text.includes('\n\n')) req.destroy(), resolve({ status: res.statusCode!, text })
      })
      res.on('end', () => resolve({ status: res.statusCode!, text }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

test('tailnet のホスト名を渡さなければ、tailscale serve 経由の Host と Origin は今どおり断る', async () => {
  const { a, rows } = workspaces()
  const { s, port, post } = await start(rows, a)
  const ts = 'mac.tail1234.ts.net'
  assert.equal((await viaHost(port, 'GET', '/', { host: ts })).status, 403)
  assert.equal((await viaHost(port, 'GET', `/events?token=${s.token}`, { host: ts })).status, 403)
  assert.equal((await viaHost(port, 'POST', '/api/op', { host: ts, origin: `https://${ts}`, 'x-cockpit-token': s.token }, { root: a, item_id: 'r5', item_rev: 1, type: 'accept' })).status, 403)
  assert.equal((await post('op', { root: a, item_id: 'r5', item_rev: 1, type: 'accept' }, { origin: `https://${ts}` })).status, 403)
  assert.throws(() => readFileSync(path.join(a, '.orca/cockpit.user.json')))
})

test('渡した tailnet のホスト名は、https の Origin とトークンが合えば読み込みと操作を通し、ほかは断る', async () => {
  const { a, rows } = workspaces()
  const ts = 'mac.tail1234.ts.net'
  const { s, port, post } = await start(rows, a, undefined, undefined, undefined, undefined, { tailnetHosts: [ts] })
  const op = { root: a, item_id: 'r5', item_rev: 1, type: 'accept' }
  const page = await viaHost(port, 'GET', '/', { host: ts })
  assert.equal(page.status, 200)
  assert.match(page.text, new RegExp(`content="${s.token}"`))
  assert.equal((await viaHost(port, 'GET', '/window/page.ts', { host: ts })).status, 200)
  assert.equal((await viaHost(port, 'GET', `/events?token=${s.token}`, { host: ts })).status, 200)
  // 断るもの: 一覧に無い tailnet の名前・http の Origin・別の Origin・違うトークン・トークン無しの SSE
  assert.equal((await viaHost(port, 'GET', '/', { host: 'other.tail1234.ts.net' })).status, 403)
  assert.equal((await viaHost(port, 'POST', '/api/op', { host: 'other.tail1234.ts.net', origin: 'https://other.tail1234.ts.net', 'x-cockpit-token': s.token }, op)).status, 403)
  assert.equal((await viaHost(port, 'POST', '/api/op', { host: ts, origin: `http://${ts}`, 'x-cockpit-token': s.token }, op)).status, 403)
  assert.equal((await viaHost(port, 'POST', '/api/op', { host: ts, origin: 'https://evil.example', 'x-cockpit-token': s.token }, op)).status, 403)
  assert.equal((await viaHost(port, 'POST', '/api/op', { host: ts, origin: `https://${ts}`, 'x-cockpit-token': 'x' }, op)).status, 403)
  assert.equal((await viaHost(port, 'GET', '/events?token=bad', { host: ts })).status, 403)
  assert.throws(() => readFileSync(path.join(a, '.orca/cockpit.user.json')))
  const ok = await viaHost(port, 'POST', '/api/op', { host: ts, origin: `https://${ts}`, 'x-cockpit-token': s.token }, op)
  assert.equal(ok.status, 200, ok.text)
  assert.equal(JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8')).ops.at(-1).type, 'accept')
})

test('COCKPIT_TAILNET_HOSTS はホスト名[:ポート] だけを読み、空なら何も許さない', () => {
  assert.deepEqual(parseTailnetHosts(undefined), [])
  assert.deepEqual(parseTailnetHosts(''), [])
  assert.deepEqual(parseTailnetHosts(' Mac.Tail1234.ts.net. , mac.tail1234.ts.net:8443 '), ['mac.tail1234.ts.net', 'mac.tail1234.ts.net:8443'])
  assert.deepEqual(parseTailnetHosts('mac.tail1234.ts.net:443,mac.tail1234.ts.net.:443'), ['mac.tail1234.ts.net', 'mac.tail1234.ts.net'])
  assert.deepEqual(parseTailnetHosts('*.ts.net,https://mac.tail1234.ts.net,mac,a b.ts.net,mac.tail1234.ts.net:8443:443'), [])
})

test('ページだけにトークンを埋め、TS は型を除いて配る。一覧に無いファイルは配らない', async () => {
  const { s, origin } = await start([])
  assert.match(await (await fetch(origin)).text(), new RegExp(`content="${s.token}"`))
  const js = await fetch(`${origin}/src/view.ts`)
  assert.match(js.headers.get('content-type') ?? '', /javascript/)
  assert.doesNotMatch(await js.text(), /: Ui\b/)
  assert.equal((await fetch(`${origin}/src/store.ts`)).status, 404)
  assert.equal((await fetch(`${origin}/window/server.ts`)).status, 404)
})

test('読み込み表示は HTML に含み、JS だけを ETag で再検証する', async () => {
  const { origin } = await start([])
  const page = await fetch(origin)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.match(await page.text(), /操縦席を読み込んでいます…/)
  const url = origin + '/window/page.ts'
  const js = await fetch(url)
  const etag = js.headers.get('etag')
  assert.ok(etag)
  assert.equal(js.headers.get('cache-control'), 'no-cache')
  const cached = await fetch(url, { headers: { 'if-none-match': etag } })
  assert.equal(cached.status, 304)
  assert.equal(cached.headers.get('etag'), etag)
  assert.equal(await cached.text(), '')
  assert.equal((await fetch(url, { headers: { 'if-none-match': '"old"' } })).status, 200)
})

test('ページが import でたどるファイルは全部配る', async () => {
  const { origin } = await start([])
  const seen = new Set<string>()
  const walk = async (p: string): Promise<void> => {
    if (seen.has(p)) return
    seen.add(p)
    const r = await fetch(`${origin}/${p}`)
    assert.equal(r.status, 200, `${p} を配っていない`)
    for (const [, rel] of (await r.text()).matchAll(/^import [^'"]*['"](\.[^'"]+)['"]/gm)) await walk(path.posix.join(path.posix.dirname(p), rel))
  }
  await walk('window/page.ts')
  assert.ok(seen.has('src/morph.ts'))
})

test('画面の操作の表: 決まった名前だけを受け、空の要求には名前ごとに決まった応答を返す（t203）', async () => {
  const { post } = await start([])
  const stale = { status: 409, body: { error: '表示中のワークスペースが変わりました。もう一度押してください' } }
  const got = Object.fromEntries(await Promise.all(['op', 'talk', 'ask', 'answer', 'asklookup', 'askdecide', 'asktab', 'notify', 'open', 'clip', 'openurl', 'activate', 'focus', 'nope', 'hasOwnProperty'].map(async (n) => [n, await post(n, {})])))
  assert.deepEqual(got, {
    op: stale, talk: stale, ask: stale, answer: stale, asklookup: stale, askdecide: stale, asktab: stale, notify: stale, open: stale,
    clip: { status: 400, body: { error: '本文か書式の形が違います' } },
    openurl: { status: 200, body: { opened: false, reason: 'http と https の URL だけ開きます' } },
    activate: { status: 409, body: { error: 'Orca にないワークスペースです' } },
    focus: { status: 200, body: { focused: false } },
    nope: { status: 404, body: { error: 'ありません' } },
    hasOwnProperty: { status: 404, body: { error: 'ありません' } }
  })
})

test('全案件の操縦席を送る。操縦席の無い本線は「見ていない」、前面が worker なら親を Orca で表示中にする', async () => {
  const { a, b, c, bare, child, rows } = workspaces()
  const { s, port } = await start(rows, child)
  const v = await listen(port, s.token).until(ready)
  assert.deepEqual(v.boards.map((x) => x.root).sort(), [a, b, c].sort())
  assert.deepEqual(v.unseen, [{ name: '操縦席の無い案件', path: bare }])
  assert.equal(v.focused, a)
  assert.deepEqual(board(v, a)!.workers.map((w) => [w.terminalId, w.stop]), [['term_w1', 'blocked']])
  // 端末の落ちたものと、端末が開いたままでもターンを終えたもの（t:c2）は動いているに数えない。
  assert.equal(v.live, 3)
})

test('送る量を絞る: 14 日より前に片付いたカードと、タスクの済んだ作業の記録は送らない', async () => {
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString()
  const c = JSON.parse(cockpit('案件A'))
  c.cards.push({ id: 'old', rev: 1, kind: 'decide', title: '昔の判断', state: 'done', resolved_at: old })
  // 依頼の証拠の「これでよい」が指すカードは古くても送る（窓の済の判定が版を見るため。Codex 中 7）。
  c.cards.push({ id: 'proof', rev: 1, kind: 'review', title: '昔の見て', state: 'done', resolved_at: old })
  c.cards.push({ id: 'linked', rev: 1, kind: 'decide', title: '昔の決める', state: 'done', resolved_at: old, request_id: 'q2' })
  c.requests = [{ id: 'q1', at: old, title: '依頼', evidence: [{ when: 1, kind: 'op', ref: '1', card: 'proof' }] }, { id: 'q2', at: old, title: '依頼 2' }]
  c.tasks[0].done = ['長い作業の記録']
  const a = workspace('a', { '.orca/cockpit.json': JSON.stringify(c) })
  const { s, port } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  const v = await listen(port, s.token).until((w) => !!board(w, a)?.cockpit)
  const got = board(v, a)!.cockpit!
  assert.ok(!got.cards.some((x) => x.id === 'old'))
  assert.ok(got.cards.some((x) => x.id === 'proof'))
  assert.ok(got.cards.some((x) => x.id === 'linked'), '依頼に結ばれたカードも送る（依頼の今の判定が読む）')
  assert.ok(got.cards.some((x) => x.id === 'd19'))
  assert.equal(got.tasks[0]!.done, undefined)
})

test('.orca の外へ出るパスとシンボリックリンクは読まず、開かない', async () => {
  const outside = workspace('outside', { 'secret.svg': '<svg>secret</svg>' })
  const c = JSON.parse(cockpit('案件A'))
  c.cards[0].figure = '.orca/cockpit/figures/leak.svg'
  const a = workspace('a', { '.orca/cockpit.json': JSON.stringify(c), 'docs/x.md': 'x' })
  mkdirSync(path.join(a, '.orca/cockpit/figures'), { recursive: true })
  symlinkSync(path.join(outside, 'secret.svg'), path.join(a, '.orca/cockpit/figures/leak.svg'))
  const { s, port, post, calls } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  const v = await listen(port, s.token).until((w) => !!board(w, a)?.cockpit)
  assert.equal(board(v, a)!.figures['.orca/cockpit/figures/leak.svg'], undefined)
  assert.ok(board(v, a)!.errors.some((e) => /\.orca の外は読みません/.test(e)))
  assert.equal((await post('open', { root: a, path: '../outside/secret.svg' })).body.opened, false)
  assert.equal((await post('open', { root: a, path: '/etc/passwd' })).body.opened, false)
  assert.deepEqual((await post('open', { root: outside, path: 'secret.svg' })).status, 409)
  assert.deepEqual((await post('open', { root: a, path: 'docs/x.md' })).body, { opened: true, how: 'Orca' })
  assert.equal(calls.filter((x) => x[2] === 'create').length, 1)
})

test('操縦席のプラグインが承認待ちなら、Orca に合わせた切り替えが止まっていることを上の帯に出す', async () => {
  const { a, rows } = workspaces()
  const { s, port } = await start(rows, a, [{ pluginKey: 'local.cockpit', status: 'pending', needsReconsent: true }])
  const v = await listen(port, s.token).until((w) => w.errors.length > 0)
  assert.deepEqual(v.errors, ['Orca のプラグインが承認待ちのため、Orca に合わせた切り替えが止まっています'])
})

test('ファイルの変更と前面の切り替えが SSE で届く', async () => {
  const { a, b, rows } = workspaces()
  const { s, port, setFocus } = await start(rows, a)
  const sse = listen(port, s.token)
  await sse.until(ready)
  writeFileSync(path.join(a, '.orca/cockpit.json'), cockpit('書き換えた'))
  await sse.until((w) => board(w, a)?.cockpit?.workspace.name === '書き換えた')
  setFocus(b)
  await sse.until((w) => w.focused === b)
})

test('操作は共有の関数で cockpit.user.json に追記し、押した瞬間にはメインに送らない。知らないカード・別の本線・古い版は断る', async () => {
  const { a, rows } = workspaces()
  const { s, port, post, calls } = await start(rows, a)
  await listen(port, s.token).until(ready)
  assert.equal((await post('op', { root: a, item_id: 'r5', item_rev: 1, type: 'accept' })).status, 200)
  assert.deepEqual(calls, [])
  const log = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8'))
  assert.deepEqual(log.ops.map((o: { op_id: number; type: string }) => [o.op_id, o.type]), [[1, 'accept']])
  assert.equal((await post('op', { root: a, item_id: 'nope', item_rev: 1, type: 'accept' })).status, 400)
  assert.equal((await post('op', { root: a, item_id: 'r5', item_rev: 1, type: 'need_context' })).status, 400, '版 1 の操作は受けない')
  assert.equal((await post('op', { root: '/elsewhere', item_id: 'r5', item_rev: 1, type: 'accept' })).status, 409)
  assert.equal((await post('op', { root: a, item_id: 'd22', item_rev: 1, type: 'sent' })).status, 409)
})

test('担当と話す: 話し中の操作を 1 度だけ記録し、担当の端末・チャットのワークスペース・窓口の端末を前に出す', async () => {
  const { a, child, rows } = workspaces()
  const owners: OwnerLive[] = [{ session: 'sess-aws', kind: 'chat', state: 'working', worktree: child }]
  const { s, port, post, calls } = await start(rows, a, undefined, owners)
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('talk', { root: a, item_id: 'r5', item_rev: 1 })).body, { opened: true, how: '配車画面の改修の端末' })
  assert.deepEqual((await post('talk', { root: a, item_id: 'r5', item_rev: 1 })).body.opened, true)
  assert.deepEqual((await post('talk', { root: a, item_id: 'd21', item_rev: 1 })).body, { opened: true, how: 'AWS 構成案の担当', tab: 'AWS 構成案（担当）' })
  assert.deepEqual((await post('talk', { root: a, item_id: 'd22', item_rev: 2 })).body, { opened: true, how: '窓口の端末' })
  assert.deepEqual(calls.filter((x) => x[0] !== 'send'), [['switch', 'term_aoba_w1'], ['switch', 'term_aoba_w1'], ['activate', child], ['switch', 'term_main']])
  const log = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8'))
  assert.deepEqual(log.ops.map((o: { item_id: string; type: string }) => `${o.item_id}:${o.type}`), ['r5:talk', 'd21:talk', 'd22:talk'])
  assert.equal((await post('talk', { root: a, item_id: 'nope' })).status, 409)
})

/** consult --card の代わり。立てたタブを Orca の端末の一覧に足し、呼ばれた (root, カード) を残す。fail なら理由で落ちる。 */
function fakeConsult(terms: string[], fail?: string) {
  const asked: string[][] = []
  const consult: Consult = async (root, card) => {
    asked.push([root, card])
    if (fail) throw new Error(fail)
    if (!terms.includes('term_consult')) terms.push('term_consult')
    return 'term_consult'
  }
  return { consult, asked }
}
const talkOps = (root: string) => JSON.parse(readFileSync(path.join(root, '.orca/cockpit.user.json'), 'utf8')).ops.map((o: { item_id: string; type: string; terminal?: string }) => [o.item_id, o.type, o.terminal ?? null])

test('担当と協議: 担当のいないカードはカードの相談のタブを立て、タブの handle を話し中の記録に残す。2 回目は consult が前に出すだけで記録を重ねない', async () => {
  const { a, rows } = workspaces()
  const terms: string[] = []
  const { consult, asked } = fakeConsult(terms)
  const { s, port, post, calls } = await start(rows, a, undefined, undefined, undefined, undefined, { consult, terms })
  const ev = listen(port, s.token)
  await ev.until(ready)
  assert.deepEqual((await post('talk', { root: a, item_id: 'd22', item_rev: 2 })).body, { opened: true, how: '相談のタブ' })
  assert.deepEqual((await post('talk', { root: a, item_id: 'd22', item_rev: 2 })).body, { opened: true, how: '相談のタブ' })
  // 連打（同じ読み直しを待つ 2 つの要求）でも、同じタブの記録は 1 つ（Codex 重大 1）。
  await Promise.all([post('talk', { root: a, item_id: 'd22', item_rev: 2 }), post('talk', { root: a, item_id: 'd22', item_rev: 2 })])
  assert.deepEqual(asked.length, 4)
  assert.deepEqual(calls.filter((x) => x[0] === 'switch' || x[0] === 'activate'), [], 'タブは consult が前に出す')
  assert.deepEqual(talkOps(a), [['d22', 'talk', 'term_consult']])
  const w = await ev.until((v) => !!board(v, a)?.terminals?.includes('term_consult'))
  assert.equal(board(w, a)?.terminals?.includes('term_main'), true)
  // 担当のいるカードと、全体のタブの仕事の協議（カードの無い talk）は相談にしない。
  assert.equal((await post('talk', { root: a, item_id: 'r5', item_rev: 1 })).body.how, '配車画面の改修の端末')
  assert.equal((await post('talk', { root: a, stream: 's4' })).body.how, '窓口の端末')
  assert.deepEqual(asked.length, 4)
})

test('担当と協議: consult がチャットで相談を立てたら（handle が orca_session_id:…）、チャットが開いているあいだ話し中を保つ（追加 30）', async () => {
  const { a, rows } = workspaces()
  const consult: Consult = async () => 'orca_session_id:c22'
  const { s, port, post } = await start(rows, a, undefined, undefined, undefined, undefined, { consult, chatOpen: async (h) => h === 'orca_session_id:c22' })
  const ev = listen(port, s.token)
  await ev.until(ready)
  assert.deepEqual((await post('talk', { root: a, item_id: 'd22', item_rev: 2 })).body, { opened: true, how: '相談のタブ' })
  assert.deepEqual(talkOps(a), [['d22', 'talk', 'orca_session_id:c22']])
  const w = await ev.until((v) => !!board(v, a)?.terminals?.includes('orca_session_id:c22'))
  assert.equal(board(w, a)?.terminals?.includes('term_main'), true, '端末の handle は今どおり')
})

test('一緒に作る仕事の担当がターンを終えたら、最後の返事を読んで担当の様子に載せる。ほかの担当と作業中の担当は読まない（追加 27）', async () => {
  const sample0 = JSON.parse(cockpit('案件A')) as { streams: { id: string; form?: string }[] }
  sample0.streams.find((x) => x.id === 's2')!.form = 'cowork'
  const a = workspace('a', { '.orca/cockpit.json': JSON.stringify(sample0) })
  const rows: PsRow[] = [{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [agent('t:main')] }]
  const asked: string[] = []
  const owners: OwnerLive[] = [{ session: 'sess-aws', kind: 'chat', state: 'done', updatedAt: 5 }, { session: 'sess-other', kind: 'chat', state: 'done', updatedAt: 5 }]
  const { s, port } = await start(rows, a, undefined, owners, undefined, undefined, { chatLast: async (h) => (asked.push(h), '下書きです。\n\n入口も描きますか？') })
  const w = await listen(port, s.token).until((v) => !!board(v, a)?.owners?.some((o) => o.last))
  assert.deepEqual(board(w, a)?.owners?.map((o) => [o.session, o.last]), [['sess-aws', '下書きです。\n\n入口も描きますか？'], ['sess-other', undefined]])
  assert.deepEqual([...new Set(asked)], ['orca_session_id:sess-aws'])
})

test('一緒に作る仕事の担当がターンを終えたら、担当の Run の終わっていない worker を読んで窓に送る。作業中の担当の Run は読まない（t153）', async () => {
  const sample0 = JSON.parse(cockpit('案件A')) as { streams: { id: string; form?: string }[]; owners: { id: string; terminal?: string }[] }
  sample0.streams.find((x) => x.id === 's2')!.form = 'cowork'
  sample0.owners.find((o) => o.id === 'o1')!.terminal = 'structworker_aws'
  const a = workspace('a', { '.orca/cockpit.json': JSON.stringify(sample0) })
  const rows: PsRow[] = [{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [agent('t:main')] }]
  const read: string[] = []
  const runs: Orca['runs'] = async () => ({ runs: [{ id: 'run_aws', coordinator: 'structworker_aws' }, { id: 'run_main', coordinator: null }] })
  const runWorkers: Orca['runWorkers'] = async (run) => (read.push(run), [{ dispatchId: 'ctx_w', state: 'ready', liveness: 'live' }])
  const done: OwnerLive[] = [{ session: 'sess-aws', kind: 'chat', state: 'done', updatedAt: 5 }]
  const { s, port } = await start(rows, a, undefined, done, undefined, undefined, { runs, runWorkers })
  const w = await listen(port, s.token).until((v) => !!board(v, a)?.coordinating?.o1)
  assert.deepEqual(board(w, a)?.coordinating, { o1: ['ctx_w'] })
  assert.deepEqual([...new Set(read)], ['run_aws'])

  read.length = 0
  const busy = await start(rows, a, undefined, [{ ...done[0]!, state: 'working' }], undefined, undefined, { runs, runWorkers })
  const w2 = await listen(busy.port, busy.s.token).until((v) => !!board(v, a)?.owners?.length)
  assert.deepEqual([board(w2, a)?.coordinating, read], [undefined, []])
})

test('担当と協議: 最初の連打でも記録は 1 つ。相談に回すときも、consult が失敗して窓口に回すときも（Codex 2 回目 中 1・2）', async () => {
  for (const fail of [undefined, 'consult: 失敗']) {
    const { a, rows } = workspaces()
    const terms: string[] = []
    const { consult } = fakeConsult(terms, fail)
    const { s, port, post } = await start(rows, a, undefined, undefined, undefined, undefined, { consult, terms })
    await listen(port, s.token).until(ready)
    await Promise.all([post('talk', { root: a, item_id: 'd22', item_rev: 2 }), post('talk', { root: a, item_id: 'd22', item_rev: 2 }), post('talk', { root: a, item_id: 'd22', item_rev: 2 })])
    assert.deepEqual(talkOps(a), [['d22', 'talk', fail ? null : 'term_consult']])
  }
})

test('担当と協議: consult が失敗したら理由を返して窓口に回し、handle の無い話し中として記録する', async () => {
  const { a, rows } = workspaces()
  const { consult, asked } = fakeConsult([], 'consult: 操縦席が見つからない')
  const { s, port, post, calls } = await start(rows, a, undefined, undefined, undefined, undefined, { consult })
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('talk', { root: a, item_id: 'd22', item_rev: 2 })).body, { opened: true, how: '窓口の端末', note: '相談のタブを開けませんでした（consult: 操縦席が見つからない）' })
  assert.deepEqual(asked, [[a, 'd22']])
  assert.deepEqual(calls.filter((x) => x[0] === 'switch'), [['switch', 'term_main']])
  assert.deepEqual(talkOps(a), [['d22', 'talk', null]])
})

test('担当と協議: 相談のタブは報告のカードでも handle を残す。consult の間に版が変わったら窓口に回さず、記録できなかった理由だけ返す（Codex 重大 2・3）', async () => {
  const { a, rows } = workspaces()
  const file = path.join(a, '.orca/cockpit.json')
  const c = JSON.parse(readFileSync(file, 'utf8'))
  c.cards.push({ id: 'a9', rev: 1, kind: 'report', state: 'open', title: '議事録の置き場所を変えた', stream: 's4', done: [{ what: '置き場所を変えた' }] })
  writeFileSync(file, JSON.stringify(c))
  const terms: string[] = []
  const base = fakeConsult(terms)
  let bump = false
  const consult: Consult = async (root, card) => {
    const h = await base.consult(root, card)
    if (bump) {
      const now = JSON.parse(readFileSync(file, 'utf8'))
      now.cards.find((x: { id: string }) => x.id === 'd22').rev = 3
      writeFileSync(file, JSON.stringify(now))
    }
    return h
  }
  const { s, port, post, calls } = await start(rows, a, undefined, undefined, undefined, undefined, { consult, terms })
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('talk', { root: a, item_id: 'a9', item_rev: 1 })).body, { opened: true, how: '相談のタブ' })
  assert.deepEqual(talkOps(a), [['a9', 'talk', 'term_consult']])
  bump = true
  const r = (await post('talk', { root: a, item_id: 'd22', item_rev: 2 })).body
  assert.equal(r.opened, true)
  assert.equal(r.how, '相談のタブ')
  assert.match(r.reason, /書き換えました/)
  assert.equal(r.terminal, 'term_consult', '記録できなかったタブも呼び出し元が特定できる')
  assert.deepEqual(calls.filter((x) => x[0] === 'switch' || x[0] === 'activate'), [], '窓口に回さない')
  assert.deepEqual(talkOps(a), [['a9', 'talk', 'term_consult']])
})

test('相談の返しは送るカードのものだけを、表示に使う欄に絞って窓に送る（Codex 中 5）', async () => {
  const { a, rows } = workspaces()
  mkdirSync(path.join(a, '.orca/consult'), { recursive: true })
  writeFileSync(path.join(a, '.orca/consult/d22.returns.jsonl'), JSON.stringify({ return_id: 'd22-1', choice: 'send', decisions: [{ text: '送る', quote: '長い原文'.repeat(50) }], open: ['x'], note: 'y'.repeat(5000) }) + '\n')
  writeFileSync(path.join(a, '.orca/consult/gone.returns.jsonl'), JSON.stringify({ return_id: 'gone-1' }) + '\n')
  const { s, port } = await start(rows, a)
  const w = await listen(port, s.token).until((v) => ready(v) && !!board(v, a)?.consults)
  assert.deepEqual(board(w, a)!.consults, [{ card: 'd22', path: path.join(a, '.orca/consult/d22.md'), returnsPath: path.join(a, '.orca/consult/d22.returns.jsonl'),
    returns: [{ return_id: 'd22-1', choice: 'send', decisions: [{ text: '送る' }] }] }])
})

/**
 * consult --ask の代わり。控えの頭を書き（consult と同じ形）、呼ばれた (id・結び先・質問) を残す。fail なら理由で落ちる。
 * 立てるのに wait ミリ秒かかる（同時の 2 問が同じ id を採らないことを見る）。
 */
function fakeAsk(fail?: string, wait = 0) {
  const asked: [string, string, string | undefined, string | undefined, string | undefined][] = []
  const streams: (string | undefined)[] = []
  const ask: AskCmd = async (root, id, o) => {
    asked.push([path.basename(root), id, o.card, o.task, o.question])
    streams.push(o.stream)
    await new Promise((r) => setTimeout(r, wait))
    if (fail) throw new Error(fail)
    const memo = path.join(root, '.orca/consult', `ask-${id}.md`)
    mkdirSync(path.dirname(memo), { recursive: true })
    try {
      readFileSync(memo)
    } catch {
      writeFileSync(memo, `# ${askTitle('案件A', id)}\n${o.card ? `- カード: ${o.card}\n` : ''}${o.task ? `- タスク: ${o.task}\n` : ''}${o.stream ? `- 仕事: ${o.stream}\n` : ''}- 写した窓口の会話: s1（窓口の会話 09:05 時点）\n\n`)
    }
    return `term_${id}`
  }
  return { ask, asked, streams }
}

test('仕事に質問する（R220）: 仕事 id を consult --ask の --on-stream に渡し、控えの頭の「- 仕事:」で質問を仕事に結ぶ。知らない仕事・結び先 2 つは断る', async () => {
  const { a, rows } = workspaces()
  const { ask, asked, streams } = fakeAsk()
  const { s, port, post } = await start(rows, a, undefined, undefined, undefined, undefined, { ask })
  const ev = listen(port, s.token)
  await ev.until(ready)
  assert.deepEqual((await post('ask', { root: a, question: '構成図の方針は？', stream: 's2' })).body, { opened: true, ask: 'ask1' })
  assert.deepEqual([asked[0]!.slice(1), streams[0]], [['ask1', undefined, undefined, '構成図の方針は？'], 's2'])
  assert.equal((await post('ask', { root: a, question: 'x', stream: 's9' })).status, 409)
  assert.equal((await post('ask', { root: a, question: 'x', stream: 's2', task: 't1' })).status, 400)
  await post('ask', { root: a, ask: 'ask1', question: '続き', stream: 's1' })
  assert.equal(streams.at(-1), undefined)
  const w = await ev.until((v) => (board(v, a)?.asks ?? []).length === 1)
  assert.deepEqual(board(w, a)!.asks!.map((x) => [x.id, x.card, x.task, x.stream]), [['ask1', undefined, undefined, 's2']])
})

test('窓から質問する: 新しい質問は質問 id を 1 つずつ採って consult --ask に結び先と質問を渡し、続きは同じ id で送る。知らない質問・空の質問・知らない結び先は断る', async () => {
  const { a, rows } = workspaces()
  const { ask, asked } = fakeAsk(undefined, 30)
  const { s, port, post } = await start(rows, a, undefined, undefined, undefined, undefined, { ask })
  const ev = listen(port, s.token)
  await ev.until(ready)
  // 同時に押した 2 問は別の id になる（consult が控えを書くまで次の id を採らない）。
  const [one, two] = await Promise.all([post('ask', { root: a, question: '入口は 1 つ？', card: 'd21' }), post('ask', { root: a, question: '全体の質問', task: 't1' })])
  assert.deepEqual([one.body, two.body], [{ opened: true, ask: 'ask1' }, { opened: true, ask: 'ask2' }])
  assert.deepEqual(asked, [[path.basename(a), 'ask1', 'd21', undefined, '入口は 1 つ？'], [path.basename(a), 'ask2', undefined, 't1', '全体の質問']])
  assert.deepEqual((await post('ask', { root: a, ask: 'ask1', question: '  続き  ', card: 'd22' })).body, { opened: true, ask: 'ask1' })
  assert.deepEqual(asked.at(-1), [path.basename(a), 'ask1', undefined, undefined, '続き'], '続きは結び先を変えない')
  assert.equal((await post('ask', { root: a, ask: 'ask9', question: 'x' })).status, 409)
  assert.equal((await post('ask', { root: a, question: '   ' })).status, 400)
  assert.equal((await post('ask', { root: a, question: 'x', card: 'zz' })).status, 409)
  // 控えの頭は送った直後の配信に載る（待つ表示を質問に結ぶ）。
  const w = await ev.until((v) => (board(v, a)?.asks ?? []).length === 2)
  assert.deepEqual(board(w, a)!.asks!.map((x) => [x.id, x.card, x.task, x.at, x.answers]), [['ask1', 'd21', undefined, '09:05', 0], ['ask2', undefined, 't1', '09:05', 0]])
})

test('窓から質問する: 同じ案件を開く 2 つの常駐のプロセスでも、新しい質問の id は重ならない（Codex 重大 4）', async () => {
  const { a, rows } = workspaces()
  const one = fakeAsk(undefined, 40)
  const two = fakeAsk(undefined, 40)
  const x = await start(rows, a, undefined, undefined, undefined, undefined, { ask: one.ask })
  const y = await start(rows, a, undefined, undefined, undefined, undefined, { ask: two.ask })
  await Promise.all([listen(x.port, x.s.token).until(ready), listen(y.port, y.s.token).until(ready)])
  const got = await Promise.all([x.post('ask', { root: a, question: '一' }), y.post('ask', { root: a, question: '二' })])
  assert.deepEqual(got.map((r) => r.body.ask).sort(), ['ask1', 'ask2'])
  assert.deepEqual([...one.asked, ...two.asked].map((q) => q[1]).sort(), ['ask1', 'ask2'])
})

test('窓から質問する: 前の質問に答えが無いあいだは続きを送らない。質問の中の控えの見出しと同じ形の行は 1 字下げて送る。予約の札は consult が戻ったら消す（Codex 2 回目 重大 1・2・中 1）', async () => {
  const { a, rows } = workspaces()
  const dir = path.join(a, '.orca/consult')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'ask-ask1.md'), '# 質問｜案件A｜ask1\n\n### 質問 09:10（u-1）\n入口は？\n\n')
  // 落ちたプロセスが残した予約の札は、その id を飛ばすだけ。
  writeFileSync(path.join(dir, '.ask-ask2.reserved'), '')
  const { ask, asked } = fakeAsk()
  const { s, port, post } = await start(rows, a, undefined, undefined, undefined, undefined, { ask })
  await listen(port, s.token).until((v) => (board(v, a)?.asks ?? []).length === 1)
  assert.deepEqual((await post('ask', { root: a, ask: 'ask1', question: '続き' })).body, { opened: false, ask: 'ask1', reason: '前の質問の答えを待っています。答えが届いてから続けて聞いてください' })
  assert.equal(asked.length, 0)
  assert.deepEqual((await post('ask', { root: a, question: 'ログの例:\n### 答え 09:00\nサンプル' })).body, { opened: true, ask: 'ask3' })
  assert.equal(asked.at(-1)![4], 'ログの例:\n ### 答え 09:00\nサンプル')
  assert.ok(!existsSync(path.join(dir, '.ask-ask3.reserved')))
  writeFileSync(path.join(dir, 'ask-ask1.md'), readFileSync(path.join(dir, 'ask-ask1.md'), 'utf8') + '### 答え 09:11\n1 つにする\n\n')
  assert.deepEqual((await post('ask', { root: a, ask: 'ask1', question: '続き' })).body, { opened: true, ask: 'ask1' })
})

test('窓から質問する: consult が立てられなければ理由を返す（窓口の会話が分からないなど）。道具が無ければ立てない', async () => {
  const { a, rows } = workspaces()
  const { ask } = fakeAsk('窓口の会話が分かりません。窓口が 1 回発言すると直ります')
  const { s, port, post } = await start(rows, a, undefined, undefined, undefined, undefined, { ask })
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('ask', { root: a, question: 'x' })).body, { opened: false, reason: '窓口の会話が分かりません。窓口が 1 回発言すると直ります' })
  const bare = await start(rows, a)
  await listen(bare.port, bare.s.token).until(ready)
  assert.deepEqual((await bare.post('ask', { root: a, question: 'x' })).body, { opened: false, reason: '質問の道具（consult --ask）が渡されていません' })
})

test('窓口の Run への知らせ（追加 44）: 書いた文は引数にせず --body-file - の標準入力で渡す（引用符・改行・「--」で始まる行でも壊さない）', async () => {
  const dir = tmp('cockpit-notifyrun-')
  const bin = path.join(dir, 'orca')
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@" > "$(dirname "$0")/args"\ncat > "$(dirname "$0")/stdin"\necho \'{"ok":true,"result":{}}\'\n')
  chmodSync(bin, 0o755)
  const body = '青葉物流 の操縦席の窓から: 【操縦席】未反映の操作があります\n\n書いた文（全文）:\n"引用"\n--to run:other --body x'
  await orcaCli(bin).notifyRun!('term_box', 'run_1', '【操縦席】未反映の操作があります', body)
  assert.deepEqual(readFileSync(path.join(dir, 'args'), 'utf8').trimEnd().split('\n'), ['orchestration', 'send', '--from', 'term_box', '--to', 'run:run_1', '--type', 'status', '--subject', '【操縦席】未反映の操作があります', '--body-file', '-', '--json'])
  assert.equal(readFileSync(path.join(dir, 'stdin'), 'utf8'), body)
})

test('チャットへの返事は、「--」で始まる文も改行も 1 つの引数のまま渡し、順番待ちかを返す', async () => {
  const dir = tmp('cockpit-tell-')
  const bin = path.join(dir, 'orca')
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\0" "$@" > "$(dirname "$0")/args"\necho \'{"ok":true,"result":{"status":"accepted","receipt":{"delivery":"admitted_queued"}}}\'\n')
  chmodSync(bin, 0o755)
  assert.equal(await orcaCli(bin).tell!('s-1', '--now\n"引用"'), true)
  assert.deepEqual(readFileSync(path.join(dir, 'args'), 'utf8').split('\0'), ['agent', 'send', '--id', 'orca_session_id:s-1', '--text=--now\n"引用"', '--json', ''])
  await orcaCli(bin).send('term_main', '--enter --help')
  assert.deepEqual(readFileSync(path.join(dir, 'args'), 'utf8').split('\0'), ['terminal', 'send', '--terminal', 'term_main', '--text=--enter --help', '--enter', '--json', ''])
  // 断られたときは、届いたことにしない。
  writeFileSync(bin, '#!/bin/sh\necho \'{"ok":true,"result":{"status":"refused","code":"agent_session_ended","message":"The chat has ended"}}\'\n')
  await assert.rejects(orcaCli(bin).tell!('s-1', 'x'), /The chat has ended/)
})

test('郵便受けの端末は、その worktree に題を付けて AI を動かさないコマンドで作り、handle を返す（追加 44 の補足）', async () => {
  const dir = tmp('cockpit-mailbox-')
  const bin = path.join(dir, 'orca')
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@" > "$(dirname "$0")/args"\necho \'{"ok":true,"result":{"terminal":{"handle":"term_box9"}}}\'\n')
  chmodSync(bin, 0o755)
  assert.equal(await orcaCli(bin).mailbox!('/ws/a'), 'term_box9')
  assert.deepEqual(readFileSync(path.join(dir, 'args'), 'utf8').trimEnd().split('\n'), ['terminal', 'create', '--worktree', 'path:/ws/a', '--title', '操縦席｜郵便受け', '--command', 'tail -f /dev/null', '--json'])
})

test('Run への知らせで orca が本文を読まずに終わっても、窓のプロセスは落ちずに失敗を返す（Codex 追加 44）', async () => {
  const dir = tmp('cockpit-notifyrun-epipe-')
  const bin = path.join(dir, 'orca')
  writeFileSync(bin, '#!/bin/sh\necho \'{"ok":false,"error":{"message":"Run run_x が見つかりません"}}\'\nexit 1\n')
  chmodSync(bin, 0o755)
  await assert.rejects(orcaCli(bin).notifyRun!('term_box', 'run_x', SIGNAL, 'あ'.repeat(1 << 20)), /Run run_x が見つかりません/)
})

test('窓から質問する: consult --ask の引数と、失敗の理由の頭の「consult: 」を外すこと', async () => {
  const dir = tmp('cockpit-askcli-')
  const ok = path.join(dir, 'ok')
  writeFileSync(ok, '#!/bin/sh\nprintf "%s\\n" "$@" > "$(dirname "$0")/args"\necho term_x\necho 立てた >&2\n')
  const ng = path.join(dir, 'ng')
  writeFileSync(ng, '#!/bin/sh\necho "consult: 窓口の会話が分かりません" >&2\nexit 1\n')
  chmodSync(ok, 0o755)
  chmodSync(ng, 0o755)
  // 質問が「--help」のようなオプション名でも、argparse が値として受け取れるよう 1 つの引数で渡す（Codex 軽微 1）。
  assert.equal(await askCli(ok)('/ws/a', 'ask3', { card: 'd21', question: '--help' }), 'term_x')
  assert.deepEqual(readFileSync(path.join(dir, 'args'), 'utf8').split('\n').slice(0, 6), ['--ask', '/ws/a', 'ask3', '--on-card', 'd21', '--question=--help'])
  await assert.rejects(askCli(ng)('/ws/a', 'ask3', {}), /^Error: 窓口の会話が分かりません$/)
  await askCli(ok)('/ws/a', 'ask4', { stream: 's2', question: '方針は？' })
  assert.deepEqual(readFileSync(path.join(dir, 'args'), 'utf8').split('\n').slice(0, 6), ['--ask', '/ws/a', 'ask4', '--on-stream', 's2', '--question=方針は？'])
})

test('窓から質問する: 判断の記録から撤回されていない判断を語で引いて、原文・番号・日時を返す', async () => {
  const { a, rows } = workspaces()
  mkdirSync(path.join(a, '.orca/cockpit'), { recursive: true })
  writeFileSync(path.join(a, '.orca/cockpit/rulings.jsonl'), [
    { id: 'R1', at: '2026-11-21T22:48:00+09:00', kind: 'decision', text: '窓から質問する欄は全体のタブの上に置く', quote: '質問する機能は割と良かった' },
    { id: 'R2', kind: 'decision', text: '質問の欄は置かない' }, { id: 'R3', kind: 'revoke', text: '撤回', supersedes: 'R2' }
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  const { s, port, post } = await start(rows, a)
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('asklookup', { root: a, q: '質問の欄はどこに置く？' })).body, { hits: [{ id: 'R1', at: '2026-11-21T22:48:00+09:00', kind: 'decision', text: '窓から質問する欄は全体のタブの上に置く', quote: '質問する機能は割と良かった' }] })
  assert.deepEqual((await post('asklookup', { root: a, q: 'どう？' })).body, { hits: [] })
})

test('これで決める: op を先に書き、題で探した質問のタブに「返しを書いて（op n）」を送る。タブが無ければ op だけ残し理由を返す。ふつうの操作では受けない', async () => {
  const { a, rows } = workspaces()
  const memo = path.join(a, '.orca/consult/ask-ask3.md')
  mkdirSync(path.dirname(memo), { recursive: true })
  writeFileSync(memo, '# 質問｜案件A｜ask3\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n')
  writeFileSync(path.join(a, '.orca/consult/ask-ask4.md'), '# 質問｜案件A｜ask4\n\n### 質問 09:12（u-2）\nまだ答えが無い\n\n')
  let open = true
  const tabs: Orca['tabs'] = async (root) => (root === a && open ? [{ title: askTitle('案件A', 'ask3'), handles: ['term_ask3'] }, { title: 'ほか', handles: ['term_x'] }] : [])
  const { s, port, post, calls } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs })
  const ev = listen(port, s.token)
  await ev.until((v) => (board(v, a)?.asks ?? []).length === 2)
  assert.equal((await post('askdecide', { root: a, ask: 'ask4', answer: { at: '09:12', head: 'x', n: 1 } })).status, 409, '答えの無い質問では決めない')
  assert.deepEqual(board(await ev.until((v) => !!board(v, a)?.asks?.find((x) => x.id === 'ask3')?.decide), a)!.asks!.find((x) => x.id === 'ask3')!.decide, { at: '09:11', head: '1 つにする', n: 1 }, '決める候補は常駐のプロセスが控えの全文から出す')
  const r = await post('askdecide', { root: a, ask: 'ask3', answer: { at: '09:11', head: '1 つにする', n: 1 } })
  assert.equal(r.status, 200)
  assert.equal(r.body.sent, true)
  const ops = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8')).ops
  assert.deepEqual({ ...ops.at(-1), at: undefined }, { op_id: r.body.op, at: undefined, item_id: '#ask:ask3', item_rev: 0, type: 'ask_decide', answer: { at: '09:11', head: '1 つにする', n: 1 } })
  assert.deepEqual(calls.filter((x) => x[0] === 'send'), [['send', 'term_ask3', askNotice(r.body.op)]])
  // 同じ答えへの 2 回目（連打・2 つの窓）は記録も知らせも足さない（Codex 中 1）。
  assert.deepEqual((await post('askdecide', { root: a, ask: 'ask3', answer: { at: '09:11', head: '1 つにする', n: 1 } })).body, { op: r.body.op, sent: false, again: true })
  assert.equal(JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8')).ops.length, ops.length)
  assert.equal(calls.filter((x) => x[0] === 'send').length, 1)
  // 画面を開いたあとに続きを聞いていたら、前の答えでは決めない（Codex 重大 3）。
  writeFileSync(memo, readFileSync(memo, 'utf8') + '### 質問 09:20（u-3）\n図は？\n\n')
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer: { at: '09:11', head: '1 つにする', n: 1 } })).status, 409)
  // 同じ分に同じ書き出しの答えが続いても、通番で別の答えとして決める（Codex 2 回目 中 4）。
  writeFileSync(memo, readFileSync(memo, 'utf8') + '### 答え 09:11\n1 つにする\n\n')
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer: { at: '09:11', head: '1 つにする', n: 1 } })).status, 409, '前の答えの通番では決めない')
  open = false
  const closed = await post('askdecide', { root: a, ask: 'ask3', answer: { at: '09:11', head: '1 つにする', n: 2 } })
  assert.deepEqual({ ...closed.body, op: 0 }, { op: 0, sent: false, reason: '写しの会話は閉じています。続けて聞くと、窓口の今の会話から写し直します' })
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer: { at: '', head: 'x', n: 1 } })).status, 400, 'どの答えかの形が違えば書かない')
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer: { at: '09:11', head: 'x' } })).status, 400, '通番が無ければ書かない')
  assert.equal((await post('op', { root: a, item_id: '#ask:ask3', item_rev: 0, type: 'ask_decide' })).status, 400)
  assert.deepEqual((await post('asktab', { root: a, ask: 'ask3' })).body, { opened: false, reason: '写しの会話は閉じています。続けて聞くと、窓口の今の会話から写し直します' })
  open = true
  assert.deepEqual((await post('asktab', { root: a, ask: 'ask3' })).body, { opened: true })
  assert.deepEqual(calls.at(-1), ['switch', 'term_ask3'])
})

test('質問のタブを自動で閉じる（R180）: 返しが全部反映され、返しの無い「窓口に返す」が無く、最後の質問に答えがあり、1 時間たったものだけ。窓が立てた端末だけを閉じる', async () => {
  const { a, b, rows } = workspaces()
  const dir = path.join(a, '.orca/consult')
  mkdirSync(dir, { recursive: true })
  const qa = (id: string, more = '') => writeFileSync(path.join(dir, `ask-${id}.md`), `# 質問｜案件A｜${id}\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n${more}`)
  for (const id of ['ask1', 'ask2', 'ask3', 'ask5', 'ask6', 'ask7', 'ask8']) qa(id)
  qa('ask4', '### 質問 09:20（u-2）\n図は？\n\n')
  writeFileSync(path.join(dir, 'ask-ask2.returns.jsonl'), JSON.stringify({ return_id: 'ask2-1', ask: 'ask2', decisions: [{ text: '入口は 1 つ' }] }) + '\n')
  writeFileSync(path.join(dir, 'ask-ask6.returns.jsonl'), JSON.stringify({ return_id: 'ask6-1', ask: 'ask6', decisions: [{ text: '入口は 1 つ' }] }) + '\n')
  // ask6 の返しは判断の記録と帳簿の asks[] の両方に反映済み。ask3 は返しの無い「この答えを窓口に返す」が残る。
  mkdirSync(path.join(a, '.orca/cockpit'), { recursive: true })
  writeFileSync(path.join(a, '.orca/cockpit/rulings.jsonl'), JSON.stringify({ id: 'R1', at: '2026-11-21T09:12:00+09:00', kind: 'decision', text: '入口は 1 つ', from_return: 'ask6-1' }) + '\n')
  const c = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.json'), 'utf8'))
  writeFileSync(path.join(a, '.orca/cockpit.json'), JSON.stringify({ ...c, asks: [{ id: 'ask6', from_returns: ['ask6-1'], held_returns: [] }] }))
  writeFileSync(path.join(a, '.orca/cockpit.user.json'), JSON.stringify({ ops: [{ op_id: 50, at: '2026-11-21T00:11:00.000Z', item_id: '#ask:ask3', item_rev: 0, type: 'ask_decide', answer: { at: '09:11', head: '1 つにする', n: 1 } }] }))
  const now = Date.now()
  const old = new Date(now - 2 * 3600_000)
  for (const id of ['ask1', 'ask2', 'ask3', 'ask4', 'ask6', 'ask7', 'ask8']) utimesSync(path.join(dir, `ask-${id}.md`), old, old)
  let connected = false
  const tabs: Orca['tabs'] = async (root) => root === a
    ? [
        ...['ask1', 'ask2', 'ask3', 'ask4', 'ask5', 'ask6'].map((id) => ({ title: askTitle('案件A', id), handles: [`term_${id}`] })),
        // ask7: 同じ題で人が開いたタブ（窓が立てた記録と端末が違う）。ask8: 窓が立てたタブの端末が一時的に繋がっていない。
        { title: askTitle('案件A', 'ask7'), handles: ['term_human'] },
        { title: askTitle('案件A', 'ask8'), handles: connected ? ['term_ask8'] : [] },
        { title: 'ほか', handles: ['term_x'] }
      ]
    : root === b ? [{ title: askTitle('案件A', 'ask1'), handles: ['term_b_ask1'] }] : []
  const { s, port, calls, post, orca, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs, ask: async (_root, id) => `term_${id}` })
  await listen(port, s.token).until((v) => (board(v, a)?.asks ?? []).length === 8)
  // 開いているタブに続きを送ったときは覚えない（consult は同じ題のタブを使い回すので、人のタブかもしれない）。新しく立てたタブの端末は覚える。
  assert.equal((await post('ask', { root: a, ask: 'ask7', question: '続き' })).body.opened, true)
  assert.ok(!existsSync(path.join(wdir, 'asktabs.json')), '開いているタブに送った分は覚えない')
  const fresh = await post('ask', { root: a, question: '新しい質問' })
  assert.deepEqual(JSON.parse(readFileSync(path.join(wdir, 'asktabs.json'), 'utf8')), { [a]: { [fresh.body.ask]: `term_${fresh.body.ask}` } })
  writeFileSync(path.join(wdir, 'asktabs.json'), JSON.stringify({ [a]: { ...Object.fromEntries(['ask1', 'ask2', 'ask3', 'ask4', 'ask5', 'ask6', 'ask8'].map((id) => [id, `term_${id}`])), ask7: 'term_ask7' } }))
  // 閉じる端末の 1 つ目は一度だけ失敗させる。
  let fail = true
  const close = orca.closeTerminal!
  orca.closeTerminal = async (t) => {
    if (fail) {
      fail = false
      throw new Error('一時的に失敗')
    }
    return close(t)
  }
  utimesSync(path.join(dir, 'ask-ask1.md'), old, old)
  await s.sweepAsks(now)
  // 閉じない: ask2（返しが帳簿に無い）・ask3（返しの無い決める）・ask4（答え待ち）・ask5（1 時間未満）・ask7（人のタブ）・ask8（繋がっていない）。
  // ask1 は閉じるのに失敗し、ask6 は閉じた。
  assert.deepEqual(calls.filter((x) => x[0] === 'close'), [['close', 'term_ask6']])
  // 失敗したもの・繋がっていなかったものは、次の回にもう一度見る。閉じたもの・人のタブは、控えが変わるまで見直さない。
  connected = true
  await s.sweepAsks(now)
  assert.deepEqual(calls.filter((x) => x[0] === 'close'), [['close', 'term_ask6'], ['close', 'term_ask1'], ['close', 'term_ask8']])
  await s.sweepAsks(now)
  assert.equal(calls.filter((x) => x[0] === 'close').length, 3)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(wdir, 'asktabs.json'), 'utf8'))[a]).sort(), ['ask2', 'ask3', 'ask4', 'ask5', 'ask7'], '閉じた端末の記録は消す')
  assert.ok(!calls.some((x) => x[0] === 'close' && ['term_x', 'term_b_ask1', 'term_human', 'term_ask7'].includes(x[1]!)), '別の題・別の案件・人のタブは閉じない')
  assert.ok(existsSync(path.join(dir, 'ask-ask1.md')) && existsSync(path.join(dir, 'ask-ask6.returns.jsonl')), '控えと返しの記録は消さない')
})

test('質問のタブを自動で閉じる（R180）: 閉じる直前に控えを読み直し、その間に続きを聞いたものは閉じない', async () => {
  const { a, rows } = workspaces()
  const dir = path.join(a, '.orca/consult')
  mkdirSync(dir, { recursive: true })
  const memo = path.join(dir, 'ask-ask1.md')
  writeFileSync(memo, '# 質問｜案件A｜ask1\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n')
  const now = Date.now()
  const old = new Date(now - 2 * 3600_000)
  utimesSync(memo, old, old)
  const { s, port, calls, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs: async (root) => (root === a ? [{ title: askTitle('案件A', 'ask1'), handles: ['term_ask1'] }] : []) })
  writeFileSync(path.join(wdir, 'asktabs.json'), JSON.stringify({ [a]: { ask1: 'term_ask1' } }))
  await listen(port, s.token).until((v) => (board(v, a)?.asks ?? []).length === 1)
  // 見張りの知らせが届く前（窓の持つ控えは古いまま）に、続きの質問が書かれた。
  writeFileSync(memo, readFileSync(memo, 'utf8') + '### 質問 09:20（u-2）\n図は？\n\n')
  utimesSync(memo, old, old)
  await s.sweepAsks(now)
  assert.ok(!calls.some((x) => x[0] === 'close'), '答え待ちになった質問のタブは閉じない')
})

test('質問のタブを自動で閉じる（R180）: 「この答えを窓口に返す」と閉じる処理は同じ順番に並び、閉じたあとに知らせを送らない', async () => {
  const { a, rows } = workspaces()
  const dir = path.join(a, '.orca/consult')
  mkdirSync(dir, { recursive: true })
  const memo = path.join(dir, 'ask-ask1.md')
  writeFileSync(memo, '# 質問｜案件A｜ask1\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n')
  const now = Date.now()
  utimesSync(memo, new Date(now - 2 * 3600_000), new Date(now - 2 * 3600_000))
  let gate!: () => void
  const held = new Promise<void>((r) => (gate = r))
  let closed = false
  let first = true
  const tabs: Orca['tabs'] = async (root) => {
    if (root !== a) return []
    if (first) {
      first = false
      await held
    }
    return closed ? [] : [{ title: askTitle('案件A', 'ask1'), handles: ['term_ask1'] }]
  }
  const { s, port, calls, post, orca, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs })
  const close = orca.closeTerminal!
  orca.closeTerminal = async (t) => ((closed = true), close(t))
  writeFileSync(path.join(wdir, 'asktabs.json'), JSON.stringify({ [a]: { ask1: 'term_ask1' } }))
  await listen(port, s.token).until((v) => (board(v, a)?.asks ?? []).length === 1)
  // 閉じる処理が Orca のタブの返事を待っている間に「この答えを窓口に返す」を押す。
  const sweep = s.sweepAsks(now)
  await new Promise((r) => setTimeout(r, 50))
  const decide = post('askdecide', { root: a, ask: 'ask1', answer: { at: '09:11', head: '1 つにする', n: 1 } })
  await new Promise((r) => setTimeout(r, 50))
  gate()
  await sweep
  const r = await decide
  // 先に閉じ、そのあとに記録した操作は、閉じたタブに知らせを送らずに理由を返す。
  assert.deepEqual(calls.filter((x) => x[0] === 'close' || x[0] === 'send'), [['close', 'term_ask1']])
  assert.equal(r.body.sent, false)
  assert.match(r.body.reason, /閉じています/)
})

test('質問のタブを自動で閉じる（R180）: 窓のブラウザが開いていなくても、Orca から案件を読んで閉じる', async () => {
  const { a, rows } = workspaces()
  const dir = path.join(a, '.orca/consult')
  mkdirSync(dir, { recursive: true })
  const memo = path.join(dir, 'ask-ask1.md')
  writeFileSync(memo, '# 質問｜案件A｜ask1\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n')
  const now = Date.now()
  utimesSync(memo, new Date(now - 2 * 3600_000), new Date(now - 2 * 3600_000))
  const { s, calls, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs: async (root) => (root === a ? [{ title: askTitle('案件A', 'ask1'), handles: ['term_ask1'] }] : []) })
  writeFileSync(path.join(wdir, 'asktabs.json'), JSON.stringify({ [a]: { ask1: 'term_ask1' } }))
  await s.sweepAsks(now)
  assert.deepEqual(calls.filter((x) => x[0] === 'close'), [['close', 'term_ask1']])
})

test('質問のタブは、root の worktree のタブだけから、繋がっている端末を題で引く（consult の live_thread と同じ読み方）', () => {
  const visualLayouts = [
    { worktreePath: '/ws/a', root: { type: 'split', children: [{ tabs: [{ title: '質問｜案件A｜ask1', panes: [{ type: 'terminal', handle: 'term_1' }, { type: 'terminal', handle: 'term_gone', connected: false }] }] }] } },
    { worktreePath: '/ws/b', tabs: [{ title: '質問｜案件A｜ask1', panes: [{ type: 'terminal', handle: 'term_b' }] }] }
  ]
  // 端末の題は中のプログラムが書き換えうるので、layouts があれば terminals[] は見ない。
  const terminals = [{ handle: 'term_1', worktreePath: '/ws/a', title: '✳ 書き換わった題', connected: true }]
  assert.deepEqual(tabsOf({ visualLayouts, terminals }, '/ws/a'), [{ title: '質問｜案件A｜ask1', handles: ['term_1'] }])
  assert.deepEqual(askTitle('案件｜A', 'ask2'), '質問｜案件 A｜ask2')
})

test('質問のタブ: Orca を開き直して画面がまだその worktree を開いていない（layouts が無い）ときは、terminals[] の同じ worktree の端末を題で引く', () => {
  // 11/23 の medurance-web-docs と同じ形（orphaned でも繋がっていて送れる端末）。
  const terminals = [
    { handle: 'term_ask1', worktreePath: '/ws/a', title: '質問｜案件A｜ask1', orphaned: true, connected: true, writable: true },
    { handle: 'term_shell', worktreePath: '/ws/a', title: '~/ws/a', orphaned: true, connected: true },
    { handle: 'term_gone', worktreePath: '/ws/a', title: '質問｜案件A｜ask2', connected: false },
    { handle: 'term_b', worktreePath: '/ws/b', title: '質問｜案件A｜ask1', connected: true }
  ]
  const other = [{ worktreePath: '/ws/b', tabs: [{ title: '質問｜案件A｜ask1', panes: [{ type: 'terminal', handle: 'term_b' }] }] }]
  assert.deepEqual(tabsOf({ visualLayouts: other, terminals }, '/ws/a'), [
    { title: '質問｜案件A｜ask1', handles: ['term_ask1'], loose: true },
    { title: '~/ws/a', handles: ['term_shell'], loose: true }
  ])
  assert.deepEqual(tabsOf({ visualLayouts: [], terminals: [] }, '/ws/a'), [])
  assert.deepEqual(tabsOf(undefined, '/ws/a'), [])
})

test('これで決める: layouts が無く terminals[] にだけ題の端末があっても、質問のタブに「返しを書いて」を送る（11/23 の op 233）', async () => {
  const { a, rows } = workspaces()
  const memo = path.join(a, '.orca/consult/ask-ask3.md')
  mkdirSync(path.dirname(memo), { recursive: true })
  writeFileSync(memo, '# 質問｜案件A｜ask3\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n')
  const list = { visualLayouts: [], terminals: [{ handle: 'term_ask3', worktreePath: a, title: askTitle('案件A', 'ask3'), orphaned: true, connected: true, writable: true }] }
  const { s, port, post, calls, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs: async (root) => tabsOf(list, root) })
  await listen(port, s.token).until((v) => !!board(v, a)?.asks?.find((x) => x.id === 'ask3')?.decide)
  const r = await post('askdecide', { root: a, ask: 'ask3', answer: { at: '09:11', head: '1 つにする', n: 1 } })
  assert.equal(r.body.sent, true)
  assert.deepEqual(calls.filter((x) => x[0] === 'send'), [['send', 'term_ask3', askNotice(r.body.op)]])
  assert.deepEqual(JSON.parse(readFileSync(path.join(wdir, 'asksent.json'), 'utf8')), { [a]: [r.body.op] }, '届けた op を窓の置き場所に覚える')
})

test('届けられなかった「返しを書いて」は、常駐のプロセスの見回りがタブを見つけたときに 1 回だけ送り直す。取り消した op・返しのある op は送らない', async () => {
  const { a, rows } = workspaces()
  const dir = path.join(a, '.orca/consult')
  mkdirSync(dir, { recursive: true })
  const qa = (id: string) => writeFileSync(path.join(dir, `ask-${id}.md`), `# 質問｜案件A｜${id}\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n`)
  for (const id of ['ask1', 'ask2', 'ask3']) qa(id)
  // ask2 の op 51 は取り消し済み、ask3 の op 52 は返しが届いている。ask1 の op 50 だけが返し待ちで、まだ届けていない。
  const decide = (op_id: number, ask: string) => ({ op_id, at: '2026-11-23T05:06:59.989Z', item_id: `#ask:${ask}`, item_rev: 0, type: 'ask_decide', answer: { at: '09:11', head: '1 つにする', n: 1 } })
  writeFileSync(path.join(a, '.orca/cockpit.user.json'), JSON.stringify({ ops: [decide(50, 'ask1'), decide(51, 'ask2'), { op_id: 53, at: '2026-11-23T05:07:30.000Z', item_id: '#ask:ask2', item_rev: 0, type: 'undo', undo_of: 51 }, decide(52, 'ask3')] }))
  writeFileSync(path.join(dir, 'ask-ask3.returns.jsonl'), JSON.stringify({ return_id: 'ask3-1', ask: 'ask3', op: 52, decisions: [] }) + '\n')
  // 初めは Orca がどのタブも返さない（開き直した直後で、端末の一覧も読めていない）。
  let list: unknown = { visualLayouts: [], terminals: [] }
  const { s, port, calls, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs: async (root) => tabsOf(list, root) })
  const ev = listen(port, s.token)
  await ev.until((v) => (board(v, a)?.asks ?? []).length === 3)
  const now = Date.now()
  await s.sweepAsks(now)
  assert.deepEqual(calls.filter((x) => x[0] === 'send'), [], 'タブが無ければ送らない')
  assert.deepEqual(board(await ev.until((v) => board(v, a)?.askSent !== undefined), a)!.askSent, [], '窓には、まだどの op も届けていないと渡す')
  const term = (id: string) => ({ handle: `term_${id}`, worktreePath: a, title: askTitle('案件A', id), connected: true })
  list = { visualLayouts: [], terminals: ['ask1', 'ask2', 'ask3'].map(term) }
  await s.sweepAsks(now)
  assert.deepEqual(calls.filter((x) => x[0] === 'send'), [['send', 'term_ask1', askNotice(50)]])
  assert.deepEqual(JSON.parse(readFileSync(path.join(wdir, 'asksent.json'), 'utf8')), { [a]: [50] })
  await ev.until((v) => !!board(v, a)?.askSent?.includes(50))
  await s.sweepAsks(now)
  assert.equal(calls.filter((x) => x[0] === 'send').length, 1, '届けた op は 2 回送らない')
})

test('案を選んで・書いて窓口に返す: op に choice か text を書き、深田さんの言葉を先に、改行して「返しを書いて」を後に 1 回で送る。同じ返し方は重ねず、違う案は新しい op', async () => {
  const { a, rows } = workspaces()
  const memo = path.join(a, '.orca/consult/ask-ask3.md')
  mkdirSync(path.dirname(memo), { recursive: true })
  writeFileSync(memo, '# 質問｜案件A｜ask3\n\n### 質問 09:10（u-1）\n地図は？\n\n### 答え 09:11\n2 案あります。\n\n【選べる案】\n- A: タイルをためる（推し）\n- B: 見積もりを出す\n\n')
  let open = true
  const { s, port, post, calls, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs: async (root) => (root === a && open ? [{ title: askTitle('案件A', 'ask3'), handles: ['term_ask3'] }] : []) })
  const ev = listen(port, s.token)
  const shown = board(await ev.until((v) => !!board(v, a)?.asks?.[0]?.choices), a)!.asks![0]!
  assert.deepEqual(shown.choices, [{ key: 'A', title: 'タイルをためる', pick: true }, { key: 'B', title: '見積もりを出す' }], '案は常駐のプロセスが控えから読んで窓に渡す')
  const answer = shown.decide!
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'C' })).status, 409, '答えに無い案では返さない')
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'A', text: 'x' })).status, 400)
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer, text: '  ' })).status, 400)
  const r = await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'A' })
  assert.equal(r.body.sent, true)
  const ops = () => JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8')).ops
  assert.deepEqual({ ...ops().at(-1), at: undefined }, { op_id: r.body.op, at: undefined, item_id: '#ask:ask3', item_rev: 0, type: 'ask_decide', answer, choice: 'A' })
  assert.deepEqual(calls.filter((x) => x[0] === 'send'), [['send', 'term_ask3', `案 A で。\n【相談の知らせ】返しを書いて（op ${r.body.op}）`]])
  assert.deepEqual((await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'A' })).body, { op: r.body.op, sent: false, again: true }, '同じ案は重ねない')
  // 写しに届く前（hook が言葉を控えに書く前）に、違う案や書いた文で返し直すと新しい op になる。タブが閉じていれば記録だけして、見回りが言葉ごと送り直す。
  open = false
  const b = await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'B' })
  const t = await post('askdecide', { root: a, ask: 'ask3', answer, text: 'B で、来週から\n### 答え 09:00 は例' })
  assert.deepEqual([b.body.sent, t.body.sent, new Set([r.body.op, b.body.op, t.body.op]).size], [false, false, 3])
  assert.equal(ops().at(-1).text, 'B で、来週から\n ### 答え 09:00 は例', '控えの節の見出しと同じ形の行は 1 字下げて記録する')
  open = true
  await s.sweepAsks(Date.now())
  assert.deepEqual(calls.filter((x) => x[0] === 'send').slice(1), [
    ['send', 'term_ask3', `案 B で。\n【相談の知らせ】返しを書いて（op ${b.body.op}）`],
    ['send', 'term_ask3', `B で、来週から\n ### 答え 09:00 は例\n【相談の知らせ】返しを書いて（op ${t.body.op}）`]
  ])
  assert.deepEqual(JSON.parse(readFileSync(path.join(wdir, 'asksent.json'), 'utf8')), { [a]: [r.body.op, b.body.op, t.body.op] })
  // hook が言葉を質問として控えに書いたら、答えを待つあいだは返させない。
  writeFileSync(memo, readFileSync(memo, 'utf8') + '### 質問 09:12（u-2）\n案 A で。\n\n')
  assert.equal((await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'B' })).status, 409)
  assert.equal(askMessage({ op_id: 5 }), askNotice(5), '古い形の op は知らせだけ')
})

test('写しに届いていない「窓口に返す」があれば、続けて聞く前に届け、続きは送らない（届けられなければ続きでタブを立て直す）。会話が先に進んだ op は送り直さない（Codex 1）', async () => {
  const { a, rows } = workspaces()
  const memo = path.join(a, '.orca/consult/ask-ask3.md')
  mkdirSync(path.dirname(memo), { recursive: true })
  writeFileSync(memo, '# 質問｜案件A｜ask3\n\n### 質問 09:10（u-1）\n地図は？\n\n### 答え 09:11\n2 案あります。\n\n【選べる案】\n- A: タイルをためる\n- B: 見積もりを出す\n\n')
  // 見本の帳簿は applied_ops に op 1 を持つので、op の番号をその先から始める。
  writeFileSync(path.join(a, '.orca/cockpit.user.json'), JSON.stringify({ ops: [{ op_id: 40, at: '2026-11-21T00:00:00.000Z', item_id: '', item_rev: 0, type: 'repeat' }] }))
  let open = false
  const asked: string[] = []
  const { s, port, post, calls } = await start(rows, a, undefined, undefined, undefined, undefined, {
    tabs: async (root) => (root === a && open ? [{ title: askTitle('案件A', 'ask3'), handles: ['term_ask3'] }] : []),
    ask: async (_root, id, o) => (asked.push(o.question ?? ''), `term_${id}`)
  })
  const ev = listen(port, s.token)
  const answer = board(await ev.until((v) => !!board(v, a)?.asks?.[0]?.decide), a)!.asks![0]!.decide!
  const r = await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'A' })
  assert.equal(r.body.sent, false)
  open = true
  const first = await post('ask', { root: a, ask: 'ask3', question: '図は？' })
  assert.match(first.body.reason, /写しの会話に届けました。その答えが届いてから/)
  assert.deepEqual(calls.filter((x) => x[0] === 'send'), [['send', 'term_ask3', askMessage({ op_id: r.body.op, choice: 'A' })]])
  assert.deepEqual(asked, [], '続きは送らない')
  // 届けられないまま、写しの端末で直接会話が進んだ（新しい答え）ら、古い op は窓が送り直さない。
  open = false
  const b = await post('askdecide', { root: a, ask: 'ask3', answer, choice: 'B' })
  assert.equal(b.body.sent, false)
  writeFileSync(memo, readFileSync(memo, 'utf8') + '### 質問 09:20（u-2）\n別の話\n\n### 答え 09:21\n別の答え\n\n')
  open = true
  await s.sweepAsks(Date.now())
  assert.equal(calls.filter((x) => x[0] === 'send').length, 1)
  // タブが閉じて届けられないときは、続きを止めずに consult にタブを立て直させる（Codex 2 巡目 1）。
  open = false
  const c = await post('askdecide', { root: a, ask: 'ask3', answer: board(await ev.until((v) => board(v, a)?.asks?.[0]?.decide?.at === '09:21'), a)!.asks![0]!.decide!, text: 'それで' })
  assert.equal(c.body.sent, false)
  assert.equal((await post('ask', { root: a, ask: 'ask3', question: '続き' })).body.opened, true)
  assert.deepEqual(asked, ['続き'])
})

test('質問のタブを自動で閉じる（R180）: terminals[] から引いたときも、asktabs.json に覚えた handle と同じ端末だけを閉じる（開き直して handle が変わったものは閉じない）', async () => {
  const { a, rows } = workspaces()
  const dir = path.join(a, '.orca/consult')
  mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const old = new Date(now - 2 * 3600_000)
  for (const id of ['ask1', 'ask2']) {
    writeFileSync(path.join(dir, `ask-${id}.md`), `# 質問｜案件A｜${id}\n\n### 質問 09:10（u-1）\n入口は？\n\n### 答え 09:11\n1 つにする\n\n`)
    utimesSync(path.join(dir, `ask-${id}.md`), old, old)
  }
  // ask1 は開き直して handle が変わった端末、ask2 は窓が立てたままの端末。
  // 開き直した直後は端末の一覧も空のことがある。そのときは「タブが無い」と決めずに、次の回にもう一度見る（Codex 6）。
  let list: unknown = { visualLayouts: [], terminals: [] }
  const { s, calls, dir: wdir } = await start(rows, a, undefined, undefined, undefined, undefined, { tabs: async (root) => tabsOf(list, root) })
  writeFileSync(path.join(wdir, 'asktabs.json'), JSON.stringify({ [a]: { ask1: 'term_old_ask1', ask2: 'term_ask2' } }))
  await s.sweepAsks(now)
  assert.deepEqual(calls.filter((x) => x[0] === 'close'), [])
  list = { visualLayouts: [], terminals: [{ handle: 'term_new_ask1', worktreePath: a, title: askTitle('案件A', 'ask1'), orphaned: true, connected: true }, { handle: 'term_ask2', worktreePath: a, title: askTitle('案件A', 'ask2'), orphaned: true, connected: true }] }
  await s.sweepAsks(now)
  assert.deepEqual(calls.filter((x) => x[0] === 'close'), [['close', 'term_ask2']])
})

test('窓に送る質問は、控えの新しい節と返しの表示に使う欄に絞る', async () => {
  const { a, rows } = workspaces()
  mkdirSync(path.join(a, '.orca/consult'), { recursive: true })
  const secs = Array.from({ length: 8 }, (_, i) => `### ${i % 2 ? '答え' : '質問'} 09:${String(10 + i)}\n${i === 7 ? 'あ'.repeat(7000) : `本文${i}`}\n\n`).join('')
  writeFileSync(path.join(a, '.orca/consult/ask-ask1.md'), `# 質問｜案件A｜ask1\n\n${secs}`)
  writeFileSync(path.join(a, '.orca/consult/ask-ask1.returns.jsonl'), JSON.stringify({ return_id: 'ask1-1', op: 5, decisions: [{ text: '1 つにする', quote: '長い'.repeat(100), utterance: 'u-1' }], requests: [{ quote: 'x' }], open: ['y'] }) + '\n')
  const { s, port } = await start(rows, a)
  const w = await listen(port, s.token).until((v) => (board(v, a)?.asks ?? []).length === 1)
  const x = board(w, a)!.asks![0]!
  assert.deepEqual(x.entries.map((e) => e.time), ['09:12', '09:13', '09:14', '09:15', '09:16', '09:17'])
  assert.equal(x.entries.at(-1)!.text.length, 6001)
  assert.equal(x.answers, 4)
  assert.deepEqual(x.returns, [{ return_id: 'ask1-1', op: 5, decisions: [{ text: '1 つにする' }] }])
  assert.equal(x.first, '本文0')
  assert.equal(x.omitted, 2)
  assert.ok(Date.now() - Date.parse(x.updated!) < 60_000)
})

/** 担当 o1 を、worker-start --agent で立てたチャットにする。窓口は受け取りの terminal（structworker_…）を terminal に書いた。 */
function chatOwner(chatWorktree: string | undefined) {
  const { a, child, rows } = workspaces()
  const c = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.json'), 'utf8'))
  c.owners[0] = { id: 'o1', title: '窓の版 3', stream: 's2', agent: 'claude', terminal: 'structworker_lead' }
  c.tasks[1].worker = { task_id: 'task_lead', run_id: 'run_lead' }
  writeFileSync(path.join(a, '.orca/cockpit.json'), JSON.stringify(c))
  const shows: Record<string, WorkerShow> = {
    ctx_lead: {
      projection: { stage: { worker: 'ready' }, liveness: { verdict: 'live' } }, terminal: null, observation: { agentWait: null },
      worker: { agentTerminalHandle: 'structworker_lead' }, terminalResource: { terminalHandle: 'structworker_lead', endpointIncarnation: 'structured:sess-lead' }
    }
  }
  const owners: OwnerLive[] = [{ session: 'sess-lead', kind: 'chat', state: 'done', title: '窓の版 3（担当）', worktree: chatWorktree ?? child }]
  return { a, child, rows, shows, owners }
}
const talkLog = (root: string) => {
  try {
    return JSON.parse(readFileSync(path.join(root, '.orca/cockpit.user.json'), 'utf8')).ops.map((o: { item_id: string; type: string }) => `${o.item_id}:${o.type}`)
  } catch {
    return []
  }
}

test('担当と話す: チャットの担当（terminal に structworker_ を書かれた）は、Dispatch からチャットを引き、その worktree を開いてチャットの題を案内する', async () => {
  const { a, child, rows, shows, owners } = chatOwner(undefined)
  const { s, port, post, calls } = await start(rows, a, undefined, owners, shows)
  await listen(port, s.token).until((w) => ready(w) && !!board(w, a)?.dispatches?.ctx_lead)
  assert.deepEqual((await post('talk', { root: a, item_id: 'd21', item_rev: 1 })).body, { opened: true, how: '窓の版 3の担当', tab: '窓の版 3（担当）' })
  assert.deepEqual(calls.filter((x) => x[0] !== 'send'), [['activate', child]])
  assert.deepEqual(talkLog(a), ['d21:talk'])
})

test('担当と話す: 窓を開いた直後（Dispatch を読んでいる途中）に押しても、読み終わるのを待ってチャットの担当を開く', async () => {
  const { a, child, rows, shows, owners } = chatOwner(undefined)
  const { s, port, post } = await start(rows, a, undefined, owners, shows, 400)
  // 帳簿が読めた（カードが押せる）ことを出来事で待つ。409 を回数で押し直すと、重い機械では読み終わる前に回数が尽きる（追加 43）。
  await listen(port, s.token).until((w) => !!board(w, a)?.cockpit)
  const r = await post('talk', { root: a, item_id: 'd21', item_rev: 1 })
  assert.deepEqual(r.body, { opened: true, how: '窓の版 3の担当', tab: '窓の版 3（担当）' })
})

test('担当と話す: 担当の worktree が消えた・チャットが閉じた・端末が閉じたときは、何も開かず理由を返し、カードを話し中にしない', async () => {
  const gone = chatOwner('/Users/x/orca/workspaces/nix/gone-lead')
  const one = await start(gone.rows, gone.a, undefined, gone.owners, gone.shows)
  await listen(one.port, one.s.token).until((w) => ready(w) && !!board(w, gone.a)?.dispatches?.ctx_lead)
  const r = (await one.post('talk', { root: gone.a, item_id: 'd21', item_rev: 1 })).body
  assert.equal(r.opened, false)
  assert.match(r.reason, /担当「窓の版 3」のチャットの居場所の worktree（gone-lead）が Orca にありません/)
  assert.deepEqual(one.calls.filter((x) => x[0] !== 'send'), [])
  assert.deepEqual(talkLog(gone.a), [])

  const closed = chatOwner(undefined)
  const two = await start(closed.rows, closed.a, undefined, [], closed.shows)
  await listen(two.port, two.s.token).until((w) => ready(w) && !!board(w, closed.a)?.dispatches?.ctx_lead)
  assert.match((await two.post('talk', { root: closed.a, item_id: 'd21', item_rev: 1 })).body.reason, /チャットが Orca にありません/)

  const { a, rows } = workspaces()
  const c = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.json'), 'utf8'))
  c.owners[1].terminal = 'term_closed'
  writeFileSync(path.join(a, '.orca/cockpit.json'), JSON.stringify(c))
  const three = await start(rows, a)
  await listen(three.port, three.s.token).until(ready)
  const t = (await three.post('talk', { root: a, item_id: 'r5', item_rev: 1 })).body
  assert.equal(t.opened, false)
  assert.match(t.reason, /担当「配車画面の改修」の端末（term_closed）が Orca にありません/)
  assert.deepEqual(talkLog(a), [])
})

test('担当と話す: 取り消したあとにもう一度押せば、また話し中にする。前に出せなかったら記録しない', async () => {
  const { a, rows } = workspaces()
  const { s, port, post } = await start(rows, a)
  await listen(port, s.token).until(ready)
  await post('talk', { root: a, item_id: 'r5', item_rev: 1 })
  await post('op', { root: a, item_id: 'r5', item_rev: 1, type: 'undo', undo_of: 1 })
  await post('talk', { root: a, item_id: 'r5', item_rev: 1 })
  assert.deepEqual(talkLog(a), ['r5:talk', 'r5:undo', 'r5:talk'])
})

test('担当と話す: 調べた直後に端末が閉じられて Orca が前に出せなければ、理由を返して記録しない', async () => {
  const { a, rows } = workspaces()
  const dir = tmp('cockpit-dir-')
  const fake = fakeOrca(rows)
  fake.orca.switchTerminal = async (t) => {
    throw new Error(`${t} is not a terminal`)
  }
  const s = createServer({ port: 0, dir, orca: fake.orca })
  servers.push(s)
  const port = await s.listen()
  const origin = `http://127.0.0.1:${port}`
  await listen(port, s.token).until(ready)
  const r = await fetch(`${origin}/api/talk`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-cockpit-token': s.token }, body: JSON.stringify({ root: a, item_id: 'r5', item_rev: 1 }) })
  assert.deepEqual(await r.json(), { opened: false, how: '配車画面の改修の端末', reason: 'Orca が前に出せませんでした: term_aoba_w1 is not a terminal' })
  assert.deepEqual(talkLog(a), [])
})

test('手作業の票（manual）には、決める・許す・任せるを記録しない', async () => {
  const c = JSON.parse(cockpit('案件A'))
  c.cards.push({ id: 'm1', rev: 1, kind: 'permit', state: 'open', title: 'switch を打つ', manual: { command: 'sudo darwin-rebuild switch' }, options: [{ id: 'a', label: 'A' }] })
  const a = workspace('a', { '.orca/cockpit.json': JSON.stringify(c) })
  const { s, port, post } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  await listen(port, s.token).until((w) => !!board(w, a)?.cockpit)
  for (const type of ['decide', 'accept', 'delegate']) assert.equal((await post('op', { root: a, item_id: 'm1', item_rev: 1, type, option_id: 'a' })).status, 400, type)
  assert.equal((await post('op', { root: a, item_id: 'm1', item_rev: 1, type: 'sent' })).status, 200)
})

test('担当と話す: 窓口がチャットなら本線を開き、本線で動いているチャットの題を案内する（済んだ古いチャットより先）', async () => {
  const { a, rows } = workspaces()
  const c = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.json'), 'utf8'))
  c.main = { agent: 'claude', terminal: '' }
  writeFileSync(path.join(a, '.orca/cockpit.json'), JSON.stringify(c))
  rows[0]!.agents = []
  const owners: OwnerLive[] = [
    { session: 'old', kind: 'chat', state: 'done', title: '前の窓口', worktree: a, updatedAt: 9 },
    { session: 'now', kind: 'chat', state: 'working', title: '窓口（配車）', worktree: a, updatedAt: 5 }
  ]
  const { s, port, post, calls } = await start(rows, a, undefined, owners)
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('talk', { root: a, item_id: 'd22', item_rev: 2 })).body, { opened: true, how: '窓口', tab: '窓口（配車）' })
  assert.deepEqual(calls, [['activate', a]])
})

test('帯の印は端末を前に出し、端末が無ければ worktree を開く。知らない端末と worktree は扱わない', async () => {
  const { a, child, rows } = workspaces()
  const { s, port, post, calls } = await start(rows, a)
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('focus', { terminalId: 'term_w1', worktree: child })).body, { focused: true, how: '端末' })
  assert.deepEqual((await post('focus', { terminalId: '', worktree: child })).body, { focused: true, how: '作業場所' })
  assert.deepEqual((await post('focus', { terminalId: 'term_x', worktree: '/etc' })).body, { focused: false })
  assert.deepEqual(calls, [['switch', 'term_w1'], ['activate', child]])
})

test('止まった理由: 許可待ち・返事待ち・落ちた・利用枠・ログイン切れ・エラー・中断。終わったものは止まっていない', () => {
  assert.equal(stopReason(agent('p', { state: 'blocked' })), 'blocked')
  assert.equal(stopReason(agent('p', { state: 'waiting' })), 'waiting')
  assert.equal(stopReason(agent('p', { hasLivePty: false })), 'dead')
  assert.equal(stopReason(agent('p', { state: 'done', hasLivePty: false, mainAgent: { outcome: 'success' } })), undefined)
  // 利用枠とログイン切れは、Orca の失敗の detail（bin/stallwatch と同じ 3 行）から読む。要約（lastAssistantMessage）は見ない。
  const failed = agent('p', { state: 'done', mainAgent: { outcome: 'failure' } })
  for (const detail of ["You've hit your 5-hour limit · resets 4:40pm (Asia/Tokyo)", "You've reached your Fable limit.", "You've hit your weekly limit · resets Nov 23 at 4am"])
    assert.equal(stopReason(failed, { detail, at: 0 }), 'limit', detail)
  assert.equal(stopReason(failed, { detail: 'Invalid API key · Please run /login', at: 0 }), 'auth')
  assert.equal(stopReason(agent('p', { state: 'done', lastAssistantMessage: "You've hit your usage limit · resets 5pm" })), undefined)
  assert.equal(stopReason(failed), 'error')
  assert.equal(stopReason(agent('p', { state: 'done', interrupted: true })), 'interrupted')
  assert.equal(stopReason(agent('p', { state: 'done' })), undefined)
})

test('.orca の外を指すファイルがあっても起動し、そのワークスペースのエラーに出す', async () => {
  const outside = workspace('outside2', { 'a.json': '{"cards":[]}' })
  const a = workspace('a', { '.orca/cockpit.json': cockpit('案件A') })
  symlinkSync(path.join(outside, 'a.json'), path.join(a, '.orca/cockpit.archive.json'))
  const { s, port } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  const v = await listen(port, s.token).until((w) => !!board(w, a)?.cockpit)
  assert.ok(board(v, a)!.errors.some((e) => /cockpit.archive.json を読めません.*\.orca の外は読みません/.test(e)))
})

test('版 1 の cockpit.json は読まず、読めない理由をそのワークスペースのエラーに出す', async () => {
  const a = workspace('a', { '.orca/cockpit.json': JSON.stringify({ workspace: { name: '古い' }, streams: [], tasks: [], items: [] }) })
  const { s, port } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  const v = await listen(port, s.token).until((w) => !!board(w, a)?.errors.length)
  assert.match(board(v, a)!.errors[0]!, /古い形.*cards.*items/)
})

test('パネルと窓（別のプロセス）が同時に追記しても、両方の操作が残る', async () => {
  const other = (await import(new URL('../src/store.ts?other-process', import.meta.url).href)) as typeof import('../src/store.ts')
  const mine = await import('../src/store.ts')
  const a = workspace('a', { '.orca/cockpit.json': cockpit('案件A') })
  const c = JSON.parse(cockpit('案件A'))
  const op = (item_id: string, rev = 1) => ({ root: a, item_id, item_rev: rev, type: 'talk' as const })
  await Promise.all([mine.appendOp(a, c, op('d21')), other.appendOp(a, c, op('r5')), mine.appendOp(a, c, op('i3')), other.appendOp(a, c, op('d22', 2))])
  const log = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8'))
  assert.deepEqual(log.ops.map((o: { op_id: number }) => o.op_id).sort(), [1, 2, 3, 4])
  assert.deepEqual(log.ops.map((o: { item_id: string }) => o.item_id).sort(), ['d21', 'd22', 'i3', 'r5'])
})

test('取り消しの猶予が過ぎた操作は、窓口が端末で動いていても端末に打たず、郵便受けから main.run_id に知らせる（R191）', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const a = workspace('a', {
    '.orca/cockpit.json': cockpit('案件A'),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 2, at: old, item_id: 'r5', item_rev: 1, type: 'accept' }] })
  })
  // 窓口は作業中でも待たない（Orca が手の空いたときに届ける）。
  const rows: PsRow[] = [{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [agent('t:main', { state: 'working' })] }]
  const { s, port, calls, dir } = await start(rows, a)
  const v = await listen(port, s.token).until((w) => board(w, a)?.notifiedOp === 2)
  assert.equal(board(v, a)!.signal, undefined)
  assert.deepEqual(calls.filter((c) => c[0] !== 'mailbox').map((c) => c.slice(0, 4)), [['run', 'term_box1', 'run_main', SIGNAL]])
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'notified.json'), 'utf8')), { [a]: 2 })
})

test('整理・棚卸しの指示（r132）: カードを持たない tidy の操作として追記し、種類・文・カードへの付け方の違うものは断る。取り消しも受ける', async () => {
  const { a, rows } = workspaces()
  const { s, port, post, calls } = await start(rows, a)
  await listen(port, s.token).until(ready)
  const text = '操縦席を整理する。\n見る範囲: docs/'
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'tidy', option_id: 'cockpit', text })).status, 200)
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'tidy', text: '#pj-xxx を見て棚卸し' })).status, 200, '自由な指示は種類を持たない')
  assert.deepEqual(calls, [], '押した瞬間には窓口に送らない（取り消しの猶予）')
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'tidy', option_id: 'all', text })).status, 400)
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'tidy', option_id: 'workers', text: '  ' })).status, 400)
  assert.equal((await post('op', { root: a, item_id: 'r5', item_rev: 1, type: 'tidy', text })).status, 400)
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'undo', undo_of: 2 })).status, 200)
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'undo', undo_of: 99 })).status, 400, '整理・棚卸しの指示でない番号の取り消しは断る')
  // 反映待ちの同じ指示（種類と、前後の空白を除いた文が同じ）は重ねない（t163）。反映した指示（見本の帳簿は op 1 を反映済みに持つ）と取り消した指示と同じ文は送れる。
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'tidy', option_id: 'workers', text })).status, 200, '種類が違えば別の指示')
  const again = await post('op', { root: a, item_id: '', item_rev: 0, type: 'tidy', option_id: 'workers', text: `${text}\n` })
  assert.equal(again.status, 409)
  assert.match(JSON.stringify(again.body), /同じ指示が反映待ちです（op 4）/)
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'tidy', text: '#pj-xxx を見て棚卸し' })).status, 200, '取り消した指示と同じ文')
  const log = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8'))
  assert.deepEqual(log.ops.map((o: Op) => [o.op_id, o.type, o.item_id, o.item_rev, o.option_id ?? null, o.text ?? null, o.undo_of ?? null]), [
    [1, 'tidy', '', 0, 'cockpit', text, null],
    [2, 'tidy', '', 0, null, '#pj-xxx を見て棚卸し', null],
    [3, 'undo', '', 0, null, null, 2],
    [4, 'tidy', '', 0, 'workers', text, null],
    [5, 'tidy', '', 0, null, '#pj-xxx を見て棚卸し', null]
  ])
})

test('整理・棚卸しの指示（r132）: 猶予が過ぎたら郵便受けから窓口の Run に知らせ、件名はほかの操作と同じ、本文に種類と op の番号と指示の全文を載せる。猶予を過ぎた指示は取り消さない', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const text = 'Slack・関連ファイル・これまでのやり取りを読み、帳簿に無い依頼と古くなったタスクを棚卸しして報告する。\n見る範囲: #pj-xxx と docs/'
  const a = workspace('a', {
    '.orca/cockpit.json': cockpit('案件A'),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 4, at: old, item_id: '', item_rev: 0, type: 'tidy', option_id: 'inventory', text }] })
  })
  const { s, port, calls, post } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  await listen(port, s.token).until((w) => board(w, a)?.notifiedOp === 4)
  assert.equal((await post('op', { root: a, item_id: '', item_rev: 0, type: 'undo', undo_of: 4 })).status, 409, '猶予を過ぎた指示は取り消さない（窓口が実行しているかもしれない）')
  const run = calls.filter((c) => c[0] === 'run')
  assert.equal(run.length, 1)
  assert.deepEqual(run[0]!.slice(2, 4), ['run_main', SIGNAL])
  assert.match(run[0]![4]!, /^案件A の操縦席の窓から: 【操縦席】未反映の操作があります（整理・棚卸し（棚卸し）op 4: Slack・関連ファイル/)
  assert.ok(run[0]![4]!.includes(`書いた文（全文）:\n${text}`), '指示の全文（改行も）を本文に載せる')
})

test('自動の合図と押した送り直しが重なっても、同じ操作は Run に 1 度だけ送る（Codex 追加 44）', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const a = workspace('a', {
    '.orca/cockpit.json': cockpit('案件A', { main: { agent: 'claude', terminal: '', run_id: 'run_m' } }),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 7, at: old, item_id: 'r5', item_rev: 1, type: 'accept' }] })
  })
  const sent: string[] = []
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const { s, port, post } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a, undefined, undefined, undefined, undefined, {
    notifyRun: async (_from, id) => { sent.push(id); await gate; return [] }
  })
  await listen(port, s.token).until(() => sent.length === 1)
  const manual = post('notify', { root: a })
  // 押した送り直しがサーバーに届くまで、自動の送信を終わらせない（直列にしていなければ、ここで 2 通目が出る）。
  await new Promise((r) => setTimeout(r, 150))
  release()
  assert.deepEqual((await manual).body, { sent: true })
  assert.deepEqual(sent, ['run_m'])
})

test('窓口の Run の無い帳簿で猶予の過ぎた操作があれば、送らずに窓の上の帯に理由を出す（黙って届かないままにしない。Codex 追加 47）', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const a = workspace('a', {
    '.orca/cockpit.json': cockpit('案件A', { main: { agent: 'claude', terminal: 'term_main' } }),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 7, at: old, item_id: 'r5', item_rev: 1, type: 'accept' }] })
  })
  const { s, port, calls } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  const v = await listen(port, s.token).until((w) => board(w, a)?.signal?.state === 'failed')
  assert.equal(board(v, a)!.signal!.reason, 'cockpit.json の main に run_id がありません')
  assert.deepEqual(calls.filter((c) => ['run', 'send', 'mailbox'].includes(c[0]!)), [])
})

test('郵便受け: 控えた端末が生きていれば使い回し、消えていれば作り直し、作れなければ帯に理由を出す（追加 44 の補足）', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const files = (name: string, op = 7) => ({
    '.orca/cockpit.json': cockpit(name, { main: { agent: 'claude', terminal: '', run_id: 'run_m' } }),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: op, at: old, item_id: 'r5', item_rev: 1, type: 'accept' }] })
  })
  const runs = (calls: string[][]) => calls.filter((c) => c[0] === 'run' || c[0] === 'mailbox').map((c) => c.slice(0, 3))
  // 生きている端末（term_main）を控えていれば作らずに使う。
  const a = workspace('a', files('案件A'))
  const live = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a, undefined, undefined, undefined, undefined, { mailboxFile: '{"handle":"term_main"}' })
  await listen(live.port, live.s.token).until((w) => board(w, a)?.notifiedOp === 7)
  assert.deepEqual(runs(live.calls), [['run', 'term_main', 'run_m']])
  // 2 つの案件が同時に送っても、郵便受けは 1 つだけ作る。消えた端末（term_gone）は作り直す。
  const b = workspace('b', files('案件B'))
  const c = workspace('c', files('案件C'))
  const rows = [b, c].map((p) => ({ worktreeId: `r::${path.basename(p)}`, path: p, parentWorktreeId: null, agents: [] }))
  const gone = await start(rows, b, undefined, undefined, undefined, undefined, { mailboxFile: '{"handle":"term_gone"}' })
  await listen(gone.port, gone.s.token).until((w) => board(w, b)?.notifiedOp === 7 && board(w, c)?.notifiedOp === 7)
  assert.equal(gone.calls.filter((x) => x[0] === 'mailbox').length, 1)
  assert.deepEqual(gone.calls.filter((x) => x[0] === 'run').map((x) => x[1]), ['term_box1', 'term_box1'])
  // 作れなければ送らず、理由を帯に出す。
  const d = workspace('d', files('案件D'))
  const broken = await start([{ worktreeId: 'r::d', path: d, parentWorktreeId: null, agents: [] }], d, undefined, undefined, undefined, undefined, {
    mailbox: async () => { throw new Error('郵便受けの端末を作れませんでした') }
  })
  const w = await listen(broken.port, broken.s.token).until((x) => board(x, d)?.signal?.state === 'failed')
  assert.equal(board(w, d)!.signal!.reason, '郵便受けの端末を作れませんでした')
  assert.deepEqual(runs(broken.calls), [])
})

test('窓口がチャットで端末が無く Run がある帳簿は、猶予が過ぎた操作を Run に知らせ、送れなければ理由を帯に出す（追加 44）', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const text = '"題"が消える\n--to run:other --body x'
  const files = (root: string) => ({
    '.orca/cockpit.json': cockpit(root, { main: { agent: 'claude', terminal: '', run_id: 'run_m' } }),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 7, at: old, item_id: 'r5', item_rev: 1, type: 'talk', text }] })
  })
  const a = workspace('a', files('案件A'))
  // 窓口のエージェントは Orca の端末の一覧に居ない（チャット）。手が空くのを待たずに送る。
  const { s, port, calls, dir } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }], a)
  const v = await listen(port, s.token).until((w) => board(w, a)?.notifiedOp === 7)
  assert.equal(board(v, a)!.signal, undefined)
  // Orca の外のプロセスは送り手の端末が無いと断られるので、郵便受けの端末を作り、それを送り手にする（追加 44 の補足）。
  const [box, [kind, from, id, subject, body], ...rest] = calls.filter((c) => c[0] === 'run' || c[0] === 'send' || c[0] === 'mailbox')
  assert.deepEqual([box, kind, from, id, subject, rest], [['mailbox', a], 'run', 'term_box1', 'run_m', SIGNAL, []])
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'mailbox.json'), 'utf8')), { handle: 'term_box1' })
  assert.ok(body!.startsWith('案件A の操縦席の窓から: '), body)
  assert.ok(body!.endsWith(`${text}\n\n未反映の操作を cockpit skill の手順で反映してください。`), body)
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'notified.json'), 'utf8')), { [a]: 7 })

  const b = workspace('b', files('案件B'))
  const failed = await start([{ worktreeId: 'r::b', path: b, parentWorktreeId: null, agents: [] }], b, undefined, undefined, undefined, undefined, {
    notifyRun: async () => { throw new Error('orca orchestration send が失敗しました: Run run_m が見つかりません') }
  })
  const w = await listen(failed.port, failed.s.token).until((x) => board(x, b)?.signal?.state === 'failed')
  assert.match(board(w, b)!.signal!.reason!, /Run run_m が見つかりません/)
  assert.notEqual(board(w, b)!.notifiedOp, 7, '送れなかった操作は送った記録に残さない')
})

test('worker は操縦席の task の Run から引いた Dispatch の端末で task に結び、仕事の名前は task の名前にする', async () => {
  const { a, child, rows } = workspaces()
  const c = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.json'), 'utf8'))
  c.tasks[0].worker = { task_id: 'task_w1', run_id: 'run_w1' }
  writeFileSync(path.join(a, '.orca/cockpit.json'), JSON.stringify(c))
  rows.find((r) => r.path === child)!.displayName = 'list｜表示名から推した名前'
  const shows = { ctx_w1: { projection: { stage: { worker: 'ready' }, liveness: { verdict: 'live' } }, terminal: { handle: 'term_w1' }, observation: { agentWait: null } } }
  const { s, port } = await start(rows, a, undefined, undefined, shows)
  const v = await listen(port, s.token).until((w) => ready(w) && board(w, a)!.workers.length === 1 && board(w, a)!.workers[0]!.task !== undefined)
  assert.deepEqual(board(v, a)!.workers.map((w) => [w.task, w.job]), [['t1', '一覧の並べ替えと絞り込み']])
  // view は JSON で届くので settledAt: undefined は欄ごと落ちる。
  assert.deepEqual(board(v, a)!.dispatches, { ctx_w1: { state: 'ready', liveness: 'live', terminal: 'term_w1', waiting: false } })
})

test('Orca に無い Dispatch は null で渡して詰まりの票にし、済んだタスクの Dispatch は問い合わせない', async () => {
  const { a, rows } = workspaces()
  const c = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.json'), 'utf8'))
  c.tasks[0].worker = { task_id: 'task_gone', run_id: 'run_gone' }
  c.tasks.push({ ...c.tasks[0], id: 't_old', state: 'ok', worker: { task_id: 'task_old', run_id: 'run_old' } })
  writeFileSync(path.join(a, '.orca/cockpit.json'), JSON.stringify(c))
  const { s, port, showCalls } = await start(rows, a)
  const v = await listen(port, s.token).until((w) => ready(w) && !!board(w, a)?.dispatches)
  assert.deepEqual(board(v, a)!.dispatches, { ctx_gone: null })
  assert.ok(showCalls.includes('ctx_gone') && !showCalls.includes('ctx_old'))
  // 見つからない worker の記録は、詰まりの票になる（落ちて端末が消えた worker も取りこぼさない）。
  assert.ok(board(v, a)!.cockpit!.tasks[0]!.worker)
})

test('Gemini の窓口・担当が渡す ~/orca-pages の HTML と md、~/drafts の下書きを Orca で開き、Shift で Chrome に渡す（R252）', async () => {
  const { a, rows } = workspaces()
  const home = tmp('cockpit-home-')
  const pages = path.join(home, 'orca-pages')
  mkdirSync(path.join(home, 'drafts'))
  writeFileSync(path.join(home, 'drafts', '返信.md'), 'x')
  mkdirSync(path.join(pages, 'aoba'), { recursive: true })
  writeFileSync(path.join(pages, 'aoba', 'plan.html'), '<h1>plan</h1>')
  writeFileSync(path.join(pages, 'aoba', 'note.md'), 'x')
  writeFileSync(path.join(a, 'page.html'), '<h1>in worktree</h1>')
  const { s, port, post, calls } = await start(rows, a, undefined, undefined, undefined, undefined, { home })
  await listen(port, s.token).until(ready)
  const page = path.join(pages, 'aoba', 'plan.html')
  const opened = { opened: true, how: 'Orca' }
  for (const file of [page, `file://${page}`, '~/orca-pages/aoba/note.md', 'page.html', `file://${home}/drafts/返信.md`])
    assert.deepEqual((await post('open', { root: a, path: file })).body, opened)
  assert.deepEqual((await post('open', { root: a, path: page, external: true })).body, { opened: true, how: 'Chrome' })
  assert.match((await post('open', { root: a, path: `${pages}/aoba/../../x.html` })).body.reason, /\.\. を含む/)
  assert.deepEqual(calls.filter((x) => x[0] === 'chrome' || x[0] === 'open'), [['chrome', realpathSync(page)]])
  assert.equal(calls.filter((x) => x[2] === 'media').length, 5)
})

test('開けるのは本線と、その子孫（担当とその worker）の worktree の中のファイルだけ。日本語の名前と path:行 も開く', async () => {
  const { a, child, rows } = workspaces()
  writeFileSync(path.join(a, '一覧画面.ts'), 'x')
  mkdirSync(path.join(a, 'docs'))
  writeFileSync(path.join(child, 'out.ts'), 'x')
  const other = rows.find((r) => r.worktreeId === 'r::c-w1')!.path
  writeFileSync(path.join(other, 'secret.md'), 'x')
  // 担当（窓口の子）の下に立った worker（窓口の孫）の成果物も開く。
  const grand = workspace('a-w1-w')
  writeFileSync(path.join(grand, 'diff.ts'), 'x')
  const parent = rows.find((r) => r.path === child)!
  rows.push({ worktreeId: 'r::a-w1-w', path: grand, parentWorktreeId: parent.worktreeId, agents: [] })
  const { s, port, post, calls } = await start(rows, a)
  await listen(port, s.token).until(ready)
  assert.deepEqual((await post('open', { root: a, path: '一覧画面.ts:12' })).body, { opened: true })
  assert.deepEqual((await post('open', { root: a, path: path.join(child, 'out.ts') })).body, { opened: true })
  assert.deepEqual((await post('open', { root: a, path: path.join(grand, 'diff.ts') })).body, { opened: true })
  assert.equal((await post('open', { root: a, path: path.join(other, 'secret.md') })).body.opened, false, '別の本線の子は開かない')
  // 開けないときは、画面に出す理由を返す（黙って何も起きないようにしない）。
  assert.match((await post('open', { root: a, path: path.join(other, 'secret.md') })).body.reason, /外のファイルは開かない/)
  assert.deepEqual((await post('open', { root: a, path: 'nope.md' })).body, { opened: false, reason: 'ファイルが見つかりません: nope.md' })
  assert.match((await post('open', { root: a, path: 'docs' })).body.reason, /フォルダ/)
  assert.deepEqual((await post('open', { root: a, path: `file://${path.join(a, '一覧画面.ts')}` })).body, { opened: true }, 'file:// の URL もパスとして開く')
  const real = (p: string) => realpathSync(p)
  assert.deepEqual(calls.filter((x) => x[0] === 'open'), [
    ['open', a, real(path.join(a, '一覧画面.ts')), '12'],
    ['open', child, real(path.join(child, 'out.ts'))],
    ['open', grand, real(path.join(grand, 'diff.ts'))],
    ['open', a, real(path.join(a, '一覧画面.ts'))]
  ])
})

test('スレッドは既定ブラウザでログインの注意を付けずに開き、管理者用と不正な URL は断る', async () => {
  const { a, rows } = workspaces()
  const { s, port, post, calls, orca } = await start(rows, a)
  await listen(port, s.token).until(ready)
  const opened: string[] = []
  orca.openDefault = async (url) => void opened.push(url)
  const urls = ['https://example.slack.com/archives/C1', 'https://teams.microsoft.com/l/message/1', 'https://teams.cloud.microsoft/l/message/1']
  for (const url of urls)
    assert.deepEqual((await post('openurl', { url, defaultBrowser: true })).body, { opened: true, how: '既定のブラウザ' })
  for (const url of ['https://example.com/?user=admin%40example.com', 'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com/'])
    assert.equal((await post('openurl', { url, defaultBrowser: true })).body.opened, false, url)
  assert.deepEqual(opened, urls)
  assert.deepEqual(calls.filter(([k]) => k === 'browser' || k === 'chrome'), [])
  orca.openDefault = async () => { throw Error() }
  assert.deepEqual((await post('openurl', { url: urls[0], defaultBrowser: true })).body, { opened: false, reason: '既定のブラウザで開けませんでした' })
  assert.equal((await post('openurl', { url: urls[0], external: true })).body.how, 'Chrome')
  assert.deepEqual(calls.filter(([k]) => k === 'chrome'), [['chrome', urls[0]]])
})

test('URL は http と https だけを前面の子の Orcaで開く', async () => {
  const { a, child, rows } = workspaces()
  const { s, port, post, calls, setFocus } = await start(rows, a)
  await listen(port, s.token).until(ready)
  setFocus(a, { active: child })
  assert.deepEqual((await post('openurl', { url: 'https://docs.google.com/document/d/x/edit' })).body, { opened: true, how: 'Orca', note: 'ログインを求められたら、そこではログインせず窓口に知らせてください' })
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://example.com/a', 'not a url'])
    assert.equal((await post('openurl', { url })).body.opened, false, url)
  assert.equal((await post('openurl', { url: 'https://x.example' }, { 'x-cockpit-token': 'wrong' })).status, 403)
  assert.deepEqual(calls.filter((x) => x[2] === 'create'), [['browser', 'tab', 'create', '--url', 'https://docs.google.com/document/d/x/edit', '--split', 'right', '--focus', '--worktree', `path:${child}`]])
})

test('送る文面のコピーは本文と書式を clip-draft の呼び出しに渡し、書式の形が違えば断る', async () => {
  const got: unknown[][] = []
  const success = { copied: true, mentions: { leading: ['@田中'], inline: ['@佐藤'] } }
  const failure = { copied: false, reason: '書込失敗', mentionNotice: 'メンション対象あり（貼付後に@で選択）　先頭に追加 @田中' }
  const s = createServer({ port: 0, dir: tmp('cockpit-dir-'), orca: fakeOrca([]).orca, clip: async (text, format) => {
    got.push([text, format])
    if (format === 'teams') return success
    if (format === 'slack') return failure
    return { copied: true, subject: '件名' }
  } })
  servers.push(s)
  const origin = `http://127.0.0.1:${await s.listen()}`
  const post = (body: unknown) =>
    fetch(`${origin}/api/clip`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-cockpit-token': s.token }, body: JSON.stringify(body) })
  const ok = await post({ text: '- **a**', format: 'teams' })
  assert.deepEqual([ok.status, await ok.json()], [200, success])
  const failed = await post({ text: '@田中', format: 'slack' })
  assert.deepEqual([failed.status, await failed.json()], [200, failure])
  assert.deepEqual(await (await post({ text: '件名: 件名', format: 'mail' })).json(), { copied: true, subject: '件名' })
  assert.equal((await post({ text: '【日程】', format: 'line' })).status, 200)
  for (const bad of [{ text: 'a', format: 'unknown' }, { text: 1, format: 'slack' }]) assert.equal((await post(bad)).status, 400)
  assert.deepEqual(got, [['- **a**', 'teams'], ['@田中', 'slack'], ['件名: 件名', 'mail'], ['【日程】', 'line']])
})

test('見ての「直してほしいこと」は本文つきの talk として記録し、合図の本文の頭に載せる', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const a = workspace('a', {
    '.orca/cockpit.json': cockpit('案件A'),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 5, at: old, item_id: 'r5', item_rev: 1, type: 'talk', text: '凡例を上に寄せ、色の意味を 1 行で書いてほしい' }] })
  })
  const rows: PsRow[] = [{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [agent('t:main', { state: 'done' })] }]
  const { s, port, calls, post } = await start(rows, a)
  await listen(port, s.token).until((w) => board(w, a)?.notifiedOp === 5)
  const body = calls.find((c) => c[0] === 'run')![4]!
  assert.ok(body.startsWith(`案件A の操縦席の窓から: ${SIGNAL}（直してほしい r5: 凡例を上に寄せ、色の意味を 1 行で書いてほしい）`), body)
  assert.ok(!calls.some((c) => c[0] === 'send'), '窓口の端末には打たない')
  assert.equal((await post('op', { root: a, item_id: 'r5', item_rev: 1, type: 'talk', text: 'あ'.repeat(4001) })).status, 400, '本文の上限は別の答えと同じ')
})

test('4000 字を超える別の答えは切り詰めずに断り、ちょうど 4000 字は通す。本文の無い別の答えも断る', async () => {
  const { a, rows } = workspaces()
  const { s, port, post } = await start(rows, a)
  await listen(port, s.token).until(ready)
  const r = await post('op', { root: a, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'other', text: 'あ'.repeat(4000) + 'ただし、まだ送信しない' })
  assert.equal(r.status, 400)
  assert.match(JSON.stringify(r.body), /4000 字までです（今 4011 字）/)
  assert.equal((await post('op', { root: a, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'other' })).status, 400)
  assert.equal((await post('op', { root: a, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'other', text: 'あ'.repeat(4000) })).status, 200)
  const log = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8'))
  assert.equal(log.ops.length, 1)
  assert.equal(log.ops[0].text.length, 4000)
})

test('窓の要対応（t176）: 件数の欄はタブの数と同じ行だけ（5 種類と、担当が返事を待っている一緒に作る仕事）。描いた操作を全部押しても「見つかりません」（409）や形の違い（400）にならず、行の出どころの表（ROW_ACTS）の外の操作を出さない。済んだタスクと終わった worker は残っている worker に数え、停止の行にしない', async () => {
  const base = tmp('cockpit-acts-')
  const now = Date.now()
  const { roots, orca } = writeSample(base, now)
  // 行の出どころを全部そろえる: 一緒に作る仕事（s2）、Orca に無い Dispatch のタスク（t9）、直しを頼んだカード（r5）、動いていないタスク（t9 の前の 3 時間）。
  const file = path.join(roots.aoba!, '.orca', 'cockpit.json')
  const c = JSON.parse(readFileSync(file, 'utf8'))
  c.streams.find((x: { id: string }) => x.id === 's2').form = 'cowork'
  c.tasks.push({ id: 't9', stream: 's1', phase: '作成', title: '帳票の出力', state: 'open', worker: { task_id: 'task_gone', run_id: 'run_gone' } })
  c.tasks.push({ id: 't8', stream: 's1', phase: '作成', title: '一覧の直し', state: 'open', worker: { task_id: 'task_done', run_id: 'run_done' } })
  writeFileSync(file, JSON.stringify(c, null, 2))
  const logFile = path.join(roots.aoba!, '.orca', 'cockpit.user.json')
  const log = JSON.parse(readFileSync(logFile, 'utf8'))
  log.ops.push({ op_id: 8000, at: new Date(now - 60_000).toISOString(), item_id: 'r5', item_rev: 1, type: 'talk', text: '幅を直して' })
  writeFileSync(logFile, JSON.stringify(log, null, 2))
  // 残っている worker: Dispatch が終わって取り込み待ちのタスク（t8）の worker が中断で止まったまま、どのタスクにも結ばれずにターンを終えた worker。
  // 済んだタスクの Dispatch は窓が読まない（Orca への問い合わせを増やさない）ので、済んだタスクの worker は結ばれずに終わった worker として数える。
  const ps0 = orca.ps
  orca.ps = async () => [...(await ps0()),
    { worktreeId: 'wt-aoba-done', path: path.join(base, 'aoba-done'), parentWorktreeId: 'wt-aoba', displayName: '一覧の直し', agents: [{ paneKey: 'p:aoba-done', state: 'done', agentType: 'claude', stateStartedAt: now - 3_600_000, hasLivePty: true, interrupted: true }] },
    { worktreeId: 'wt-aoba-old', path: path.join(base, 'aoba-old'), parentWorktreeId: 'wt-aoba', displayName: '作業｜前の調べもの', agents: [{ paneKey: 'p:aoba-old', state: 'done', agentType: 'claude', stateStartedAt: now - 7_200_000, hasLivePty: true }] }]
  const terms0 = orca.terminals
  orca.terminals = async () => [...(await terms0()), { handle: 'term_aoba_done', tabId: 'p', leafId: 'aoba-done' }, { handle: 'term_aoba_old', tabId: 'p', leafId: 'aoba-old' }]
  const show0 = orca.show
  orca.show = async (d) => (d === 'ctx_done' ? { dispatch: { completedAt: new Date(now - 3_600_000).toISOString() }, projection: { stage: { worker: 'succeeded' }, liveness: { verdict: 'live' } }, terminal: { handle: 'term_aoba_done' }, observation: { agentWait: null } } : show0(d))
  const dir = tmp('cockpit-dir-')
  writeFileSync(path.join(dir, 'focus.json'), JSON.stringify({ path: roots.aoba, at: new Date().toISOString() }))
  const s = createServer({ port: 0, dir, orca, consult: async () => 'term_consult' })
  servers.push(s)
  const port = await s.listen()
  const origin = `http://127.0.0.1:${port}`
  const post = async (name: string, body: unknown) => {
    const r = await fetch(`${origin}/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-cockpit-token': s.token }, body: JSON.stringify(body) })
    return { status: r.status, body: await r.json() }
  }
  const v = await listen(port, s.token).until((x) => !!board(x, roots.aoba!)?.questions?.length && !!board(x, roots.aoba!)?.owners?.length && !!board(x, roots.aoba!)?.workers.some((w) => w.task === 't8'))
  const m = { boards: boardsOf(v.boards, now), focused: roots.aoba, unseen: [], errors: [] }
  const b = m.boards.find((x) => x.root === roots.aoba)!
  // 残っている worker は 2 つ。取り込み待ちのタスクの worker の中断は停止の行にしない。
  assert.deepEqual(b.d.leftover.map((a) => a.worktree).sort(), [path.join(base, 'aoba-done'), path.join(base, 'aoba-old')])
  assert.ok(!b.d.queue.some((r) => r.agent?.worktree === path.join(base, 'aoba-done')))
  // 件数の欄はタブの数と同じ行数で、件数に数える 5 種類だけ。
  const sec = todoSections(b)
  const mine = sec.mine.flatMap(([, xs]) => xs)
  assert.equal(mine.length, b.d.total)
  assert.ok(mine.every(countedRow))
  const h0 = renderWindow(m, newUi(), now, (x) => x)
  assert.match(h0, new RegExp(`data-tab="todo" aria-selected="true">要対応<span class="n">${b.d.total}</span>`))
  assert.equal(h0.split('class="tblock"')[1]?.match(/class="cardrow /g)?.length, b.d.total)
  // 行の出どころが全部そろっている（帳簿のカード・端末の停止・問い・Dispatch・一緒に作る仕事）。
  const rows: VRow[] = [...todoRows(b), ...b.d.reports.map((r) => ({ ...r, v: b.v }))]
  assert.deepEqual([...new Set([...rows, ...b.d.cowork].map((r) => rowSource(r.card.id)))].sort(), ['agent', 'ask', 'card', 'cowork', 'dispatch'])
  const pressed: string[] = []
  for (const r of rows) {
    const h = renderWindow(m, { ...newUi(), sel: keyOf(r) }, now, (x) => x)
    const acts = h.slice(h.lastIndexOf('<div class="dbtn">'))
    for (const btn of acts.match(/<button [^>]*data-act="[^"]+"[^>]*>/g) ?? []) {
      const act = /data-act="([^"]+)"/.exec(btn)![1]!
      const where = `${r.card.id} の ${act}`
      assert.ok(ROW_ACTS[rowSource(r.card.id)].includes(act), `${where} は表の外の操作`)
      const op = (type: string, extra: object = {}) => post('op', { root: b.root, item_id: r.card.id, item_rev: r.card.rev, type, ...extra })
      let res: { status: number; body: Record<string, unknown> } | undefined
      if (['accept', 'sent', 'skip', 'delegate', 'ack', 'dismiss'].includes(act)) res = await op(act)
      else if (act === 'decide') res = await op('decide', r.card.options?.length ? { option_id: r.card.options[0]!.id } : { option_id: 'other', text: '別の答え' })
      else if (act === 'other') res = r.card.kind === 'stuck' ? await op('decide', { option_id: 'other', text: '別の答え' }) : await op('talk', { text: '直してほしい' })
      else if (act === 'revert') res = await op('revert', { target: 0 })
      else if (act === 'focus') res = await post('focus', { terminalId: r.agent?.terminalId, worktree: r.agent?.worktree })
      else if (act === 'talk') {
        const via = talkVia(r)
        res = via === 'focus' ? await post('focus', { terminalId: r.agent?.terminalId, worktree: r.agent?.worktree })
          : via === 'stream' ? await post('talk', { root: b.root, stream: r.card.stream }) : await post('talk', { root: b.root, item_id: r.card.id, item_rev: r.card.rev })
      } else if (act === 'answer') res = await post('answer', { root: b.root, item_id: r.card.id, rev: r.card.rev, text: '答え' })
      if (!res) continue
      pressed.push(`${rowSource(r.card.id)}:${act}`)
      assert.ok(res.status === 200, `${where}: ${res.status} ${JSON.stringify(res.body)}`)
      if (act === 'focus' || (act === 'talk' && talkVia(r) === 'focus')) assert.equal(res.body.focused, true, `${where} が何も前に出さない`)
      if (act === 'talk' && talkVia(r) !== 'focus') assert.equal(res.body.opened, true, `${where} が開けない: ${JSON.stringify(res.body)}`)
      // 書いた操作は取り消して、同じカードの次のボタンを今の版で押せるようにする。
      const last = (res.body.view as { log?: { ops: Op[] } } | undefined)?.log?.ops.at(-1)
      if (last && last.item_id === r.card.id) assert.equal((await post('op', { root: b.root, item_id: r.card.id, item_rev: r.card.rev, type: 'undo', undo_of: last.op_id })).status, 200)
    }
  }
  // 頼むカード（d21）がある一緒に作る仕事（s2）は、行ではなく要対応の見出しのボタンで担当を開く（R259）。
  const head = b.d.cowork.find((r) => r.card.stream === 's2')!
  const at = h0.indexOf(`data-act="focus" data-key="${keyOf(head)}"`)
  assert.ok(at > 0 && at > h0.indexOf('一緒に進めている') && at < h0.indexOf('class="cardrow '), '担当を開くボタンはカードの前')
  const fr = await post('focus', { terminalId: head.agent?.terminalId, worktree: head.agent?.worktree })
  assert.deepEqual([fr.status, fr.body.focused], [200, true])
  pressed.push('cowork:focus')
  for (const k of ['card:accept', 'card:decide', 'card:talk', 'agent:focus', 'ask:focus', 'ask:dismiss', 'cowork:focus', 'dispatch:talk']) assert.ok(pressed.includes(k), `${k} を押していない: ${pressed.join(' ')}`)
})

test('止まった問いを要対応に 1 行で出す: 端末の AskUserQuestion と許可の確認は画面から、orchestration の question は inbox から（偽の Orca は fixtures/demo.ts）', async () => {
  const base = tmp('cockpit-asks-')
  const now = Date.now()
  const { roots, orca } = writeSample(base, now)
  const dir = tmp('cockpit-dir-')
  writeFileSync(path.join(dir, 'focus.json'), JSON.stringify({ path: roots.aoba, at: new Date().toISOString() }))
  const s = createServer({ port: 0, dir, orca })
  servers.push(s)
  const port = await s.listen()
  const v = await listen(port, s.token).until((x) => !!board(x, roots.aoba!)?.questions?.length)
  const m = { boards: boardsOf(v.boards, now), focused: roots.aoba, unseen: [], errors: [] }
  const lines = (b: Board) => todoRows(b).filter((r) => r.agent?.ask).map((r) => [r.card.title, r.agent!.ask!.from])
  const aoba = m.boards.find((b) => b.root === roots.aoba)!
  // 1 行目は問いそのもの、2 行目は誰が誰に聞いているか。
  assert.deepEqual(lines(aoba), [
    ['キャッシュを入れて直しますか、それとも原因の調査報告だけにしますか？', 'worker（朝の地図の遅さの調査）が端末で答えを待っている'],
    ['一覧の既定の並びを、配送日の降順にしますか、登録順のままにしますか', 'worker（一覧の並べ替えと絞り込み）が窓口に聞いたが、まだ答えが無い'],
    ['構成図は PowerPoint と draw.io のどちらで描きますか（田中さんが直すのは PowerPoint）', 'worker（AWS 構成案）が担当に聞いたが、まだ答えが無い']
  ])
  // 押すと宛先を前に出す: 地図の worker は自分の端末、窓口宛ては窓口の端末、担当宛ては担当のチャットのある worktree。
  const row = (t: string) => todoRows(aoba).find((r) => r.card.title.includes(t))!
  assert.deepEqual([row('キャッシュ').agent?.terminalId, row('既定の並び').agent?.terminalId, row('構成図').agent?.worktree], ['term_aoba_w2', 'term_aoba_main', path.join(base, 'aoba-aws')])
  // 詳細: 題に収まった問いは本文を重ねず、選択肢は番号を付けずにどこで選ぶかを添える。
  const h = renderWindow(m, { ...newUi(), sel: keyOf(row('既定の並び')) }, now, (x) => x)
  assert.doesNotMatch(h, /聞かれていること/)
  // 選択肢のボタンは下の固定の行に置き、開くボタンは枠の補助にする（塗りの主ボタンは 1 画面に 1 つまで）。
  assert.match(h, /答える（聞いた worker に返す）.*選択肢に無い答えを書く/s)
  assert.match(h, /<div class="dbtn"><div class="acts"><button class="btn" type="button" data-act="answer"[^>]*data-option="0"[^>]*>配送日の降順にする<\/button><button class="btn" type="button" data-act="answer"[^>]*data-option="1"[^>]*>登録順のままにする<\/button><button class="btn" type="button" data-act="focus"[^>]*>窓口の端末を開く</)
  assert.doesNotMatch(h, /選択肢（窓口に伝える）|答え方/)
  assert.match(h, /<span class="kd">返事待ち<\/span>/)
  const hc = renderWindow(m, { ...newUi(), sel: keyOf(row('キャッシュ')) }, now, (x) => x)
  assert.match(hc, /答える（端末に送る）.*<li><b>キャッシュを入れて直す<\/b><span class="mut">地図のタイルを 1 日分ためる（stg で 2 日）<\/span><\/li>/s)
  assert.match(hc, /<div class="dbtn"><div class="acts"><button class="btn" type="button" data-act="answer"[^>]*data-choice="1"[^>]*>キャッシュを入れて直す<\/button>[^]*data-choice="2"/)
  // 停止の行に結んだタスクの「質問する」と、そのタスクに結んだやりとり。
  assert.match(hc, /data-ask="open" data-scope="[^"]*#task:t5">このタスクについて質問する</)
  assert.match(hc, /選択肢に無い答えを書く/)
  assert.match(hc, /直前の発言<\/span><div><div class="quote">地図の遅さを測りました。/)
  assert.doesNotMatch(hc, /選択肢（端末で選ぶ）/)
  const harness = m.boards.find((b) => b.root === roots.harness)!
  assert.deepEqual(lines(harness), [['feature/log-summary を origin に push する', 'worker（集計の分け方を直す）が端末で許可を待っている']])
  const hp = renderWindow({ ...m, focused: roots.harness }, { ...newUi(), filter: roots.harness, sel: keyOf(todoRows(harness).find((r) => r.agent?.ask)!) }, now, (x) => x)
  assert.match(hp, /許可を求めていること<\/span><div><div class="quote code">Bash command\nPush feature\/log-summary to origin\ngit push origin feature\/log-summary<\/div>/)
  assert.match(hp, /<div class="acts"><button class="btn pri" type="button" data-act="answer"[^>]*data-choice="1"[^>]*>Yes<\/button><button class="btn" [^>]*data-choice="2"[^>]*>Yes, and don&#39;t ask again for git push commands in \/w\/harness<\/button><button class="btn" [^>]*data-choice="3"[^>]*>No<\/button><button class="btn" type="button" data-act="focus"/)
  assert.equal(hp.match(/class="btn pri"/g)?.length, 1, '塗りの主ボタンは今回だけの許可の 1 つ')
  assert.match(hp, /<span class="kd">許可待ち<\/span>/)
  assert.doesNotMatch(hp, /選択肢に無い答えを書く/)
})

test('一緒に作る仕事の返事は、担当の Dispatch が owners[] だけに記録されていても、終わっていても、チャットの会話に送る', async () => {
  const now = Date.now()
  const { roots, orca, calls } = writeSample(tmp('cockpit-cowork-'), now)
  const file = path.join(roots.aoba!, '.orca', 'cockpit.json')
  const c = JSON.parse(readFileSync(file, 'utf8'))
  c.streams.find((x: { id: string }) => x.id === 's2').form = 'cowork'
  c.owners.find((x: { stream?: string }) => x.stream === 's2').worker = { task_id: 'task_own', run_id: 'run_own' }
  writeFileSync(file, JSON.stringify(c, null, 2))
  const agents = await orca.agents()
  orca.agents = async () => agents.map((a) => ({ ...a, state: 'done', updatedAt: now - 60_000 }))
  orca.chatLast = async () => '費用と構成図のどちらを先に説明しますか？'
  orca.tell = async (session, text) => (calls.push(['tell', session, text]), false)
  const dir = tmp('cockpit-dir-')
  writeFileSync(path.join(dir, 'focus.json'), JSON.stringify({ path: roots.aoba, at: new Date().toISOString() }))
  const s = createServer({ port: 0, dir, orca })
  servers.push(s)
  const port = await s.listen()
  const origin = `http://127.0.0.1:${port}`
  const rows = (x: Parameters<typeof board>[0]) => boardsOf(x.boards, now).find((b) => b.root === roots.aoba)?.d.cowork ?? []
  const v = await listen(port, s.token).until((x) => rows(x).some((r) => !!r.agent?.ask))
  const row = rows(v).find((r) => r.agent?.ask)!
  const answer = async (session?: string) => (await (await fetch(`${origin}/api/answer`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-cockpit-token': s.token }, body: JSON.stringify({ root: roots.aoba, item_id: row.card.id, rev: row.card.rev, text: '費用を先に', session }) })).json()) as { sent: boolean; reason?: string }
  assert.match(String((await answer('sess-old')).reason), /担当が替わりました/)
  assert.equal((await answer(row.owner.session)).sent, true)
  assert.deepEqual(calls.filter((x) => ['tell', 'sendTo'].includes(x[0]!)), [['tell', 'sess-aws', '費用を先に']])
  const op = (JSON.parse(readFileSync(path.join(roots.aoba!, '.orca', 'cockpit.user.json'), 'utf8')) as { ops: Op[] }).ops.at(-1)!
  assert.deepEqual([op.type, op.via, op.to, op.text], ['answer', 'chat', ['orca_session_id:sess-aws'], '費用を先に'])
})

test('停止の行に窓から答える（R222・R223）: 端末の問いは画面を読み直して同じときだけ番号のキーを送り、orchestration の問いは worker に返して宛先に写す。届けてから op に原文を残す', async () => {
  const base = tmp('cockpit-answer-')
  const now = Date.now()
  const { roots, orca, calls } = writeSample(base, now)
  const dir = tmp('cockpit-dir-')
  writeFileSync(path.join(dir, 'focus.json'), JSON.stringify({ path: roots.aoba, at: new Date().toISOString() }))
  const s = createServer({ port: 0, dir, orca })
  servers.push(s)
  const port = await s.listen()
  const origin = `http://127.0.0.1:${port}`
  const post = async (name: string, body: unknown) => {
    const r = await fetch(`${origin}/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-cockpit-token': s.token }, body: JSON.stringify(body) })
    return { status: r.status, body: await r.json() }
  }
  const v = await listen(port, s.token).until((x) => !!board(x, roots.aoba!)?.questions?.length)
  const aoba = boardsOf(v.boards, now).find((b) => b.root === roots.aoba)!
  const row = (t: string) => todoRows(aoba).find((r) => r.card.title.includes(t))!
  const map = row('キャッシュ')
  const ops = () => (JSON.parse(readFileSync(path.join(roots.aoba!, '.orca', 'cockpit.user.json'), 'utf8')) as { ops: Op[] }).ops.filter((o) => o.type === 'answer')
  const stale = await post('answer', { root: roots.aoba, item_id: map.card.id, rev: map.card.rev, choice: 2, sig: 'old' })
  assert.deepEqual(stale.body, { sent: false, reason: '端末の画面が変わりました。読み直してから、もう一度選んでください' })
  assert.equal(calls.filter((c) => c[0] === 'keys').length, 0)
  const sent = await post('answer', { root: roots.aoba, item_id: map.card.id, rev: map.card.rev, choice: 2, sig: map.agent!.ask!.sig })
  assert.equal(sent.body.sent, true, JSON.stringify(sent.body))
  assert.deepEqual(calls.filter((c) => c[0] === 'keys'), [['keys', 'term_aoba_w2', '2']])
  assert.deepEqual(ops().map((o) => [o.item_id, o.item_rev, o.text, o.via, o.to, o.key]), [[map.card.id, map.card.rev, '調査報告だけにする', 'keys', ['term_aoba_w2'], 2]])
  const q = row('既定の並び')
  const r = await post('answer', { root: roots.aoba, item_id: q.card.id, rev: q.card.rev, text: '配送日の降順にする' })
  assert.deepEqual(r.body.sent, true, JSON.stringify(r.body))
  assert.deepEqual(calls.filter((c) => c[0] === 'reply'), [['reply', 'term_mailbox', 'msg_q1', '配送日の降順にする']])
  const copy = calls.find((c) => c[0] === 'sendTo')!
  assert.deepEqual(copy.slice(0, 3), ['sendTo', 'term_mailbox', 'run:run_aoba'])
  assert.match(copy[4]!, /答え（原文）:\n配送日の降順にする$/)
  assert.deepEqual(ops().at(-1)!.to, ['msg_q1', 'run:run_aoba'])
  assert.deepEqual((await post('answer', { root: roots.aoba, item_id: q.card.id, rev: q.card.rev, text: 'x', sig: 's' })).body, { sent: false, reason: '答える先の様子が変わりました。読み直してから、もう一度答えてください' })
  assert.equal((await post('answer', { root: roots.aoba, item_id: q.card.id, rev: q.card.rev, choice: 1 })).status, 400)
  assert.equal((await post('op', { root: roots.aoba, item_id: q.card.id, item_rev: q.card.rev, type: 'answer', text: 'x' })).status, 400)
})

test('送る文面の書式の検査（R161・R162）: 状態を作るときに検査し、カードごとの結果を載せる。同じ本文は CLI を呼び直さない', async () => {
  const bin = path.join(tmp('cockpit-lint-'), 'draft-format-lint')
  writeFileSync(bin, FAKE_LINT)
  chmodSync(bin, 0o755)
  const c = JSON.parse(cockpit('案件A')) as { cards: Record<string, unknown>[] }
  c.cards.find((x) => x.id === 'd22')!.draft = OLD_M1
  const a = workspace('a', { '.orca/cockpit.json': JSON.stringify(c) })
  const rows: PsRow[] = [{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [agent('t:main')] }]
  const { s, port } = await start(rows, a, undefined, undefined, undefined, undefined, { lint: draftLinter({ bin }) })
  const v = await listen(port, s.token).until((x) => !!board(x, a)?.drafts)
  const d22 = board(v, a)!.drafts!.d22!
  assert.ok('violations' in d22)
  assert.deepEqual([d22.format, d22.violations.map((x) => x.line)], ['slack', [4, 5, 6, 7]])
  assert.equal(readFileSync(`${bin}.calls`, 'utf8').split('\n').filter(Boolean).length, 1)
})

test('見張る仕事の Bot（R152）: 帳簿の watch が指す automation を Orca から読んで案件ごとに載せ、最後の実行は Orca にある Bot の分だけ読む。実行のチャットは前に出せる（偽の Orca は fixtures/demo.ts）', async () => {
  const base = tmp('cockpit-watch-')
  const now = Date.now()
  const { roots, orca } = writeSample(base, now)
  const runCalls: string[] = []
  const automationRun = orca.automationRun!
  orca.automationRun = (id) => (runCalls.push(id), automationRun(id))
  const s = createServer({ port: 0, dir: tmp('cockpit-dir-'), orca })
  servers.push(s)
  const port = await s.listen()
  const v = await listen(port, s.token).until((x) => !!board(x, roots.aoba!)?.automations)
  assert.deepEqual(board(v, roots.aoba!)!.automations!.map((a) => [a.id, a.name, a.last?.status, a.last?.chat]), [['auto-aoba', '青葉の管理表・Slack 見回り', 'completed', 'orca_session_id:sess-bot']])
  // Orca に無い automation は name の無い行で載る（窓が「Orca に設定が無い」と出す）。
  assert.deepEqual(board(v, roots.harness!)!.automations, [{ id: 'auto-gone' }])
  const origin = `http://127.0.0.1:${port}`
  const focus = async (terminalId: string) => (await fetch(`${origin}/api/focus`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-cockpit-token': s.token }, body: JSON.stringify({ terminalId }) })).json()
  assert.deepEqual(await focus('orca_session_id:sess-bot'), { focused: true, how: 'Bot の実行のチャット' })
  assert.deepEqual(await focus('orca_session_id:sess-other'), { focused: false })
  // 実行の記録は、Orca にある Bot の分だけ読む（無い auto-gone は問い合わせない）。
  assert.deepEqual(runCalls, ['auto-aoba'])
})

test('見張る仕事の前回の結果: 読んだ実行が今の lastRunAt のものだけを前回として渡し、読み直せていなければ読めていない印を付ける（Codex 3）', () => {
  const row = { id: 'b1', name: '見回り', rrule: '0 9 * * *', enabled: true, lastRunAt: 200 }
  const runA: AutomationRun = { status: 'completed', at: 100, content: 'A', chat: 'orca_session_id:a' }
  assert.equal(automationFact('b1', row, { at: 200, run: runA }).last, runA)
  // lastRunAt が進んだのに読み直せていない（前の A が残っている・まだ一度も読めていない）。
  for (const cached of [{ at: 100, run: runA }, undefined]) {
    const f = automationFact('b1', row, cached)
    assert.deepEqual([f.last, f.lastUnread], [undefined, true])
  }
  // まだ実行していない Bot と、実行の記録が無い Bot には印を付けない。
  assert.equal(automationFact('b1', { ...row, lastRunAt: undefined }, undefined).lastUnread, undefined)
  assert.deepEqual(automationFact('b1', row, { at: 200, run: null }), { id: 'b1', name: '見回り', rrule: '0 9 * * *', timezone: undefined, enabled: true, nextRunAt: undefined, last: undefined })
  assert.deepEqual(automationFact('gone', undefined, undefined), { id: 'gone' })
})

test('窓口の Run 宛てで 10 分より前から届いていない知らせがあれば、案件の名前を付けて帯に出す（t178）', async () => {
  const a = workspace('a', { '.orca/cockpit.json': cockpit('案件A', { main: { agent: 'claude', terminal: '', run_id: 'run_m' } }) })
  const b = workspace('b', { '.orca/cockpit.json': cockpit('案件B', { main: { agent: 'claude', terminal: '', run_id: 'run_b' } }) })
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
  const mail: Record<string, unknown[]> = {
    run_m: [{ read: 0, delivered_at: null, created_at: ago(5) }, { read: 0, delivered_at: null, created_at: ago(3 * 60 + 5) }, { read: 1, delivered_at: ago(400), created_at: ago(400) }],
    // 新しい未配達だけ（窓口が作業中で区切りを待っている）なら出さない
    run_b: [{ read: 0, delivered_at: null, created_at: ago(2) }]
  }
  const { s, port } = await start([{ worktreeId: 'r::a', path: a, parentWorktreeId: null, agents: [] }, { worktreeId: 'r::b', path: b, parentWorktreeId: null, agents: [] }], a, undefined, undefined, undefined, undefined, {
    runInbox: async (run) => mail[run] as never
  })
  const v = await listen(port, s.token).until((w) => w.errors.some((e) => e.includes('届いていない')))
  assert.deepEqual(v.errors.filter((e) => e.includes('届いていない')), ['案件A: 窓口に届いていない知らせ 2 件（最古 3時間前）。窓口のチャットに話しかけると引き継ぐ'])
})

test('窓の配信と操作の返事は同じ案件の中身を返し、追記の直後のログを載せる', async () => {
  const { a, b, c, child, bare, rows } = workspaces()
  const { s, port, post } = await start(rows, child)
  const feed = listen(port, s.token)
  const first = await feed.until((v) => ready(v) && !!board(v, b)?.current)
  const { boards, ...summary } = first
  assert.deepEqual(summary, { theme: 'auto', memos: [], focused: a, unseen: [{ name: '操縦席の無い案件', path: bare }], live: 3, errors: [] })
  assert.deepEqual(boards.map((v) => v.root), [a, b, c])
  const prev = board(first, a)!
  const op = { root: a, item_id: 'r5', item_rev: 1, type: 'accept' }
  const result = await post('op', op)
  const log = JSON.parse(readFileSync(path.join(a, '.orca/cockpit.user.json'), 'utf8'))
  assert.equal(log.ops.length, 1)
  assert.deepEqual(result, { status: 200, body: { view: { ...prev, log } } })
  const next = await feed.until((v) => board(v, a)?.log.ops.length === 1)
  assert.deepEqual(board(next, a), result.body.view)
  assert.deepEqual(board(next, b), board(first, b))
  assert.deepEqual(await post('op', { ...op, root: child }), { status: 409, body: { error: '表示中のワークスペースが変わりました。もう一度押してください' } })
})

test('固定ページは子の案件だけを配り、前面が変わっても他案件への操作を断る', async () => {
  const { a, b, child, rows } = workspaces()
  const { port, origin, setFocus, post } = await start(rows, a)
  const query = '?at=' + encodeURIComponent(child)
  const html = await (await fetch(origin + '/' + query)).text()
  const token = html.match(/name="cockpit-token" content="([^"]+)"/)![1]!
  const stream = listen(port, token + '&' + query.slice(1))
  const view = await stream.until(v => !!board(v, a))
  assert.deepEqual(view.boards.map(v => v.root), [a])
  setFocus(b)
  const headers = { 'x-cockpit-token': token }
  assert.equal((await post('op' + query, { root: b, item_id: 'r5' }, headers)).status, 403)
  assert.equal((await post('op', { root: b, item_id: 'r5' }, headers)).status, 403)
  assert.equal((await post('op' + query, { root: a, item_id: 'r5', item_rev: 1, type: 'accept' }, headers)).status, 200)
  await new Promise(r => setTimeout(r, 180))
  assert.ok(stream.got.every(v => !board(v, a)?.log.ops.length))
  setFocus(a, { active: child })
  await stream.until(v => v.focused === a && !!board(v, a)?.log.ops.length)
  assert.ok(stream.got.every(v => !board(v, b)))
})

test('子の固定ページで操作の返事が配信より遅れても、作業場所を保ち、返事の後に最新の状態を再配信する', async () => {
  const { a, child, rows } = workspaces()
  const gate = Promise.withResolvers<void>()
  let delay = false
  const lint = async () => {
    if (delay) {
      delay = false
      await gate.promise
    }
    return {}
  }
  const { origin, port, post } = await start(rows, child, undefined, undefined, undefined, undefined, { lint })
  const { token, query } = await pinned(origin, child)
  const stream = listen(port, token + '&' + query.slice(1))
  const first = await stream.until(v => !!board(v, a)?.here)
  delay = true
  const reply = post('op' + query, { root: a, item_id: 'r5', item_rev: 1, type: 'accept' }, { 'x-cockpit-token': token })
  const sent = await stream.until(v => board(v, a)?.log.ops.length === 1).finally(() => gate.resolve())
  const result = await reply
  assert.equal(result.status, 200)
  assert.equal(result.body.view.worktreeName, path.basename(child))
  assert.deepEqual(result.body.view.here, board(first, a)!.here)
  const again = await stream.until(v => stream.got.indexOf(v) > stream.got.indexOf(sent))
  assert.deepEqual(again, sent)
})

test('初回 sync 中に子の固定ページを開いても、親の帳簿を読む前に missing を送らない', { timeout: 20_000 }, async t => {
  const { a, child, rows } = workspaces()
  const { origin, port } = await start(rows, child)
  const { token, query, read } = await pinned(origin, child)
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const file = realpathSync(path.join(a, '.orca/cockpit.json'))
  const readFile = fsp.readFile
  t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof readFile>) => {
    if (args[0] === file) {
      started.resolve()
      await gate.promise
    }
    return readFile(...args)
  })
  t.after(() => gate.resolve())
  const first = read()
  await started.promise
  const second = listen(port, token + '&' + query.slice(1))
  await new Promise(resolve => setTimeout(resolve, 100))
  gate.resolve()
  await first
  assert.equal((await second.until(() => true)).boards[0]?.root, a)
  assert.equal(second.got[0]?.boards[0]?.state, 'ok')
  assert.equal(second.got[0]?.boards[0]?.worktreeName, path.basename(child))
})

test('未知の作業場所の固定ページは理由だけを返し、案件を操作できない', async () => {
  const { a, rows } = workspaces()
  const { port, origin, post } = await start(rows, a)
  const query = '?at=' + encodeURIComponent(path.join(a, 'unknown'))
  const html = await (await fetch(origin + '/' + query)).text()
  const token = html.match(/name="cockpit-token" content="([^"]+)"/)![1]!
  const stream = listen(port, token + '&' + query.slice(1))
  const view = await stream.until(v => !!v.errors.length)
  assert.deepEqual(view.boards, [])
  assert.match(view.errors[0]!, /見つかりません/)
  assert.equal((await post('op' + query, { root: a, item_id: 'r5' }, { 'x-cockpit-token': token })).status, 403)
})

async function pinned(origin: string, at: string) {
  const query = '?at=' + encodeURIComponent(at)
  const html = await (await fetch(origin + '/' + query)).text()
  const token = html.match(/name="cockpit-token" content="([^"]+)"/)![1]!
  const read = async () => {
    const r = await viaHost(Number(new URL(origin).port), 'GET', '/events' + query + '&token=' + token, {})
    return JSON.parse(r.text.split('\n\n')[0]!.slice(6)) as WindowView
  }
  return { query, token, read }
}

test('8 固定の名前は at とポートが合う Host と Origin だけ許す', async () => {
  const { a, b, rows } = workspaces()
  const { port, origin } = await start(rows, a)
  const { query, token } = await pinned(origin, a)
  const host = 'w' + createHash('sha256').update(a).digest('hex').slice(0, 8) + '.localhost:' + port
  const get = (p: string, h = host) => viaHost(port, 'GET', p, { host: h })
  const page = await get('/' + query)
  assert.equal(page.status, 200)
  assert.ok(page.text.includes('/window/page.ts' + query))
  assert.equal((await get('/window/page.ts' + query)).status, 200)
  assert.equal((await get('/window/page.ts')).status, 403)
  assert.equal((await get('/?at=' + encodeURIComponent(b))).status, 403)
  assert.equal((await get('/')).status, 403)
  assert.equal((await get('/' + query, host + '1')).status, 403)
  const post = (origin: string) => viaHost(port, 'POST', '/api/width' + query, { host, origin, 'x-cockpit-token': token }, { width: 300 })
  assert.equal((await post('http://' + host)).status, 200)
  assert.equal((await post('http://w00000000.localhost:' + port)).status, 403)
})

test('9 ほかの案件は件数だけ配る', async () => {
  const { a, b, rows } = workspaces()
  const { origin } = await start(rows, b)
  const v = await (await pinned(origin, b)).read()
  assert.ok(v.summaries?.some(x => x.root === a && x.total > 0 && !('cards' in x)))
  assert.deepEqual(v.boards.map(x => x.root), [b])
})

test('10 帳簿なしも missing の骨組みを返す', async () => {
  const { bare, rows } = workspaces()
  const { origin } = await start(rows, bare)
  const v = await (await pinned(origin, bare)).read()
  assert.equal(board(v, bare)?.state, 'missing')
  assert.ok(v.summaries?.length)
})

test('11 親子でない担当の会話と端末を開き、別の作業場所は断る', async () => {
  const { a, b, bare, rows } = workspaces()
  writeFileSync(path.join(a, '.orca/cockpit.json'), cockpit('案件A', { owners: [
    { id: 'one', title: '担当', session: 'one' }, { id: 'two', title: '端末', terminal: 'term_w1' }
  ] }))
  rows.find(r => r.path === b)!.agents.push(agent('t:w1'))
  rows.find(r => r.parentWorktreeId === 'r::a')!.agents = []
  const { origin, post, port, s } = await start(rows, a, undefined, [{ session: 'one', worktree: b, kind: 'chat', state: 'working' }])
  await listen(port, s.token).until(ready)
  const { query, token } = await pinned(origin, a)
  const focus = (worktree?: string, terminalId?: string) => post('focus' + query, { worktree, terminalId }, { 'x-cockpit-token': token })
  assert.equal((await focus(b)).body.focused, true)
  assert.equal((await focus(b, 'term_w1')).body.focused, true)
  assert.equal((await focus(bare)).status, 403)
  assert.equal((await focus(b, 'term_other')).status, 403)
})

test('12 壊れた帳簿の理由が残る', async () => {
  const { a, rows } = workspaces()
  writeFileSync(path.join(a, '.orca/cockpit.json'), '{')
  const { origin } = await start(rows, a)
  const v = await (await pinned(origin, a)).read()
  assert.match(v.errors.join(), /cockpit.json/)
  assert.ok(board(v, a))
})

test('12 Orca に繋がらない理由が残る', async () => {
  const { a, rows } = workspaces()
  const { origin, orca } = await start(rows, a)
  orca.ps = async () => { throw Error('offline') }
  const v = await (await pinned(origin, a)).read()
  assert.match(v.errors.join(), /Orca に繋がりません/)
})

test('13 60秒以内の再接続で一覧を読み直さず、古ければ同時接続でも1回', async t => {
  const { a, rows } = workspaces()
  const { origin, orca } = await start(rows, a)
  let reads = 0
  orca.ps = async () => { reads++; return rows }
  const { read } = await pinned(origin, a)
  for (let i = 0; i < 3; i++) {
    await read()
    await new Promise(r => setTimeout(r, 60))
  }
  assert.equal(reads, 1)
  const later = Date.now() + 60_001
  t.mock.method(Date, 'now', () => later)
  await Promise.all([read(), read()])
  assert.equal(reads, 2)
})

test('案件の読み直しは最大4案件まで並べ、全案件の結果を揃える', async () => {
  const { orca } = fakeOrca([])
  const work = Array.from({ length: 9 }, (_, i) => ({
    root: '/case' + i, files: { ...emptyFiles(), cockpit: JSON.parse(cockpit('案件' + i)) }
  }))
  let active = 0
  let peak = 0
  let reads = 0
  orca.runInbox = async () => {
    reads++
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return []
  }
  const snap = await readSnapshot({ orca, cache: emptyCache(), workspaces: () => work, publish() {}, sync: async () => {} }, emptySnapshot())
  assert.equal(peak, 4)
  assert.equal(reads, work.length)
  for (const { root } of work) {
    assert.ok(snap.facts.has(root))
    assert.ok(snap.currents.has(root))
    assert.ok(snap.questionsBy.has(root))
    assert.ok(snap.ownerPaths.has(root))
  }
})

test('60秒後は更新中でも既知の案件を先に送り、更新が済むと両方の接続に届ける', async t => {
  const { a, rows } = workspaces()
  const { origin, port, orca } = await start(rows, a)
  const { token, query, read } = await pinned(origin, a)
  const first = await read()
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 60_001)
  const gate = Promise.withResolvers<void>()
  let reads = 0
  orca.ps = async () => { reads++; await gate.promise; return rows.filter(r => r.path !== a) }
  const open = () => listen(port, token + '&' + query.slice(1))
  const one = open()
  try {
    assert.deepEqual(await one.until(() => true), first)
    const two = open()
    assert.deepEqual(await two.until(() => true), first)
    assert.equal(reads, 1)
    gate.resolve()
    for (const stream of [one, two]) await stream.until(v => v.errors.some(e => e.includes('見つかりません')))
  } finally {
    gate.resolve()
  }
})

test('全案件の警告だけ変わった broadcast は同じ固定ページを再送しない', async () => {
  const { a, rows } = workspaces()
  const { origin, port, dir, s } = await start(rows, a)
  const all = listen(port, s.token)
  await all.until(v => !!board(v, a)?.current)
  const { token, query } = await pinned(origin, a)
  const panel = listen(port, token + '&' + query.slice(1))
  await panel.until(() => true)
  writeFileSync(path.join(dir, 'alerts.json'), JSON.stringify({ alerts: [{ text: 'alert' }] }))
  await all.until(v => v.errors.some(e => e.includes('alert')))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(panel.got.length, 1)
})

test('仕分け済みの発言を省いても、未紐付け・新着・返しの反映と記入漏れの判定を保つ', async () => {
  const root = tmp('cockpit-intake-')
  const boards = createBoards({ dir: root, orca: fakeOrca([]).orca, changed: async () => {} })
  const at = '2026-01-01'
  const c = sample()[0]!.cockpit
  c.intake = { checked_through: 'u1', through: 'u5', none: ['u3'] }
  c.requests = [
    { id: 'r1', at, title: '済', legacy: true, state: 'done', from_return: 'ret', utterances: [{ id: 'u2', quote: '内容' }] },
    { id: 'r2', at, title: '漏れ' }
  ]
  const files = { ...emptyFiles(), missing: false, cockpit: c,
    utterances: Array.from({ length: 9 }, (_, i) => ({ id: 'u' + (i + 1), at, relay: i === 7, prompt: '内容' })),
    consults: [{ card: 'old', path: 'memo', returnsPath: 'returns', returns: [{ return_id: 'ret', requests: [{ utterance: 'u7' }], decisions: [{ utterance: 'u9' }] }] }]
  }
  boards.wss.set(root, { root, files })
  const now = Date.now()
  const full = boardsOf([{ ...await boards.cockpitView(root), utterances: files.utterances, returned: ['u7'] }], now)[0]!.d
  const missing = unreflectedReturns([], [], files.consults)
  assert.deepEqual(full.unsorted.map(g => g.id), ['u4', 'u5', 'u6', 'u9'])
  for (const mode of [true, 'panel'] as const) {
    const view = await boards.cockpitView(root, mode)
    assert.deepEqual(view.returned, ['u7'])
    assert.deepEqual(view.utterances?.map(u => u.id), ['u4', 'u5', 'u6', 'u9'])
    if (mode === 'panel') assert.deepEqual(view.cockpit?.requests?.map(r => r.id), ['r2'])
    const d = boardsOf([view], now)[0]!.d
    assert.deepEqual(d.unsorted, full.unsorted)
    assert.deepEqual(d.gaps, full.gaps)
  }
  assert.deepEqual(unreflectedReturns([], [], files.consults), missing)
})

// 実機の口は使わず、1秒の配置と60秒の読み直しだけ任意の時点で走らせる。
async function arrangedServer(t: TestContext) {
  const { rows, a, b, c } = workspaces()
  const timers: { ms: number; tick: () => void }[] = []
  const schedule = setInterval
  t.mock.method(globalThis, 'setInterval', (tick: () => void, ms: number) => {
    timers.push({ ms, tick })
    return schedule(tick, 600_000)
  })
  const state = { shown: [a, b], offline: false, reads: 0 }
  const methods: string[] = []
  const srv = await start(rows, c, undefined, undefined, undefined, undefined, {
    rpc: async method => {
      methods.push(method)
      if (state.offline) throw Error('offline')
      return { windows: state.shown.map(p => ({ focused: false, view: { activeWorkspace: { hostId: 'local', workspaceKey: 'r::' + p } } })) }
    }
  })
  writeFileSync(path.join(srv.dir, 'arrange.json'), '{"enabled":true}')
  const terminals = srv.orca.terminals
  srv.orca.terminals = async () => { state.reads++; return terminals() }
  const tick = async (ms = 1000) => {
    for (const timer of timers) if (timer.ms === ms) await timer.tick()
  }
  const stream = async (at: string) => {
    const { query, token } = await pinned(srv.origin, at)
    const s = listen(srv.port, token + '&' + query.slice(1))
    await s.until(v => !!board(v, at))
    return s
  }
  return { ...srv, rows, a, b, c, state, methods, stream, tick }
}

test('表示が変わらないポーリングでも SSE コメントだけは送る', { timeout: 5000 }, async t => {
  const { c, stream, tick } = await arrangedServer(t)
  const panel = await stream(c)
  await tick(60_000)
  await panel.ping
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(panel.got.length, 1)
})

test('再1 別アプリの背後の2窓へ配信し、配置は書き換えない', async t => {
  const { a, b, stream, tick, methods } = await arrangedServer(t)
  const x = await stream(a), y = await stream(b)
  await tick()
  writeFileSync(path.join(a, '.orca/cockpit.json'), cockpit('更新した案件'))
  await x.until(v => board(v, a)?.cockpit?.workspace.name === '更新した案件')
  await y.until(v => !!v.summaries?.some(s => s.root === a && s.name === '更新した案件'))
  assert.deepEqual(methods, ['window.list'])
})

test('再1 window.list が落ちても focus の案件に理由が届く', async t => {
  const { c, stream, tick, state } = await arrangedServer(t)
  const x = await stream(c)
  await tick()
  state.offline = true
  await tick()
  const failed = await x.until(v => v.errors.some(e => e.includes('並びを整えられません')))
  state.shown = [c]
  state.offline = false
  await tick()
  await x.until(v => x.got.indexOf(v) > x.got.indexOf(failed) && !v.errors.length)
})

test('再2 ほかの案件の行は本線だけ開け、端末と操作は断る', async () => {
  const { rows, a, b, child, bare } = workspaces()
  const { origin, post, calls } = await start(rows, b)
  for (const at of [b, bare]) {
    const { read, query, token } = await pinned(origin, at)
    const v = await read()
    const worktree = v.summaries!.find(x => x.root === a)!.root
    const send = (body: unknown, name = 'focus') => post(name + query, body, { 'x-cockpit-token': token })
    assert.equal((await send({ terminalId: null, worktree })).status, 200)
    assert.deepEqual(calls.at(-1), ['activate', a])
    assert.equal((await send({ worktree: child })).status, 403)
    assert.equal((await send({ worktree, terminalId: 'term_w1' })).status, 403)
    assert.equal((await send({ root: a, item_id: 'r5' }, 'op')).status, 403)
  }
})

test('再4 停止中の窓は60秒以内に戻しても1回読み直す', async () => {
  const { rows, a } = workspaces()
  const { orca, port, s } = await start(rows, a)
  let reads = 0
  orca.ps = async () => { reads++; return rows }
  const first = listen(port, s.token)
  await first.until(ready)
  first.disconnect()
  await new Promise(r => setTimeout(r, 60))
  await listen(port, s.token).until(ready)
  assert.equal(reads, 2)
})

test('再13 裏の接続だけなら60秒の読み直しを止め、表示で再開', async t => {
  const { c, state, stream, tick } = await arrangedServer(t)
  await stream(c)
  await tick()
  await tick(60_000)
  assert.equal(state.reads, 1)
  state.shown = [c]
  await tick()
  await tick(60_000)
  assert.equal(state.reads, 2)
})

test('三2 一覧を読んだ直後に作った作業場所でも、操縦席を出す', async t => {
  const { rows, a, orca, state, stream } = await arrangedServer(t)
  await stream(a)
  const fresh = path.join(tmp('cockpit-fresh-'), 'w')
  mkdirSync(fresh)
  orca.ps = async () => [...rows, { path: fresh, worktreeId: 'r::fresh', parentWorktreeId: null, agents: [] }]
  const reads = state.reads
  const s = await stream(fresh)
  assert.deepEqual(s.got.flatMap(v => v.errors).filter(e => e.includes('見つかりません')), [])
  assert.equal(state.reads, reads + 1)
})

test('三4・三5 裏の接続だけの間は見回りが作業場所の一覧を読み、久しぶりに表示した操縦席はすぐ読み直す', async t => {
  const { c, s: server, orca, state, stream, tick } = await arrangedServer(t)
  await stream(c)
  state.shown = []
  await tick()
  let listed = 0
  const ps = orca.ps
  orca.ps = async () => { listed++; return ps() }
  await server.sweepAsks()
  assert.equal(listed, 1)
  const reads = state.reads
  const later = Date.now() + 30 * 60_000
  t.mock.method(Date, 'now', () => later)
  state.shown = [c]
  await tick()
  await new Promise(r => setTimeout(r, 60))
  assert.equal(state.reads, reads + 1)
})

test('固定ページの外観とメモを全画面で共有し、外部の書き換えと再起動を反映する', async () => {
  const { a, b, rows } = workspaces()
  const { origin, port, dir, post, s, orca } = await start(rows, a)
  const window = listen(port, s.token)
  await window.until(ready)
  const page = await pinned(origin, b)
  const pane = listen(port, page.token + '&' + page.query.slice(1))
  await pane.until(v => v.theme === 'auto')
  assert.match(await (await fetch(origin)).text(), /prefers-color-scheme:dark/)
  const headers = { 'x-cockpit-token': page.token }
  assert.equal((await post('theme', { theme: 'dark' }, headers)).status, 403)
  assert.equal((await post('theme' + page.query, { theme: 'other' }, headers)).status, 400)
  assert.equal((await post('theme' + page.query, { theme: 'dark' }, headers)).status, 200)
  await Promise.all([window, pane].map(x => x.until(v => v.theme === 'dark')))
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'ui.json'), 'utf8')), { theme: 'dark' })
  const file = path.join(dir, 'memo.md')
  await fsp.writeFile(file + '.tmp', '## 未分類\n- 手書き\n')
  await fsp.rename(file + '.tmp', file)
  await Promise.all([window, pane].map(x => x.until(v => v.memos?.[0]?.text === '手書き')))
  const other = createServer({ port: 0, orca, dir })
  servers.push(other)
  const w = listen(await other.listen(), other.token)
  await w.until(v => v.theme === 'dark' && v.memos?.length === 1)
})

test('固定ページの送信は保存済みの行に限り、窓口の端末に届いたときだけ消す', async () => {
  const { a, b, rows } = workspaces()
  const { origin, post, calls, dir, orca } = await start(rows, b)
  const { token, query, read } = await pinned(origin, b)
  await read()
  const send = (body: unknown) => post('memo' + query, body, { 'x-cockpit-token': token })
  const text = '保存した本文'
  const add = { type: 'add', project: '案件A', text }
  assert.equal((await post('memo?at=' + encodeURIComponent(a), add, { 'x-cockpit-token': token })).status, 403)
  assert.equal((await send(add)).status, 200)
  const id = (await read()).memos![0]!.id
  const op = { type: 'send', to: 'main', id }
  assert.equal((await send({ ...op, text: '別の文' })).status, 400)
  assert.equal((await send({ ...op, id: 'なし' })).status, 409)
  assert.match((await send({ ...op, to: 'cowork' })).body.error, /相談役/)
  assert.equal(calls.filter(c => c[0] === 'send').length, 0)
  const original = orca.send
  orca.send = async () => { throw Error('端末が閉じています') }
  assert.match((await send(op)).body.error, /端末が閉じています/)
  assert.match(readFileSync(path.join(dir, 'memo.md'), 'utf8'), /保存した本文/)
  orca.send = original
  assert.equal((await send(op)).status, 200)
  assert.deepEqual(calls.at(-1), ['send', 'term_main', text])
  assert.deepEqual((await read()).memos, [])
})

test('窓口と相談役のチャットを分けて送る。済んだ担当を除き題に相談を含む担当を優先する', async () => {
  const a = workspace('chat', { '.orca/cockpit.json': cockpit('案件A', {
    main: { session: 'chat-main', run_id: 'run_main' },
    streams: ['s1', 's2', 's3'].map(id => ({ id, title: id, form: 'cowork' })),
    owners: [
      { id: 'a', title: '相談済み', stream: 's1', state: 'done', session: 'old' },
      { id: 'b', title: '資料', stream: 's2', session: 'draft' },
      { id: 'c', title: '常設相談役', stream: 's3', session: 'advisor' }
    ]
  }) })
  const { origin, post, orca } = await start([{ worktreeId: 'a', parentWorktreeId: null, path: a, agents: [] }], a)
  const calls: string[][] = []
  orca.tell = async (session, text) => { calls.push([session, text]); return true }
  const { read } = await pinned(origin, a)
  for (const to of ['main', 'cowork']) {
    await post('memo', { type: 'add', project: '案件A', text: to })
    const id = (await read()).memos![0]!.id
    assert.equal((await post('memo', { type: 'send', id, to })).status, 200)
  }
  assert.deepEqual(calls, [['chat-main', 'main'], ['advisor', 'cowork']])
})

test('窓口のsessionの記載がない本線では、同じ場所の相談タブと窓口を区別する', async () => {
  const root = workspace('chat', { '.orca/cockpit.json': cockpit('案件A', { main: { run_id: 'run_main' } }) })
  const { origin, post, orca } = await start([{ worktreeId: 'a', parentWorktreeId: null, path: root, agents: [] }], root, undefined, [
    { kind: 'chat', worktree: root, session: 'card', title: 'カードの相談', state: 'working' },
    { kind: 'chat', worktree: root, session: 'desk', title: '開発 窓口', state: 'done' }
  ])
  const calls: string[] = []
  orca.tell = async session => { calls.push(session); return false }
  const { read } = await pinned(origin, root)
  await post('memo', { type: 'add', project: '案件A', text: '相談' })
  const id = (await read()).memos![0]!.id
  assert.equal((await post('memo', { type: 'send', id, to: 'main' })).status, 200)
  assert.deepEqual(calls, ['desk'])
})

async function memoDestination(main: object, titles: string[] = [], state: PsAgent['state'] = 'working') {
  const { a, rows } = workspaces()
  rows[0]!.agents = [agent('t:main', { state })]
  writeFileSync(path.join(a, '.orca/cockpit.json'), cockpit('案件A', {
    main,
    streams: [{ id: 's1', title: '相談', form: 'cowork' }],
    owners: [{ id: 'o', stream: 's1', terminal: 'term_w1', title: '相談役' }]
  }))
  const { origin, post, orca, calls, dir } = await start(rows, a, undefined,
    titles.map((title, i) => ({ title, kind: 'chat', session: 's' + i, worktree: a, state: 'working' })))
  orca.tell = async (session, text) => { calls.push(['tell', session, text]); return false }
  const { read } = await pinned(origin, a)
  await post('memo', { type: 'add', project: '案件A', text: '残す本文' })
  const id = (await read()).memos![0]!.id
  async function refused(reason: RegExp, to = 'main') {
    const r = await post('memo', { type: 'send', to, id })
    assert.equal(r.status, 409)
    assert.match(r.body.error, reason)
    assert.match(readFileSync(path.join(dir, 'memo.md'), 'utf8'), /残す本文/)
    assert.deepEqual(calls.filter(([op]) => op === 'tell' || op === 'send'), [])
  }
  return { orca, refused }
}

test('メモは確認待ちの窓口と相談役へ送らず、一覧が作業中でも端末に問いが出ていれば止める', async () => {
  const main = { terminal: 'term_main' }
  const reason = /送信先の端末が確認待ちで止まっています。先に確認へ答えてください/
  const stopped = await memoDestination(main, [], 'waiting')
  await stopped.refused(reason)
  await stopped.refused(reason, 'cowork')
  const { orca, refused } = await memoDestination(main)
  for (const lines of [ASK_SCREEN, PERMIT_SCREEN]) {
    orca.screen = async terminal => { assert.equal(terminal, 'term_main'); return lines }
    await refused(reason)
  }
})

test('メモは閉じた窓口の代わりに別端末やチャットを選ばず、窓口の題がない場合や複数ある場合も残す', async () => {
  const reason = /送信先/
  await (await memoDestination({ terminal: 'term_gone' }, ['窓口'])).refused(reason)
  await (await memoDestination({}, ['質問'])).refused(reason)
  await (await memoDestination({}, ['窓口', '別の窓口'])).refused(reason)
})

test('メモが届いたか不明なときは再送前の確認を促し、画面を読めないだけなら送らない', async () => {
  const desk = await memoDestination({ terminal: 'term_main' })
  const chat = await memoDestination({ session: 's' })
  const reason = /届いたか確かめられません。再送する前に相手のチャットや端末を確認してください/
  desk.orca.screen = async () => { throw Object.assign(Error('画面取得失敗'), { code: 'ETIMEDOUT' }) }
  await desk.refused(/画面取得失敗/)
  desk.orca.screen = async () => []
  for (const code of ['ETIMEDOUT', 'runtime_timeout', 'operation_unknown']) {
    desk.orca.send = chat.orca.tell = async () => { throw Object.assign(Error('不明'), { code }) }
    await desk.refused(reason)
    await chat.refused(reason)
  }
})

const zoomSchema = 'CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT)'

async function zoomPanel(t: TestContext) {
  const { a, rows } = workspaces()
  const home = tmp('cockpit-home-')
  const root = path.join(home, 'Library/Application Support/Orca')
  const { origin } = await start(rows, a, undefined, undefined, undefined, 0, { home })
  const { read } = await pinned(origin, a)
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, 'Preferences'), JSON.stringify({
    partition: { per_host_zoom_levels: { a: { '/renderer/index.html': -1 } } }
  }))
  function emptyProfile(id = 'local-default') {
    const dir = path.join(root, 'profiles', id)
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'profile-state.db')
    const db = new DatabaseSync(file)
    t.after(() => db.close())
    return { db, file }
  }
  function profile(id?: string) {
    const { db } = emptyProfile(id)
    db.exec('PRAGMA journal_mode=WAL')
    db.exec(zoomSchema)
    const update = db.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES ('ui', ?)")
    return (uiZoomLevel: number | string) => update.run(JSON.stringify({ uiZoomLevel }))
  }
  return { root, emptyProfile, profile, zoom: async () => (await read()).orcaZoom }
}

test('固定パネルは古い Preferences よりプロファイルの等倍を優先する', async t => {
  const { profile, zoom } = await zoomPanel(t)
  const set = profile()
  assert.equal(await zoom(), 0.8333)
  set('0')
  assert.equal(await zoom(), 0.8333)
  set(0)
  assert.equal(await zoom(), 1)
  set(10)
  assert.equal(await zoom(), 1)
})

test('固定パネルは排他ロック解除後に DB が未更新でも倍率を読み直す', async t => {
  const { emptyProfile, zoom } = await zoomPanel(t)
  const { db, file } = emptyProfile()
  // WAL では排他トランザクション中も読み取れるので、通常のジャーナルを使う。
  db.exec(`PRAGMA journal_mode=DELETE;
    ${zoomSchema};
    INSERT INTO profile_state_documents VALUES ('ui', '{"uiZoomLevel":1}');
    BEGIN EXCLUSIVE`)
  const before = await fsp.stat(file)
  assert.equal(await zoom(), 0.8333)
  db.exec('ROLLBACK')
  const after = await fsp.stat(file)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.equal(after.size, before.size)
  assert.equal(await zoom(), 1.2)
})

test('固定パネルはテーブルがない場合も payload が壊れている場合も Preferences を使う', async t => {
  const { emptyProfile, zoom } = await zoomPanel(t)
  const { db } = emptyProfile()
  assert.equal(await zoom(), 0.8333)
  db.exec(zoomSchema)
  db.exec("INSERT INTO profile_state_documents VALUES ('ui', '{')")
  assert.equal(await zoom(), 0.8333)
})

test('固定パネルは WAL への追記で倍率を更新する', async t => {
  const { profile, zoom } = await zoomPanel(t)
  const set = profile()
  for (const [level, scale] of [[-1, 0.8333], [0, 1], [1, 1.2]] as const) {
    set(level)
    assert.equal(await zoom(), scale)
  }
})

test('固定パネルは選択中のプロファイルを使い、不正な ID は既定に戻す', async t => {
  const { root, profile, zoom } = await zoomPanel(t)
  profile()(-1)
  profile('other')(1)
  const index = path.join(root, 'orca-profile-index.json')
  for (const activeProfileId of ['other', '../profiles/other', '..', 'a\\b']) {
    writeFileSync(index, JSON.stringify({ activeProfileId }))
    assert.equal(await zoom(), activeProfileId === 'other' ? 1.2 : 0.8333)
  }
})

test('固定パネルは Preferences の更新に追従し、読めない倍率は等倍に戻す', async () => {
  const { a, rows } = workspaces()
  const home = tmp('cockpit-home-')
  const file = path.join(home, 'Library/Application Support/Orca/Preferences')
  mkdirSync(path.dirname(file), { recursive: true })
  const { origin, port, s } = await start(rows, a, undefined, undefined, undefined, 0, { home })
  const { read } = await pinned(origin, a)
  assert.equal((await read()).orcaZoom, 1)
  const prefs = (level: number | string) => JSON.stringify({
    partition: { per_host_zoom_levels: { a: { localhost: 2 }, b: { '/app.asar/out/renderer/index.html': level } } }
  })
  let time = Date.now() / 1000
  for (const [raw, expected] of [
    ['{', 1], ['{}', 1], [prefs(1), 1.2], [prefs(10), 1], [prefs(-10), 1], [prefs('-1'), 1], [prefs(-1), 0.8333]
  ] as const) {
    writeFileSync(file, raw)
    time += 1
    utimesSync(file, time, time)
    assert.equal((await read()).orcaZoom, expected)
  }
  const win = listen(port, s.token)
  assert.equal((await win.until(() => true)).orcaZoom, undefined)
})

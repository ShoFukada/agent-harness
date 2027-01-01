import { afterEach, assert, mockHost, mountWorker as mountRaw } from 'orca/testing'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sample } from '../fixtures/sample.ts'
import * as main from './worker.ts'
import type { Changed } from './protocol.ts'
import type { Orca } from '../window/orca-cli.ts'
import { writeSample } from '../fixtures/demo.ts'
import { signals } from '../window/notify.ts'
import { emptyFiles, loadFiles } from './store.ts'

// focus.json を本物の ~/Library に書かない。
const FOCUS_DIR = mkdtempSync(path.join(tmpdir(), 'cockpit-focus-'))
process.env.COCKPIT_DIR = FOCUS_DIR

// 失敗したテストでも見張りを止め、テストの実行が終わらなくならないようにする。
const mounted: { deactivate(): Promise<void> | void }[] = []
const mountWorker: typeof mountRaw = async (...args) => {
  const w = await mountRaw(...args)
  mounted.push(w)
  return w
}
afterEach(async () => {
  for (const w of mounted.splice(0)) await w.deactivate()
})

const AOBA = sample()[0]!
const SAMPLE = JSON.stringify(AOBA.cockpit)
const WIRE = AOBA.figure!

function workspace(files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'cockpit-test-'))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    writeFileSync(path.join(root, name), text)
  }
  return root
}

function host(root: string, terminals = ['term_main']) {
  return mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'b', displayName: 'w', terminals: terminals.map((id) => ({ id })) },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'w', path: root, branch: 'b', hostId: 'local' }], truncated: false },
      'agents.list': {
        agents: [
          { terminalId: 'term_main', title: 'main', agent: 'claude', state: 'working', stateStartedAt: 1 },
          { terminalId: 'term_w', title: 'notify-draft', agent: 'claude', state: 'blocked', stateStartedAt: 2 }
        ]
      },
      'terminal.sendText': { accepted: true },
      'statusBar.update': { ok: true }
    }
  })
}

function withOrca(h: ReturnType<typeof host>, orca: Orca) {
  let close!: () => void
  return mountWorker({
    default(api) { close = main.startWorker(api, () => orca) },
    deactivate() { close() }
  }, { host: h })
}

const withMain = (terminal: string) => {
  const c = JSON.parse(SAMPLE)
  c.main.terminal = terminal
  return JSON.stringify(c)
}

test('ファイルが無いワークスペースは missing を返す', async () => {
  const w = await mountWorker(main, { host: host(workspace()) })
  const v = await w.request('cockpit.get')
  assert.equal(v.state, 'missing')
  assert.equal(v.cockpit, undefined)
})

test('cockpit.json・操作ログ・図を読み、メインを worker の数から除く', async () => {
  const root = workspace({
    '.orca/cockpit.json': withMain('term_main'),
    '.orca/cockpit/figures/entry.svg': WIRE,
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 1, at: 'x', item_id: 'd21', item_rev: 1, type: 'talk' }] })
  })
  const w = await mountWorker(main, { host: host(root) })
  const v = await w.request('cockpit.get')
  assert.equal(v.state, 'ok')
  assert.equal(v.cockpit?.workspace.name, '青葉物流 配車アプリ')
  assert.equal(v.log.ops.length, 1)
  assert.match(v.figures['.orca/cockpit/figures/entry.svg'] ?? '', /<svg/)
  assert.deepEqual(v.workers.map((a) => a.terminalId), ['term_w'])
  assert.deepEqual(v.errors, [])
})

test('壊れた JSON に書き換わったら、前回の中身を保ってエラーを 1 行出す', async () => {
  const root = workspace({ '.orca/cockpit.json': SAMPLE })
  const w = await mountWorker(main, { host: host(root) })
  await w.request('cockpit.get')
  writeFileSync(path.join(root, '.orca/cockpit.json'), '{ "workspace": ')
  const change = await waitFor(() => w.posts.at(-1)?.payload as Changed | undefined, (post) => !!post?.roots.includes(root))
  assert.deepEqual(change?.roots, [root])
  assert.equal('cockpit' in change!, false)
  const next = await w.request('cockpit.get', { root })
  assert.ok(next.errors.some((e) => /cockpit.json を読めません（前回の表示のまま）/.test(e)))
  assert.ok(next.cockpit)
})

test('決定は版と連番つきで追記し、端末には何も送らない', async () => {
  const root = workspace({ '.orca/cockpit.json': SAMPLE })
  const h = host(root)
  const w = await mountWorker(main, { host: h })
  await w.request('cockpit.op', { root, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'keep' })
  const res = await w.request('cockpit.op', { root, item_id: 'd21', item_rev: 1, type: 'undo', undo_of: 1 })
  const log = JSON.parse(readFileSync(path.join(root, '.orca/cockpit.user.json'), 'utf8'))
  assert.deepEqual(log.ops.map((o: { op_id: number; type: string; item_rev: number }) => [o.op_id, o.type, o.item_rev]), [[1, 'decide', 1], [2, 'undo', 1]])
  assert.equal(log.ops[1].undo_of, 1)
  assert.equal(res.view.log.ops.length, 2)
  assert.equal(h.callsOf('terminal.sendText').length, 0)
})

test('同時に押した操作は連番を分けて両方残す', async () => {
  const root = workspace({ '.orca/cockpit.json': SAMPLE })
  const w = await mountWorker(main, { host: host(root) })
  await Promise.all([
    w.request('cockpit.op', { root, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'keep' }),
    w.request('cockpit.op', { root, item_id: 'r5', item_rev: 1, type: 'accept' })
  ])
  const log = JSON.parse(readFileSync(path.join(root, '.orca/cockpit.user.json'), 'utf8'))
  assert.deepEqual(log.ops.map((o: { op_id: number; item_id: string }) => [o.op_id, o.item_id]).sort(), [[1, 'd21'], [2, 'r5']].sort())
})

test('切り替え前の画面から届いた操作は、いまのワークスペースに記録しない', async () => {
  const root = workspace({ '.orca/cockpit.json': SAMPLE })
  const w = await mountWorker(main, { host: host(root) })
  const err = await w.request('cockpit.op', { root: '/other', item_id: 'r5', item_rev: 1, type: 'accept' }).then(() => null, (e: Error) => e)
  assert.match(err?.message ?? '', /表示中のワークスペースが変わりました/)
  assert.equal(existsSync(path.join(root, '.orca/cockpit.user.json')), false)
})

test('担当が書き換えたあとの古い版に押した操作は、記録せずに断る', async () => {
  const root = workspace({ '.orca/cockpit.json': SAMPLE })
  const w = await mountWorker(main, { host: host(root) })
  await assert.rejects(w.request('cockpit.op', { root, item_id: 'd22', item_rev: 1, type: 'sent' }), /担当が書き換えました/)
  assert.equal(existsSync(path.join(root, '.orca/cockpit.user.json')), false)
})

test('担当と話す: カードを話し中にする操作を 1 度だけ記録し、担当の端末を前に出す。押した瞬間にはメインに送らない', async () => {
  const root = workspace({ '.orca/cockpit.json': withMain('term_main') })
  const h = host(root)
  h.respond('terminal.focus', { focused: true })
  const w = await mountWorker(main, { host: h })
  assert.deepEqual(await w.request('cockpit.talk', { root, item_id: 'r5', item_rev: 1 }), { opened: true, how: '配車画面の改修の端末' })
  await w.request('cockpit.talk', { root, item_id: 'r5', item_rev: 1 })
  const log = JSON.parse(readFileSync(path.join(root, '.orca/cockpit.user.json'), 'utf8'))
  assert.deepEqual(log.ops.map((o: { item_id: string; type: string }) => [o.item_id, o.type]), [['r5', 'talk']])
  assert.deepEqual(h.callsOf('terminal.focus'), [{ terminalId: 'term_aoba_w1' }, { terminalId: 'term_aoba_w1' }])
  assert.deepEqual(h.callsOf('terminal.sendText'), [])
  // 前面が変わったあとの要求は、別の案件の同じ id のカードに記録しない。
  await assert.rejects(w.request('cockpit.talk', { root: '/other', item_id: 'r5', item_rev: 1 }), /表示中のワークスペースが変わりました/)
  // 担当がチャットなら、パネルからは前に出せないので、どこで話すかを返す。
  assert.deepEqual(await w.request('cockpit.talk', { root, item_id: 'd21', item_rev: 1 }), { opened: false, how: 'このワークスペース', tab: 'AWS 構成案（担当）' })
  // 窓口への合図は窓が Run に送る（R191）。パネルは窓口の端末に文字を送らない。
  assert.deepEqual(await w.request('cockpit.notify'), { sent: false, reason: '窓口への合図は操縦席の窓から送ります' })
  assert.deepEqual(h.callsOf('terminal.sendText'), [])
})

test('担当と話す: 担当の端末を前に出せなければ理由を返し、カードを話し中にしない（チャットの担当の structworker_ はパネルからは前に出せない）', async () => {
  const c = JSON.parse(withMain('term_main'))
  c.owners[1].terminal = 'structworker_lead'
  const root = workspace({ '.orca/cockpit.json': JSON.stringify(c) })
  const h = host(root)
  h.respond('terminal.focus', { focused: false })
  const w = await mountWorker(main, { host: h })
  const r = (await w.request('cockpit.talk', { root, item_id: 'r5', item_rev: 1 })) as { opened: boolean; reason?: string }
  assert.equal(r.opened, false)
  assert.match(r.reason ?? '', /担当「配車画面の改修」の端末を Orca が前に出せませんでした/)
  assert.equal(existsSync(path.join(root, '.orca/cockpit.user.json')), false)
})

test('Orca の下の帯に、前面の案件の私の番を出す。期限が 24 時間以内のものがあれば danger', async () => {
  const root = workspace({ '.orca/cockpit.json': SAMPLE })
  const h = host(root)
  const w = await mountWorker(main, { host: h })
  await w.emit('workspace.changed', { context: { workspaceId: 'w1', branch: 'b', displayName: 'w', terminals: [] } })
  const last = h.callsOf('statusBar.update').at(-1) as { text: string; tone: string; tooltip: string }
  // 許可待ちの worker（term_w）は詰まりとして数える。
  assert.equal(last.text, '私の番 4')
  assert.equal(last.tone, 'danger')
  assert.match(last.tooltip, /青葉物流 配車アプリ: 私の番 4 件（停止 1・判断 1・送信前 1・確認 1）/)
})

test('ワークスペースが切り替わったら、そのワークスペースのファイルを読み直して送る', async () => {
  const a = workspace({ '.orca/cockpit.json': SAMPLE })
  const b = workspace()
  const h = host(a)
  h.respond('workspace.list', {
    workspaces: [
      { id: 'w1', kind: 'worktree', name: 'a', path: a, branch: 'a', hostId: 'local' },
      { id: 'w2', kind: 'worktree', name: 'b', path: b, branch: 'b', hostId: 'local' }
    ],
    truncated: false
  })
  const w = await withOrca(h, writeSample(workspace()).orca)
  assert.equal((await w.request('cockpit.get')).state, 'ok')
  await w.emit('workspace.changed', { context: { workspaceId: 'w2', branch: 'b', displayName: 'b', terminals: [] } })
  // 全案件の数は Orca を読み終えてから出るので、前面の知らせと別の 1 通になることがある。
  const sent = await waitFor(() => Object.assign({}, ...w.posts.map((post) => post.payload)) as Changed, (post) => post.focused === b && post.allTotal !== undefined)
  assert.deepEqual([sent.focused, sent.allTotal], [b, 4])
  assert.equal((await w.request('cockpit.get', { root: b })).state, 'missing')
})

test('前面のワークスペースが変わったら、パスとメインの端末を focus.json に書く', async () => {
  const a = workspace({ '.orca/cockpit.json': withMain('term_main') })
  const b = workspace()
  const h = host(a)
  h.respond('workspace.list', {
    workspaces: [
      { id: 'w1', kind: 'worktree', name: 'a', path: a, branch: 'a', hostId: 'local' },
      { id: 'w2', kind: 'worktree', name: 'b', path: b, branch: 'b', hostId: 'local' }
    ],
    truncated: false
  })
  const w = await withOrca(h, writeSample(workspace()).orca)
  await w.request('cockpit.get')
  const focus = () => JSON.parse(readFileSync(path.join(FOCUS_DIR, 'focus.json'), 'utf8'))
  assert.deepEqual([focus().workspace_id, focus().path, focus().main_terminal], ['w1', a, 'term_main'])
  await w.emit('workspace.changed', { context: { workspaceId: 'w2', branch: 'b', displayName: 'b', terminals: [] } })
  assert.deepEqual([focus().workspace_id, focus().path, focus().main_terminal], ['w2', b, undefined])
  await w.emit('agent.status.changed', { workspaceId: 'w2', paneKey: 'p', state: 'blocked', receivedAt: 1 })
  assert.equal(typeof focus().agents_at, 'number')
})

test('止まっている worker には理由を付け、帯の印から端末を前に出せる', async () => {
  const root = workspace({ '.orca/cockpit.json': withMain('term_main') })
  const h = host(root)
  h.respond('terminal.focus', { focused: true })
  const w = await mountWorker(main, { host: h })
  const v = await w.request('cockpit.get')
  assert.deepEqual(v.workers.map((a) => a.stop), ['blocked'])
  assert.deepEqual(await w.request('cockpit.focus', { terminalId: 'term_w' }), { focused: true, how: '端末' })
  assert.deepEqual(h.callsOf('terminal.focus'), [{ terminalId: 'term_w' }])
})

// 上限は時刻で広く取る（通る回は条件が揃いしだい返る。重い機械でだけ長く待つ。追加 43）。
async function waitFor<T>(get: () => T, ok: (v: T) => boolean): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; ) {
    const v = get()
    if (ok(v)) return v
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timed out')
}

test('メインがチャットなら、別の答えは記録だけして端末に送らない', async () => {
  const c = JSON.parse(SAMPLE)
  c.main = { agent: 'claude', terminal: '' }
  const root = workspace({ '.orca/cockpit.json': JSON.stringify(c) })
  const h = host(root)
  const w = await mountWorker(main, { host: h })
  const res = await w.request('cockpit.op', { root, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'other', text: '偏りは？' })
  assert.equal(res.notify, undefined)
  assert.equal(res.view.log.ops.length, 1)
  assert.equal(h.callsOf('terminal.sendText').length, 0)
})

test('パネルも窓と同じ検証で、本文の無い別の答え・無い選択肢・上限を超える別の答えを切らずに断る', async () => {
  const root = workspace({ '.orca/cockpit.json': SAMPLE })
  const w = await mountWorker(main, { host: host(root) })
  await assert.rejects(w.request('cockpit.op', { root, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'other' }), /別の答えを書いてください/)
  await assert.rejects(w.request('cockpit.op', { root, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'nope' }), /選択肢 nope がありません/)
  await assert.rejects(
    w.request('cockpit.op', { root, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'other', text: 'あ'.repeat(4001) }),
    /4000 字までです（今 4001 字）/
  )
  assert.equal(existsSync(path.join(root, '.orca/cockpit.user.json')), false)
})

test('パネルは窓口に合図を送らない（R191。猶予の過ぎた未反映の操作があっても、窓口の端末に文字を送らない）', async () => {
  const old = new Date(Date.now() - 60_000).toISOString()
  const root = workspace({
    '.orca/cockpit.json': withMain('term_main'),
    '.orca/cockpit.user.json': JSON.stringify({ ops: [{ op_id: 2, at: old, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'keep' }] })
  })
  const h = host(root)
  h.respond('agents.list', { agents: [{ terminalId: 'term_main', title: 'main', agent: 'claude', state: 'done', stateStartedAt: 1 }] })
  const w = await mountWorker(main, { host: h })
  await w.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'p', terminalId: 'term_main', state: 'done', receivedAt: 2 })
  assert.equal((await w.request('cockpit.get')).signal, undefined)
  assert.deepEqual(h.callsOf('terminal.sendText'), [])
})

test('11 案件の集計と詳細を分け、読めない案件が混ざっても前面以外の操作をその案件の窓口に 1 度だけ届ける', async () => {
  const roots = Array.from({ length: 11 }, (_, i) => workspace({
    '.orca/cockpit.json': i === 10 ? '{' : JSON.stringify({ ...AOBA.cockpit, applied_ops: [], main: { run_id: 'run_' + i }, workspace: { name: '案件' + i } })
  }))
  const h = host(roots[0]!)
  h.respond('workspace.list', { workspaces: roots.map((path, i) => ({ path, name: '案件' + i, branch: 'b', id: 'w' + (i + 1), hostId: 'local', kind: 'worktree' })), truncated: false })
  const w = await mountWorker(main, { host: h })
  const summary = await w.request('cockpit.summary')
  assert.equal(summary.focused, roots[0])
  assert.equal(summary.boards.length, 11)
  assert.ok(summary.boards[0]!.total > 0)
  assert.equal(summary.boards[10]!.errors.length, 1)
  assert.equal('cockpit' in summary.boards[0]!, false)
  const root = roots[3]!
  assert.equal((await w.request('cockpit.card', { root, id: 'r5' })).card?.id, 'r5')
  assert.equal((await w.request('cockpit.get', { root })).cockpit?.workspace.name, '案件3')
  const res = await w.request('cockpit.op', { root, item_id: 'r5', item_rev: 1, type: 'accept' })
  assert.equal(res.view.root, root)
  assert.equal(existsSync(path.join(roots[0]!, '.orca/cockpit.user.json')), false)
  for (const file of ['firstseen.json', 'taskseen.json']) assert.equal(existsSync(path.join(root, '.orca/cockpit', file)), false)
  assert.deepEqual(h.callsOf('terminal.sendText'), [])
  const ws = { root, files: await loadFiles(root, emptyFiles()) }
  assert.equal(ws.files.log.ops.length, 1)
  const dir = workspace()
  const { orca } = writeSample(dir)
  const sent: string[] = []
  orca.notifyRun = async (_, run) => { sent.push(run); return [] }
  const sig = signals({ dir, orca, broadcast() {} })
  const at = Date.parse(ws.files.log.ops[0]!.at)
  await sig.notify(ws, at)
  assert.deepEqual(sent, [])
  await Promise.all([sig.notify(ws, at + 11_000), sig.notify(ws, at + 11_000)])
  assert.deepEqual(sent, ['run_3'])
})

test('パネルの cockpit.open は Slack のスレッドを既定ブラウザに渡す', async () => {
  const { roots, orca, calls } = writeSample(workspace())
  const root = roots.aoba!
  const url = 'https://example.slack.com/archives/C1'
  orca.openDefault = async (target) => void calls.push(['openDefault', target])
  const w = await withOrca(host(root), orca)
  const result = await w.request('cockpit.open', { root, url, cardId: 'd22', defaultBrowser: true })
  assert.deepEqual(result, { opened: true, how: '既定のブラウザ' })
  assert.deepEqual(calls.filter(([k]) => k === 'openDefault' || k === 'browser' || k === 'chrome'), [['openDefault', url]])
})

test('本線はパネルから要求があるまで CLI を起動せず、続けて要求されても同じ読み直しを使う', async () => {
  const { roots, orca } = writeSample(workspace())
  const root = roots.aoba!
  let calls = 0
  const ps = orca.ps
  orca.ps = () => { calls++; return ps() }
  const w = await withOrca(host(root), orca)
  await w.request('cockpit.summary')
  await w.request('cockpit.get', { root })
  assert.equal(calls, 0)
  await Promise.all([w.request('cockpit.refresh'), w.request('cockpit.refresh')])
  await w.request('cockpit.refresh')
  assert.equal(calls, 1)
  const v = await w.request('cockpit.get', { root })
  assert.ok(v.questions?.length)
  assert.ok(v.current?.t5)
  assert.equal(v.asks, undefined)
  assert.equal(v.utterances, undefined)
  assert.equal(v.cockpit?.tasks.some((t) => 'done' in t || 'sources' in t), false)
})

test('子のチャット・孫・端末の間を移っても案件と帯と窓は同じ。先頭の仕事は担当と今の Dispatch に従う', async () => {
  const { roots, orca, calls } = writeSample(workspace())
  const ps = await orca.ps()
  const child = ps.find((r) => r.worktreeId === 'wt-aoba-aws-fig')!
  child.repoId = 'other'
  orca.repos = async () => [
    { id: 'other', path: child.path, browserProfileId: 'wrong' },
    { id: 'parent', path: roots.aoba!, browserProfileId: 'customer' }
  ]
  const browser = orca.browser
  orca.browser = async (args) => args[1] === 'profile' ? { profiles: [{ id: 'customer', label: '青葉' }] } : browser(args)
  const root = roots.aoba!
  const h = host(root)
  h.respond('workspace.list', {
    workspaces: ps.map((r) => ({ id: r.worktreeId, kind: 'worktree', name: r.path, path: r.path, branch: 'b', hostId: 'local' })),
    truncated: false
  })
  h.respond('agents.list', { agents: [] })
  const w = await withOrca(h, orca)
  const move = (workspaceId: string) => w.emit('workspace.changed', { context: { workspaceId, branch: 'b', displayName: 'w', terminals: [] } })
  const focus = () => JSON.parse(readFileSync(path.join(FOCUS_DIR, 'focus.json'), 'utf8'))
  const bar = () => h.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
  await move('wt-aoba-aws-fig')
  const summary = await w.request('cockpit.summary')
  assert.equal(summary.focused, root)
  assert.deepEqual((await w.request('cockpit.get')).here, ['s2'])
  assert.equal(focus().active, child.path)
  assert.equal((await w.request('cockpit.open', { root, url: 'https://example.com/r5', cardId: 'r5' })).opened, true)
  assert.deepEqual(calls.find((a) => a[2] === 'create'), ['browser', 'tab', 'create', '--url', 'https://example.com/r5', '--profile', 'customer', '--split', 'right', '--focus', '--worktree', `path:${child.path}`])
  assert.deepEqual([focus().workspace_id, focus().path, focus().main_terminal], ['wt-aoba-aws-fig', root, 'term_aoba_main'])
  assert.equal(bar().text, `私の番 ${summary.boards.find((b) => b.root === root)!.total}`)
  assert.match(bar().tooltip, /青葉物流/)
  await w.request('cockpit.refresh')
  for (const [id, stream] of [['wt-aoba-aws-fig', 's2'], ['wt-aoba-aws', 's2'], ['wt-aoba-map', 's1'], ['wt-aoba-list', 's1']] as const) {
    await move(id)
    const v = await w.request('cockpit.get')
    assert.equal(v.root, root)
    assert.deepEqual(v.here, [stream])
    assert.equal(focus().path, root)
    assert.match(bar().tooltip, /青葉物流/)
  }
  const after = await w.request('cockpit.op', { root, item_id: 'r5', item_rev: 1, type: 'accept' })
  assert.deepEqual(after.view.here, ['s1'])
  assert.equal(existsSync(path.join(ps.find((r) => r.worktreeId === 'wt-aoba-list')!.path, '.orca')), false)
  await move('wt-aoba')
  assert.equal((await w.request('cockpit.get')).here, undefined)
  const bare = ps.find((r) => !r.parentWorktreeId && !existsSync(path.join(r.path, '.orca/cockpit.json')))!
  await move(bare.worktreeId)
  const total = (await w.request('cockpit.summary')).boards.reduce((n, b) => n + b.total, 0)
  assert.equal(bar().text, `全案件の私の番 ${total}`)
  assert.equal((await w.request('cockpit.get')).state, 'missing')
  assert.equal(focus().path, bare.path)
})

test('初回に親を読めなくても、読み直しで案件・帯・窓を直す。閉じた担当は受け取りで結ぶ', async () => {
  const base = workspace()
  const { roots, orca } = writeSample(base)
  const root = roots.aoba!
  const child = path.join(base, 'aoba-aws')
  mkdirSync(child)
  const ledger = path.join(root, '.orca/cockpit.json')
  const c = JSON.parse(readFileSync(ledger, 'utf8'))
  c.owners[0].worker = { run_id: 'run_lead', task_id: 'task_lead' }
  writeFileSync(ledger, JSON.stringify(c))
  const h = host(child)
  h.respond('workspace.list', {
    workspaces: [child, root].map((path, i) => ({ id: 'w' + (i + 1), kind: 'worktree', name: path, path, branch: 'b', hostId: 'local' })),
    truncated: false
  })
  const rows = await orca.ps()
  rows.find((r) => r.path === child)!.agents = []
  let first = true
  orca.ps = async () => {
    if (first) {
      first = false
      throw new Error('Orca を読めない')
    }
    return rows
  }
  orca.agents = async () => []
  const show = orca.show
  orca.show = async (id) => id === 'ctx_lead' ? { projection: { workspace: { id: 'repo::' + child } } } : show(id)
  const w = await withOrca(h, orca)
  assert.equal((await w.request('cockpit.get')).state, 'missing')
  await w.request('cockpit.refresh')
  const v = await w.request('cockpit.get')
  assert.equal(v.root, root)
  assert.deepEqual(v.here, ['s2'])
  assert.equal(JSON.parse(readFileSync(path.join(FOCUS_DIR, 'focus.json'), 'utf8')).path, root)
  assert.match((h.callsOf('statusBar.update').at(-1) as { tooltip: string }).tooltip, /青葉物流/)
  await waitFor(() => w.posts.at(-1)?.payload as Changed | undefined, (post) => post?.focused === root)
})

test('相談役の返事待ちを別に数え、一覧・私の番・下の帯の数をそろえる', async () => {
  const c = structuredClone(AOBA.cockpit)
  c.streams.find((s) => s.id === 's2')!.form = 'cowork'
  const root = workspace({
    '.orca/cockpit.json': JSON.stringify(c),
    '.orca/cockpit/live/s2.json': JSON.stringify({ decided: '一覧にする', now: '何順にするか', ball: 'you', at: new Date().toISOString() })
  })
  const h = host(root)
  const w = await mountWorker(main, { host: h })
  await w.emit('workspace.changed', { context: { workspaceId: 'w1', branch: 'b', displayName: 'w', terminals: [] } })
  const summary = (await w.request('cockpit.summary')).boards.find((b) => b.root === root)!
  const v = await w.request('cockpit.get', { root })
  const bar = h.callsOf('statusBar.update').at(-1) as { text: string }
  assert.deepEqual([summary.total, summary.replies, bar.text, v.live?.s2?.now], [4, 1, '私の番 4', '何順にするか'])
})

test('13 許可待ち直後の担当を私の番に重ねない', async () => {
  const { roots, orca } = writeSample(workspace())
  const root = roots.aoba!
  const file = path.join(root, '.orca/cockpit.json')
  const c = JSON.parse(readFileSync(file, 'utf8'))
  c.streams.find((s: { id: string }) => s.id === 's2').form = 'cowork'
  writeFileSync(file, JSON.stringify(c))
  const h = host(root)
  const w = await withOrca(h, orca)
  await w.request('cockpit.refresh')
  const summary = async () => (await w.request('cockpit.summary')).boards.find(b => b.root === root)!
  const initial = await summary()
  const rows = structuredClone(await orca.ps())
  orca.ps = async () => rows
  const a = rows.flatMap(r => r.agents).find(a => a.orcaSessionId === 'sess-aws')!
  Object.assign(a, { state: 'blocked', toolName: 'Bash', toolInput: 'echo ok' })
  h.respond('agents.list', { agents: [{ terminalId: null, title: '担当', agent: 'claude', state: 'blocked', stateStartedAt: 2 }] })
  await w.emit('agent.status.changed', { workspaceId: 'w1', paneKey: a.paneKey, state: 'blocked', receivedAt: 2 })
  const after = await summary()
  const v = await w.request('cockpit.get', { root })
  assert.equal(v.workers.find(x => x.session === 'sess-aws')?.ask?.kind, 'permit')
  assert.deepEqual([after.total, after.replies], [initial.total, 1])
})

test('13 担当の状態の知らせが続いても、Orca の読み直しは 15 秒に 1 回にまとめ、最後の変化は読む', async (t) => {
  const { roots, orca } = writeSample(workspace())
  const root = roots.aoba!
  const file = path.join(root, '.orca/cockpit.json')
  const c = JSON.parse(readFileSync(file, 'utf8'))
  c.streams.find((s: { id: string }) => s.id === 's2').form = 'cowork'
  writeFileSync(file, JSON.stringify(c))
  const w = await withOrca(host(root), orca)
  await w.request('cockpit.refresh')
  const rows = structuredClone(await orca.ps())
  const a = rows.flatMap((r) => r.agents).find((x) => x.orcaSessionId === 'sess-aws')!
  let reads = 0
  orca.ps = async () => (reads++, structuredClone(rows))
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const emit = (state: 'working' | 'blocked' | 'done') => {
    a.state = state
    return w.emit('agent.status.changed', { workspaceId: 'w1', paneKey: a.paneKey, state, receivedAt: Date.now() })
  }
  const same = a.state as 'working' | 'blocked' | 'done'
  await emit(same)
  assert.equal(reads, 0)
  const [x, y] = same === 'blocked' ? ['working', 'done'] as const : ['blocked', same] as const
  await emit(x)
  assert.equal(reads, 1)
  for (let i = 0; i < 10; i++) await emit(i % 2 ? x : y)
  await emit(y)
  assert.equal(reads, 1)
  t.mock.timers.tick(15_000)
  t.mock.timers.reset()
  await waitFor(() => reads, (n) => n === 2)
  const v = await w.request('cockpit.get', { root })
  assert.equal(v.owners?.find((o) => o.session === 'sess-aws') !== undefined, true)
})

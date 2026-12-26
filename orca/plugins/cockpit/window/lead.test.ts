import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Cockpit, Card, Op } from '../src/model.ts'
import { applyChange, withBasis } from '../src/write.ts'
import { emptyFiles, loadFiles } from '../src/store.ts'
import { orcaCli } from './orca-cli.ts'
import { signals } from './notify.ts'
import { filesStateOf } from './state.ts'

const card = (id: string, title = '資料', rev = 1): Card => ({ id, title, rev, stream: 's1', state: 'open', kind: 'report' })
const lead = { ORCA_AGENT_SESSION_ID: 'chat1' }
const terminal = { ORCA_TERMINAL_HANDLE: 'term_2' }
const at = '2026-12-26T00:00:00Z'
const op = (op_id: number, item_id: string): Op => ({ op_id, item_id, item_rev: 1, type: 'talk', at, text: item_id })
function setup(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'cockpit-lead-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  mkdirSync(path.join(root, '.orca'))
  const file = path.join(root, '.orca/cockpit.json')
  const c: Cockpit = {
    version: 2, workspace: { name: '社内｜資料' }, main: { run_id: 'run_main' }, tasks: [], cards: [],
    streams: [{ id: 's1', title: '構成', form: 'cowork' }, { id: 's2', title: '検査', form: 'delegate' }],
    owners: [{ id: 'o1', stream: 's1', title: '相談役', session: 'chat1' }, { id: 'o2', stream: 's2', title: '担当', terminal: 'term_2' }]
  }
  const save = (ops: Op[] = []) => {
    writeFileSync(file, JSON.stringify(c))
    writeFileSync(file.replace('.json', '.user.json'), JSON.stringify({ ops }))
  }
  const read = (): Cockpit => JSON.parse(readFileSync(file, 'utf8'))
  const run = (change: unknown, who = {}, args = [root]) => new Promise<string>((resolve) => {
    const env = { ...process.env, ORCA_WORKER: '', ORCA_AGENT_SESSION_ID: '', ORCA_TERMINAL_HANDLE: '', COCKPIT_ORCA: root + '/fake', ...who }
    const child = execFile(path.join(import.meta.dirname, '../bin/cockpit-write'), args, { env }, (err, _out, stderr) => resolve(err ? stderr || String(err) : 'ok'))
    child.stdin?.on('error', () => {}).end(JSON.stringify(change))
  })
  return { root, c, save, read, run }
}

test('a 同時に24プロセスで別のカードを残し、新規と改訂の衝突は各1件だけ通す', async (t) => {
  const { c, save, read, run } = setup(t)
  c.cards.push(card('r0'))
  save()
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) =>
    run({ cards: [card(i < 20 ? 'r' + (i + 1) : i < 22 ? 'r0' : 'r30', '資料' + i, i === 20 || i === 21 ? 2 : 1)] }, i % 2 ? lead : {})))
  assert.deepEqual(results.filter((r) => r !== 'ok' && !r.includes('rev')), [])
  assert.equal(results.filter((r) => r.includes('rev')).length, 2)
  assert.equal(new Set(read().cards.map((x) => x.id)).size, 22)
  assert.equal(read().cards.find((x) => x.id === 'r0')?.rev, 2)
  assert.equal(read().cards.filter((x) => x.by === 'o1').length >= 10, true)
})

test('b 自分のカードと操作だけ。付け替え・他の行・delegate・watch・worker は断る', async (t) => {
  const { c, run, read, save } = setup(t)
  c.cards = [card('r1'), { ...card('r2'), stream: 's2' }]
  c.facts_since = at
  save([op(1, 'r1'), op(2, 'r2')])
  assert.match(await run({ tasks: [] }, lead), /tasks/)
  assert.match(await run({ cards: [card('r2', '変更', 2)] }, lead), /r2/)
  assert.match(await run({ cards: [{ ...card('r1'), stream: 's2', rev: 2 }] }, lead), /r1/)
  assert.match(await run({ applied_ops: [2] }, lead), /2/)
  assert.match(await run({}, terminal), /窓口/)
  assert.match(await run({}, { ...lead, ORCA_WORKER: '1' }), /窓口/)
  c.streams[1]!.form = 'watch'
  save([op(1, 'r1')])
  assert.match(await run({}, terminal), /窓口/)
  assert.equal(await run({ cards: [{ ...card('r3'), by: 'o2' }], applied_ops: [1] }, lead), 'ok')
  assert.equal(read().cards.at(-1)?.by, 'o1')
  assert.deepEqual(read().applied_ops, [1])
  assert.deepEqual(read().streams, c.streams)
})

test('b チャットの受け取りから Dispatch を引く。読めなければ断る', async (t) => {
  const { root, c, run, read, save } = setup(t)
  c.owners![0] = { id: 'o1', stream: 's1', title: '相談役', terminal: 'structworker_1', worker: { run_id: 'run_a', task_id: 'task_a' } }
  save()
  assert.match(await run({ cards: [card('r1')] }, lead), /Dispatch/)
  writeFileSync(root + '/fake', '#!/bin/sh\necho \'{"result":{"tasks":[{"id":"task_a"}],"dispatch":{"id":"ctx_a"},"terminalResource":{"endpointIncarnation":"structured:chat1","terminalHandle":"structworker_1"}}}\'\n', { mode: 0o755 })
  assert.equal(await run({ cards: [card('r1')] }, lead), 'ok')
  assert.equal(read().cards[0]?.by, 'o1')
})

test('c live は自分の仕事の1行ずつ。無い・壊れた・未知の形は区別する', async (t) => {
  const { root, c, run, save } = setup(t)
  c.streams[1]!.form = 'cowork'
  save()
  const load = async () => (await loadFiles(root, emptyFiles())).live?.s2
  assert.equal(await load(), undefined)
  const live = (now: string, id = 's2', ball = 'you') => run({}, terminal, ['live', root, '--decided', '案', '--now', now, '--ball', ball, '--stream', id])
  assert.equal(await live('日程'), 'ok')
  assert.equal((await load())?.now, '日程')
  for (const r of [await live('改\n行'), await live('あ'.repeat(101)), await live('日程', 's1'), await live('日程', 's2', 'x')]) assert.notEqual(r, 'ok')
  assert.equal((await load())?.now, '日程')
  for (const text of ['{', '{}']) {
    writeFileSync(root + '/.orca/cockpit/live/s2.json', text)
    assert.equal(await load(), null)
  }
})

test('d by は中身を変えた時だけ替わる', async (t) => {
  const { run, read, save } = setup(t)
  save()
  assert.equal(await run({ cards: [card('r1'), card('r2')] }, lead), 'ok')
  assert.equal(await run({ cards: [{ ...card('r1'), state: 'done' }, { ...card('r2', '改訂', 2), by: 'o1' }] }), 'ok')
  assert.deepEqual(read().cards.map((x) => x.by), ['o1', undefined])
})

test('d 旧通知を尊重し、担当と窓口が片方ずつ成功しても飛ばさず、10分後に未反映に戻す', async (t) => {
  const { root, c, save } = setup(t)
  c.cards = [{ ...card('r1'), by: 'o1' }, card('r2')]
  save([op(1, 'r1'), op(2, 'r2'), op(3, 'r1')])
  writeFileSync(root + '/notified.json', JSON.stringify({ [root]: 1 }))
  const old = process.env.COCKPIT_DIR
  process.env.COCKPIT_DIR = root
  t.after(() => { if (old === undefined) delete process.env.COCKPIT_DIR; else process.env.COCKPIT_DIR = old })
  const ws = { root, files: await loadFiles(root, emptyFiles()) }
  const sent: string[] = []
  let failed = true
  const orca = orcaCli(root + '/fake')
  orca.agents = async () => [{ session: 'chat1', state: 'done', kind: 'chat' }]
  orca.terminals = async () => []
  orca.mailbox = async () => 'term_box'
  orca.notifyRun = async () => { if (failed) throw Error('失敗'); sent.push('main'); return [] }
  orca.sendTo = async (_, to) => { sent.push(to); return [] }
  const sig = signals({ dir: root, orca, broadcast() {} })
  assert.equal((await sig.notify(ws)).sent, false)
  failed = false
  await sig.notify(ws)
  await sig.notify(ws)
  assert.deepEqual(sent, ['orca_session_id:chat1', 'main'])
  const { pending_ops, lead_ops } = (await filesStateOf(root)).checks
  assert.equal(pending_ops, 2)
  assert.deepEqual(lead_ops, [3])
  assert.equal((await filesStateOf(root, Date.now() + 600001)).checks.pending_ops, 3)
})

test('d 端末と、不在・済・配達失敗の窓口への振替', async (t) => {
  const { root, c, save } = setup(t)
  c.cards = [{ ...card('r1'), by: 'o1' }]
  const orca = orcaCli(root + '/fake')
  const sent: string[] = []
  orca.agents = async () => []
  orca.terminals = async () => [{ handle: 'term_1', tabId: 't', leafId: 'l' }]
  orca.mailbox = async () => 'term_box'
  orca.notifyRun = async () => { sent.push('main'); return [] }
  orca.sendTo = async (_, to) => { sent.push(to); return [] }
  const notify = async (id: number) => {
    save([op(id, 'r1')])
    await signals({ dir: root, orca, broadcast() {} }).notify({ root, files: await loadFiles(root, emptyFiles()) })
  }
  await notify(1)
  c.owners![0] = { id: 'o1', stream: 's1', title: '相談役', terminal: 'term_1' }
  await notify(2)
  orca.sendTo = async () => { throw Error('失敗') }
  await notify(3)
  c.owners![0]!.state = 'done'
  await notify(4)
  assert.deepEqual(sent, ['main', 'term_1', 'main', 'main'])
})

test('1 窓口は Dispatch 不明でも修復できる', async (t) => {
  const { root, c, run, save } = setup(t)
  c.owners![0] = { id: 'o1', stream: 's1', title: '相談役', terminal: 'structworker_1' }
  c.main!.terminal = 'term_main'
  save()
  assert.equal(await run({}, { ORCA_TERMINAL_HANDLE: 'term_main' }), 'ok')
  c.main = { run_id: 'run_main', session: 'chat_main' }
  save()
  assert.equal(await run({}, { ORCA_AGENT_SESSION_ID: 'chat_main' }), 'ok')
  assert.match(await run({}, lead), /Dispatch/)
  c.main = { run_id: 'run_main' }
  save()
  writeFileSync(root + '/fake', `#!/bin/sh
[ "$2" = run-current ] || exit 1
echo '{"result":{"runId":"run_main"}}'
`, { mode: 0o755 })
  assert.equal(await run({}, { ORCA_AGENT_SESSION_ID: 'chat_main' }), 'ok')
})

test('2 担当のカードは同じ仕事のタスクだけ', (t) => {
  const { c } = setup(t)
  c.tasks = ['s1', 's2'].map((stream, i) => ({ id: 't'+i, title: '確認', phase: '準備', state: 'open', stream }))
  const write = (id: string) => applyChange(c, { cards: [{ ...card('r1'), tasks: [id] }] }, { lead: c.owners![0] })
  assert.deepEqual(write('t0').errors, [])
  assert.match(write('t1').errors.join(), /t1/)
  // 窓口が前から結んでいたタスクは、担当がカードを書いても残せる。
  c.cards = [{ ...card('r1'), tasks: ['t1'] }]
  assert.deepEqual(applyChange(c, { cards: [{ ...c.cards[0]!, rev: 2, title: '直した題' }] }, { lead: c.owners![0] }).errors, [])
})

test('3 担当の変更だけなら status は警告、窓口の変更なら拒否', (t) => {
  const { c } = setup(t)
  c.facts_since = at
  const base = withBasis(c, { ops: [] }, [], Date.now())
  const next = applyChange(base, { cards: [card('r1')] }, { lead: c.owners![0] }).next!
  const res = applyChange(next, { main: { run_id: 'run_next' } })
  assert.deepEqual(res.errors, [])
  assert.match(res.warnings.join(), /s1.*status/)
  assert.match(applyChange(next, { cards: [card('r2')] }).errors.join(), /status/)
})

test('4 同じ rev の片付け・返しも古い写しを拒否', (t) => {
  const { c } = setup(t)
  const original = card('r1')
  c.cards = [original]
  for (const change of [{ state: 'waiting', awaiting: { who: '先方', what: '確認', since: at } }, { from_returns: ['r1-1'] }, { state: 'done' }]) {
    const first = applyChange(c, { cards: [{ ...original, ...change }] }, { lead: c.owners![0] })
    assert.deepEqual(first.errors, [])
    const close = { state: change.state === 'done' ? 'waiting' : 'done' }
    assert.match(applyChange(first.next!, { cards: [{ ...original, ...close }] }).errors.join(), /版/)
    assert.deepEqual(applyChange(first.next!, { cards: [{ ...first.next!.cards[0], ...close }] }).errors, [])
  }
})

async function delivery(t: TestContext) {
  const { root, c, save } = setup(t)
  c.cards = [{ ...card('r1'), by: 'o1' }, card('r2')]
  save([op(1, 'r1'), op(2, 'r2')])
  const orca = orcaCli(root + '/fake')
  const sent: string[] = []
  orca.agents = async () => [{ session: 'chat1', state: 'done', kind: 'chat' }]
  orca.terminals = async () => []
  orca.mailbox = async () => 'term_box'
  orca.notifyRun = async () => { sent.push('main'); return [] }
  orca.sendTo = async () => { sent.push('lead'); return [] }
  const ws = { root, files: await loadFiles(root, emptyFiles()) }
  return { ws, sent, orca, ...signals({ dir: root, orca, broadcast() {} }) }
}

test('6 後続の通知済み番号を越えて10分後に一度だけ窓口へ', async (t) => {
  const { ws, sent, notify } = await delivery(t)
  await notify(ws)
  await notify(ws)
  assert.deepEqual(sent, ['lead', 'main'])
  await notify(ws, Date.now() + 600001)
  await notify(ws, Date.now() + 600002)
  assert.deepEqual(sent, ['lead', 'main', 'main'])
})

test('7 送信の時間切れは10分待つ', async (t) => {
  const { ws, sent, orca, notify } = await delivery(t)
  ws.files.log.ops.pop()
  orca.sendTo = async () => { throw Object.assign(Error('時間切れ'), { code: 'ETIMEDOUT' }) }
  await notify(ws)
  assert.deepEqual(sent, [])
  await notify(ws, Date.now() + 600001)
  assert.deepEqual(sent, ['main'])
})

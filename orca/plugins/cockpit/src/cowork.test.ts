import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { appendOp, emptyFiles, loadFiles, notifyMain, signalPlan } from './store.ts'
import { write } from '../window/write.ts'
import { forBoard } from './delivery.ts'
import { cleanupText, type Cockpit, type UserLog } from './model.ts'
import { derive, unsortedOf, type OrcaFacts } from './state.ts'
import { report } from './report.ts'
import { applyChange } from './write.ts'
import { DAY } from './dates.ts'

const now = Date.parse('2026-12-26T12:00:00+09:00')
function example(): Cockpit {
  const c = structuredClone(sample(now)[0]!.cockpit)
  c.streams = [{ id: 's2', title: '構成案', form: 'cowork' }]
  c.owners = c.owners!.filter((o) => o.stream === 's2')
  c.tasks = c.tasks.filter((t) => t.stream === 's2')
  c.cards = []
  return c
}
const finished = (c: Cockpit) => ({ ...c.tasks[0]!, state: 'ok' as const, next: '' })
const closing = (c: Cockpit) => ({ ...c.owners![0]!, state: 'done' as const })
const facts = (age = DAY): OrcaFacts => ({ workers: [], owners: [{ session: 'sess-aws', state: 'done', kind: 'chat', updatedAt: now - age, last: '構成案を提出しました。' }] })
const show = (c: Cockpit, f = facts(), log: UserLog = { ops: [] }) => derive(c, log, [], '/a', f, now)

test('タスクのない相談役は担当が開いている間だけ作業中。返事待ちを優先する', () => {
  const c = example()
  c.tasks = []
  const job = (f: OrcaFacts) => {
    const j = report(c, { ops: [] }, [], f, 'ok', now).jobs[0]!
    return [j.state, j.label, j.orca.status, j.orca.unread]
  }
  const f: OrcaFacts = { workers: [], live: { s2: { decided: '相談役を設置', now: '相談を待機中', ball: 'lead', at: new Date(now).toISOString() } } }
  assert.equal(show(c, f).cowork[0]!.excerpt, '相談を待機中')
  assert.deepEqual(job(f), ['working', '作業中', 'in-progress', false])
  assert.deepEqual(job({ workers: [] }), ['working', '作業中', 'in-progress', false])
  assert.deepEqual(job(facts(1)), ['mine', '返事待ち（あなた）', 'in-review', true])
  c.owners = [closing(c)]
  assert.equal(show(c, f).cowork.length, 0)
  assert.deepEqual(job(f), ['done', '済', 'completed', false])
})

test('タスクのない相談役がエラーで止まったら仕事も止まっている', () => {
  const c = example()
  c.tasks = []
  const d = show(c, { workers: [{ terminalId: null, session: 'sess-aws', chat: true, title: '担当', agent: null, state: 'done', stop: 'error', since: now }] })
  assert.equal(d.jobs[0]!.state, 'stopped')
  assert.equal(d.jobs[0]!.label, '止まっている')
})

test('タスクのない相談役でも確認カードと送信後の返事待ちを優先する', () => {
  const c = example()
  c.tasks = []
  const f = { workers: [] }
  const review = sample(now)[0]!.cockpit.cards.find((x) => x.kind === 'review')!
  c.cards = [{ ...review, stream: 's2', tasks: [] }]
  assert.equal(show(c, f).jobs[0]!.state, 'mine')
  c.cards = [{ id: 'w1', rev: 1, stream: 's2', kind: 'send', state: 'waiting', title: '構成案の送付',
    awaiting: { who: '田中さん', what: '構成案への返事', since: new Date(now).toISOString() } }]
  assert.equal(show(c, f).jobs[0]!.state, 'customer')
})

test('担当が作業中でも、全タスクが済の仕事とタスクのない任せる仕事は済', () => {
  const c = example()
  const f: OrcaFacts = { workers: [], owners: [{ session: 'sess-aws', state: 'working', kind: 'chat' }] }
  c.tasks = [finished(c)]
  assert.equal(show(c, f).jobs[0]!.state, 'done')
  c.tasks = []
  c.streams[0]!.form = 'delegate'
  assert.equal(show(c, f).jobs[0]!.state, 'done')
})

test('担当の返事が段落の途中で切れても、行の題は仕事の名前のまま', () => {
  const c = example()
  const f = facts(1)
  const last = '確認しました。\n\n' + '資料の修正を'.repeat(25) + '進めますか？'
  f.owners![0]!.last = last
  const row = show(c, f).cowork[0]!
  assert.equal(row.card.title, '構成案')
  assert.equal(row.excerpt, '資料の修正を'.repeat(20) + '…')
  assert.equal(row.card.last?.text, last)
})

test('担当の行と最後のタスクを済にする書き込み', () => {
  const c = example()
  const tasks = [finished(c)]
  assert.deepEqual(applyChange(c, { tasks }).errors, [])
  const withLead = structuredClone(c)
  withLead.owners![0]!.worker = { run_id: 'run_test', task_id: 'task_test' }
  const close = { 'run_test/task_test': { fact: { state: 'ready', liveness: 'live' } } }
  assert.deepEqual(applyChange(withLead, { tasks }, { close }).errors, [])
  assert.match(applyChange(withLead, { tasks, owners: [{ ...closing(withLead), closed_by: 'R1' }] },
    { close, rulings: [{ id: 'R1' }] }).errors.join(), /まだ動いている/)
  c.streams[0]!.form = 'delegate'
  assert.match(applyChange(c, { tasks }).errors.join(), /開いたまま/)
  assert.deepEqual(applyChange(c, { tasks, owners: [closing(c)] }).errors, [])
  c.streams[0]!.form = 'cowork'
  c.tasks = tasks
  const before = show(c, facts(DAY - 1))
  assert.equal(before.cowork[0]!.card.title, '構成案')
  assert.equal(before.cowork[0]!.excerpt, '構成案を提出しました。')
  assert.equal(before.cowork[0]!.agent?.ask?.kind, 'question')
  assert.deepEqual([before.total, before.replies], [0, 1])
  const after = show(c)
  assert.equal(after.cowork[0]!.card.title, '構成案')
  assert.equal(after.cowork[0]!.excerpt, '片付け候補')
  assert.ok(after.cowork[0]!.cleanup)
  assert.equal(after.cowork[0]!.agent?.ask, undefined)
  assert.equal(after.total, 0)
  assert.equal(after.jobs[0]!.state, 'done')
})

test('片付け候補は動いている担当・作業待ち・時刻や状態が不明な担当を含めない。端末ならdoneになった時刻で決める', () => {
  const c = example()
  assert.equal(show(c).cowork[0]!.cleanup, undefined)
  c.tasks = []
  const f = facts()
  const owner = f.owners![0]!
  for (const patch of [{ state: 'working' as const }, { updatedAt: undefined }, { updatedAt: 0 }])
    assert.equal(show(c, { ...f, owners: [{ ...owner, ...patch }] }).cowork[0]!.cleanup, undefined)
  for (const patch of [{ ownersStale: true }, { coordinating: { o1: ['ctx1'] } }])
    assert.equal(show(c, { ...f, ...patch }).cowork[0]!.cleanup, undefined)
  assert.ok(show(c).cowork[0]!.cleanup)
  c.owners = [{ ...c.owners![0]!, session: undefined, terminal: 'term_1' }]
  const term = { terminalId: 'term_1', title: '担当', agent: 'claude', state: 'done' as const, since: now - DAY }
  assert.ok(show(c, { workers: [term], owners: [] }).cowork[0]!.cleanup)
  assert.equal(show(c, { workers: [{ ...term, since: term.since + 1 }], owners: [] }).cowork[0]!.cleanup, undefined)
})

test('外の待ちの理由を出し、片付け後も待ちは残す。順番待ちや待ちが解けた仕事は担当が要る', () => {
  const c = example()
  const change = { owners: [{ ...closing(c), closed_by: 'R3' }] }
  const input = { now, rulings: [{ id: 'R3' }] }
  for (const wait of [
    { kind: 'person' as const, who: '先方', what: '調査結果' },
    { kind: 'event' as const, what: '審査の終了' },
    { kind: 'date' as const, on: '2027-01-15', what: '公開状況' }
  ]) {
    c.tasks[0]!.wait = wait
    const reason = show(c).cowork[0]!.cleanup?.reason
    assert.ok(reason?.includes(wait.what))
    const r = applyChange(c, change, input)
    assert.deepEqual(r.errors, [])
    assert.equal(r.next!.tasks[0]!.state, 'open')
    assert.deepEqual(r.next!.tasks[0]!.wait, wait)
    assert.deepEqual(applyChange(r.next!, { streams: c.streams }, input).errors, [])
  }
  c.tasks[0]!.wait = { kind: 'date', on: '2026-12-26', what: '公開状況' }
  assert.equal(show(c).cowork[0]!.cleanup, undefined)
  assert.match(applyChange(c, change, input).errors.join(), /開いた担当がいない/)
  c.tasks[0]!.wait = { kind: 'slot', why: '手が空き次第' }
  assert.equal(show(c).cowork[0]!.cleanup, undefined)
  assert.match(applyChange(c, change, input).errors.join(), /開いた担当がいない/)
})

test('一緒に作る担当の片付けは実在する発言・判断・操作に限る。済と同時でも、別の担当や取り消した操作は使えない', () => {
  const c = example()
  const o = closing(c)
  const tasks = [finished(c)]
  const at = new Date(now - DAY).toISOString()
  const op = { op_id: 4, at, item_id: '', item_rev: 0, type: 'tidy' as const, text: cleanupText(o) }
  const log = { ops: [op] }
  const run = (closed_by?: string, ops: UserLog = log) => applyChange(c, { tasks, owners: [{ ...o, closed_by }] },
    { log: ops, utterances: [{ id: 'u-8', at }], rulings: [{ id: 'R2' }] })
  for (const id of [undefined, '', 'u-80', 'R20', 'op:40', 'n-8']) assert.match(run(id).errors.join(), /closed_by/)
  for (const id of ['u-8', 'R2', 'op:4']) assert.deepEqual(run(id).errors, [])
  const undo = { ...op, op_id: 5, type: 'undo' as const, undo_of: 4 }
  assert.match(run('op:4', { ops: [op, undo] }).errors.join(), /closed_by/)
  assert.match(run('op:4', { ops: [{ ...op, text: cleanupText({ ...o, id: 'o9' }) }] }).errors.join(), /closed_by/)
  c.tasks = tasks
  assert.equal(show(c, facts(), log).cowork[0]!.cleanup?.requested, true)
  assert.equal(show(c, facts(), { ops: [op, undo] }).cowork[0]!.cleanup?.requested, false)
  const v = forBoard({ cockpit: c, root: '/a', state: 'ok', archive: [], figures: {}, errors: [], notifiedOp: 0, workers: [],
    log: { ops: [op, { ...op, op_id: 6, text: '別の指示' }] } }, now)
  assert.equal(show(c, facts(), v.log).cowork[0]!.cleanup?.requested, true)
})

test('立て直しは同じ仕事の新しい受け取りと居場所を伴うときだけ通す', () => {
  const c = example()
  c.tasks = []
  const old = c.owners![0]!
  old.worker = { run_id: 'run_1', task_id: 'task_old' }
  const lead = { ...old, id: 'o2', session: 'sess-2', worker: { run_id: 'run_1', task_id: 'task_new' }, state: 'open' }
  const run = (next: object) => applyChange(c, { owners: [closing(c), next] }).errors
  assert.deepEqual(run(lead), [])
  for (const patch of [{ worker: undefined }, { worker: old.worker }, { session: old.session }, { state: 'done' }])
    assert.match(run({ ...lead, ...patch }).join(), /closed_by/)
})

function useKeeper(t: import('node:test').TestContext, bin: string) {
  const previous = process.env.COCKPIT_KEEPER
  t.after(() => {
    if (previous === undefined) delete process.env.COCKPIT_KEEPER
    else process.env.COCKPIT_KEEPER = previous
  })
  process.env.COCKPIT_KEEPER = bin
}

test('同じ発言の記録の判定は再利用し、追記と失敗の後だけやり直す', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, '.orca/cockpit'), { recursive: true })
  const file = path.join(dir, '.orca/cockpit/utterances.jsonl')
  const bin = path.join(dir, 'keeper')
  const calls = () => readFileSync(bin + '.calls', 'utf8').length
  writeFileSync(bin, `#!/bin/sh
printf . >> "$0.calls"
cat >/dev/null
cat "$0.flags"
`, { mode: 0o755 })
  useKeeper(t, bin)
  writeFileSync(file, '{"id":"u-1","at":"a","prompt":"発言"}\n')
  writeFileSync(bin + '.flags', '[false]')
  let files = await loadFiles(dir, emptyFiles())
  files = await loadFiles(dir, files)
  assert.equal(calls(), 1)
  appendFileSync(file, '{"id":"u-2","at":"b","prompt":"知らせ"}\n')
  writeFileSync(bin + '.flags', '[false,true]')
  files = await loadFiles(dir, files)
  files = await loadFiles(dir, files)
  assert.equal(calls(), 2)
  assert.equal(files.utterances[1]?.relay, true)
  writeFileSync(file, '{"id":"u-1","at":"a","prompt":"別の文"}\n')
  files = await loadFiles(dir, files)
  assert.match(files.errors.join(), /知らせの判定/)
  writeFileSync(bin + '.flags', '[false]')
  files = await loadFiles(dir, files)
  assert.equal(files.utterances[0]?.prompt, '別の文')
  assert.equal(calls(), 4)
})

test('古い知らせを片付けの根拠や仕分けに使わず、知らせを指す through の位置は保つ', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cowork-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  useKeeper(t, path.resolve(import.meta.dirname, '../../../../claude/hooks/compaction-keep.py'))
  mkdirSync(path.join(dir, '.orca/cockpit'), { recursive: true })
  const c = example()
  c.tasks = []
  c.intake = { through: 'u-2', checked_through: 'u-2', none: [] }
  writeFileSync(path.join(dir, '.orca/cockpit.json'), JSON.stringify(c))
  const long = '<task-notification>\n' + '完了'.repeat(150) + '\n</task-notification>'
  const prompts = ['前の発言', '──── From: structworker_1 (status) ────\nSubject: 途中\nOK', long, long + '\n担当を閉じて']
  writeFileSync(path.join(dir, '.orca/cockpit/utterances.jsonl'), prompts.map((prompt, i) =>
    JSON.stringify({ id: 'u-' + (i + 1), at: new Date(now).toISOString(), prompt })).join('\n'))
  const run = (closed_by: string) => write(dir, { owners: [{ ...closing(c), closed_by }] }, true)
  for (const id of ['u-2', 'u-3']) assert.match((await run(id)).errors.join(), /担当や worker の知らせは根拠に使えない/)
  assert.deepEqual((await run('u-4')).errors, [])
  const files = await loadFiles(dir, emptyFiles())
  assert.deepEqual(files.errors, [])
  assert.deepEqual(unsortedOf(c, files.utterances).map((x) => x.id), ['u-4'])
  assert.deepEqual((await write(dir, { intake: { through: 'u-4', none: ['u-4'] } }, true)).errors, [])
  const request = { id: 'r99', at: new Date(now).toISOString(), title: '確認', kind: 'question' as const,
    done_when: ['回答する'], utterances: [{ id: 'u-2', quote: '途中' }, { id: 'u-4', quote: '担当を閉じて' }] }
  const change = { requests: [{ ...request, title: '追加の確認' }] }
  assert.match((await write(dir, change, true)).errors.join(), /知らせ u-2/)
  assert.deepEqual(applyChange({ ...c, requests: [request] }, change, { utterances: files.utterances }).errors, [])
  process.env.COCKPIT_KEEPER = path.join(dir, 'missing')
  assert.match((await run('R9')).errors.join(), /closed_by/)
  assert.match((await run('u-4')).errors.join(), /知らせの判定/)
})

test('書く道具は同じ案件のrulings.jsonlから片付けの根拠を読む', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cowork-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, '.orca/cockpit'), { recursive: true })
  const c = example()
  c.tasks = []
  writeFileSync(path.join(dir, '.orca/cockpit.json'), JSON.stringify(c))
  const change = { owners: [{ ...closing(c), closed_by: 'R109' }] }
  assert.match((await write(dir, change, true)).errors.join(), /closed_by/)
  writeFileSync(path.join(dir, '.orca/cockpit/rulings.jsonl'), '{"id":"R109"}\n')
  assert.deepEqual((await write(dir, change)).errors, [])
})

test('片付ける操作を記録し、猶予後に案件の窓口へ送り、報告と担当の片付けを一度に書ける', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cowork-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path.join(root, '.orca'))
  const c = example()
  c.tasks = [finished(c)]
  c.main = { run_id: 'run_cowork' }
  c.applied_ops = []
  writeFileSync(path.join(root, '.orca/cockpit.json'), JSON.stringify(c))
  const text = show(c).cowork[0]!.cleanup!.text
  const input = { root, item_id: '', item_rev: 0, type: 'tidy' as const, text }
  const log = await appendOp(root, c, input)
  await assert.rejects(appendOp(root, c, input), /同じ指示が反映待ち/)
  const op = log.ops[0]!
  const at = Date.parse(op.at)
  assert.deepEqual(signalPlan(c, log, 0, at).due, [])
  const sent: string[] = []
  const result = await notifyMain(c, signalPlan(c, log, 0, at + 11000).due, async (run, _, body) => {
    sent.push(run, body)
    return { sent: true }
  })
  assert.equal(sent[0], 'run_cowork')
  assert.ok(sent[1]!.includes(text))
  assert.equal(result.lastOp, op.op_id)
  const report = { id: 'x1', kind: 'report', state: 'open', rev: 1, at: op.at, stream: 's2', title: '構成案の担当を片付けた',
    tidy_ops: [op.op_id], done: [{ what: '担当の片付け', why: '深田さんの指示', undo: '担当を立て直す' }] }
  const r = await write(root, { owners: [{ ...closing(c), closed_by: 'op:' + op.op_id }], cards: [report] })
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.next!.applied_ops, [op.op_id])
  assert.equal(show(r.next!).cowork.length, 0)
})

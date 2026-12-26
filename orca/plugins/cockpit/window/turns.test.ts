import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, statSync, readFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { derive, REPLY_LABEL } from '../src/state.ts'
import { emptyFiles, loadFiles, lockTurns } from '../src/store.ts'
import type { Orca } from './orca-cli.ts'
import { agentsIn, emptyCache, emptySnapshot, readSnapshot } from './orca-snapshot.ts'
import { observeTurns } from './turns.ts'
import type { PsAgent } from './orca-state.ts'
import { stateOf } from './state.ts'

test('担当の番を窓と帳簿と Orca の状態でそろえる', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'turns-'))
  const dir = path.join(root, 'cache')
  const old = process.env.COCKPIT_DIR
  process.env.COCKPIT_DIR = dir
  t.after(() => {
    if (old === undefined) delete process.env.COCKPIT_DIR
    else process.env.COCKPIT_DIR = old
    rmSync(root, { recursive: true, force: true })
  })
  const now = Date.now()
  const c = structuredClone(sample(now)[0]!.cockpit)
  c.streams.find((s) => s.id === 's2')!.form = 'cowork'
  c.cards = []
  c.tasks = c.tasks.filter((x) => x.stream === 's2')
  mkdirSync(path.join(root, '.orca/cockpit/live'), { recursive: true })
  writeFileSync(path.join(root, '.orca/cockpit.json'), JSON.stringify(c))
  const session = 'sess-aws'
  let last: string | null = '図を直します。'
  let calls = 0
  let base = 0
  let end = now - 1000
  const deps = (files = emptyFiles(), working = false) => ({
    dir, cache: emptyCache(), publish: () => {}, sync: async () => {}, workspaces: () => [{ root, files }],
    orca: {
      ps: async () => (base++, [{ path: root, worktreeId: 'w', agents: [] }, { path: root + '/child', worktreeId: 'child', parentWorktreeId: 'w',
        agents: [{ paneKey: 'structured-p', orcaSessionId: session, state: working ? 'working' : 'done', stateStartedAt: working ? now - 5000 : end }] }]),
      agents: async () => (base++, [{ session, kind: 'chat', state: working ? 'working' : 'done', updatedAt: end }]),
      terminals: async () => (base++, []), repos: async () => [], plugins: async () => (base++, []), runs: async () => (base++, { runs: [] }), runWorkers: async () => [],
      chatLast: async () => { calls++; return last }
    } as unknown as Orca
  })
  const check = async (name: string, waiting: boolean, expectedCalls: number, at = now - 2000, ball = 'lead') => {
    const live = path.join(root, '.orca/cockpit/live/s2.json')
    if (!ball) rmSync(live)
    else writeFileSync(live, ball === 'broken' ? '{' : JSON.stringify({ decided: '図', now: '直す', at: new Date(at).toISOString(), ball }))
    const files = await loadFiles(root, emptyFiles())
    base = calls = 0
    const job = (await stateOf(root, deps(files).orca, now)).jobs.find((j) => j.id === 's2')!
    assert.equal(base, 5, name)
    const count = calls
    const s = await readSnapshot(deps(files), emptySnapshot())
    const d = derive(files.cockpit!, files.log, [], root, { workers: agentsIn(s, root, files).workers, owners: s.owners, live: files.live }, now)
    assert.deepEqual([!!d.cowork[0]?.agent?.ask, job.label === REPLY_LABEL, job.orca.unread, job.orca.status, count],
      [waiting, waiting, waiting, waiting ? 'in-review' : 'in-progress', expectedCalls], name)
  }
  await check('開始不明', true, 0)
  const start = await readSnapshot(deps(undefined, true), emptySnapshot())
  await Promise.all([1, 2].map(() => readSnapshot(deps(), start)))
  await check('再起動後も担当の番', false, 1)
  const file = path.join(dir, 'turns.json')
  const before = statSync(file).ino
  last = 'どうしますか？'
  await check('問い', true, 1)
  last = null
  await check('読めない', true, 1)
  last = '直します。'
  await check('古い', true, 0, now - 6000)
  await check('深田さんの番', true, 0, now - 2000, 'you')
  await check('要約なし', true, 0, now - 2000, '')
  await check('読めない要約', true, 0, now - 2000, 'broken')
  assert.equal(statSync(file).ino, before)
  end++
  const missed = await readSnapshot(deps(), start)
  assert.equal(missed.ps[1]!.agents[0]!.turnStartedAt, undefined, '別のプロセスだけが間の終了を見た')
  await check('別の終了', true, 0)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {})
})

test('ロックを取れない間も、開始の読み取りは待たせない', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'turns-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const release = await lockTurns(dir)
  const rows = [{ worktreeId: 'w', path: '/w', parentWorktreeId: null, agents: [{ orcaSessionId: 'a', paneKey: 'a', state: 'working' as const, stateStartedAt: 100 }] as PsAgent[] }]
  const kept = await observeTurns(dir, rows, [])
  assert.equal(rows[0]!.agents[0]!.turnStartedAt, 100)
  assert.equal(existsSync(path.join(dir, 'turns.json')), false)
  await release()
  await kept()
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'turns.json'), 'utf8')), { a: { start: 100, state: 'working', since: 100 } })
})

test('同時に別々の会話の開始を持ち寄っても両方残し、一覧から消えた会話は除く', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'turns-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rows = (ids: string[], state: PsAgent['state'], stateStartedAt: number) => [{
    worktreeId: 'w', path: '/w', parentWorktreeId: null, agents: ids.map((id): PsAgent => ({ orcaSessionId: id, paneKey: id, state, stateStartedAt }))
  }]
  const done = () => rows(['a', 'b'], 'done', 300)
  await Promise.all(['a', 'b'].map(async (id, i) => {
    const prev = rows([id], 'working', 100 + i)
    prev[0]!.agents[0]!.turnStartedAt = 100 + i
    await (await observeTurns(dir, done(), prev))()
  }))
  const current = done()
  await (await observeTurns(dir, current, []))()
  assert.deepEqual(current[0]!.agents.map((a) => a.turnStartedAt), [100, 101])
  await (await observeTurns(dir, rows(['a'], 'done', 300), current))()
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(dir, 'turns.json'), 'utf8'))), ['a'])
})

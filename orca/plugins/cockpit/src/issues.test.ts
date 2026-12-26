import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { linkedIssue } from '../window/orca-snapshot.ts'
import { forBoard } from './delivery.ts'
import { issues } from './issues.ts'
import type { Card, Cockpit } from './model.ts'
import { boardsOf, newUi, render } from './view.ts'
import { applyChange } from './write.ts'

const url = 'https://example.backlog.jp/view/AOBA-122'
const github = 'https://github.com/acme/api/issues/767'
const now = Date.parse('2026-12-26T16:00:00+09:00')
const ledger = (sources?: string[]): Cockpit => ({
  version: 2, workspace: { name: '青葉物流｜配車アプリ' }, main: { run_id: 'run_m' },
  streams: [{ id: 's1', title: '配車', form: 'delegate' }],
  tasks: [{ id: 't1', stream: 's1', title: '一覧', phase: '実装', state: 'open', sources }], cards: []
})
function board(cockpit: Cockpit, issueUrl?: string) {
  return forBoard({ root: '/a', state: 'ok', cockpit, workers: [], archive: [], errors: [], figures: {}, log: { ops: [] }, notifiedOp: 0,
    current: { t1: 'd1' }, dispatches: { d1: { state: 'dispatched', issueUrl } } }, now)
}
const html = (c: Cockpit) => render({ boards: boardsOf([board(c)], now), panel: true, errors: [], unseen: [] }, newUi(), now, (s) => s)
const finish = (c: Cockpit) => applyChange(c, { tasks: [{ ...c.tasks[0], state: 'ok' }] }, { now })

test('orca-launch と同じ表で課題の種類・キー・URL・順序・重複を照合', () => {
  const cases = JSON.parse(readFileSync(new URL('../../../../bin/testdata/issue-links.json', import.meta.url), 'utf8'))
  for (const { name, task, stream, expected } of cases)
    assert.deepEqual(issues([...(task.sources ?? []), ...(stream.sources ?? [])]), expected, name)
})

test('両方の札を出し、親子とも課題以外とクエリは配信しない', () => {
  const c = ledger([url + '?x', github, 'docs/a'])
  c.streams[0]!.sources = ['docs/b', url + '0#c']
  const delivered = board(c).cockpit!
  assert.deepEqual(delivered.streams[0]!.sources, [url + '0'])
  assert.deepEqual(delivered.tasks[0]!.sources, [url, github])
  assert.match(html(c), />AOBA-1220<.*配車[\s\S]*>AOBA-122<.*aria-label="acme\/api#767">#767<.*一覧/)
})

test('GitHub は worker の今の Dispatch からも引き、同じ URL は1枚、照合の注意は出さない', () => {
  const row = { linkedIssue: 767, repoId: 'r', worktreeId: 'w', path: '/a/w', parentWorktreeId: 'a', agents: [] }
  const link = linkedIssue(row, [{ id: 'r', path: '/a', gitRemoteIdentity: { canonicalKey: 'github.com/acme/api' } }])
  assert.equal(link, github)
  assert.equal(linkedIssue(row, []), undefined)
  const c = ledger()
  c.tasks[0]!.worker = { task_id: 'task_x', run_id: 'run_x' }
  assert.deepEqual(board(c, link).cockpit!.tasks[0]!.sources, [github])
  c.tasks[0]!.sources = [github]
  assert.deepEqual(board(c, link).cockpit!.tasks[0]!.sources, [github])
  assert.deepEqual(finish(ledger([github])).warnings, [])
})

test('課題無しなら表示と書き込みの出力は同じ', () => {
  const c = ledger(['docs/仕様.md', 'https://example.org'])
  c.streams[0]!.sources = ['議事録']
  assert.equal(html(c), html(ledger()))
  const result = finish(c)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(result.next!.tasks[0]!.sources, c.tasks[0]!.sources)
})

test('Backlog は兄弟が済んだ時だけ求め、別の更新を通しながら日時付きの照合まで繰り返す', () => {
  const c = ledger([url])
  c.tasks.push({ ...c.tasks[0]!, id: 't2', sources: [url + '#comment'] })
  const first = finish(c)
  assert.deepEqual(first.warnings, [])
  const last = applyChange(first.next!, { tasks: [{ ...c.tasks[1], state: 'ok' }] })
  assert.equal(last.warnings.length, 1)
  assert.match(last.warnings[0]!, /AOBA-122.*処理済み.*situation.*target.*effect.*undo.*fallback/)
  const again = applyChange(last.next!, { main: { run_id: 'run_new' } })
  assert.equal(again.next!.main!.run_id, 'run_new')
  assert.deepEqual(again.warnings, last.warnings)
  const checked = (at: string) => applyChange(again.next!, { tasks: [{ ...again.next!.tasks[0], done: [{ text: 'Backlog照合 AOBA-122', at }] }] })
  assert.deepEqual(checked('不明').warnings, last.warnings)
  assert.deepEqual(checked(new Date(now).toISOString()).warnings, [])
})

test('開いている許可カードは足さず、照合だけ求める。重複の追加だけ断る', () => {
  const c = ledger([url])
  const card: Card = { id: 'p1', rev: 1, title: 'AOBA-122 を処理済みに更新しますか', kind: 'permit', state: 'open', stream: 's1', href: url,
    situation: { problem: '未更新', ask: '更新しますか' }, target: 'AOBA-122', effect: '状態を変更', undo: '元に戻す', fallback: '更新せずに待つ' }
  const r = applyChange(finish(c).next!, { cards: [card] })
  assert.deepEqual(r.errors, [])
  assert.equal(r.warnings.length, 1)
  assert.match(r.warnings[0]!, /p1.*追加しない/)
  assert.doesNotMatch(r.warnings[0]!, /1枚出す/)
  assert.match(applyChange(r.next!, { cards: [{ ...card, id: 'p2' }] }).errors.join(), /1枚にまとめる/)
  const deploy = { ...card, id: 'p3', title: 'AOBA-122 の修正を本番に出しますか', target: '本番環境', situation: { problem: '検証済み', ask: '本番に出してよいか' } }
  assert.deepEqual(applyChange(r.next!, { cards: [deploy] }).errors, [])
})

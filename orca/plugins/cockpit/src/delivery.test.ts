import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { boardReply, cardReply, forBoard } from './delivery.ts'
import { subscribe } from './feed.ts'
import type { CockpitView } from './protocol.ts'
import { boardsOf, keyOf, newUi, render, tighten } from './view.ts'

const now = Date.parse('2026-12-26T17:50:00+09:00')
const example = (root: string): CockpitView => ({
  root, state: 'ok', cockpit: sample(now)[0]!.cockpit, archive: [], log: { ops: [] }, workers: [], errors: [], figures: {}, notifiedOp: 0
})

test('同じ見本の初期表示と各カードを開いた HTML は絞り込みの前後で同じ', () => {
  for (const x of sample(now)) {
    const v = example(x.dir)
    Object.assign(v, { cockpit: x.cockpit, log: x.log, figures: { '.orca/cockpit/figures/entry.svg': x.figure } })
    const html = (view: CockpitView, sel?: string) => tighten(render({ boards: boardsOf([view], now), errors: [], unseen: [], panel: true }, { ...newUi(), sel }, now, (s) => s))
    const compact: CockpitView = JSON.parse(JSON.stringify(forBoard(v, now)))
    for (const sel of [undefined, ...x.cockpit.cards.map((card) => keyOf({ root: x.dir, card }))]) assert.equal(html(compact, sel), html(v, sel))
  }
})

test('1 MiB に近づくと理由を表示し、超えても操作を取り消す番号と別のカードを読める', () => {
  const v = example('/a')
  const card = v.cockpit!.cards.find((c) => c.id === 'r5')!
  card.title = 'あ'.repeat(319000)
  const near = boardReply(v)
  assert.ok(near.cockpit)
  assert.match(near.errors[0]!, /上限に近づいています/)
  assert.ok(Buffer.byteLength(JSON.stringify(near)) < 1024 * 1024)
  card.title = 'あ'.repeat(350000)
  v.log.ops.push({ op_id: 23, type: 'accept', item_id: 'r5', item_rev: 1, at: 'x' })
  const over = boardReply(v)
  assert.match(over.errors[0]!, /上限に近い/)
  assert.equal(over.log.ops.at(-1)?.op_id, 23)
  assert.equal(over.cockpit, undefined)
  assert.match(cardReply(v, 'r5').errors[0]!, /上限/)
  assert.equal(cardReply(v, 'd21').card?.id, 'd21')
  assert.ok(Buffer.byteLength(JSON.stringify(over)) < 8192)
})

test('バイト数が少なくても要素数と深さの上限で理由を返す', () => {
  const v = example('/a')
  Object.assign(v.cockpit!.cards[0]!, { extra: Array.from({ length: 10_001 }, () => ({})) })
  assert.match(boardReply(v).errors[0]!, /要素/)
  Object.assign(v.cockpit!.cards[0]!, { extra: JSON.parse('['.repeat(100) + ']'.repeat(100)) })
  assert.match(boardReply(v).errors[0]!, /深さ/)
})

test('request の途中の変更をまとめて取り直し、古い返事と別の案件の変更では描き直さない', async () => {
  const reads: string[] = []
  const shown: (CockpitView | undefined)[] = []
  let done!: (v: CockpitView) => void
  const first = new Promise<CockpitView>((r) => { done = r })
  const feed = subscribe(async (root) => reads.push(root) === 1 ? first : example(root), (v) => shown.push(v))
  const pending = feed.initial({ focused: '/a', boards: [], errors: [] })
  await feed.changed({ roots: ['/a'] })
  await feed.changed({ roots: ['/a'] })
  done({ ...example('/a'), errors: ['古い'] })
  await pending
  await feed.changed({ roots: ['/b'] })
  assert.deepEqual(reads, ['/a', '/a'])
  assert.deepEqual(shown.map((x) => x?.errors), [[]])
})

test('前面が変わってから古い案件の request が返っても、切り替え先だけを描く', async () => {
  const shown: (string | undefined)[] = []
  const feed = subscribe(async (root) => example(root), (v) => shown.push(v?.root))
  const pending = feed.initial({ focused: '/a', boards: [], errors: [] })
  await feed.changed({ roots: ['/b'], focused: '/b' })
  await pending
  assert.deepEqual(shown, [undefined, '/b'])
})

test('Orca の状態だけが変わったとき、案件の読み込みエラーと操作直後の版を消さない', async () => {
  let fail = true
  const shown: [number, string[]][] = []
  const feed = subscribe(async (root) => {
    if (fail) throw new Error('中断')
    return example(root)
  }, (view, errors) => shown.push([view?.log.ops.length ?? -1, errors]))
  await feed.initial({ focused: '/a', boards: [], errors: [] })
  feed.report([])
  assert.deepEqual(shown.at(-1), [-1, ['案件を読めません: 中断']])
  fail = false
  await feed.changed({ roots: ['/a'] })
  assert.deepEqual(shown.at(-1), [0, []])
  const applied = example('/a')
  applied.log.ops.push({ op_id: 1, type: 'accept', item_id: 'r5', item_rev: 1, at: 'x' })
  feed.recorded(applied)
  feed.report([])
  assert.deepEqual(shown.at(-1), [1, []])
})

test('開き直したら一覧から現在の案件を取得し、最初の一覧より先に届いた前面の変更も保つ', async () => {
  const shown: (string | undefined)[] = []
  const open = () => subscribe(async (root) => example(root), (v) => shown.push(v?.root))
  const panel = open()
  await panel.initial({ focused: '/a', boards: [], errors: [] })
  const reopened = open()
  await reopened.changed({ focused: '/b', roots: [] })
  await reopened.initial({ focused: '/a', boards: [], errors: [] })
  assert.deepEqual(shown, ['/a', undefined, '/b'])
})

test('未対応では初回の一覧を合計し、他の案件だけ変わっても全件の数を更新する', async () => {
  const totals: number[] = []
  const feed = subscribe(async (root) => ({ ...example(root), state: 'missing', cockpit: undefined }), (_, __, n) => totals.push(n))
  const boards = [2, 3].map((total) => ({ root: '/' + total, name: '案件', state: 'ok' as const, total, replies: 0, counts: {}, errors: [] }))
  await feed.initial({ focused: '/unknown', boards, errors: [] })
  await feed.changed({ roots: ['/2'], allTotal: 4 })
  assert.deepEqual(totals, [5, 4])
})

test('11 読み直しに失敗しても、読めていた案件の中身を残して理由を添える', async () => {
  const shown: { root?: string; errors: string[]; reading?: string }[] = []
  let fail = false
  const feed = subscribe(async (root) => {
    if (fail) throw Error('時間切れ')
    return example(root)
  }, (v, errors, _total, _boards, _root, reading) => shown.push({ root: v?.cockpit && v.root, errors, reading }))
  await feed.changed({ roots: ['/a'], focused: '/a' })
  fail = true
  await feed.changed({ roots: ['/a'] })
  assert.deepEqual(shown.at(-1), { root: '/a', errors: ['案件を読めません: 時間切れ'], reading: undefined })
  await feed.changed({ roots: ['/b'], focused: '/b' })
  assert.equal(shown.at(-1)?.reading, '読み込み失敗')
})

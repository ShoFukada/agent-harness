import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { compact } from './delivery.ts'
import { isNewCard, missingFields, parseCockpit, type Card, type Cockpit, type UserLog } from './model.ts'
import { report } from './report.ts'
import { derive } from './state.ts'
import { applyChange } from './write.ts'

const now = Date.parse('2026-12-26T21:00:00+09:00')
const cards: Card[] = JSON.parse(readFileSync(new URL('../fixtures/card-rewrite.json', import.meta.url), 'utf8'))
const example = (id: string) => structuredClone(cards.find((c) => c.id === id)!)
const ledger = (...cards: Card[]): Cockpit => ({
  version: 2, main: { run_id: 'run_cards' }, workspace: { name: '社内｜ハーネス' }, streams: [{ id: 's1', title: '開発環境の作り替え', form: 'delegate' }], tasks: [], cards
})
const show = (c: Cockpit, log: UserLog = { ops: [] }, archive: Card[] = []) => derive(c, log, archive, '', undefined, now)
const missing = (c: Card) => missingFields(c).map((m) => m.key)
const errors = (...cards: Card[]) => applyChange(ledger(), { cards }).errors.join('\n')

test('合意ページ第3章の6枚は書き込みと再読込を通る。手順2だけが順番待ち', () => {
  assert.equal(cards.length, 6)
  const written = applyChange(ledger(), { cards: structuredClone(cards) })
  assert.deepEqual([written.errors, written.warnings], [[], []])
  const problems: string[] = []
  const c = parseCockpit(JSON.stringify(written.next), problems)
  assert.deepEqual(problems, [])
  assert.deepEqual(c.cards, cards)
  assert.ok(c.cards.every(isNewCard))
  const r = report(c, { ops: [] }, [], undefined, 'skipped', now)
  assert.deepEqual([r.checks.missing_context, r.checks.incomplete_cards], [[], []])
  assert.equal(r.counts.total, 5)
  assert.equal(r.mine.find((x) => x.id === 'p309')!.step, `手順 1 / 2（次は：${example('p310').title}）`)
  assert.deepEqual(r.standby, [{ id: 'p310', title: example('p310').title, after_card: 'p309', step: '手順 2 / 2' }])
})

test('12/26 21時55分の11帳簿で要対応に出ていた35枚の種類と必須欄を再現し、旧カードを落とさない', () => {
  // 文・番号は保存せず、同種のカードの共通部分で確かめる。確認4枚はいずれも next が無い。
  const open: Card[] = []
  const add = (n: number, kind: Card['kind'], fields: Partial<Card>) => {
    for (let i = 0; i < n; i++) open.push({ id: 'old' + open.length, title: '旧カード', state: 'open', rev: 1, kind, ...fields })
  }
  const common = { purpose: '目的', stream: 's1', fallback: '返事までの動き' }
  const why = '理由'
  const due = '2026-12-31'
  const links = [{ label: '資料', href: 'https://example.org' }]
  add(9, 'decide', { ...common, why, links, context: { what: 'a', now: 'b', how: 'c', gain: 'd', cost: 'e' },
    options: [{ id: 'a', label: 'A', recommended: true, example: '例1' }, { id: 'b', label: 'B', example: '例2' }] })
  add(3, 'permit', { ...common, why, links, target: '対象', effect: '影響', undo: '戻し方' })
  add(5, 'permit', { purpose: '目的', manual: { where: '場所', steps: ['手順'], check: '確認' } })
  add(4, 'review', { ...common, due, request: '依頼', href: 'https://example.org', look_for: ['見る点'], evidence: ['証拠'] })
  const draft = { to: '宛先', via: 'Slack', href: 'https://example.org', text: '本文' }
  add(12, 'send', { ...common, why, draft })
  add(1, 'send', { ...common, due, draft, quote: '発言' })
  add(1, 'inbox', { quote: '原文' })
  const d = show(parseCockpit(JSON.stringify(ledger(...open))))
  assert.equal(d.total, 34)
  assert.deepEqual(new Set(d.queue.map((r) => r.card.id)), new Set(open.map((x) => x.id)))
})

test('確認の next は新規・改訂時に求め、同じ版の書き戻しは通す。送信前は発言でもよく、相談は fallback 不要', () => {
  const old = sample(now)[0]!.cockpit.cards
  const review = { ...old.find((x) => x.kind === 'review')!, stream: 's1', tasks: [] }
  assert.equal(review.next, undefined)
  assert.deepEqual(applyChange(ledger(review), { cards: [review] }).errors, [])
  assert.match(errors({ ...review, purpose: undefined }), /purpose・next.*references\/cards.md/)
  assert.match(applyChange(ledger(review), { cards: [{ ...review, rev: 2 }] }).errors.join(), /next/)
  assert.equal(errors({ ...review, next: '送信前の確認' }), '')
  const sent = old.find((x) => x.kind === 'send')!
  assert.deepEqual(missing({ ...sent, purpose: undefined, quote: '相手の発言' }), [])
  assert.ok(missing({ ...sent, purpose: undefined, quote: undefined }).includes('purpose|quote'))
  assert.deepEqual(missing({ ...old.find((x) => x.kind === 'consult')!, fallback: undefined }), [])
})

test('新しい形の境目と種類別の必須欄。空の欄は書き込めるが30分の警告を返す', () => {
  const d = example('d314')
  const first = d.options![0]!
  assert.ok(isNewCard({ ...d, situation: undefined, options: [{ ...first, what_happens: '' }] }))
  assert.ok(!isNewCard({ ...d, situation: undefined, options: [{ ...first, what_happens: undefined }] }))
  assert.deepEqual(missing({ ...d, situation: {}, options: [] }), ['situation.problem', 'situation.ask', 'options', 'options.recommended'])
  d.options![1]!.pros = '  '
  const result = applyChange(ledger(), { cards: [d] })
  assert.deepEqual(result.errors, [])
  assert.match(result.warnings.join(), /窓に出ない.*options\[1\].pros.*30 分/)
  assert.equal(show(result.next!).total, 0)
  const p = example('p312')
  assert.deepEqual(missing({ ...p, options: undefined }), [])
  assert.deepEqual(missing({ ...p, target: '', effect: '', undo: '', quote: '', context: { what: '旧', gain: '旧' } }), ['target', 'effect', 'undo', 'links|quote|request|href'])
  p.options![1]!.recommended = true
  p.options![0]!.risk_and_effort = ''
  assert.deepEqual(missing(p), ['options[0].risk_and_effort', 'options.recommended'])
  const manual = example('p309')
  for (const key of ['time', 'why_human'] as const) assert.deepEqual(missing({ ...manual, manual: { ...manual.manual, [key]: undefined } }), ['manual.' + key])
  assert.deepEqual(missing({ ...manual, stream: '', fallback: '', purpose: '' }), ['stream', 'purpose', 'fallback'])
  const stuck: Card = { id: 'x1', kind: 'stuck', state: 'open', rev: 1, title: '同期停止', stream: 's1', situation: { problem: 'ログイン切れ' }, unblock: 'ログインする', fallback: '同期を止める' }
  assert.deepEqual(missing(stuck), [])
  assert.equal(errors(stuck), '')
  assert.deepEqual(missing({ ...stuck, situation: {}, reason: '原文' }), ['situation.problem'])
})

test('新しい欄の型の誤りを断る。見分け表だけが壊れた手作業を読むときは操作と拘束を保つ', () => {
  const p = example('p309')
  const manual = { ...p.manual, targets: { columns: ['区別'], rows: [[1]] } }
  for (const patch of [{ manual }, { after_card: ['p310'] }, { situation: { problem: 1 } }, { options: [{ id: 'a', label: 'A', pros: false }] }]) {
    const result = applyChange(ledger(), { cards: [{ ...p, ...patch }] })
    assert.ok(result.errors.join().includes(Object.keys(patch)[0]! + ' の形が違う'))
  }
  const problems: string[] = []
  const c = parseCockpit(JSON.stringify({ ...ledger(), cards: [{ ...p, manual }] }), problems)
  assert.match(problems.join(), /manual/)
  assert.deepEqual(c.cards[0]!.manual, p.manual)
})

test('旧形式は新規・改訂を断り、返し・操作の取り込みと片付けは通す。判断の結果は why に書ける', () => {
  for (const kind of ['decide', 'permit', 'stuck'] as const) {
    const old: Card = { id: 'd1', title: '旧カード', state: 'open', rev: 1, kind }
    assert.match(errors(old), /前の形.*situation.problem.*references\/cards.md/)
    assert.match(applyChange(ledger(old), { cards: [{ ...old, rev: 2, title: '改訂' }] }).errors.join(), /前の形/)
    const intake = applyChange(ledger(old), { cards: [{ ...old, from_returns: ['d1-1'] }], applied_ops: [1] },
      { log: { ops: [{ op_id: 1, at: '2026-12-26', item_id: 'd1', item_rev: 1, type: 'talk' }] } })
    assert.deepEqual([intake.errors, intake.warnings], [[], []])
    assert.deepEqual(applyChange(ledger(old), { cards: [{ ...old, state: 'done' }] }).errors, [])
  }
  assert.match(errors({ ...example('p309'), manual: { where: 'Orca' } }), /manual.why_human・manual.time/)
  const d = example('d314')
  assert.match(errors({ ...d, why: '理由', compare: '表', context: {} }), /context・compare・why は廃止/)
  const done = { ...d, state: 'done' as const, why: '結果: 取り込んだ場で片付けることにした' }
  assert.deepEqual(applyChange(ledger(d), { cards: [done] }).errors, [])
  assert.equal(errors(done), '')
})

test('本文の番号は同時に書くカード・タスク・判断と照合。原文・リンク・コード・別の語は除く', () => {
  const p = example('p309')
  const c = ledger()
  c.tasks = [{ id: 't3', title: '表示を調べる', phase: '調査', stream: 's1', state: 'open' }]
  const input = { rulings: [{ id: 'R104', text: '確認して閉じる' }] }
  const run = (patch: Partial<Card>) => applyChange(c, { cards: [{ ...p, ...patch }, example('p310')] }, input).errors.join()
  const err = run({ title: '次はp310を開く', fallback: 't3とR104、R999', manual: { ...p.manual, steps: ['p310を開く'] } })
  assert.ok(err.includes('題「' + example('p310').title + '」'))
  assert.match(err, /manual.steps\[0\].*p310/)
  assert.match(err, /t3.*表示を調べる.*R104.*確認して閉じる.*R999/)
  assert.equal(run({ title: 't3.medium、p3100、p311、foo_p310、d3b2e16、`p310`、`R104`', manual: { ...p.manual, command: 'echo t3' },
    quote: 't3', request: 'p310', reason: 'R104', background: { text: '背景', quote: 'p310' }, href: './p310', links: [{ label: 'p310', href: './t3' }] }), '')
  assert.equal(run({ title: 'R7年度の予算を決める' }), '')
  const draft = { to: '担当', via: 'LINE', text: 'R104・p310', format: 'line' as const, attachments: ['確認資料.pdf'] }
  const send = { ...p, kind: 'send', manual: undefined, draft }
  const write = (attachments: unknown) => applyChange(c, { cards: [{ ...send, draft: { ...draft, attachments } }] }, { lint: { p309: { format: 'line', violations: [] } } })
  assert.deepEqual(write(draft.attachments).errors, [])
  assert.match(write([123]).errors.join(), /draft の形/)
  assert.match(write(['包括的な資料']).errors.join(), /draft.attachments\[0\].*包括的/)
})

test('旧比較表のセルと短い一語を各列で断る。新しい欄も語調を検査する', () => {
  const d = example('d313')
  const option = d.options![0]!
  for (const word of ['守れる', 'あり', '手間あり', 'なし', '無くなる', '消える', '続く', '約430行が残る', '消えることがある', '残る', 'worker 1本', '外れることがある', '切り替えのたびに確認', '約1,400行が残る']) {
    for (const key of ['pros', 'what_happens', 'risk_and_effort']) {
      const err = errors({ ...d, options: [{ ...option, [key]: word }] })
      assert.ok(err.includes(`options[0].${key} の「${word}」`), word)
    }
  }
  const p = example('p308')
  p.manual!.targets!.rows[0]![0] = 'シームレス'
  p.manual!.hold = '包括的'
  d.situation!.ask = '試しましょう'
  option.pros = 'シームレスな移行ができる'
  const err = errors(d, p)
  for (const hit of ['manual.targets.rows[0][0]「シームレス」', 'manual.hold「包括的」', 'situation.ask「しましょう」', 'options[0].pros「シームレス」']) assert.ok(err.includes(hit))
})

test('手順の解禁は窓口の確認後。控えに移した古い手順も数え、参照切れなら隠さない', () => {
  const first = example('p309')
  const second = example('p310')
  const third = { ...example('p308'), after_card: second.id }
  const log: UserLog = { ops: [{ op_id: 1, at: '2026-12-26', item_id: first.id, item_rev: 1, type: 'sent' }] }
  const c = ledger(third, second, first)
  assert.equal(show(c).total, 1)
  assert.equal(show(c, log).total, 0)
  assert.equal(show(c, log).standby.length, 2)
  first.state = 'done'
  first.resolved_at = '2026-10-01'
  const next = show(c, log)
  assert.deepEqual(next.queue.map((r) => r.step), [`手順 2 / 3（次は：${third.title}）`])
  const slim = compact(ledger(second, third), [first], now)
  assert.equal(show(slim.cockpit!, log, slim.archive).queue[0]!.step, next.queue[0]!.step)
  assert.deepEqual(applyChange(ledger(), { cards: [second] }, { archive: [first] }).errors, [])
  assert.equal(show(ledger(second)).total, 1)
  assert.match(errors(second), /after_card.*無い/)
  assert.match(errors({ ...second, after_card: second.id }), /自分自身/)
  assert.match(errors({ ...first, state: 'open', after_card: third.id }, second, third), /輪になる/)
})

test('順番待ちは欠けている欄を報告し、要対応・件数・期限超過・タスクの深田さん待ちには入れない', () => {
  const second = { ...example('p310'), due: '2026-12-01', fallback: '', tasks: ['t1'] }
  const c = ledger(example('p309'), second)
  c.tasks = [{ id: 't1', title: '反映する', phase: '反映', stream: 's1', state: 'open' }]
  const r = report(c, { ops: [] }, [], undefined, 'skipped', now)
  assert.deepEqual([r.counts.total, r.counts.permit, r.jobs[0]!.label, r.overdue], [1, 1, '私待ち 1 件', []])
  assert.ok(r.tasks[0]!.label.includes('順番待ち（「' + example('p309').title + '」'))
  assert.deepEqual(r.standby.map((x) => x.id), [second.id])
  assert.deepEqual(r.checks.incomplete_cards, [{ id: second.id, missing: ['fallback'] }])
})

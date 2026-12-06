import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { legacyWait, overlay, parseCockpit, waitMet, requestCards, stageOf, taskSig, type Card, type Cockpit, type Ruling, type TaskSeen, type UserLog } from './model.ts'
import type { AgentRow, OwnerLive, QuestionFact } from './protocol.ts'
import { bucketOf, fmtDate, tokyoDay, tokyoStart } from './dates.ts'
import { NAME_MAX, ownerName, streamName, workerName, workspaceNameOk, WORKSPACE_NAME_FORM } from './names.ts'
import { ORCA_STATUS, report } from './report.ts'
import { lookupTerms, matchRulings } from './rulings-lookup.ts'
import { permitTitle, byUrgency, coworkIdle, coworkSessions, derive, judgeTasks, streamBasis, statusFallback, lastParagraph, waitLabel, REPLY_LABEL, routeProblem, type OrcaFacts, type Row } from './state.ts'
import { unreflectedReturns } from './unreflected.ts'
import { emptyFiles, loadFiles, parseAskMemo, parseRulings } from './store.ts'
import { chatHandles, liveChats, type RunWorker } from '../window/orca-state.ts'
import { orcaFacts } from '../window/state.ts'

const NOW = Date.parse('2026-11-21T10:00:00+09:00')
const ws = (n: number) => {
  const w = structuredClone(sample(NOW)[n]!)
  w.cockpit = parseCockpit(JSON.stringify(w.cockpit))
  return w
}
const agent = (over: Partial<AgentRow>): AgentRow => ({ terminalId: 'term_x', title: 'x', agent: 'claude', state: 'working', since: NOW - 25 * 60_000, ...over })

test('私の番は期限順の 1 列。件数は送る前・決める・見て・許す・詰まりの 5 種類だけで、相談は並べるが数えず、届いた・報告も数えない', () => {
  const w = ws(0)
  const d = derive(w.cockpit, w.log, [], '/a', undefined, NOW)
  assert.deepEqual(d.queue.map((r) => r.card.id), ['d22', 'd21', 'r5', 'c4', 'i3'])
  assert.equal(d.total, 3)
  assert.equal(d.counts.consult, 1)
  assert.equal(d.counts.inbox, 1)
  assert.deepEqual(d.talking.map((r) => r.card.id), [])
  assert.deepEqual(d.waiting.map((r) => r.card.id), ['w1'])
  assert.deepEqual(d.closed.map((r) => r.card.id), ['d19'])
})

test('期限の区切り: 詰まりは期限に関係なく先頭、過ぎたら期限切れ、今日・明日・今週・それより先・期限なし', () => {
  const at = (h: number) => new Date(NOW + h * 3_600_000).toISOString()
  assert.equal(bucketOf(at(-1), NOW, 'stuck'), 'stuck')
  assert.equal(bucketOf(at(-1), NOW), 'over')
  assert.equal(bucketOf(at(2), NOW), 'today')
  assert.equal(bucketOf(at(24), NOW), 'tomorrow')
  assert.equal(bucketOf(at(72), NOW), 'week')
  assert.equal(bucketOf(at(24 * 10), NOW), 'later')
  assert.equal(bucketOf(undefined, NOW), 'none')
})

test('Orca で止まった worker は詰まりの行になり、仕事の名前（サイドバーと同じ）・理由・答えれば進むかを出す', () => {
  const w = ws(2)
  const d = derive(w.cockpit, w.log, [], '/h', { workers: [agent({ terminalId: 'term_h_w1', state: 'blocked', stop: 'blocked', task: 'u1' })] }, NOW)
  const stuck = d.queue[0]!
  assert.equal(stuck.card.kind, 'stuck')
  assert.equal(stuck.card.title, '「ログ集計の見直し」が許可待ち')
  assert.equal(stuck.card.answerable, true)
  assert.equal(stuck.agent?.terminalId, 'term_h_w1')
  assert.equal(d.counts.stuck, 1)
  const dead = derive(w.cockpit, w.log, [], '/h', { workers: [agent({ stop: 'dead', task: 'u1' })] }, NOW).queue[0]!
  assert.equal(dead.card.answerable, false)
})

test('担当が書いた詰まりと同じ仕事の worker は、詰まりを 2 つ出さない（タスクでも担当の端末でも引く）', () => {
  const w = ws(1)
  const d = derive(w.cockpit, w.log, [], '/k', { workers: [agent({ terminalId: 'term_konan_w2', state: 'waiting', stop: 'waiting' })] }, NOW)
  assert.deepEqual(d.queue.filter((r) => r.card.kind === 'stuck').map((r) => r.card.id), ['k9'])
})

test('話す相手: カードの仕事に担当がいれば担当（チャットか端末）、いなければ案件の窓口', () => {
  const w = ws(0)
  const d = derive(w.cockpit, w.log, [], '/a', { workers: [], owners: [{ session: 'sess-aws', kind: 'chat', state: 'working' }] }, NOW)
  const by = (id: string) => [...d.queue, ...d.talking].find((r) => r.card.id === id)!.owner
  assert.deepEqual([by('d21').title, by('d21').how, by('d21').state], ['AWS 構成案', 'chat', 'working'])
  assert.deepEqual([by('r5').title, by('r5').how, by('r5').terminal], ['配車画面の改修', 'terminal', 'term_aoba_w1'])
  assert.deepEqual([by('d22').title, by('d22').how, by('d22').terminal], ['窓口', 'main', 'term_aoba_main'])
})

test('案件の今: 仕事ごとに 私待ち・止まっている・作業中・顧客待ち・未着手・済 を決め、私待ちを先にする', () => {
  const w = ws(0)
  const d = derive(w.cockpit, w.log, [], '/a', undefined, NOW)
  assert.deepEqual(d.jobs.map((j) => [j.title, j.state]), [['配車画面の改修', 'mine'], ['AWS 構成案', 'mine'], ['定例と議事録', 'mine'], ['外部 API の繋ぎ込み', 'customer']])
  assert.equal(d.jobs[3]!.label, '田中さんの返事待ち')
  assert.equal(d.jobs[0]!.next, 'レビューの指摘を直して stg に出す')
})

test('サイドバーの状態は案件の今と同じ判定: 私待ちは in-review と未読の印、作業中は in-progress、済は completed', () => {
  assert.equal(ORCA_STATUS.mine, 'in-review')
  assert.equal(ORCA_STATUS.working, 'in-progress')
  assert.equal(ORCA_STATUS.done, 'completed')
  const w = ws(0)
  const r = report(w.cockpit, w.log, [], undefined, 'skipped', NOW)
  assert.deepEqual(r.jobs[0]!.orca, { display_name: '配車画面の改修', status: 'in-review', unread: true })
  assert.deepEqual(r.jobs[3]!.orca, { display_name: '外部 API の繋ぎ込み', status: 'in-progress', unread: false })
})

test('hook が読む検査: 取り消しの猶予を過ぎて窓口が反映していない整理・棚卸しの指示（Stop の hook が差し戻す。t163）', () => {
  const w = ws(0)
  const at = (sec: number) => new Date(NOW - sec * 1000).toISOString()
  const tidy = (op_id: number, sec: number) => ({ op_id, at: at(sec), item_id: '', item_rev: 0, type: 'tidy' as const, text: `指示 ${op_id}` })
  const log: UserLog = { ops: [tidy(91, 3600), tidy(92, 3600), tidy(93, 3600), { op_id: 94, at: at(3590), item_id: '', item_rev: 0, type: 'undo', undo_of: 93 }, tidy(95, 5)] }
  const r = report({ ...w.cockpit, applied_ops: [...(w.cockpit.applied_ops ?? []), 92] }, log, [], undefined, 'skipped', NOW)
  assert.deepEqual(r.checks.unapplied_tidy, [91], '反映した 92・取り消した 93・猶予の中の 95 は出さない')
})

test('hook が読む全体の 1 行と検査: 催促の日を過ぎた顧客待ち・つながらないカード・長すぎる名前・push の確認', () => {
  const w = ws(0)
  const c: Cockpit = { ...w.cockpit, streams: [...w.cockpit.streams, { id: 's9', title: 'あ'.repeat(NAME_MAX + 1) }], tasks: [...w.cockpit.tasks, { id: 't9', stream: 's9', phase: '実装', title: 'x', state: 'run' }] }
  const r = report(c, w.log, [], undefined, 'skipped', NOW)
  assert.equal(r.overview, '全体: 私の番 3 件（判断 1・送信前 1・確認 1）・話し中 0・顧客待ち 1・動いている worker 0')
  assert.deepEqual(r.checks.remind_due, ['w1'])
  assert.deepEqual(r.checks.long_names, [`s9（${NAME_MAX + 1} 字）`])
  assert.equal(r.next?.id, 'd22')
  assert.deepEqual(r.overdue, ['d22'])
  const h = ws(2)
  for (const x of h.cockpit.cards) if (x.id !== 'r8') delete x.stream
  const hr = report(h.cockpit, h.log, [], undefined, 'skipped', NOW)
  assert.deepEqual(hr.checks.orphan_cards, ['p9', 'r9', 'd30', 'd28'])
  assert.equal(hr.checks.push_check, false)
})

test('経路が読めていない: 失敗・まだ読んでいない・既定 2 時間より古い', () => {
  assert.equal(routeProblem({ id: 's', label: 'Slack', read_at: new Date(NOW - 60_000).toISOString() }, NOW), undefined)
  assert.match(routeProblem({ id: 't', label: 'Teams', read_at: new Date(NOW - 5 * 3_600_000).toISOString() }, NOW)!, /から読めていない/)
  assert.equal(routeProblem({ id: 'm', label: 'メール' }, NOW), 'メール: まだ読んでいない')
  assert.equal(routeProblem({ id: 'm', label: 'メール', error: 'ログイン切れ' }, NOW), 'メール: ログイン切れ')
})

test('Dispatch で落ちた・Orca に見つからない worker は、端末が消えていても詰まりの票にする。worker_done を返したら取り込み待ち', () => {
  const w = ws(0)
  const dead = derive(w.cockpit, w.log, [], '/a', { workers: [], dispatches: { ctx_aoba_list: { state: 'dispatched', liveness: 'exited' } } }, NOW)
  const s = dead.queue.find((r) => r.card.id === '#dispatch:t1')!
  assert.equal(s.card.title, '「配車画面の改修」が落ちた')
  assert.equal(s.card.answerable, false)
  const gone = derive(w.cockpit, w.log, [], '/a', { workers: [], dispatches: {} }, NOW)
  assert.equal(gone.queue.find((r) => r.card.id === '#dispatch:t1')!.card.title, '「配車画面の改修」が Orca に見つからない')
  const done = derive(w.cockpit, w.log, [], '/a', { workers: [], dispatches: { ctx_aoba_list: { state: 'succeeded', settledAt: NOW - 60_000 } } }, NOW)
  assert.equal(done.tasks.get('t1')!.why, 'intake')
  assert.ok(!done.queue.some((r) => r.card.kind === 'stuck'))
})

test('担当の受け取りがタスクの worker にある古い帳簿（t159）: Dispatch のチャットが同じ仕事の開いた担当なら、worker の停止・取り込み待ちにせず担当が受け持つと出す', () => {
  const w = ws(0)
  const o2 = w.cockpit.owners!.find((o) => o.id === 'o2')!
  o2.session = 'sess-lead'
  // 担当がターンを終えて Dispatch が exited になっても、worker が落ちたとは出さない（窓と整理が担当を止まった worker と読まないため）。
  const lead = derive(w.cockpit, w.log, [], '/a', { workers: [], dispatches: { ctx_aoba_list: { state: 'ready', liveness: 'exited', session: 'sess-lead' } } }, NOW)
  assert.ok(!lead.queue.some((r) => r.card.id === '#dispatch:t1'))
  assert.equal(lead.tasks.get('t1')!.label, '担当「配車画面の改修」が受け持つ')
  // 担当の行に受け取りを書いた帳簿も同じ（Orca を読めなくても決まる）。
  o2.session = undefined
  o2.worker = { run_id: 'run_l', task_id: 'task_aoba_list' }
  assert.equal(derive(w.cockpit, w.log, [], '/a', { workers: [], dispatches: {} }, NOW).tasks.get('t1')!.label, '担当「配車画面の改修」が受け持つ')
  // 担当と照合できない worker のタスクは、Orca を読めないときも担当の名前を出さない（Astra 中 3）。
  o2.worker = { run_id: 'run_l', task_id: 'task_lead' }
  assert.equal(derive(w.cockpit, w.log, [], '/a', undefined, NOW).tasks.get('t1')!.label, 'worker に任せている')
  // 別のチャットの Dispatch（担当でない worker）は、今までどおり落ちたと出す。
  o2.worker = undefined
  o2.session = 'sess-lead'
  const other = derive(w.cockpit, w.log, [], '/a', { workers: [], dispatches: { ctx_aoba_list: { state: 'ready', liveness: 'exited', session: 'sess-worker' } } }, NOW)
  assert.equal(other.queue.find((r) => r.card.id === '#dispatch:t1')!.card.title, '「配車画面の改修」が落ちた')
})

test('hook が読む検査: 一時フォルダのままの成果物。タスクの待ちはカードと wait から決まり、手書きの state は読み替える（R204）', () => {
  const c: Cockpit = {
    version: 2, workspace: { name: 'x' }, streams: [{ id: 's1', title: '仕事' }],
    tasks: [
      { id: 't1', stream: 's1', phase: '実装', title: 'a', state: 'stop' },
      { id: 't2', stream: 's1', phase: '実装', title: 'b', state: 'stop' },
      { id: 't3', stream: 's1', phase: '実装', title: 'c', state: 'wait', waiting_on: '顧客' },
      { id: 't4', stream: 's1', phase: '実装', title: 'd', state: 'wait' },
      { id: 't5', stream: 's1', phase: '実装', title: 'e', state: 'run' },
      { id: 't6', stream: 's1', phase: '実装', title: 'f', state: 'wait' },
      { id: 't7', stream: 's1', phase: '実装', title: 'g', state: 'stop' }
    ],
    cards: [
      { id: 'd1', rev: 1, kind: 'decide', title: 'd1', state: 'open', stream: 's1', tasks: ['t2'] },
      { id: 'd0', rev: 1, kind: 'decide', title: 'd0', state: 'done', stream: 's1', tasks: ['t1'] },
      { id: 'a1', rev: 1, kind: 'report', title: 'a1', state: 'open', stream: 's1', tasks: ['t4'], href: '/private/tmp/claude-501/x/page.html' },
      { id: 'a2', rev: 1, kind: 'review', title: 'a2', state: 'open', stream: 's1', links: [{ label: '比較', href: 'file:///tmp/cmp.html' }] },
      { id: 'a3', rev: 1, kind: 'review', title: 'a3', state: 'open', stream: 's1', href: 'https://claude.ai/artifact/abc' },
      { id: 'a4', rev: 1, kind: 'review', title: 'a4', state: 'done', stream: 's1', href: '/tmp/old.html' },
      // Gemini の窓口・担当が渡す手元の HTML（~/orca-pages）は消えない置き場所なので、一時フォルダとして拾わない（R252）。
      { id: 'a5', rev: 1, kind: 'report', title: 'a5', state: 'open', stream: 's1', tasks: ['t4'], href: '/Users/fukada/orca-pages/agent-harness/w5.html', links: [{ label: '比較', href: 'file:///Users/fukada/orca-pages/agent-harness/cmp.html' }] },
      // 送ったあと顧客の返事を待つカードが指すタスクは、外の相手を待っているので名指ししない
      { id: 'w1', rev: 1, kind: 'send', title: 'w1', state: 'waiting', stream: 's1', tasks: ['t6'], awaiting: { who: '田中さん', what: '回答', since: '2026-11-20T10:00:00+09:00' } },
      // 担当と話し始めたカードも私の番に残る（R46）ので、それが指すタスクは名指ししない
      { id: 'd2', rev: 1, kind: 'decide', title: 'd2', state: 'open', stream: 's1', tasks: ['t7'] }
    ]
  }
  const r = report(parseCockpit(JSON.stringify(c)), { ops: [{ op_id: 1, at: '2026-11-21T09:00:00+09:00', item_id: 'd2', item_rev: 1, type: 'talk' }] }, [], undefined, 'skipped', NOW)
  assert.deepEqual(r.checks.local_deliverables, ['a1', 'a2'])
  // 閉じた判断の待ちは解け（t1）、報告は待ちにならない（t4）。手書きの stop・wait は事実が無ければ着手できる、と出す（どこからも指されない待ちが残らない）
  assert.deepEqual(r.tasks.map((t) => [t.id, t.state, t.label]), [
    ['t1', 'run', '着手できる'], ['t2', 'wait', '深田さんの判断待ち（d1）'], ['t3', 'wait', '顧客の返事待ち（返事）'], ['t4', 'run', '着手できる'],
    ['t5', 'run', '着手できる'], ['t6', 'wait', '田中さんの返事待ち（回答）'], ['t7', 'wait', '深田さんと協議中（d2）']
  ])
  // 必須の欄が欠けたカードは私の番に出さず、窓口に名指しする。
  assert.deepEqual(r.mine, [])
  assert.deepEqual(r.checks.incomplete_cards.map((x) => x.id), ['d1', 'a2', 'a3', 'd2'])
  assert.ok(r.checks.incomplete_cards[0]!.missing.includes('context.what'))
})

test('checks: 手作業を頼むのに、打つコマンドも手順も書いていない許す（manual）を名指しする', () => {
  const w = ws(1)
  const p7 = w.cockpit.cards.find((c) => c.id === 'p7')!
  p7.manual = { where: 'ターミナル', steps: [' '] }
  assert.deepEqual(report(w.cockpit, w.log, [], undefined, 'skipped', NOW).checks.empty_manual, ['p7'])
  p7.manual = { command: 'sudo darwin-rebuild switch --flake ~/.config/nix-darwin' }
  assert.deepEqual(report(w.cockpit, w.log, [], undefined, 'skipped', NOW).checks.empty_manual, [])
})

test('必須の欄が欠けたカードは要対応に出さず、出てから 30 分たっても欠けたままなら「抜けている」に出す（at が無ければ最初に見つけた時刻）', () => {
  const h = ws(2)
  const at = (min: number) => new Date(NOW - min * 60_000).toISOString()
  for (const x of h.cockpit.cards) delete x.fallback
  delete h.cockpit.cards.find((x) => x.id === 'r8')!.evidence
  h.cockpit.cards.find((x) => x.id === 'd28')!.at = at(10)
  delete h.cockpit.cards.find((x) => x.id === 'p9')!.at
  const d = derive(h.cockpit, h.log, [], '/h', undefined, NOW, { firstSeen: { p9: at(45) } })
  assert.deepEqual(d.queue.map((r) => r.card.id), [])
  assert.deepEqual(d.incomplete.map((g) => g.id).sort(), ['d28', 'd30', 'p9', 'r8', 'r9'])
  assert.deepEqual(d.gaps.map((g) => g.id).sort(), ['d30', 'p9', 'r8', 'r9'])
  assert.ok(d.gaps.find((g) => g.id === 'r8')!.missing.includes('確認した結果'))
})

test('依頼の帳簿: 移し替えの前は全部古い行。古い行は書かれた state、新しい行は済の条件と証拠から 受付・進行中・確認待ち・済 を決める', () => {
  const w = ws(0)
  const base = { at: '2026-11-21T09:00:00+09:00', title: '依頼' }
  w.cockpit.requests = [
    { id: 'r1', ...base, state: 'done', tasks: ['t4'] },
    { id: 'r2', ...base, state: 'open', tasks: ['t1'] }
  ]
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', undefined, NOW).requests.map((r) => [r.req.id, r.state, r.legacy]), [['r1', '済', true], ['r2', '進行中', true]])
  // 移し替えたあと（intake がある）は、legacy の無い行に発言と済の条件が要る。
  w.cockpit.intake = { through: '' }
  const u = [{ id: 'u1', quote: '一覧を直して' }]
  w.cockpit.requests = [
    { id: 'r1', ...base, legacy: true, state: 'open' },
    { id: 'r3', ...base },
    { id: 'r4', ...base, utterances: u, kind: 'work', done_when: ['PR がマージされる'] },
    { id: 'r5', ...base, utterances: u, kind: 'work', done_when: ['PR がマージされる'], tasks: ['t1'] },
    { id: 'r6', ...base, utterances: u, kind: 'work', done_when: ['PR がマージされる'], evidence: [{ when: 1, kind: 'pr', ref: 'https://github.com/x/y/pull/1' }] },
    { id: 'r7', ...base, utterances: u, kind: 'work', done_when: ['見てもらう'], check: true, evidence: [{ when: 1, kind: 'url', ref: 'https://example.com' }] },
    { id: 'r8', ...base, utterances: u, kind: 'work', done_when: ['見てもらう'], check: true, evidence: [{ when: 1, kind: 'url', ref: 'https://example.com' }, { when: 1, kind: 'op', ref: '7', card: 'r5', rev: 1 }] },
    { id: 'r9', ...base, utterances: u, kind: 'question', done_when: ['答える'], evidence: [{ when: 1, kind: 'url', ref: 'https://example.com' }] }
  ]
  const log = { ops: [...w.log.ops, { op_id: 7, at: '2026-11-21T09:30:00+09:00', item_id: 'r5', item_rev: 1, type: 'accept' as const }] }
  const states = () => Object.fromEntries(derive(w.cockpit, log, [], '/a', undefined, NOW).requests.map((r) => [r.req.id, r.state]))
  assert.deepEqual(states(), { r1: '受付', r3: '受付', r4: '受付', r5: '進行中', r6: '済', r7: '確認待ち', r8: '済', r9: '進行中' })
  // 成果物を改訂して見てのカードの rev を上げたら、古い版への「これでよい」は効かない。
  w.cockpit.cards.find((x) => x.id === 'r5')!.rev = 2
  assert.equal(states().r8, '確認待ち')
  // 「これでよい」を取り消しても効かない。
  w.cockpit.cards.find((x) => x.id === 'r5')!.rev = 1
  log.ops.push({ op_id: 8, at: '2026-11-21T09:31:00+09:00', item_id: 'r5', item_rev: 1, type: 'undo', undo_of: 7 } as never)
  assert.equal(states().r8, '確認待ち')
  const r = report(w.cockpit, log, [], undefined, 'skipped', NOW)
  assert.deepEqual(r.checks.incomplete_requests, [{ id: 'r3', missing: ['発言（utterances）か出典（source）', '済の条件（done_when）', '種類（kind）'] }])
})

test('発言の仕分け: through より後の発言と、checked_through より後で依頼にも none にも結ばれていない発言を出す。id の無い行は見ない', () => {
  const w = ws(0)
  const u = (id: string | undefined, min: number) => ({ id, at: new Date(NOW - min * 60_000).toISOString(), prompt: `発言 ${id}` })
  const utterances = [u(undefined, 300), u('u1', 120), u('u2', 90), u('u3', 60), u('u4', 5)]
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', undefined, NOW, { utterances }).unsorted, [])
  w.cockpit.intake = { through: 'u3', none: ['u2'], checked_through: 'u1' }
  w.cockpit.requests = []
  const d = derive(w.cockpit, w.log, [], '/a', undefined, NOW, { utterances })
  assert.deepEqual(d.unsorted.map((g) => g.id), ['u3', 'u4'])
  // 30 分の猶予を過ぎたもの（u3）だけが「抜けている」に出る。
  assert.deepEqual(d.gaps.map((g) => g.id), ['u3'])
  w.cockpit.requests = [{ id: 'q1', at: '', title: '', utterances: [{ id: 'u3', quote: '' }], kind: 'work', done_when: ['x'] }]
  assert.deepEqual(report(w.cockpit, w.log, [], undefined, 'skipped', NOW, undefined, { utterances }).checks.unsorted, ['u4'])
})

test('発言の仕分け: 相談・質問の返しで反映された発言（判断の記録の from_return・依頼の from_return）は仕分け済み。反映されていない返しの発言は残す（追加 32）', () => {
  const w = ws(0)
  const u = (id: string) => ({ id, at: new Date(NOW - 60 * 60_000).toISOString(), prompt: `発言 ${id}` })
  const utterances = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map(u)
  w.cockpit.intake = { through: 'u1', none: ['u1'] }
  w.cockpit.requests = [{ id: 'q1', at: '', title: '', from_return: 'd1-2', source: { at: '', quote: '' }, kind: 'work', done_when: ['x'] }]
  const consults = [{ card: 'd1', path: '/a/.orca/consult/d1.md', returnsPath: '/a/.orca/consult/d1.returns.jsonl', returns: [
    { return_id: 'd1-1', decisions: [{ text: '図はこのまま', quote: 'このままで', utterance: 'u2' }], requests: [{ quote: '資料も直して', utterance: 'u3' }] },
    { return_id: 'd1-2', requests: [{ quote: '一覧も', utterance: 'u4' }] },
    { return_id: 'd1-3', decisions: [{ text: 'まだ', quote: 'まだ', utterance: 'u5' }] }
  ] }]
  const asks = [{ id: 'ask1', path: '', returnsPath: '', entries: [], answers: 1, returns: [{ return_id: 'ask1-1', decisions: [{ text: '本番は来週', utterance: 'u6' }] }] }]
  const rulings = [{ id: 'R1', from_return: 'd1-1' }, { id: 'R2', from_return: 'ask1-1' }]
  const opts = { utterances, rulings, consults, asks }
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', undefined, NOW, opts).unsorted.map((g) => g.id), ['u3', 'u5'])
  assert.deepEqual(report(w.cockpit, w.log, [], undefined, 'skipped', NOW, undefined, opts).checks.unsorted, ['u3', 'u5'])
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', undefined, NOW, { utterances, returned: ['u2', 'u3', 'u4', 'u5', 'u6'] }).unsorted, [])
})

test('タスクの今の Dispatch は Run の続きをたどった先（current）。手書きの run のまま Orca のタスクが終わったもの・仕事の無いもの・工程の外・長い題・形の無い仕事を名指しする', () => {
  const w = ws(0)
  const c = w.cockpit
  c.tasks[0]!.worker = { task_id: 'task_a', run_id: 'run_a' }
  c.tasks.push({ id: 't8', stream: 'sX', phase: '受入', title: 'あ'.repeat(NAME_MAX + 1), state: 'idle' })
  c.streams[0]!.form = 'delegate'
  const facts = { workers: [], dispatches: { ctx_2: { state: 'succeeded', settledAt: NOW - 3_600_000, taskStatus: 'completed' } }, current: { t1: 'ctx_2' } }
  const r = report(c, w.log, [], facts, 'ok', NOW)
  assert.equal(r.tasks.find((t) => t.id === 't1')!.from, 'intake')
  assert.equal(r.tasks.find((t) => t.id === 't1')!.dispatch, 'ctx_2')
  assert.equal(r.tasks.find((t) => t.id === 't8')!.dispatch, null)
  assert.deepEqual(r.checks.stale_tasks, ['t1'])
  assert.deepEqual(r.checks.loose_tasks, ['t8'])
  assert.deepEqual(r.checks.unknown_phase, ['t8（受入）'])
  assert.deepEqual(r.checks.long_names, [`t8（${NAME_MAX + 4} 字）`], 'worker の名前は「作業｜」も数える（R146）')
  assert.deepEqual(r.checks.no_form.sort(), ['s2', 's3', 's4'])
  // 続きを引けていない（current に無い）run_id だけの記録は、Orca に見つからない扱い。
  assert.equal(report(c, w.log, [], { workers: [], dispatches: {} }, 'ok', NOW).tasks.find((t) => t.id === 't1')!.from, 'missing')
})

test('結んだカードが全部閉じたのに済でないタスクを stale_tasks に理由つきで出す。開いたカード・待つ理由・動いている worker があれば出さない（t208）', () => {
  const STALE = 't2（結んだカードが全部閉じた）'
  const w = ws(0)
  const c = w.cockpit
  const closed = (r: ReturnType<typeof report>) => r.checks.stale_tasks.filter((x) => x.includes('結んだカード'))
  assert.deepEqual(closed(report(c, w.log, [], undefined, 'skipped', NOW)), [], 'カードを結んでいないタスクは出さない')

  // d19（済）と、帳簿から退いたカードだけを結んだ t2 は出る。
  c.cards.find((x) => x.id === 'd19')!.tasks = ['t2']
  const gone: Card = { id: 'v7', rev: 1, kind: 'review', title: '見てもらったページ', state: 'done', tasks: ['t2'], resolved_at: '2026-11-20T10:00:00+09:00' }
  assert.deepEqual(closed(report(c, w.log, [gone], undefined, 'skipped', NOW)), [STALE])
  assert.deepEqual(closed(report(c, w.log, [gone], { workers: [], dispatches: {} }, 'ok', NOW)), [STALE], 'worker の無いタスクは Orca を読んでも同じ')

  // 1 枚でも開いていれば出さない。届いた（i3）のようにタスクの今を決めないカードでも、開いていれば済んでいない印として見る。
  for (const id of ['d21', 'i3']) {
    c.cards.find((x) => x.id === id)!.tasks = ['t2']
    assert.deepEqual(closed(report(c, w.log, [gone], undefined, 'skipped', NOW)), [], id)
    c.cards.find((x) => x.id === id)!.tasks = undefined
  }

  // 待つ理由（解けていない wait・済んでいない after・日付の待ち）のあるタスクは出さない。t3 は田中さんの返事待ち。
  c.cards.find((x) => x.id === 'd19')!.tasks = ['t2', 't3']
  c.tasks.push({ id: 't9', stream: 's2', phase: '設計', title: '後の作業', state: 'open', after: ['t2'] })
  c.tasks.push({ id: 't10', stream: 's2', phase: '設計', title: '日が来たら確かめる', state: 'open', wait: { kind: 'date', on: '2026-11-20', what: '通知が出たか' } })
  gone.tasks = ['t2', 't9', 't10']
  assert.deepEqual(closed(report(c, w.log, [gone], undefined, 'skipped', NOW)), [STALE])

  // worker が動いているタスクは出さない。Orca を読んでいない（--files）ときも、worker の記録があれば言い切らない。
  gone.tasks = ['t2', 't1']
  const facts = (state: string): OrcaFacts => ({ workers: [], dispatches: { ctx_aoba_list: { state } } })
  assert.deepEqual(closed(report(c, w.log, [gone], facts('dispatched'), 'ok', NOW)), [STALE])
  assert.deepEqual(closed(report(c, w.log, [gone], undefined, 'skipped', NOW)), [STALE])
  assert.deepEqual(closed(report(c, w.log, [gone], facts('failed'), 'ok', NOW)), [STALE], '止まった worker は停止の票で拾う')
  // 担当の受け取り（同じ仕事の開いた担当）として読む worker は、Dispatch が終わっていれば出す。
  c.owners = [{ id: 'o1', stream: 's1', title: '一覧の担当', state: 'open', worker: { task_id: 'task_aoba_list' } }]
  assert.deepEqual(closed(report(c, w.log, [gone], facts('dispatched'), 'ok', NOW)), [STALE], '担当が動いていれば出さない')
  assert.deepEqual(closed(report(c, w.log, [gone], facts('stopped'), 'ok', NOW)), ['t1（結んだカードが全部閉じた）', STALE])
})

test('カードの相談がチャット（orca_session_id:…）でも、開いているあいだ話し中、閉じたら外す。片付いたカードに残るチャットを stale_consults に出す（追加 30）', async () => {
  const w = ws(0)
  const talk = (op_id: number, item_id: string, item_rev: number, terminal: string) => ({ op_id, at: '2026-11-21T09:50:00+09:00', item_id, item_rev, type: 'talk' as const, terminal })
  const log = { ops: [...w.log.ops, talk(5, 'd22', 2, 'orca_session_id:c22'), talk(6, 'd19', 1, 'orca_session_id:c19'), talk(7, 'd21', 1, 'term_c21')] }
  const asked: string[] = []
  const open = (alive: string[], broken: string[] = []) => async (h: string) => {
    asked.push(h)
    if (broken.includes(h)) throw new Error('orca が失敗しました')
    return alive.includes(h)
  }
  const factsOf = async (alive: string[], broken: string[] = []) =>
    (await orcaFacts('/ws', w.cockpit, async () => [], async () => [{ handle: 'term_c21', tabId: 't', leafId: 'c21' }], async () => null, undefined, undefined, { handles: chatHandles(log.ops), open: open(alive, broken) })).facts
  const live = report(w.cockpit, log, [], await factsOf(['orca_session_id:c22', 'orca_session_id:c19']), 'ok', NOW)
  assert.deepEqual(live.talking.map((x) => [x.id, x.with]), [['d22', 'カードの相談'], ['d21', 'カードの相談']])
  assert.deepEqual(live.checks.stale_consults, [{ id: 'd19', terminal: 'orca_session_id:c19' }])
  const closed = report(w.cockpit, log, [], await factsOf([]), 'ok', NOW)
  assert.deepEqual(closed.talking.map((x) => x.id), ['d21'], 'チャットが閉じたら話し中を外す。端末の相談は今どおり')
  assert.deepEqual(closed.checks.stale_consults, [])
  // 確かめられなかったチャットは閉じたと言い切らない。
  const unknown = report(w.cockpit, log, [], await factsOf([], ['orca_session_id:c22']), 'ok', NOW)
  assert.deepEqual(unknown.talking.map((x) => x.id), ['d22', 'd21'])
  // 閉じたと分かったチャットは問い合わせ直さない。
  const gone = new Set<string>()
  asked.length = 0
  assert.deepEqual(await liveChats(['orca_session_id:c22', 'orca_session_id:c19'], open(['orca_session_id:c22']), gone), ['orca_session_id:c22'])
  assert.deepEqual(await liveChats(['orca_session_id:c22', 'orca_session_id:c19'], open(['orca_session_id:c22']), gone), ['orca_session_id:c22'])
  assert.deepEqual(asked, ['orca_session_id:c22', 'orca_session_id:c19', 'orca_session_id:c22'])
  assert.deepEqual(chatHandles([{ type: 'talk', terminal: 'term_x' }, { type: 'talk', terminal: 'orca_session_id:a' }, { type: 'talk', terminal: 'orca_session_id:a' }, { type: 'decide' }]), ['orca_session_id:a'])
})

test('担当と話すを押したカードは私の番に残り、hook の talking に話し相手と押した時刻が出る', () => {
  const w = ws(0)
  const log = { ops: [...w.log.ops, { op_id: 5, at: '2026-11-21T09:50:00+09:00', item_id: 'd21', item_rev: 1, type: 'talk' as const }] }
  const r = report(w.cockpit, log, [], undefined, 'skipped', NOW)
  assert.ok(r.mine.some((x) => x.id === 'd21'))
  assert.deepEqual(r.talking, [{ id: 'd21', since: '2026-11-21T09:50:00+09:00', with: 'AWS 構成案' }])
})

test('カードの相談: タブ（talk の terminal）が Orca にある間だけ話し中。端末の一覧を読めていなければ外さない。片付いたカードに残るタブを stale_consults に出す', () => {
  const w = ws(0)
  const talk = (op_id: number, item_id: string, item_rev: number, terminal: string) => ({ op_id, at: '2026-11-21T09:50:00+09:00', item_id, item_rev, type: 'talk' as const, terminal })
  const log = { ops: [...w.log.ops, talk(5, 'd22', 2, 'term_c22'), talk(6, 'd19', 1, 'term_c19'), talk(7, 'd19', 1, 'term_gone'), talk(8, 'zz', 1, 'term_zz'), talk(9, 'd19', 1, 'term_undone'), { op_id: 10, at: '2026-11-21T09:51:00+09:00', item_id: 'd19', item_rev: 1, type: 'undo' as const, undo_of: 9 }] }
  const facts = (terminals?: string[]) => ({ workers: [], terminals })
  const live = report(w.cockpit, log, [], facts(['term_c22', 'term_c19', 'term_zz', 'term_undone']), 'ok', NOW)
  assert.deepEqual(live.talking, [{ id: 'd22', since: '2026-11-21T09:50:00+09:00', with: 'カードの相談' }])
  // 協議を取り消してもタブは閉じないので、取り消した記録のタブも名指しする。
  assert.deepEqual(live.checks.stale_consults, [{ id: 'd19', terminal: 'term_c19' }, { id: 'zz', terminal: 'term_zz' }, { id: 'd19', terminal: 'term_undone' }])
  const closed = report(w.cockpit, log, [], facts([]), 'ok', NOW)
  assert.deepEqual(closed.talking, [], 'タブが閉じたら話し中を外す')
  assert.deepEqual(closed.checks.stale_consults, [])
  // 一覧が上限で切れているかもしれないときは、無い handle を閉じたと言い切らず、ある handle は stale に使う（Codex 2 回目 中 4）。
  const partial = report(w.cockpit, log, [], { workers: [], terminals: ['term_c19'], terminalsPartial: true }, 'ok', NOW)
  assert.deepEqual(partial.talking.map((x) => x.id), ['d22'])
  assert.deepEqual(partial.checks.stale_consults, [{ id: 'd19', terminal: 'term_c19' }])
  const unknown = report(w.cockpit, log, [], undefined, 'error', NOW)
  assert.deepEqual(unknown.talking.map((x) => x.id), ['d22'])
  assert.deepEqual(unknown.checks.stale_consults, [])
  // 最新の協議の相談タブが閉じたら、前に窓口へ回した協議の印を戻さない（Codex 中 1）。
  const back = { ops: [...w.log.ops, { op_id: 5, at: '2026-11-21T09:40:00+09:00', item_id: 'd22', item_rev: 2, type: 'talk' as const }, talk(6, 'd22', 2, 'term_c22')] }
  assert.deepEqual(report(w.cockpit, back, [], facts([]), 'ok', NOW).talking, [])
})

/**
 * 相談の返しの照合を試す操縦席。d21 は反映済み・帳簿だけ抜け・保留、d22 は記録の行に card が無い。片付けて移したカードの保留は記録に無い。
 * 返しは返しの記録（<カード id>.returns.jsonl）にあり、メモ（d21.md の古い塊）は読まない。
 */
function consultRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cockpit-consult-'))
  const w = ws(0)
  const c = structuredClone(w.cockpit) as Cockpit
  c.cards.find((x) => x.id === 'd21')!.from_returns = ['d21-1', 'typo']
  c.cards.find((x) => x.id === 'd21')!.held_returns = ['d21-3']
  const put = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  // 題の無いカードは画面から外すが、保留の照合には数える（Codex 2 回目 重大 1）。
  put('.orca/cockpit.json', JSON.stringify({ ...c, cards: [...c.cards, { id: 'd1', rev: 1, kind: 'decide', state: 'open', held_returns: ['d1-1'] }] }))
  put('.orca/cockpit.archive.json', JSON.stringify({ cards: [{ id: 'x9', rev: 1, kind: 'decide', state: 'done', title: '移したカード', held_returns: ['x9-1'] }] }))
  put('.orca/cockpit/rulings.jsonl', [{ id: 'R1', from_return: 'd21-1' }, { from_return: 'd21-2' }, { id: 'R3', from_return: 'd22-1' }, { id: 'R4' }].map((x) => JSON.stringify(x)).join('\n') + '\n')
  const rows = (...xs: unknown[]) => xs.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n') + '\n'
  put('.orca/consult/d21.md', '# 相談｜案件A｜d21\n## 決めたこと\n```json\n{"return_id": "d21-8", "card": "d21"}\n```\n')
  put('.orca/consult/d21.returns.jsonl', rows({ return_id: 'd21-1', card: 'd21', rev: 1, decisions: [{ text: '入口は 1 つにする' }] }, { return_id: 'd21-2', card: 'd21', rev: 1 },
    { return_id: 'd21-2', card: 'x' }, '{ 書きかけ', { card: 'd21' }, ['配列'], { return_id: 'd21-3', card: 'd21', rev: 1 }))
  // 改行が CRLF の記録・card が空の配列の行・全角数字の連番も読む（Codex 重大 4・軽微）。
  put('.orca/consult/d22.returns.jsonl', rows({ return_id: 'd22-1', rev: 2 }, { return_id: 'd22-２', card: [] }).replace(/\n/g, '\r\n'))
  put('.orca/consult/c4.md', '# 返しはまだ無い\n')
  return root
}

test('相談の返し: 返しの記録にあって判断の記録か帳簿に無いものと保留を名指しする（同じ id は先の行、書きかけと id の無い行は読まない。メモは読まない）', async () => {
  const root = consultRoot()
  const f = await loadFiles(root, emptyFiles())
  const memo = (card: string) => path.join(root, '.orca', 'consult', `${card}.md`)
  const rets = (card: string) => path.join(root, '.orca', 'consult', `${card}.returns.jsonl`)
  assert.deepEqual(unreflectedReturns(f.marks, f.rulings, f.consults), [
    { id: 'd21-2', card: 'd21', missing: ['帳簿'], memo: memo('d21'), returns: rets('d21') },
    { id: 'd21-3', card: 'd21', missing: ['判断の記録', '帳簿', '保留'], memo: memo('d21'), returns: rets('d21') },
    { id: 'd22-1', card: 'd22', missing: ['帳簿'], memo: memo('d22'), returns: rets('d22') },
    { id: 'd22-２', card: 'd22', missing: ['判断の記録', '帳簿'], memo: memo('d22'), returns: rets('d22') },
    { id: 'd1-1', card: 'd1', missing: ['保留'], memo: null, returns: null },
    { id: 'x9-1', card: 'x9', missing: ['保留'], memo: null, returns: null }
  ])
  assert.deepEqual(f.consults.map((m) => [m.card, m.returns.length]), [['c4', 0], ['d21', 3], ['d22', 2]])
})

// 同じリポジトリの hook（compaction-keep.py unreflected）は、この state.ts の判定をそのまま出す（判定を python に写さない）。
const KEEP = new URL('../../../../claude/hooks/compaction-keep.py', import.meta.url).pathname
const STATE = new URL('../window/state.ts', import.meta.url).pathname
const pyUnreflected = (root: string) => JSON.parse(execFileSync('python3', [KEEP, 'unreflected', root, '--json'], { encoding: 'utf8', env: { ...process.env, CONSULT_THREAD: '', COCKPIT_STATE: STATE } }))
test('相談の返し: compaction-keep.py unreflected <root> --json は state.ts の判定と同じ結果', async () => {
  const root = consultRoot()
  const f = await loadFiles(root, emptyFiles())
  assert.deepEqual(unreflectedReturns(f.marks, f.rulings, f.consults), pyUnreflected(root))
})

test('相談の返し: 切り替え前のメモの返しは compaction-keep.py が読むときに記録へ足し、番号がぶつかった返しは新しい番号で「番号の衝突」として出す。窓はそのあと記録から同じ結果を読む', async () => {
  const root = consultRoot()
  rmSync(path.join(root, '.orca/consult/d22.returns.jsonl'))
  const block = (v: unknown) => '```json\n' + JSON.stringify(v, null, 1) + '\n```\n'
  writeFileSync(path.join(root, '.orca/consult/d22.md'), '## 窓口に返したもの\n' + block({ return_id: 'd22-1', rev: 2 }) + block({ return_id: 'd22-5', card: 'd22', requests: [{ quote: '資料も', utterance: 'u-9' }] })
    + block({ return_id: 'd22-5', card: 'd22', requests: [{ quote: '表も', utterance: 'u-10' }] }))
  assert.deepEqual((await loadFiles(root, emptyFiles())).consults.find((m) => m.card === 'd22')!.returns, [], '足す前の窓はメモを読まない')
  const py = pyUnreflected(root)
  const f = await loadFiles(root, emptyFiles())
  assert.deepEqual(unreflectedReturns(f.marks, f.rulings, f.consults), py)
  const d22 = py.filter((x: { card?: string }) => x.card === 'd22')
  assert.deepEqual(d22.map((x: { id: string; missing: string[]; conflict_of?: string }) => [x.id, x.missing, x.conflict_of]),
    [['d22-1', ['帳簿'], undefined], ['d22-5', ['判断の記録', '帳簿'], undefined], ['d22-6', ['判断の記録', '帳簿', '番号の衝突'], 'd22-5']])
  assert.deepEqual(f.consults.find((m) => m.card === 'd22')!.returns.at(-1)!.requests, [{ quote: '表も', utterance: 'u-10' }])
})

/**
 * 窓からの質問の返しも照合する操縦席（consultRoot に足す）。ask1 は反映済み・帳簿だけ抜け・op に結ばれた返し、ask2 は返しの記録だけで保留、
 * 移した帳簿の ask3 は返しの記録の無い保留。担当への通知の漏れと、返しの無い・反映した・取り消した「これで決める」。
 */
function askRoot(): string {
  const root = consultRoot()
  const put = (rel: string, text: string) => writeFileSync(path.join(root, rel), text)
  const c = JSON.parse(readFileSync(path.join(root, '.orca/cockpit.json'), 'utf8')) as Cockpit
  c.asks = [
    { id: 'ask1', card: 'd21', memo: '.orca/consult/ask-ask1.md', from_returns: ['ask1-1'], notify: [{ return_id: 'ask1-1', task: 't1' }, { return_id: 'ask1-3', task: 't2', message_id: 'msg_1' }] },
    { id: 'ask2', from_returns: [], held_returns: ['ask2-1'] }
  ]
  c.applied_ops = [...(c.applied_ops ?? []), 9]
  put('.orca/cockpit.json', JSON.stringify(c))
  const archive = JSON.parse(readFileSync(path.join(root, '.orca/cockpit.archive.json'), 'utf8')) as { cards: unknown[] }
  put('.orca/cockpit.archive.json', JSON.stringify({ ...archive, asks: [{ id: 'ask3', held_returns: ['ask3-9'] }, { title: 'id の無い行' }] }))
  put('.orca/cockpit/rulings.jsonl', readFileSync(path.join(root, '.orca/cockpit/rulings.jsonl'), 'utf8') + [{ id: 'R5', from_return: 'ask1-1' }, { id: 'R6', from_return: 'ask1-2' }].map((x) => JSON.stringify(x)).join('\n') + '\n')
  put('.orca/consult/ask-ask1.md', '# 質問｜案件A｜ask1\n- カード: d21\n- 写した窓口の会話: s1（窓口の会話 22:40 時点）\n\n### 質問 22:41（u-3）\n入口はどうする？\n\n### 答え 22:42\n窓口の会話 22:40 時点（それより後に決まったことは知らない）\n1 つにする\n\n')
  put('.orca/consult/ask-ask1.returns.jsonl', [{ return_id: 'ask1-1' }, { return_id: 'ask1-2' }, { return_id: 'ask1-3', op: 7 }].map((x) => JSON.stringify(x)).join('\n') + '\n')
  put('.orca/consult/ask-ask2.returns.jsonl', [JSON.stringify({ return_id: 'ask2-1' }), '{ 書きかけ', JSON.stringify({ return_id: 'bad id' }), JSON.stringify(['配列'])].join('\n') + '\n')
  const op = (op_id: number, ask: string, type = 'ask_decide', undo_of?: number) => ({ op_id, at: '2026-11-21T22:43:00+09:00', item_id: `#ask:${ask}`, item_rev: 0, type, ...(undo_of && { undo_of }), ...(type === 'ask_decide' && { answer: { at: '22:42', head: '1 つにする' } }) })
  put('.orca/cockpit.user.json', JSON.stringify({ ops: [op(7, 'ask1'), op(8, 'ask2'), op(9, 'ask2'), op(10, 'ask1'), op(11, 'ask1', 'undo', 10)] }))
  return root
}

test('質問の返し: 帳簿・判断の記録・保留・担当への通知の漏れと、返しの無い「これで決める」を名指しし、控えを読む', async () => {
  const root = askRoot()
  const f = await loadFiles(root, emptyFiles())
  const side = { root, threads: f.asks, marks: f.askMarks, log: f.log, applied: f.cockpit!.applied_ops ?? [] }
  const memo = (id: string) => path.join(root, '.orca', 'consult', `ask-${id}.md`)
  const rets = (id: string) => path.join(root, '.orca', 'consult', `ask-${id}.returns.jsonl`)
  assert.deepEqual(unreflectedReturns(f.marks, f.rulings, f.consults, side).filter((x) => 'ask' in x), [
    { id: 'ask1-1', ask: 'ask1', missing: ['担当への通知'], memo: memo('ask1'), returns: rets('ask1'), tasks: ['t1'] },
    { id: 'ask1-2', ask: 'ask1', missing: ['帳簿'], memo: memo('ask1'), returns: rets('ask1') },
    { id: 'ask1-3', ask: 'ask1', missing: ['判断の記録', '帳簿'], memo: memo('ask1'), returns: rets('ask1') },
    { id: 'ask2-1', ask: 'ask2', missing: ['判断の記録', '帳簿', '保留'], memo: memo('ask2'), returns: rets('ask2') },
    { id: 'ask3-9', ask: 'ask3', missing: ['保留'], memo: memo('ask3'), returns: null },
    { id: null, ask: 'ask2', op: 8, missing: ['返し'], memo: memo('ask2') }
  ])
  const a1 = f.asks.find((a) => a.id === 'ask1')!
  assert.equal(a1.card, 'd21')
  assert.equal(a1.at, '22:40')
  assert.deepEqual(a1.entries.map((e) => [e.kind, e.time, e.utterance]), [['q', '22:41', 'u-3'], ['a', '22:42', undefined]])
  assert.equal(a1.answers, 1)
})

test('質問の返し: compaction-keep.py unreflected <root> --json は state.ts の判定と同じ結果', async () => {
  const root = askRoot()
  const f = await loadFiles(root, emptyFiles())
  const py = pyUnreflected(root)
  assert.ok(py.some((x: { ask?: string }) => x.ask), 'compaction-keep.py が質問の分も出すこと')
  assert.deepEqual(unreflectedReturns(f.marks, f.rulings, f.consults, { root, threads: f.asks, marks: f.askMarks, log: f.log, applied: f.cockpit!.applied_ops ?? [] }), py)
})

test('質問の控え: 閉じたコードフェンスの中の「### 答え」は節にしない。閉じていないフェンスでは後の本物の答えを隠さない（Codex 中 2）', () => {
  const fenced = parseAskMemo('# 頭\n\n### 質問 09:00（u-1）\nログの例:\n```\n### 答え 09:00\nサンプル\n```\n\n### 答え 09:01\n本物\n')
  assert.deepEqual(fenced.entries.map((e) => [e.kind, e.time]), [['q', '09:00'], ['a', '09:01']])
  const open = parseAskMemo('### 質問 09:00\n```\n\n### 答え 09:01\n本物\n')
  assert.deepEqual(open.entries.map((e) => [e.kind, e.text]), [['q', '```'], ['a', '本物']])
})

test('判断の記録を語で引く: 撤回・置き換え・残す判断の無い記録は引かず、当たりの多い順・番号の指定', () => {
  // hook（compaction-keep.py rule）が書く形のまま読む。supersedes は配列（Codex 重大 1）。
  const rows = parseRulings([
    { id: 'R1', kind: 'decision', text: '窓から質問する欄は全体のタブの上に置く' },
    { id: 'R2', kind: 'decision', text: '質問の欄は詳細の下に置く' },
    { id: 'R3', kind: 'revoke', text: '撤回: 質問の欄は置かない', supersedes: ['R2'] },
    { id: 'R4', kind: 'none', text: '質問の欄の確認をした' },
    { id: 'R5', kind: 'constraint', text: '入力欄は 3 行より広くする', quote: '質問の入力欄が狭い' },
    { id: 'R6', kind: 'permission', text: '本番に入れてよい' },
    { id: 'R7', kind: 'revoke', text: '本番は待つ', supersedes: ['R6'] }
  ].map((r) => JSON.stringify(r)).join('\n'))
  assert.deepEqual(matchRulings(rows, '質問の欄はどこに置くんだっけ').map((r) => r.id), ['R5', 'R1'])
  assert.deepEqual(matchRulings(rows, '質問の入力欄は？').map((r) => r.id), ['R5'])
  assert.deepEqual(matchRulings(rows, 'R5 ってなんだっけ').map((r) => r.id), ['R5'])
  assert.deepEqual(matchRulings(rows, 'これはどう？'), [])
  assert.deepEqual(matchRulings(rows, 'R6 の本番は？'), [], '撤回した判断は番号でも引かない')
  assert.deepEqual(matchRulings(rows, '本番に入れてよい？'), [])
  assert.deepEqual(lookupTerms('HTTP Error404 の扱い'), ['http', 'error404'], '英数字の語の中の R404 は番号にしない')
  assert.deepEqual(lookupTerms('窓口の会話をStateに'), ['窓口', '会話', 'state'])
})

test('片付いたものは時刻で新しい順に並べる（操作の UTC の時刻と、窓口が書いた +09:00 の時刻が混ざっても）', () => {
  const w = ws(0)
  const c = w.cockpit
  c.cards.push({ id: 'v7', rev: 1, kind: 'review', state: 'done', title: '窓口が閉じた', resolved_at: '2026-11-21T09:40:00+09:00' })
  const log = { ops: [...w.log.ops, { op_id: 9, at: '2026-11-21T00:50:00.000Z', item_id: 'd21', item_rev: 1, type: 'decide' as const, option_id: c.cards.find((x) => x.id === 'd21')!.options![0]!.id }] }
  const d = derive(c, log, [], '', undefined, NOW)
  const ids = d.closed.map((r) => r.card.id)
  assert.ok(ids.indexOf('d21') < ids.indexOf('v7'), ids.join())
})

test('題の無いタスク 1 件で CLI 全体を落とさない。そのタスクだけ外して名指しする（Codex 高 2）', () => {
  const w = ws(0)
  const raw = structuredClone(sample(NOW)[0]!.cockpit) as unknown as { tasks: unknown[] }
  raw.tasks.push({ id: 't', state: 'run' }, { id: 't8', stream: 's1', phase: '実装', title: 'x', state: 'run', done: 3 })
  const problems: string[] = []
  const c = parseCockpit(JSON.stringify(raw), problems)
  assert.ok(!c.tasks.some((t) => t.id === 't'))
  assert.equal(c.tasks.find((t) => t.id === 't8')!.done, undefined)
  assert.match(problems.join('\n'), /タスク t（title・phase を読めない）/)
  assert.match(problems.join('\n'), /タスク t8 の done の形が違う/)
  assert.ok(report(c, w.log, [], undefined, 'skipped', NOW).checks)
})

test('依頼の済: 古い版への「これでよい」は済の条件を埋めない。check があれば今の版の承認が要る（Codex 高 3）', () => {
  const w = ws(0)
  const c = w.cockpit
  c.intake = { through: '', none: [] }
  const v = c.cards.find((x) => x.id === 'r5')!
  v.rev = 2
  const log = { ops: [...w.log.ops, { op_id: 50, at: '2026-11-21T00:30:00.000Z', item_id: 'r5', item_rev: 1, type: 'accept' as const }] }
  const req = { id: 'q1', at: '2026-11-21T09:00:00+09:00', title: '一覧', utterances: [{ id: 'u1', quote: 'x' }], kind: 'work' as const, done_when: ['見てで承認'] }
  c.requests = [{ ...req, evidence: [{ when: 1, kind: 'op', ref: '50' }] }]
  const old = derive(c, log, [], '/a', undefined, NOW).requests[0]!
  assert.deepEqual(old.covered, [false])
  assert.notEqual(old.state, '済')
  // check: true で、別の条件に今の版の承認が 1 つあっても、古い承認で残りの条件を埋めない。
  log.ops.push({ op_id: 51, at: '2026-11-21T00:40:00.000Z', item_id: 'r5', item_rev: 2, type: 'accept' })
  c.requests = [{ ...req, check: true, done_when: ['a', 'b'], evidence: [{ when: 1, kind: 'op', ref: '51' }, { when: 2, kind: 'op', ref: '50' }] }]
  const r = derive(c, log, [], '/a', undefined, NOW).requests[0]!
  assert.deepEqual(r.covered, [true, false])
  assert.notEqual(r.state, '済')
  c.requests = [{ ...req, evidence: [{ when: 1, kind: 'op', ref: '51' }] }]
  assert.equal(derive(c, log, [], '/a', undefined, NOW).requests[0]!.state, '済')
})

test('依頼の証拠の操作が指すカードは、表示の期間（14 日）を過ぎても窓に送る（窓と CLI の済が食い違わない。Codex 中 7）', () => {
  const w = ws(0)
  const c = w.cockpit
  c.requests = [{ id: 'q1', at: '', title: 't', evidence: [{ when: 1, kind: 'op', ref: '50', card: 'v0' }, { when: 1, kind: 'op', ref: '1' }, { when: 1, kind: 'pr', ref: 'x' }] }]
  assert.deepEqual([...requestCards(c, w.log)].sort(), [...new Set(['v0', ...w.log.ops.filter((o) => o.op_id === 1).map((o) => o.item_id)])].sort())
})

test('同じ順位の要対応・顧客待ち・報告は時刻で並べる（+09:00 と Z が混ざっても。Codex 中 11）', () => {
  const w = ws(0)
  const c = w.cockpit
  const mk = (id: string, at: string): Card => ({ id, rev: 1, kind: 'report', state: 'open', title: id, at, done: [{ what: 'x' }] })
  // 10:00+09:00 は 01:00Z。02:00Z より前。
  c.cards.push(mk('ra', '2026-11-21T10:00:00+09:00'), mk('rb', '2026-11-21T02:00:00Z'))
  assert.deepEqual(derive(c, w.log, [], '/a', undefined, NOW).reports.filter((r) => r.card.id.startsWith('r') && r.card.id.length === 2).map((r) => r.card.id), ['rb', 'ra'])
  const a = { card: mk('x', '2026-11-21T10:00:00+09:00') } as Row
  const b = { card: mk('y', '2026-11-21T02:00:00Z') } as Row
  assert.ok(byUrgency(a, b) < 0)
})

test('工程は 5 段に寄せる。実データ（nix-darwin の帳簿、11/21 21:55 の写し）の工程名はすべて段に入り、対応に無い名前だけが unknown_phase に出る', () => {
  // 帳簿の tasks[].phase に出てくる名前の写し（帳簿そのものは書き換えない）。
  const real = ['実装', '確認', '設計', '作る', '調査', '見直し', '調べる', '決める', '確かめ', '要件', '実地確認', 'push', '2 周目（Neon）', '作成', 'switch 待ち', '見てもらう']
  assert.deepEqual(real.filter((p) => !stageOf(p)), [])
  assert.deepEqual(real.map((p) => stageOf(p)), ['作成', '確認', '決定', '作成', '調査', '確認', '調査', '決定', '確認', '決定', '確認', '反映', '作成', '作成', '反映', '確認'])
  const w = ws(0)
  w.cockpit.tasks.push({ id: 't9', stream: 's1', phase: '受入', title: 'あ', state: 'idle' }, ...real.map((p, i) => ({ id: `r${i}`, stream: 's1', phase: p, title: 'あ', state: 'idle' as const })))
  assert.deepEqual(report(w.cockpit, w.log, [], undefined, 'skipped', NOW).checks.unknown_phase, ['t9（受入）'])
})

test('答えの無い question は、窓口宛ては 5 分・担当宛ては 30 分たってから出す。窓口が問いのあとに同じタスクのカードを書いたら、そちらだけを出す。対応済みで隠せる', () => {
  const w = ws(0)
  const q = (over: Partial<QuestionFact>): QuestionFact => ({ id: 'm1', at: NOW - 6 * 60_000, line: '並びを変えるか', text: '並びを変えるか', to: 'main', task: 't1', ...over })
  const asks = (questions: QuestionFact[], c = w.cockpit, log = w.log) => derive(c, log, [], '/a', { workers: [], questions }, NOW).queue.filter((r) => r.card.id.startsWith('#ask:')).map((r) => r.agent!.ask!.from)
  assert.deepEqual(asks([q({}), q({ id: 'm2', at: NOW - 4 * 60_000 }), q({ id: 'm3', to: 'owner', at: NOW - 20 * 60_000 }), q({ id: 'm4', to: 'owner', at: NOW - 31 * 60_000, task: undefined, stream: 's2', asker: '構成図' })]), [
    'worker（一覧の並べ替えと絞り込み）が窓口に聞いたが、まだ答えが無い',
    'worker（AWS 構成案）が担当に聞いたが、まだ答えが無い'
  ])
  // 担当の Run 宛てでも担当を引けなければ、窓口を開くと書く（担当を開くように見せない）。
  const lost = derive(w.cockpit, w.log, [], '/a', { workers: [], questions: [q({ to: 'owner', at: NOW - 31 * 60_000, task: undefined })] }, NOW).queue.find((r) => r.card.id === '#ask:m1')!
  assert.equal(lost.card.unblock, '宛先の担当を引けないため、窓口の端末を開いて伝える')
  const carded = structuredClone(w.cockpit)
  carded.cards.push({ id: 'd30', rev: 1, kind: 'decide', state: 'open', at: new Date(NOW - 60_000).toISOString(), title: '一覧の既定の並び', tasks: ['t1'] })
  assert.deepEqual(asks([q({})], carded), [])
  const log = { ops: [{ op_id: 1, at: new Date(NOW).toISOString(), item_id: '#ask:m1', item_rev: NOW - 6 * 60_000, type: 'dismiss' as const }] }
  assert.deepEqual(asks([q({})], w.cockpit, log), [])
})

test('一緒に作る仕事は、カードの有無に関わらず要対応に「共同作業中」の 1 行で出す。担当がターンを終えたら同じ行を返事待ちにし、返事のあと作業に戻れば返事待ちを外す（R128・R145）', () => {
  const w = ws(0)
  w.cockpit.streams.find((x) => x.id === 's2')!.form = 'cowork'
  w.cockpit.cards = w.cockpit.cards.filter((x) => x.stream !== 's2')
  const last = '下書きができました。\n\n| 番号 | 見出し |\n\n次の 3 点を教えてください。**表紙の題**はこのままでよいですか？'
  const facts = (state: AgentRow['state'], more: Partial<{ last: string; workers: AgentRow[] }> = {}) =>
    ({ workers: more.workers ?? [], owners: [{ session: 'sess-aws', kind: 'chat' as const, state, worktree: '/ws/aoba-aws', updatedAt: NOW - 60_000, ...(more.last && { last: more.last }) }] })
  const row = (d: ReturnType<typeof derive>) => d.queue.filter((r) => r.card.id.startsWith('#cowork:'))
  const job = (d: ReturnType<typeof derive>) => d.jobs.find((j) => j.id === 's2')!

  const working = derive(w.cockpit, w.log, [], '/a', facts('working'), NOW)
  assert.deepEqual(row(working).map((r) => [r.card.id, r.card.title, r.agent?.ask, r.agent?.chat, r.agent?.worktree]), [['#cowork:s2', '共同作業中（担当は作業中）', undefined, true, '/ws/aoba-aws']])
  assert.equal(working.total, derive(w.cockpit, w.log, [], '/a', undefined, NOW).total, '件数（判断・送信前・確認・許可・停止）には数えない')

  const asked = derive(w.cockpit, w.log, [], '/a', facts('done', { last }), NOW)
  const r = row(asked)[0]!
  assert.equal(r.card.title, '次の 3 点を教えてください。表紙の題はこのままでよいですか？', '題は返事の最後の段落')
  assert.deepEqual([r.agent?.ask?.kind, r.card.last?.text, r.card.next], ['question', '下書きができました。\n\n| 番号 | 見出し |', undefined], '最後のやり取りには題にした段落より前だけを出す')
  assert.deepEqual([job(asked).state, job(asked).label], ['mine', '返事待ち（あなた）'])
  assert.equal(report(w.cockpit, w.log, [], facts('done', { last }), 'ok', NOW).jobs.find((j) => j.id === 's2')!.orca.status, ORCA_STATUS.mine)
  // 本文を読めなかったときは、担当が待っていることだけを題にし、チャットで確かめるよう書く。
  const unread = row(derive(w.cockpit, w.log, [], '/a', facts('done'), NOW))[0]!
  assert.deepEqual([unread.card.title, unread.card.next], ['担当「AWS 構成案」が返事を待っている', 'チャットから返事の本文を読めませんでした。開いて確認してください'])

  // 返事を送って担当が作業に戻ったら、返事待ちは消える（行は共同作業中として残る）。
  const back = derive(w.cockpit, w.log, [], '/a', facts('working', { last }), NOW)
  assert.deepEqual(row(back).map((x) => [x.card.title, x.agent?.ask]), [['共同作業中（担当は作業中）', undefined]])
  assert.notEqual(job(back).label, '返事待ち（あなた）')

  // 同じチャットの問いの停止と、仕事の話し中のカードはこの行に寄せる（2 行にしない）。
  const stuck = derive(w.cockpit, w.log, [], '/a', facts('waiting', { workers: [agent({ terminalId: null, chat: true, session: 'sess-aws', state: 'waiting', stop: 'waiting', ask: { kind: 'question', text: 'A と B のどちらにしますか？' } })] }), NOW)
  assert.deepEqual(stuck.queue.filter((x) => x.card.kind === 'stuck').map((x) => x.card.id), [])
  assert.deepEqual(row(stuck).map((x) => [x.card.title, x.agent?.ask?.kind]), [['A と B のどちらにしますか？', 'question']])
  // 担当の許可の停止を寄せるときも、題は停止の行と同じ文（コマンドのままにしない）。
  const permit = derive(w.cockpit, w.log, [], '/a', facts('blocked', { workers: [agent({ terminalId: null, chat: true, session: 'sess-aws', state: 'blocked', stop: 'blocked', ask: { kind: 'permit', text: 'Bash: git push origin main' } })] }), NOW)
  assert.deepEqual(row(permit).map((x) => [x.card.title, x.agent?.ask?.kind]), [['main を origin に push する', 'permit']])
  const talk: Card = { id: 'k2', rev: 1, kind: 'talk', state: 'open', at: new Date(NOW - 600_000).toISOString(), stream: 's2', title: '入口の描き方を相談したい', purpose: 'x', fallback: 'x', due: new Date(NOW + 3_600_000).toISOString(), links: [{ label: 'x', href: 'https://example.com' }], last: { text: '入口はどう描きますか', by: '担当' } }
  const c2 = { ...w.cockpit, cards: [...w.cockpit.cards, talk] }
  assert.deepEqual(derive(c2, w.log, [], '/a', facts('working'), NOW).queue.filter((x) => x.card.stream === 's2' && x.card.kind === 'talk').map((x) => [x.card.id, x.card.title]), [['#cowork:s2', '共同作業中（担当は作業中）']])
  assert.deepEqual(row(derive(c2, w.log, [], '/a', facts('blocked'), NOW)).map((x) => [x.card.title, x.card.last?.text]), [['入口はどう描きますか', undefined]], '話し中のカードの最後の発言を題にする（同じ文を詳細に重ねない）')
  // 話し中のカードが 2 枚でも 1 行に寄せる。
  const c3 = { ...c2, cards: [...c2.cards, { ...talk, id: 'k3', title: '別の話し中' }] }
  assert.deepEqual(derive(c3, w.log, [], '/a', facts('blocked'), NOW).queue.filter((x) => x.card.stream === 's2').map((x) => x.card.id), ['#cowork:s2'])
  // 協議中のほかの種類のカード（承認が要る）は残し、担当が作業中でなければ返事待ちにする。
  const review: Card = { ...talk, id: 'r2', kind: 'review', title: '構成図の確認', request: 'x', href: 'https://example.com/r2', look_for: ['x'], evidence: ['x'] }
  const log2 = { ops: [...w.log.ops, { op_id: 9, at: new Date(NOW - 60_000).toISOString(), item_id: 'r2', item_rev: 1, type: 'talk' as const }] }
  const both = derive({ ...w.cockpit, cards: [...w.cockpit.cards, review] }, log2, [], '/a', facts('blocked'), NOW)
  assert.deepEqual(both.queue.filter((x) => x.card.stream === 's2').map((x) => [x.card.id, !!x.agent?.ask]).sort(), [['#cowork:s2', true], ['r2', false]])
  assert.deepEqual([job(both).label], ['返事待ち（あなた）・私待ち 1 件'], '返事待ちと件数を両方出す')
  // 最後の段落が 2 行でも、2 行目の問いを落とさない。
  assert.equal(row(derive(w.cockpit, w.log, [], '/a', facts('done', { last: '下書きです。\n\n表紙は直しました。\n題はこのままでよいですか？' }), NOW))[0]!.card.title, '表紙は直しました。 題はこのままでよいですか？')
  // 利用枠で止まった担当は、止まった行を残し、ターンを終えていても返事待ちにしない。
  const limited = derive(w.cockpit, w.log, [], '/a', facts('done', { last, workers: [agent({ terminalId: null, chat: true, session: 'sess-aws', state: 'done', stop: 'limit' })] }), NOW)
  assert.deepEqual(limited.queue.filter((x) => x.card.kind === 'stuck').map((x) => x.card.id), ['#agent:sess-aws'])
  assert.deepEqual(row(limited).map((x) => [x.card.title, x.agent?.ask]), [['共同作業中（担当は待機）', undefined]])
  // 利用枠の停止を「対応済みにする」で隠しても、止まっているあいだは返事待ちにしない（Codex 2 巡目 1）。
  const dlog = { ops: [...w.log.ops, { op_id: 20, at: new Date(NOW).toISOString(), item_id: '#agent:sess-aws', item_rev: NOW - 25 * 60_000, type: 'dismiss' as const }] }
  const hidden = derive(w.cockpit, dlog, [], '/a', facts('done', { last, workers: [agent({ terminalId: null, chat: true, session: 'sess-aws', state: 'done', stop: 'limit' })] }), NOW)
  assert.deepEqual(hidden.queue.filter((x) => x.card.kind === 'stuck').map((x) => x.card.id), [])
  assert.equal(row(hidden)[0]!.agent?.ask, undefined)
  // 報告のカードで担当と協議していて、担当が作業中でなければ返事待ち（Codex 2 巡目 2）。
  const rep: Card = { ...talk, id: 'p2', kind: 'report', title: '構成図の報告', done: [{ what: 'x' }] }
  const rlog = { ops: [...w.log.ops, { op_id: 21, at: new Date(NOW - 60_000).toISOString(), item_id: 'p2', item_rev: 1, type: 'talk' as const }] }
  assert.equal(!!row(derive({ ...w.cockpit, cards: [...w.cockpit.cards, rep] }, rlog, [], '/a', facts('waiting'), NOW))[0]!.agent?.ask, true)
  // 端末の担当は端末を開く。
  const term = structuredClone(w.cockpit)
  term.owners = [{ id: 'o1', title: 'AWS 構成案', stream: 's2', agent: 'claude', terminal: 'term_aws' }]
  const t = row(derive(term, w.log, [], '/a', { workers: [agent({ terminalId: 'term_aws', state: 'done' })], owners: [] }, NOW))[0]!
  assert.deepEqual([t.agent?.terminalId, t.agent?.chat, !!t.agent?.ask, t.card.next], ['term_aws', undefined, true, '端末から返事の本文を読めませんでした。開いて確認してください'])
  // 担当宛てに届いた worker の question は、担当自身の問いとして取り込まない（Codex 2 巡目 3）。
  const q: QuestionFact = { id: 'q1', at: NOW - 40 * 60_000, to: 'owner', text: 'A と B のどちらですか', line: 'A と B のどちらですか', stream: 's2', byOwner: false }
  const qd = derive(term, w.log, [], '/a', { workers: [agent({ terminalId: 'term_aws', state: 'working' })], owners: [], questions: [q] }, NOW)
  assert.deepEqual(qd.queue.filter((x) => x.card.id.startsWith('#ask:')).map((x) => x.card.id), ['#ask:q1'])
  assert.deepEqual([row(qd), qd.heads.map((x) => [x.card.id, x.agent?.ask])], [[], [['#cowork:s2', undefined]]], '問いの詰まりがある間は見出しに回す（R259）')

  // 任せる・見張るの担当はターンを終えても出さない。担当の様子を読めない場所（パネル・hook）でも出さない。
  w.cockpit.streams.find((x) => x.id === 's2')!.form = 'delegate'
  assert.deepEqual(row(derive(w.cockpit, w.log, [], '/a', facts('done', { last }), NOW)), [])
  w.cockpit.streams.find((x) => x.id === 's2')!.form = 'cowork'
  assert.deepEqual(row(derive(w.cockpit, w.log, [], '/a', { workers: [] }, NOW)), [])
  assert.deepEqual(coworkSessions(w.cockpit), ['sess-aws'])
  assert.equal(lastParagraph('a\n\n  \n\nb\nc\n'), 'b c')
})

test('一緒に作る仕事に深田さんに頼むカードがある間は、「共同作業中」の行を要対応の見出しに回し、一緒に進めているに同じ仕事を重ねない。頼むカードが無い仕事と返事待ちの行は今までどおり行で出す（R259・t183）', () => {
  const w = ws(0)
  w.cockpit.streams.find((x) => x.id === 's2')!.form = 'cowork'
  // 相談（c4）は頼むカードに数えないので外し、判断の d21 だけを残す。
  w.cockpit.cards = w.cockpit.cards.filter((x) => x.id !== 'c4')
  const facts = (state: AgentRow['state'], last?: string): OrcaFacts => ({ workers: [], owners: [{ session: 'sess-aws', kind: 'chat', state, updatedAt: NOW - 60_000, ...(last && { last }) }] })
  const s2 = (d: ReturnType<typeof derive>) => d.queue.filter((r) => r.card.stream === 's2').map((r) => r.card.id)
  // 判断のカード d21 がある間は、要対応の行は d21 だけにし、担当の様子は見出しに回す。
  const asking = derive(w.cockpit, w.log, [], '/a', facts('working'), NOW)
  assert.deepEqual(s2(asking), ['d21'])
  assert.deepEqual(asking.heads.map((r) => [r.card.id, r.card.title, r.agent?.chat, r.agent?.session]), [['#cowork:s2', '共同作業中（担当は作業中）', true, 'sess-aws']])
  // 頼むカードが無ければ、一緒に進めているの行のまま。
  const calm = derive({ ...w.cockpit, cards: w.cockpit.cards.filter((x) => x.id !== 'd21') }, w.log, [], '/a', facts('working'), NOW)
  assert.deepEqual([s2(calm), calm.heads], [['#cowork:s2'], []])
  // 担当が返事を待っている行（R128）は、頼むカードがあっても要対応の行のまま出す。
  const reply = derive(w.cockpit, w.log, [], '/a', facts('done', 'どちらにしますか？'), NOW)
  assert.deepEqual([s2(reply).sort(), reply.heads], [['#cowork:s2', 'd21'], []])
})

test('orca agent launch で立てたチャットの担当（terminal に orca_session_id:… と書いた行）は、そのチャットの session として読み、担当の様子を「状態不明」にしない（t183）', () => {
  const w = ws(0)
  w.cockpit.streams.find((x) => x.id === 's2')!.form = 'cowork'
  w.cockpit.cards = w.cockpit.cards.filter((x) => x.stream !== 's2')
  // aoba-haisha の o4 と同じ形の行。
  const o4 = { id: 'o4', title: '今後の展開のお見積り（agy）', stream: 's2', agent: 'antigravity', terminal: 'orca_session_id:sess-agy', state: 'open' }
  const c = parseCockpit(JSON.stringify({ ...w.cockpit, owners: [o4, ...w.cockpit.owners!.filter((o) => o.stream !== 's2')] }))
  assert.deepEqual(c.owners!.find((o) => o.id === 'o4'), { id: 'o4', title: '今後の展開のお見積り（agy）', stream: 's2', agent: 'antigravity', session: 'sess-agy', state: 'open' })
  for (const [state, word] of [['working', '作業中'], ['waiting', '入力待ち']] as const) {
    const r = derive(c, w.log, [], '/a', { workers: [], owners: [{ session: 'sess-agy', kind: 'chat', state, updatedAt: NOW - 60_000 }] }, NOW).queue.find((x) => x.card.id === '#cowork:s2')!
    assert.deepEqual([r.card.title, r.agent?.chat, r.agent?.session], [`共同作業中（担当は${word}）`, true, 'sess-agy'])
  }
})

test('一緒に作る仕事の担当が自分の Run の worker を待っているあいだは、ターンを終えても返事待ちにしない。担当の問いの停止は返事待ちのまま、worker が報告したら返事待ちに戻す（t153・R128）', () => {
  const w = ws(0)
  w.cockpit.streams.find((x) => x.id === 's2')!.form = 'cowork'
  w.cockpit.cards = w.cockpit.cards.filter((x) => x.stream !== 's2')
  // ある案件の担当の場面: 担当は worker に直しを送り、問いの無い報告でターンを終えた。
  const last = 'worker に直しを送りました。\n\nworker の報告が来たら PDF を差し替えます。'
  const facts = (state: AgentRow['state'], coordinating?: Record<string, string[]>, workers: AgentRow[] = [], text = last): OrcaFacts => ({
    workers, owners: [{ session: 'sess-aws', kind: 'chat', state, worktree: '/ws/aoba-aws', updatedAt: NOW - 60_000, last: text }],
    dispatches: { ctx_owner: { state: 'ready', terminal: 'structworker_aws', session: 'sess-aws' } }, ...(coordinating && { coordinating })
  })
  // 頼むカード（r2）がある間は見出しに回る（R259）ので、見出しも合わせて引く。
  const row = (d: ReturnType<typeof derive>) => [...d.queue, ...d.heads].find((r) => r.card.id === '#cowork:s2')!
  const job = (d: ReturnType<typeof derive>) => d.jobs.find((j) => j.id === 's2')!

  const busy = derive(w.cockpit, w.log, [], '/a', facts('done', { o1: ['ctx_worker'] }), NOW)
  assert.deepEqual([row(busy).card.title, row(busy).agent?.ask, row(busy).card.next, row(busy).card.since],
    ['共同作業中（担当は worker の作業待ち）', undefined, '担当は worker の報告を待っている。報告が届くと担当が続ける', undefined])
  assert.equal(row(busy).card.last?.text, last, '題に使っていない最後の段落も詳細から削らない（Codex 4）')
  assert.notEqual(job(busy).label.includes(REPLY_LABEL), true)
  assert.notEqual(report(w.cockpit, w.log, [], facts('done', { o1: ['ctx_worker'] }), 'ok', NOW).jobs.find((j) => j.id === 's2')!.orca.status, ORCA_STATUS.mine)
  assert.deepEqual(coworkIdle(w.cockpit, facts('done')), [{ id: 'o1', session: 'sess-aws', handle: 'structworker_aws' }])
  assert.deepEqual(coworkIdle(w.cockpit, { ...facts('done'), dispatches: {} }), [{ id: 'o1', session: 'sess-aws' }])
  assert.deepEqual(coworkIdle(w.cockpit, facts('working')), [])

  // worker_done が届いて worker が終わった（Run に終わっていない worker が無い）なら、ターンの終わりは返事待ち。
  const settled = derive(w.cockpit, w.log, [], '/a', facts('done', { o1: [] }), NOW)
  assert.deepEqual([row(settled).card.title, row(settled).agent?.ask?.kind, job(settled).label], ['worker の報告が来たら PDF を差し替えます。', 'question', REPLY_LABEL])
  // 担当の Run を読めなかったときは、今までどおり返事待ち（問いで止まっているのに出ない R128 の不具合を戻さない）。
  assert.equal(job(derive(w.cockpit, w.log, [], '/a', facts('done'), NOW)).label, REPLY_LABEL)
  // ほかの担当の worker は数えない。
  assert.equal(job(derive(w.cockpit, w.log, [], '/a', facts('done', { o2: ['ctx_x'] }), NOW)).label, REPLY_LABEL)

  // worker を待っていても、ターンの最後の段落が問いなら深田さんの番（R128 の場面に worker を足したもの。Codex 1）。
  const question = '下書きができました。\n\n次の 3 点を教えてください。**表紙の題**はこのままでよいですか？'
  const back = derive(w.cockpit, w.log, [], '/a', facts('done', { o1: ['ctx_worker'] }, [], question), NOW)
  assert.deepEqual([row(back).card.title, row(back).agent?.ask?.kind, row(back).card.last?.text, job(back).label], ['次の 3 点を教えてください。表紙の題はこのままでよいですか？', 'question', '下書きができました。', REPLY_LABEL])
  const options = '方針を 2 つ用意しました。\n\n【選べる案】\n- A: 今の版で送る\n- B: 直してから送る'
  assert.equal(job(derive(w.cockpit, w.log, [], '/a', facts('done', { o1: ['ctx_worker'] }, [], options), NOW)).label, REPLY_LABEL)
  // ？の無い回答の依頼も問いと読む（Codex 2 巡目 1）。報告で終わったターンは worker 待ちのまま。
  for (const t of ['worker に送りました。\n\n送付先を教えてください。', 'worker に送りました。\n\n宛先の確認をお願いします', '直しました。\n\nこの順で進めてよいですか。'])
    assert.equal(job(derive(w.cockpit, w.log, [], '/a', facts('done', { o1: ['ctx_worker'] }, [], t), NOW)).label, REPLY_LABEL, t)
  // 担当の最後の返事を読めなかったら、問いで終わったかが分からないので返事待ちに倒す（Codex 2 巡目 2）。
  const unread = derive(w.cockpit, w.log, [], '/a', { ...facts('done', { o1: ['ctx_worker'] }), owners: [{ session: 'sess-aws', kind: 'chat', state: 'done', updatedAt: NOW - 60_000 }] }, NOW)
  assert.equal(job(unread).label, REPLY_LABEL)
  // worker が作業中でも、担当自身の問いの停止（AskUserQuestion）は深田さんの番（R128）。
  const ask = agent({ terminalId: null, chat: true, session: 'sess-aws', state: 'waiting', stop: 'waiting', ask: { kind: 'question', text: 'A と B のどちらにしますか？' } })
  const asked = derive(w.cockpit, w.log, [], '/a', facts('waiting', { o1: ['ctx_worker'] }, [ask]), NOW)
  assert.deepEqual([row(asked).card.title, row(asked).agent?.ask?.kind, job(asked).label], ['A と B のどちらにしますか？', 'question', REPLY_LABEL])

  // 話し中の印が残ったカードがあっても、worker を待っているあいだは返事待ちにしない（印が消えずに残る場合）。
  const review: Card = { id: 'r2', rev: 1, kind: 'review', state: 'open', at: new Date(NOW - 600_000).toISOString(), stream: 's2', title: '構成図の確認', purpose: 'x', fallback: 'x', due: new Date(NOW + 3_600_000).toISOString(), request: 'x', href: 'https://example.com/r2', look_for: ['x'], evidence: ['x'] }
  const tlog = { ops: [...w.log.ops, { op_id: 9, at: new Date(NOW - 3_600_000).toISOString(), item_id: 'r2', item_rev: 1, type: 'talk' as const }] }
  const talked = { ...w.cockpit, cards: [...w.cockpit.cards, review] }
  assert.equal(!!row(derive(talked, tlog, [], '/a', facts('done', { o1: ['ctx_worker'] }), NOW)).agent?.ask, false)
  assert.equal(!!row(derive(talked, tlog, [], '/a', facts('done', { o1: [] }), NOW)).agent?.ask, true)

  const term = structuredClone(w.cockpit)
  term.owners = [{ id: 'o1', title: 'AWS 構成案', stream: 's2', agent: 'claude', terminal: 'term_aws' }]
  const tfacts = (coordinating: Record<string, string[]>): OrcaFacts => ({ workers: [agent({ terminalId: 'term_aws', state: 'done' })], owners: [], coordinating })
  assert.deepEqual(coworkIdle(term, tfacts({})), [{ id: 'o1', handle: 'term_aws' }])
  assert.equal(row(derive(term, w.log, [], '/a', tfacts({ o1: ['ctx_worker'] }), NOW)).card.title, '共同作業中（担当は worker の作業待ち）')
  assert.equal(!!row(derive(term, w.log, [], '/a', tfacts({ o1: [] }), NOW)).agent?.ask, true)
})

test('hook の CLI（orcaFacts）も、作業中でない一緒に作る担当の Run の worker を読み、読めなければ分からないまま渡す（t153）', async () => {
  const w = ws(0)
  w.cockpit.streams.find((x) => x.id === 's2')!.form = 'cowork'
  // 担当の Dispatch のタスクが済になり、帳簿からは handle を引けない。窓口の Run の worker から session で引く。
  w.cockpit.owners = [{ id: 'o1', title: 'AWS 構成案', stream: 's2', session: 'sess-aws' }]
  w.cockpit.main = { ...w.cockpit.main, run_id: 'run_main' }
  const read: string[] = []
  const byRun: Record<string, RunWorker[]> = {
    run_main: [{ dispatchId: 'ctx_owner', state: 'succeeded', handle: 'structworker_aws', session: 'sess-aws' }],
    run_owner: [{ dispatchId: 'ctx_w', state: 'ready', liveness: 'live' }, { dispatchId: 'ctx_old', state: 'succeeded', liveness: 'live' }]
  }
  const runs = {
    list: async () => ({ runs: [{ id: 'run_owner', coordinator: 'structworker_aws' }, { id: 'run_main', coordinator: null }] }),
    workers: async (run: string) => (read.push(run), byRun[run] ?? [])
  }
  const cli = (state: AgentRow['state'], r = runs) =>
    orcaFacts('/ws', w.cockpit, async () => [], async () => [], async () => null, undefined, undefined, undefined, async () => [{ session: 'sess-aws', kind: 'chat' as const, state }], r).then((x) => x.facts!)
  const facts = await cli('done')
  assert.deepEqual([facts.coordinating, read], [{ o1: ['ctx_w'] }, ['run_main', 'run_owner']])
  const title = (f: OrcaFacts) => { const d = derive(w.cockpit, w.log, [], '/a', f, NOW); return [...d.queue, ...d.heads].find((r) => r.card.id === '#cowork:s2')!.card.title }
  assert.equal(title(facts), '担当「AWS 構成案」が返事を待っている', '最後の返事を読めなければ返事待ちに倒す')
  // worker を待つ担当は最後の返事を読み、報告で終わっていれば worker 待ち、問いで終わっていれば窓と同じく返事待ちにする。
  const lasts: string[] = []
  const said = (text: string) => cli('done', { ...runs, last: async (h: string) => (lasts.push(h), text) })
  assert.equal(title(await said('送りました。\n\nworker の報告が来たら差し替えます。')), '共同作業中（担当は worker の作業待ち）')
  assert.deepEqual([lasts[0], title(await said('送りました。\n\n宛先はこの 2 名でよいですか？'))], ['orca_session_id:sess-aws', '宛先はこの 2 名でよいですか？'])
  assert.equal((await cli('working')).coordinating, undefined, '作業中の担当は問い合わせない')
  assert.equal((await cli('done', { ...runs, list: async () => { throw new Error('orca が無い') } })).coordinating, undefined)
})

test('Orca の名前（R146）: 仕事と担当は頭に形（一緒に｜・任せる｜・見張る｜）、worker は 作業｜。20 字の上限は頭の語も含めて数える', () => {
  const w = ws(0)
  const form = (id: string, f: 'cowork' | 'delegate' | 'watch') => (w.cockpit.streams.find((x) => x.id === id)!.form = f)
  form('s1', 'delegate')
  form('s2', 'cowork')
  form('s3', 'watch')
  const r = report(w.cockpit, w.log, [], undefined, 'skipped', NOW)
  assert.deepEqual(Object.fromEntries(r.jobs.map((j) => [j.id, j.orca.display_name])), { s1: '任せる｜配車画面の改修', s2: '一緒に｜AWS 構成案', s3: '見張る｜外部 API の繋ぎ込み', s4: '定例と議事録' })
  assert.deepEqual([ownerName(w.cockpit, w.cockpit.owners![0]!), ownerName({ streams: [] }, { title: '調査', stream: 'x' }), workerName('一覧の改修')], ['一緒に｜AWS 構成案', '調査（担当）', '作業｜一覧の改修'])
  // 題は 17 字でも、頭の 4 字を足すと 21 字になって切れる。
  w.cockpit.streams.push({ id: 's9', title: 'あ'.repeat(NAME_MAX - 3), form: 'cowork' })
  w.cockpit.tasks.push({ id: 't9', stream: 's9', phase: '実装', title: 'x', state: 'run' })
  assert.equal([...streamName(w.cockpit.streams.at(-1)!)].length, NAME_MAX + 1)
  assert.deepEqual(report(w.cockpit, w.log, [], undefined, 'skipped', NOW).checks.long_names, [`s9（${NAME_MAX + 1} 字）`])
})

test('checks.status_missing（R188）: 済んでいない仕事で状況の文（status）が無いものの id を出す。タスクには状況の文が無い（事実から決める。R204）', () => {
  const w = ws(0)
  const c = w.cockpit
  const missing = () => report(c, w.log, [], undefined, 'skipped', NOW).checks.status_missing
  for (const x of c.streams) x.status = '今どうなっていて次に何を待つか'
  assert.deepEqual(missing(), [])
  c.streams[0]!.status = '  '
  assert.deepEqual(missing(), [c.streams[0]!.id])
  // 見張る仕事は出さない（状況は Bot の前回の結果を窓が Orca から読む）。
  c.streams[0]!.form = 'watch'
  assert.deepEqual(missing(), [])
  // 文字列でない status は読み込みで外し、ほかの仕事の報告は止めない（Codex）。
  const problems: string[] = []
  const raw = JSON.parse(JSON.stringify(c))
  raw.streams[1].status = 3
  const parsed = parseCockpit(JSON.stringify(raw), problems)
  assert.equal(parsed.streams[1]!.status, undefined)
  assert.ok(problems.some((p) => p.includes(`仕事 ${raw.streams[1].id} の status が文字列でない`)), problems.join('\n'))
  assert.deepEqual(report(parsed, w.log, [], undefined, 'skipped', NOW).checks.status_missing, [raw.streams[1].id])
})

test('案件の名前の形（R165・R181）: 全角の｜でちょうど 2 つに分かれ、両方が空でない名前だけを通し、外れた名前と窓口に流す 1 文を checks.workspace_name に出す。形の言い方は names.ts の 1 か所', () => {
  assert.deepEqual(
    ['青葉物流｜配車アプリ', ' 社内 ｜ ハーネス ', 'dev-standards', '社内|ハーネス', '社内｜', '｜ハーネス', '社内｜ ', 'A｜B｜C', ''].map(workspaceNameOk),
    [true, true, false, false, false, false, false, false, false]
  )
  const w = ws(0)
  w.cockpit.workspace.name = '青葉物流｜配車アプリ'
  assert.equal(report(w.cockpit, w.log, [], undefined, 'skipped', NOW).checks.workspace_name, null)
  w.cockpit.workspace.name = 'dev-standards'
  assert.deepEqual(report(w.cockpit, w.log, [], undefined, 'skipped', NOW).checks.workspace_name, {
    name: 'dev-standards', message: '案件の名前「dev-standards」が「<顧客>｜<案件>」（社内は「社内｜<案件>」）の形になっていない。cockpit-write に { "workspace": { "name": "…" } } を渡して直す（R165）'
  })
  // 名前の欄が無くても検査で落ちず、無いことを名指しする（Codex 4）。
  delete (w.cockpit.workspace as { name?: string }).name
  const none = report(w.cockpit, w.log, [], undefined, 'skipped', NOW).checks.workspace_name!
  assert.equal(none.name, '')
  assert.ok(none.message.includes(WORKSPACE_NAME_FORM))
  // 形の言い方の写しを置かない（R181）。names.ts で形を書くのは WORKSPACE_NAME_FORM の 1 か所だけ。
  const src = readFileSync(new URL('./names.ts', import.meta.url), 'utf8')
  assert.equal(src.split('<顧客>').length - 1, 1)
})

test('待ちの語（追加 42・R204）: 相手は「〜の返事待ち（何を）」、出来事は「〜を待つ」、日付は「<日> に確かめる」。仕事の行は人の返事だけを顧客待ちと呼び、出来事・日付は出来事待ち', () => {
  assert.equal(waitLabel({ kind: 'person', who: '岩田さん', what: '日程案への返事と認証情報' }), '岩田さんの返事待ち（日程案への返事と認証情報）')
  assert.equal(waitLabel({ kind: 'event', what: '次に上限に当たったときの本物の席の切り替え' }), '次に上限に当たったときの本物の席の切り替えを待つ')
  assert.equal(waitLabel({ kind: 'event', what: 'ログインが実際に切れる日を待つ' }), 'ログインが実際に切れる日を待つ')
  assert.equal(waitLabel({ kind: 'event', what: 'Bot 3 体の知らせ', need: 3, met: [{ by: 'n-1', at: 'x' }] }), 'Bot 3 体の知らせを待つ（1/3 件届いた）')
  assert.equal(waitLabel({ kind: 'date', on: '2026-12-04', what: '通知が出たかを確かめる' }), `${fmtDate('2026-12-04')} に確かめる: 通知が出たかを確かめる`)
  assert.equal(waitLabel({ kind: 'slot', why: '空き枠' }), '空き枠の順番待ち（空き枠）')
  const w = ws(0)
  const s = w.cockpit.streams[0]!.id
  w.cockpit.cards = w.cockpit.cards.filter((c) => c.stream !== s)
  const job = () => derive(w.cockpit, w.log, [], '/a', undefined, NOW).jobs.find((j) => j.id === s)!
  w.cockpit.tasks = [{ id: 'k1', stream: s, phase: '確認', title: '撮影を待つ', state: 'open', wait: { kind: 'event', what: 'スマホでの撮影' } }]
  assert.deepEqual([job().state, job().label], ['outside', 'スマホでの撮影を待つ'])
  w.cockpit.tasks.push({ id: 'k2', stream: s, phase: '確認', title: '返事', state: 'open', wait: { kind: 'person', who: '田中さん', what: '認証情報' } })
  assert.deepEqual([job().state, job().label], ['customer', '田中さんの返事待ち（認証情報）'])
  // 解いた事実（met）がそろえば待ちが解け、着手できる。
  w.cockpit.tasks[1]!.wait!.met = [{ by: 'u-3', at: '2026-11-21T09:00:00+09:00' }]
  // 仕事に開いた担当がいれば、着手できるタスクは担当が受け持つ（t159）。
  assert.equal(derive(w.cockpit, w.log, [], '/a', undefined, NOW).tasks.get('k2')!.label, '担当「配車画面の改修」が受け持つ')
  w.cockpit.owners = []
  assert.equal(derive(w.cockpit, w.log, [], '/a', undefined, NOW).tasks.get('k2')!.label, '着手できる')
})

test('push の一任（R95・R173）: 有効な permission（scope push・allow true）があれば push の許すを出させず、窓口が自分で push する印を出す。置き換えられた一任は数えない', () => {
  const w = ws(2)
  for (const t of w.cockpit.tasks) t.state = 'ok'
  w.cockpit.cards = w.cockpit.cards.filter((x) => !(x.kind === 'permit' && x.scope === 'push'))
  const checks = (rulings: Ruling[]) => report(w.cockpit, w.log, [], undefined, 'skipped', NOW, undefined, { rulings }).checks
  assert.deepEqual([checks([]).push_check, checks([]).push_delegated], [true, false])
  const given: Ruling = { id: 'R9', kind: 'permission', scope: 'push', allow: true, text: 'この案件の push は窓口に任せる' }
  assert.deepEqual([checks([given]).push_check, checks([given]).push_delegated], [false, true])
  // 撤回（supersedes）された一任・禁止・別の単位は一任に数えない。
  assert.equal(checks([given, { id: 'R10', kind: 'revoke', supersedes: ['R9'] }]).push_check, true)
  assert.equal(checks([{ ...given, allow: false }]).push_check, true)
  assert.equal(checks([{ ...given, scope: '本番' }]).push_check, true)
  // push_delegated は push_check と同じ時機の印（hook が「今 push する」と読む）。作業中のタスクがあるあいだは、一任があっても出さない。
  w.cockpit.tasks[0]!.state = 'run'
  assert.deepEqual([checks([given]).push_check, checks([given]).push_delegated], [false, false])
  // 判断の記録の行から scope と allow を読む。
  assert.deepEqual(parseRulings('{"id":"R9","kind":"permission","scope":"push","allow":true}\n').map((r) => [r.scope, r.allow]), [['push', true]])
})

test('確認日（R142・R171・R204）: date の待ちは、その日が来たら着手できる（済にはしない）にし、その日の 0:00 より後に動いていなければ 1 行出す。日付の前と、動いたあとは出さない', () => {
  const w = ws(0)
  const s = w.cockpit.streams[0]!.id
  w.cockpit.owners = []
  const today = tokyoDay(NOW)
  w.cockpit.tasks = [
    { id: 'k1', stream: s, phase: '確認', title: '通知を確かめる', state: 'open', wait: { kind: 'date', on: today, what: 'ログインが切れたときの通知が出たか' } },
    { id: 'k2', stream: s, phase: '確認', title: '来週見直す', state: 'open', wait: { kind: 'date', on: '2026-11-30', what: '見直す' } },
    { id: 'k3', stream: s, phase: '確認', title: '済んだもの', state: 'ok' }
  ]
  const start = tokyoStart(today)
  const seen = (at: number): TaskSeen => Object.fromEntries(w.cockpit.tasks.map((t) => [t.id, { sig: taskSig(t), at: new Date(at).toISOString() }]))
  const facts = { workers: [], terminals: [] as string[] }
  const d = derive(w.cockpit, w.log, [], '/a', facts, NOW, { taskSeen: seen(start - 3_600_000) })
  assert.deepEqual(d.idle.map((x) => [x.task, x.check, x.since]), [['k1', today, new Date(start).toISOString()]])
  // 確認日の来たタスクは窓口が片付けるもので、私の番の行にしない（t176。窓は全体のタスクの行の確認日の印で出す）。
  assert.ok(!d.queue.some((r) => r.card.tasks?.includes('k1')))
  // 日付が来ても済にはしない（日付は証拠ではない。Astra 2 の 5）。日付の前は待ち。
  assert.deepEqual([d.tasks.get('k1')!.state, d.tasks.get('k1')!.label], ['run', '確かめる日が来た: ログインが切れたときの通知が出たか'])
  assert.deepEqual([d.tasks.get('k2')!.state, d.tasks.get('k2')!.hold?.kind], ['wait', 'date'])
  // その日に窓口がタスクを動かしたら確認日の行は出さない（着手できるタスクとして、2 時間の線で見る）。0:00 ちょうどの動きは「0:00 より後」ではないので出す（Codex 2）。
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', facts, NOW, { taskSeen: seen(start + 60_000) }).idle.map((x) => [x.task, x.check, x.line]), [['k1', undefined, 2]])
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', facts, start + 90 * 60_000, { taskSeen: seen(start + 60_000) }).idle, [])
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', facts, NOW, { taskSeen: seen(start) }).idle.map((x) => [x.task, x.check]), [['k1', today]])
  // 手元の時計が UTC でも、東京の 0:01 には確認日が来ている（Codex 2）。
  const tz = process.env.TZ
  try {
    process.env.TZ = 'UTC'
    const at = start + 60_000
    assert.deepEqual(derive(w.cockpit, w.log, [], '/a', facts, at, { taskSeen: seen(start - 3_600_000) }).idle.map((x) => [x.task, x.check]), [['k1', today]])
  } finally {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  }
  // hook は task@since で 1 回だけ流す。同じ日のあいだは since が変わらない。
  const r = (now: number) => report(w.cockpit, w.log, [], facts, 'ok', now, undefined, { taskSeen: seen(start - 3_600_000) }).checks.idle_tasks.map((x) => `${x.task}@${x.since}`)
  assert.deepEqual(r(NOW), r(NOW + 3_600_000))
})

test('見張る仕事の検査（R152）: watch の無い見張る仕事と、Orca に無い automation を名指しする。Orca を読めなければ有無は言わない', () => {
  const w = ws(0)
  w.cockpit.streams.push(
    { id: 'v1', title: '見回り', form: 'watch', watch: { automation: 'auto-1', targets: ['管理表'], to: '窓口' } },
    { id: 'v2', title: '書きかけ', form: 'watch' },
    { id: 'v3', title: '消えた Bot', form: 'watch', watch: { automation: 'auto-gone', targets: ['Slack'], to: '窓口' } }
  )
  const checks = (automations?: { id: string; name: string }[]) => report(w.cockpit, w.log, [], { workers: [], automations }, 'ok', NOW).checks
  assert.deepEqual(checks([{ id: 'auto-1', name: '見回り' }]).watch_missing, ['v2'])
  assert.deepEqual(checks([{ id: 'auto-1', name: '見回り' }]).watch_unknown, ['v3（auto-gone）'])
  assert.deepEqual(checks(undefined).watch_unknown, [])
})

test('放置の検出（R170）: worker も担当も動いていない作業中・着手できるは 2 時間、順番待ち・深田さん待ちは 24 時間で 1 行。外の待ち（相手・出来事・日付の前）は拾わず、checks は動くたびに起点が変わる', async () => {
  const w = ws(0)
  const s = w.cockpit.streams[0]!.id
  w.cockpit.owners = []
  w.cockpit.tasks = [
    { id: 'k1', stream: s, phase: '作成', title: '一覧を作る', state: 'open' },
    { id: 'k2', stream: s, phase: '調査', title: '前提を調べる', state: 'open', wait: { kind: 'slot', why: '空き枠' } },
    { id: 'k3', stream: s, phase: '確認', title: '先方の返事を待つ', state: 'open', wait: { kind: 'person', who: '田中さん', what: '返事' } },
    { id: 'k4', stream: s, phase: '確認', title: '来週見直す', state: 'open', wait: { kind: 'date', on: '2026-11-30', what: '見直す' } }
  ]
  const at = (min: number) => new Date(NOW - min * 60_000).toISOString()
  const seen = (mins: Record<string, number>): TaskSeen => Object.fromEntries(w.cockpit.tasks.map((t) => [t.id, { sig: taskSig(t), at: at(mins[t.id] ?? 0) }]))
  const facts = { workers: [], terminals: [] as string[] }
  const idle = (mins: Record<string, number>, f: typeof facts | undefined) => derive(w.cockpit, w.log, [], '/a', f, NOW, { taskSeen: seen(mins) }).idle.map((x) => x.task)
  assert.deepEqual(idle({ k1: 119, k2: 1439, k3: 9999, k4: 9999 }, facts), [])
  assert.deepEqual(idle({ k1: 120, k2: 1440, k3: 9999, k4: 9999 }, facts), ['k1', 'k2'])
  // Orca を読めていないと、作業中が動いているか分からないので拾わない（未着手は拾う）。窓は端末の一覧が無いことで分かる。
  assert.deepEqual(idle({ k1: 300, k2: 1440 }, undefined), ['k2'])
  assert.deepEqual(idle({ k1: 300, k2: 1440 }, { workers: [] } as unknown as typeof facts), ['k2'])
  // チャットの担当が結ばれた作業中は、担当の様子（agent list）を読めていなければ保留し、読めて作業中でなければ拾う。
  w.cockpit.owners = [{ id: 'o1', title: '一覧の担当', stream: s, session: 'sess-1' }]
  assert.deepEqual(idle({ k1: 300, k2: 1440 }, facts), ['k2'])
  assert.deepEqual(idle({ k1: 300, k2: 1440 }, { ...facts, owners: [{ session: 'sess-1', kind: 'chat', state: 'working' }] } as typeof facts), ['k2'])
  assert.deepEqual(idle({ k1: 300, k2: 1440 }, { ...facts, owners: [{ session: 'sess-1', kind: 'chat', state: 'done' }] } as typeof facts), ['k1', 'k2'])
  // 窓で agent list だけを読めなかった回は、前の値（初回は空）が残っていても保留する（Codex 2 巡目）。
  assert.deepEqual(idle({ k1: 300, k2: 1440 }, { ...facts, owners: [], ownersStale: true } as typeof facts), ['k2'])
  // hook の CLI（orcaFacts）も担当の様子を読み、読めなければ無いまま渡す（窓と同じ判定にするため。Codex 1）。
  const cli = (agents?: () => Promise<OwnerLive[]>) => orcaFacts('/ws', w.cockpit, async () => [], async () => [], async () => null, undefined, undefined, undefined, agents).then((x) => x.facts!)
  const live: OwnerLive[] = [{ session: 'sess-1', kind: 'chat', state: 'working' }]
  assert.deepEqual((await cli(async () => live)).owners, live)
  assert.equal((await cli(async () => { throw new Error('orca が無い') })).owners, undefined)
  assert.deepEqual(idle({ k1: 300, k2: 1440 }, (await cli(async () => live)) as typeof facts), ['k2'])
  w.cockpit.owners = []
  const d = derive(w.cockpit, w.log, [], '/a', facts, NOW, { taskSeen: seen({ k1: 150 }) })
  // 動いていないタスクは私の番の行にせず（t176）、idle にだけ持つ（窓は全体のタスクの行と整理の欄、窓口には hook が流す）。
  assert.deepEqual(d.idle.map((x) => [x.task, x.hours, x.from]), [['k1', 2, '帳簿の更新']])
  assert.ok(!d.queue.some((r) => r.card.tasks?.includes('k1')))
  // 窓が覚えた印と中身が違う（まだ覚えていない変化）なら、今動いたとみなす。
  const changed = seen({ k1: 300 })
  w.cockpit.tasks[0]!.next = '並べ替えを足す'
  assert.deepEqual(derive(w.cockpit, w.log, [], '/a', facts, NOW, { taskSeen: changed }).idle.map((x) => x.task), [])
  // checks は「task@since」で 1 回だけ流す前提: 同じあいだは since が変わらず、動いたあとまた越えると since が変わる。
  const r1 = report(w.cockpit, w.log, [], facts, 'ok', NOW, undefined, { taskSeen: seen({ k1: 130 }) }).checks.idle_tasks
  const r2 = report(w.cockpit, w.log, [], facts, 'ok', NOW + 30 * 60_000, undefined, { taskSeen: seen({ k1: 130 }) }).checks.idle_tasks
  assert.deepEqual(r1.map((x) => `${x.task}@${x.since}`), r2.map((x) => `${x.task}@${x.since}`))
  const r3 = report(w.cockpit, w.log, [], facts, 'ok', NOW, undefined, { taskSeen: seen({ k1: 125 }) }).checks.idle_tasks
  assert.notEqual(r3[0]!.since, r1[0]!.since)
})

test('放置の検出の起点: 常駐のプロセスがタスクの中身の変わった時刻を taskseen.json に覚え、変わらなければ書き換えず、済んだタスクは消す', async () => {
  const { loadFiles, recordTaskSeen, emptyFiles } = await import('./store.ts')
  const root = mkdtempSync(path.join(os.tmpdir(), 'cockpit-seen-'))
  mkdirSync(path.join(root, '.orca', 'cockpit'), { recursive: true })
  const w = ws(0)
  w.cockpit.tasks = [{ id: 'k1', stream: w.cockpit.streams[0]!.id, phase: '作成', title: 'a', state: 'run' }, { id: 'k2', stream: w.cockpit.streams[0]!.id, phase: '作成', title: 'b', state: 'ok' }]
  writeFileSync(path.join(root, '.orca', 'cockpit.json'), JSON.stringify(w.cockpit))
  let files = await loadFiles(root, emptyFiles())
  files.taskSeen = await recordTaskSeen(root, files, NOW)
  assert.deepEqual(Object.keys(files.taskSeen), ['k1'])
  assert.equal(files.taskSeen.k1!.at, new Date(NOW).toISOString())
  files = await loadFiles(root, files)
  assert.equal((await recordTaskSeen(root, files, NOW + 60_000)).k1!.at, new Date(NOW).toISOString(), '中身が同じなら起点を動かさない')
  w.cockpit.tasks[0]!.phase = '確認'
  writeFileSync(path.join(root, '.orca', 'cockpit.json'), JSON.stringify(w.cockpit))
  files = await loadFiles(root, files)
  assert.equal((await recordTaskSeen(root, files, NOW + 60_000)).k1!.at, new Date(NOW + 60_000).toISOString())
  assert.equal(JSON.parse(readFileSync(path.join(root, '.orca', 'cockpit', 'taskseen.json'), 'utf8')).k1.at, new Date(NOW + 60_000).toISOString())
  // 時刻の読めない項目は捨てて初めて見たものとして記録し直す（判定全体が例外で止まらない。Codex 3）。
  writeFileSync(path.join(root, '.orca', 'cockpit', 'taskseen.json'), JSON.stringify({ k1: { sig: taskSig(w.cockpit.tasks[0]!), at: 'broken' } }))
  files = await loadFiles(root, files)
  assert.deepEqual(files.taskSeen, {})
  assert.equal((await recordTaskSeen(root, files, NOW + 120_000)).k1!.at, new Date(NOW + 120_000).toISOString())
})

test('古い帳簿の読み替え（R204）: 手書きの run・idle・wait・stop は open に、waiting_on は wait に（名前だけなら person、空き枠は slot、ほかは event、順番待ちの先は after）、check_on は date に。済のタスクの待ちと status は捨てる', () => {
  const raw = {
    version: 2, workspace: { name: '社内｜x' }, streams: [{ id: 's1', title: '仕事' }], cards: [],
    tasks: [
      { id: 't1', stream: 's1', phase: '作成', title: 'a', state: 'idle', status: '古い状況' },
      { id: 't2', stream: 's1', phase: '作成', title: 'b', state: 'idle', waiting_on: '空き枠' },
      { id: 't3', stream: 's1', phase: '作成', title: 'c', state: 'idle', waiting_on: 't1 の取り込み（同じファイルを触る）' },
      { id: 't4', stream: 's1', phase: '確認', title: 'd', state: 'wait', waiting_on: '岩田さん（認証情報）', waiting_since: '2026-11-17' },
      { id: 't5', stream: 's1', phase: '確認', title: 'e', state: 'wait', waiting_on: 'Bot の次の知らせ' },
      { id: 't6', stream: 's1', phase: '確認', title: 'f', state: 'idle', check_on: '2026-12-04', next: '通知が出たかを確かめる' },
      { id: 't7', stream: 's1', phase: '確認', title: 'g', state: 'ok', waiting_on: '深田さんの switch' },
      { id: 't8', stream: 's1', phase: '確認', title: 'h', state: 'wait', waiting_on: '先方（日程）', check_on: '2026-12-01' }
    ]
  }
  const c = parseCockpit(JSON.stringify(raw))
  assert.deepEqual(c.tasks.map((t) => [t.id, t.state, t.wait ?? null, t.after ?? null]), [
    ['t1', 'open', null, null],
    ['t2', 'open', { kind: 'slot', why: '空き枠' }, null],
    ['t3', 'open', null, ['t1']],
    ['t4', 'open', { kind: 'person', who: '岩田さん', what: '認証情報', since: '2026-11-17' }, null],
    ['t5', 'open', { kind: 'event', what: 'Bot の次の知らせ' }, null],
    ['t6', 'open', { kind: 'date', on: '2026-12-04', what: '通知が出たかを確かめる' }, null],
    ['t7', 'ok', null, null],
    // 待ちの文と確認日が両方あれば待ちの文を採る（日付で解くと、返事が無いまま着手できると出る。Astra 3 の中 3）
    ['t8', 'open', { kind: 'person', who: '先方', what: '日程' }, null]
  ])
  for (const t of c.tasks) for (const k of ['status', 'waiting_on', 'waiting_since', 'check_on']) assert.equal((t as Record<string, unknown>)[k], undefined)
  const d = derive(c, { ops: [] }, [], '/x', undefined, NOW)
  assert.deepEqual([...d.tasks.values()].map((t) => [t.task.id, t.state]), [['t1', 'run'], ['t2', 'idle'], ['t3', 'idle'], ['t4', 'wait'], ['t5', 'wait'], ['t6', 'wait'], ['t7', 'ok'], ['t8', 'wait']])
})

test('タスクの判定（R204）: 見ての承認で済。反映前に取り消した承認・効果を start にした結び付きは済にしない。開いた私の番は worker が動いていても深田さん待ち、直しを伝えたら修正中', () => {
  const w = ws(0)
  const c = w.cockpit
  c.cards.find((x) => x.id === 'r5')!.tasks = ['t1']
  const at = '2026-11-21T00:30:00.000Z'
  const judge = (log: UserLog, facts?: Parameters<typeof judgeTasks>[3]) => judgeTasks(c, log, overlay(c, log), facts, NOW).get('t1')!
  const acc: UserLog = { ops: [{ op_id: 50, at, item_id: 'r5', item_rev: 1, type: 'accept' }] }
  assert.deepEqual([judge(acc).state, judge(acc).done], ['ok', 'card'])
  assert.notEqual(judge({ ops: [...acc.ops, { op_id: 51, at, item_id: 'r5', item_rev: 1, type: 'undo', undo_of: 50 }] }).state, 'ok')
  // 開いた見ては、worker が作業中でも深田さんの番（Astra 3 の中 1）。
  const working = { workers: [], dispatches: { ctx_aoba_list: { state: 'dispatched', liveness: 'live' } } }
  assert.equal(judge({ ops: [] }, working).state, 'wait')
  assert.match(judge({ ops: [] }, working).label, /^深田さんの.+待ち（r5）$/)
  // 直しを伝えた（本文つきの talk）は修正中で、深田さん待ちにしない。
  const fix: UserLog = { ops: [{ op_id: 52, at, item_id: 'r5', item_rev: 1, type: 'talk', text: '並び順を逆に' }] }
  assert.deepEqual([judge(fix).state, judge(fix).label], ['run', '修正中（r5 の直し）'])
  assert.equal(judge(fix, working).label, 'worker が修正中（r5 の直し）')
  // 結び付きの効果を start にすれば、承認は着手の合図で済にはしない。
  c.cards.find((x) => x.id === 'r5')!.effects = { t1: 'start' }
  assert.equal(judge(acc).state, 'run')
  // 承認 → 反映前に取消 → 同じ版で別の操作で閉じた: 過去の承認で済にしない（Astra 4 の重大 1）。
  c.cards.find((x) => x.id === 'r5')!.effects = { t1: 'done' }
  Object.assign(c.cards.find((x) => x.id === 'r5')!, { state: 'done', resolved_by: 'user', resolved_at: at })
  const closedByOther: UserLog = { ops: [...acc.ops, { op_id: 51, at, item_id: 'r5', item_rev: 1, type: 'undo', undo_of: 50 }, { op_id: 52, at, item_id: 'r5', item_rev: 1, type: 'skip' }] }
  assert.notEqual(judge(closedByOther).state, 'ok')
  assert.equal(judge(acc).state, 'ok')
  // 反映して閉じたあとの取り消しは、窓口の再判断まで済を残す（Astra 5 の重大）。
  assert.equal(judge({ ops: [...acc.ops, { op_id: 53, at: '2026-11-21T01:00:00.000Z', item_id: 'r5', item_rev: 1, type: 'undo', undo_of: 50 }] }).state, 'ok')
})

test('待ちの解け方（R204）: 同じ証拠は 1 件に数え、旧い待ちの半角の括弧も何を待つかに読む', () => {
  const met = (by: string[]) => ({ kind: 'event' as const, what: '知らせ', need: 2, met: by.map((b) => ({ by: b, at: '' })) })
  assert.equal(waitMet(met(['n-7', 'n-7'])), false)
  assert.match(waitLabel({ ...met(['n-7', 'n-7']), need: 3 }), /（1\/3 件届いた）/)
  assert.equal(waitMet(met(['n-7', 'n-8'])), true)
  assert.deepEqual(legacyWait({ id: 't1', waiting_on: '田中さん (認証情報)' }, 'wait').wait, { kind: 'person', who: '田中さん', what: '認証情報' })
})

test('状況の文の元（R204）: 仕事のタスクの判定と開いたカードを並べ、待ちが解けると変わる。古い文の代わりは判定から作る', () => {
  const w = ws(0)
  const c = w.cockpit
  const views = overlay(c, w.log)
  const basis = (cc: Cockpit) => streamBasis(cc, judgeTasks(cc, w.log, views, undefined, NOW), views, 's3')
  const before = basis(c)
  assert.ok(before.some((x) => x.startsWith('t3:wait:person:0/1:')), before.join())
  assert.ok(before.includes('w1:waiting@2'))
  const met = structuredClone(c)
  met.tasks.find((t) => t.id === 't3')!.wait!.met = [{ by: 'u-1', at: '2026-11-21T09:00:00+09:00' }]
  assert.notDeepEqual(basis(met), before)
  const tasks = [...judgeTasks(c, w.log, views, undefined, NOW).values()].filter((t) => t.task.stream === 's3')
  assert.match(statusFallback(tasks), /状況の文が古い/)
})

test('許可の確認の題は、何をするかが初見で分かる文にする（行の先頭の「許可」と重ねず、コマンドをそのまま題にしない）', () => {
  assert.equal(permitTitle({ text: 'git push origin feature/log-summary', body: ['Bash command', 'Push', 'git push origin feature/log-summary'] }), 'feature/log-summary を origin に push する')
  assert.equal(permitTitle({ text: 'Bash: git push -u origin main' }), 'main を origin に push する')
  assert.equal(permitTitle({ text: 'echo kt3 > c.txt', body: ['Bash command', 'Write kt3', 'echo kt3 > c.txt'] }), 'echo kt3 > c.txt を実行する')
  assert.equal(permitTitle({ text: 'src/a.ts', body: ['Edit file', 'src/a.ts'] }), 'src/a.ts を書き換える')
  assert.equal(permitTitle({ text: 'mcp__x__y' }), 'mcp__x__y')
  // 削除・強制・refspec の push は、文にすると別の操作に読めるので、コマンドのまま実行する文にする。
  assert.equal(permitTitle({ text: 'Bash: git push --delete origin old' }), 'git push --delete origin old を実行する')
  assert.equal(permitTitle({ text: 'Bash: git push --force origin' }), 'git push --force origin を実行する')
  assert.equal(permitTitle({ text: 'Bash: git push origin +main' }), 'git push origin +main を実行する')
  assert.equal(permitTitle({ text: 'Bash: git push origin :old' }), 'git push origin :old を実行する')
  // 改行のあとは別のコマンドなので、1 つの push として読まない（Codex 2 回目 3）。
  assert.equal(permitTitle({ text: 'git push origin\nmain', body: ['Bash command', 'git push origin\nmain'] }), 'git push origin ほか 1 行を実行する')
})

test('残っている worker（t176）: 済んでいない担当と本線のエージェントは数えず、Dispatch の終わった worker（確認のカードが開いていても）と、どのタスクにも結ばれずにターンを終えた worker を数える。数えた worker の停止は詰まりの行にしない', () => {
  const w = ws(0)
  const s = w.cockpit.streams[0]!.id
  w.cockpit.owners = [{ id: 'o1', title: '担当', stream: s, session: 'sess-owner' }]
  w.cockpit.tasks = [{ id: 'k1', stream: s, phase: '作成', title: '一覧を作る', state: 'run', worker: { task_id: 'task_k1', dispatch_id: 'ctx_k1' } }]
  w.cockpit.cards.push({ id: 'v9', rev: 1, kind: 'review', state: 'open', title: '一覧を確かめる', stream: s, tasks: ['k1'], href: 'https://example.com/v9', look_for: ['並び'], request: '一覧を作って' } as Card)
  const agent = (over: Partial<AgentRow>): AgentRow => ({ terminalId: null, title: 'w', agent: 'claude', state: 'done', since: NOW - 3_600_000, worktree: '/a-child', ...over })
  const workers = [
    agent({ title: '担当のチャット', session: 'sess-owner', chat: true }),
    agent({ title: '窓口の相談のタブ', worktree: '/a', terminalId: 'term_consult' }),
    agent({ title: '一覧の worker', terminalId: 'term_k1', task: 'k1', stop: 'interrupted' }),
    agent({ title: '前の調べもの', terminalId: 'term_old' }),
    agent({ title: '作業中の worker', terminalId: 'term_busy', state: 'working' })
  ]
  const facts: OrcaFacts = { workers, terminals: ['term_k1', 'term_old', 'term_busy', 'term_consult'], dispatches: { ctx_k1: { state: 'succeeded', terminal: 'term_k1', settledAt: NOW - 3_600_000 } } }
  const d = derive(w.cockpit, w.log, [], '/a', facts, NOW)
  assert.deepEqual(d.leftover.map((a) => a.title), ['一覧の worker', '前の調べもの'])
  assert.ok(!d.queue.some((r) => r.agent?.terminalId === 'term_k1'), '残っている worker の中断は詰まりの行にしない')
})

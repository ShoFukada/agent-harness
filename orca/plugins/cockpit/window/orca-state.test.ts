import assert from 'node:assert/strict'
import { test } from 'node:test'
import { busyWorker, carryLast, coordinating, currentDispatches, openQuestions, readRuns, orcaAgents, orcaDispatches, ownerPaths, workspaceStreams, pluginProblem, questionFacts, screenAsk, stopReason, toolAsk, type PluginRow, type PsAgent, type PsRow, type RunPage, type RunWorker, type TaskLink, type WorkerShow } from './orca-state.ts'
import { emptyCache, emptySnapshot, readSnapshot } from './orca-snapshot.ts'
import type { Orca } from './orca-cli.ts'

const row = (o: Partial<PluginRow>): PluginRow => ({ pluginKey: 'local.cockpit', status: 'running', needsReconsent: false, isDev: false, ...o })

test('操縦席のプラグインが承認待ち・止まっている・無い・開発用に置き換わっているときだけ、切り替えが止まる理由を出す', () => {
  assert.equal(pluginProblem([row({}), row({ pluginKey: 'other', status: 'invalid' })]), undefined)
  assert.equal(pluginProblem([row({ status: 'idle' })]), undefined)
  assert.equal(pluginProblem([row({ status: 'pending', needsReconsent: true })]), 'Orca のプラグインが承認待ちのため、Orca に合わせた切り替えが止まっています')
  assert.equal(pluginProblem([row({ needsReconsent: true })]), 'Orca のプラグインが承認待ちのため、Orca に合わせた切り替えが止まっています')
  assert.equal(pluginProblem([row({ status: 'errored' })]), 'Orca のプラグインが止まっている（errored）ため、Orca に合わせた切り替えが止まっています')
  // Orca は入れた時点の写しを動かすので、フォルダの中身と hash が違えば入れ直しを促す
  assert.match(pluginProblem([row({ source: { reference: '/x', contentHash: 'old' }, folderHash: 'new' })]) ?? '', /古い写しのまま.*orca plugin update local\.cockpit/)
  assert.equal(pluginProblem([row({ source: { reference: '/x', contentHash: 'same' }, folderHash: 'same' })]), undefined)
  assert.equal(pluginProblem([row({ source: { reference: '/x', contentHash: 'old' }, folderHash: null })]), undefined)
  assert.equal(pluginProblem([]), 'Orca に操縦席のプラグインが入っていないため、Orca に合わせた切り替えが止まっています')
  assert.match(pluginProblem([row({}), row({ isDev: true, source: { reference: '/w/cockpit-window/orca/plugins/cockpit' } })])!, /開発用の読み込み（\/w\/cockpit-window\/orca\/plugins\/cockpit）に置き換わっています/)
  // 窓（利用者向け）: 動いている開発用の読み込みと写しの古さは出さず、開発用の読み込みの停止・承認待ちは出す。
  assert.equal(pluginProblem([row({}), row({ isDev: true })], true), undefined)
  assert.equal(pluginProblem([row({ source: { reference: '/x', contentHash: 'old' }, folderHash: 'new' })], true), undefined)
  assert.equal(pluginProblem([row({}), row({ isDev: true, status: 'errored' })], true), 'Orca のプラグインが止まっている（errored）ため、Orca に合わせた切り替えが止まっています')
  assert.equal(pluginProblem([row({ isDev: true, status: 'pending' })], true), 'Orca のプラグインが承認待ちのため、Orca に合わせた切り替えが止まっています')
})

const agent = (paneKey: string, over: Partial<PsAgent> = {}): PsAgent => ({ paneKey, state: 'working', stateStartedAt: 1, hasLivePty: true, ...over })

test('窓口の子の担当と、担当の子（窓口の孫）の worker を拾い、ほかの木の worker は拾わない', () => {
  const ps: PsRow[] = [
    { worktreeId: 'r::main', path: '/w/main', parentWorktreeId: null, agents: [agent('t:main')] },
    { worktreeId: 'r::lead', path: '/w/lead', parentWorktreeId: 'r::main', agents: [agent('t:lead')] },
    { worktreeId: 'r::w1', path: '/w/w1', parentWorktreeId: 'r::lead', agents: [agent('t:w1', { state: 'blocked' })] },
    { worktreeId: 'r::other', path: '/w/other', parentWorktreeId: null, agents: [agent('t:o')] },
    { worktreeId: 'r::ow', path: '/w/ow', parentWorktreeId: 'r::other', agents: [agent('t:ow')] }
  ]
  const { main, workers } = orcaAgents('/w/main', ps, new Map(), undefined)
  assert.equal(main?.worktree, '/w/main')
  assert.deepEqual(workers.map((w) => w.worktree), ['/w/lead', '/w/w1'])
})

test('今の Dispatch: Run のタスクの Dispatch を follow_up_of でつなぎ、最初の Task から最後の続きまでたどる。follow_up_of は覚えて問い合わせ直さない', async () => {
  const c = {
    version: 2, workspace: { name: 'x' }, streams: [], cards: [],
    tasks: [
      { id: 't1', stream: 's', phase: '実装', title: 'a', state: 'open', worker: { run_id: 'run_1', task_id: 'task_a' } },
      { id: 't2', stream: 's', phase: '実装', title: 'b', state: 'open', worker: { run_id: 'run_1', task_id: 'task_x' } },
      { id: 't3', stream: 's', phase: '実装', title: 'c', state: 'ok', worker: { run_id: 'run_2', task_id: 'task_z' } }
    ]
  } as const
  const linkOf: Record<string, TaskLink> = {
    task_a: { dispatch: 'ctx_a', followUpOf: null },
    task_b: { dispatch: 'ctx_b', followUpOf: 'ctx_a' },
    task_c: { dispatch: 'ctx_c', followUpOf: 'ctx_b' },
    task_x: { dispatch: 'ctx_x', followUpOf: null },
    task_new: { dispatch: null, followUpOf: null }
  }
  const asked: string[] = []
  const chain = {
    tasks: async (run: string) => {
      asked.push(run)
      return ['task_a', 'task_b', 'task_c', 'task_x', 'task_new'].map((id) => ({ id, status: id === 'task_c' ? 'completed' : 'dispatched' }))
    },
    link: async (task: string) => {
      asked.push(task)
      return linkOf[task]!
    }
  }
  const cache = new Map<string, TaskLink>()
  const r = await currentDispatches(c as never, chain, cache)
  assert.deepEqual(r.current, { t1: 'ctx_c', t2: 'ctx_x' })
  assert.equal(r.status.ctx_c, 'completed')
  assert.deepEqual(asked, ['run_1', 'task_a', 'task_b', 'task_c', 'task_x', 'task_new'], '済んだタスクの Run は問い合わせない')
  asked.length = 0
  await currentDispatches(c as never, chain, cache)
  assert.deepEqual(asked, ['run_1', 'task_new'], 'Dispatch のまだ無いタスクだけ問い合わせ直す')
})

test('答えの無い orchestration の question だけを拾う（thread の返事・聞いた側のその後の送信・Run 宛てでないものは除く）', async () => {
  const { sampleInbox } = await import('../fixtures/demo.ts')
  const now = Date.parse('2026-11-22T01:00:00+09:00')
  const qs = openQuestions(sampleInbox(now))
  assert.deepEqual(qs.map((q) => q.id), ['msg_q1', 'msg_q2', 'msg_q4'])
  assert.deepEqual(qs[0], {
    id: 'msg_q1', run: 'run_aoba', from: 'dispatch:ctx_aoba_list', dispatch: 'ctx_aoba_list', at: now - 12 * 60_000,
    line: '一覧の既定の並びを、配送日の降順にしますか、登録順のままにしますか', text: '一覧の既定の並びを、配送日の降順にしますか、登録順のままにしますか', options: ['配送日の降順にする', '登録順のままにする']
  })
  // 担当が payload なしで送った問い（件名が題）。そのあと担当が別の知らせを送っていれば、答えを受けて動いたので拾わない。
  const fromLead = { id: 'm1', type: 'question', from_handle: 'structworker_x', to_handle: 'run:run_main', subject: '確認: 1 回だけ測ってよいか', body: '# 確認\n\n測り方の案…', created_at: '2026-11-21T14:14:47Z' }
  assert.deepEqual(openQuestions([fromLead]).map((q) => [q.line, q.dispatch]), [['確認: 1 回だけ測ってよいか', undefined]])
  assert.deepEqual(openQuestions([fromLead, { id: 'm2', type: 'status', from_handle: 'structworker_x', to_handle: 'run:run_main', created_at: '2026-11-21T14:16:02Z' }]), [])
  assert.deepEqual(openQuestions([{ ...fromLead, to_handle: 'dispatch:ctx_a' }]), [])
})

test('Orca の道具の欄から許可の問いを読み、AskUserQuestion は画面から読む。返事待ちに残った別の道具は許可と読まない', () => {
  assert.deepEqual(toolAsk({ state: 'blocked', toolName: 'Bash', toolInput: 'git push origin main' }), { kind: 'permit', text: 'Bash: git push origin main' })
  assert.equal(toolAsk({ state: 'waiting', toolName: 'AskUserQuestion', toolInput: null }), undefined)
  assert.equal(toolAsk({ state: 'waiting', toolName: 'Bash', toolInput: 'ls' }), undefined)
  assert.equal(toolAsk({ state: 'working', toolName: 'Bash', toolInput: 'ls' }), undefined)
})

test('端末の画面の末尾から、選択肢の付いた問いを読む（折り返しを繋ぎ、自由入力と相談の行は選択肢にしない）', async () => {
  const { ASK_SCREEN } = await import('../fixtures/demo.ts')
  const { sig, ...q } = screenAsk(ASK_SCREEN)!
  assert.deepEqual(q, {
    kind: 'question', text: 'キャッシュを入れて直しますか、それとも原因の調査報告だけにしますか？', options: ['キャッシュを入れて直す', '調査報告だけにする'],
    choices: [{ n: 1, label: 'キャッシュを入れて直す', note: '地図のタイルを 1 日分ためる（stg で 2 日）' }, { n: 2, label: '調査報告だけにする', note: '原因と直し方の見積もりを田中さんに出す' }],
    free: 3, before: '地図の遅さを測りました。朝 8 時台だけ 10 秒かかります。', body: ['☐ 対応の範囲']
  })
  // 枠のすぐ上が利用者の入力（❯ と、その折り返し）なら、枠の上の段落は無い（使い捨ての端末で、入力の折り返しを拾っていた）。
  const typed = ['❯ AskUserQuestion の道具で 1 問だけ聞いて。選択肢は 2', '  つ。答えを受けたら終わって。', ...ASK_SCREEN.slice(2)]
  assert.equal(screenAsk(typed)!.before, undefined)
  assert.equal(screenAsk(['⏺ 別の発言', ...ASK_SCREEN.slice(1)])!.sig, sig)
  assert.notEqual(screenAsk(ASK_SCREEN.map((l) => l.replace('調査報告だけにする', '何もしない')))!.sig, sig)
  // Claude Code の許可の確認（使い捨ての端末で撮った画面）。題は許すコマンドの全文、道具の名前と説明は枠の中の行に、案内（Tip:）は外す。
  const rule = '╌'.repeat(40)
  const permit = [
    '⏺ Writing kt1 into /tmp/keytest/a.txt', '  ⎿  $ echo kt1 > /tmp/keytest/a.txt', '─'.repeat(40), ' Bash command',
    ' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below', ' Write kt1 into /tmp/keytest/a.txt', rule, ' echo kt1 > /tmp/keytest/a.txt', rule,
    ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and always allow access to /tmp/keytest from this project', '   3. Yes, and switch to auto mode · auto mode handles these prompts for you', '   4. No',
    ' Esc to cancel · Tab to amend'
  ]
  const p = screenAsk(permit, 'permit')!
  assert.equal(p.text, 'echo kt1 > /tmp/keytest/a.txt')
  assert.equal(p.question, 'Do you want to proceed?')
  assert.deepEqual(p.body, ['Bash command', 'Write kt1 into /tmp/keytest/a.txt', 'echo kt1 > /tmp/keytest/a.txt'])
  assert.deepEqual(p.choices!.map((c) => [c.n, c.label]), [[1, 'Yes'], [2, 'Yes, and always allow access to /tmp/keytest from this project'], [3, 'Yes, and switch to auto mode · auto mode handles these prompts for you'], [4, 'No']])
  assert.equal(p.before, 'Writing kt1 into /tmp/keytest/a.txt\n$ echo kt1 > /tmp/keytest/a.txt')
  const bare = [' Bash command', '', '   git push origin main', '', ' Do you want to', ' proceed?', ' ❯ 1. Yes', "   2. Yes, and don't ask again for git push", '   3. No, and tell Claude what to do differently (esc)']
  assert.deepEqual(screenAsk(bare, 'permit')!.options, ['Yes', "Yes, and don't ask again for git push", 'No, and tell Claude what to do differently'])
  assert.equal(screenAsk(bare, 'permit')!.text, 'Do you want to proceed?')
  // 許す中身を読めない許可の確認には印を付けない（コマンドが変わっても同じ印になり、前のボタンで別のコマンドを許してしまう）。
  assert.equal(screenAsk(bare, 'permit')!.sig, undefined)
  // 選択肢の説明が入れ替われば印も変わる。
  assert.notEqual(screenAsk(ASK_SCREEN.map((l) => l.replace('1 日分', '2 日分')))!.sig, sig)
  assert.equal(screenAsk(['❯ ', '  ctx 17%']), undefined)
  // 返事待ちの画面に残ったエージェントの箇条書き（選んでいる印が無い）は問いと読まない。
  assert.equal(screenAsk(['直したこと:', '1. 一覧の並び', '2. 絞り込み', '', '❯ ']), undefined)
})

test('Run と併記した dispatch_id は今の Dispatch が引けなくても問い合わせない', async () => {
  const { sample } = await import('../fixtures/sample.ts')
  const c = sample()[0]!.cockpit
  c.tasks[0]!.worker!.dispatch_id = 'ctx_old'
  assert.deepEqual(await orcaDispatches(c, async () => assert.fail('古い Dispatch を参照した'), {}), {})
})

test('question を案件に結ぶ: 窓口の Run 宛てと、案件の木の中の担当宛てだけ。終わった Dispatch の問いは除く', async () => {
  const { sampleInbox } = await import('../fixtures/demo.ts')
  const now = Date.parse('2026-11-22T01:00:00+09:00')
  const ps: PsRow[] = [
    { worktreeId: 'w-main', path: '/w/aoba', parentWorktreeId: null, agents: [] },
    { worktreeId: 'w-aws', path: '/w/aoba-aws', parentWorktreeId: 'w-main', agents: [] },
    { worktreeId: 'w-fig', path: '/w/aoba-aws-fig', parentWorktreeId: 'w-aws', displayName: '構成図', agents: [] }
  ]
  const c = {
    main: { run_id: 'run_aoba' }, cards: [], streams: [{ id: 's1', title: '配車画面の改修' }, { id: 's2', title: 'AWS 構成案' }],
    tasks: [{ id: 't1', stream: 's1', title: '一覧の並べ替えと絞り込み', state: 'open', worker: { task_id: 'x', run_id: 'run_aoba_list' } }],
    owners: [{ id: 'o1', title: 'AWS 構成案', stream: 's2', session: 'sess-aws' }]
  } as unknown as Parameters<typeof questionFacts>[0]
  const live = (wt: string): WorkerShow => ({ projection: { stage: { worker: 'dispatched' }, liveness: { verdict: 'live' }, workspace: { id: `r::${wt}` } } })
  const shows: Record<string, WorkerShow> = { ctx_aws_fig: live('/w/aoba-aws-fig'), ctx_other: live('/elsewhere') }
  const owners = [{ session: 'sess-aws', kind: 'chat' as const, state: 'working' as const, worktree: '/w/aoba-aws' }]
  const facts = await questionFacts(c, '/w/aoba', ps, openQuestions(sampleInbox(now)), { ctx_aoba_list: { state: 'dispatched' } }, { t1: 'ctx_aoba_list' }, owners, async (d) => shows[d] ?? null)
  assert.deepEqual(facts.map((q) => [q.id, q.to, q.task, q.stream, q.asker]), [['msg_q1', 'main', 't1', 's1', undefined], ['msg_q2', 'owner', undefined, 's2', '構成図']])
  // 聞いた worker が終わっていれば、もう答えを待っていない。
  const done = await questionFacts(c, '/w/aoba', ps, openQuestions(sampleInbox(now)), { ctx_aoba_list: { state: 'succeeded', settledAt: now } }, { t1: 'ctx_aoba_list' }, owners, async (d) => shows[d] ?? null)
  assert.deepEqual(done.map((q) => q.id), ['msg_q2'])
})

test('question の持ち越しと閉じ方: 2 問目では 1 問目を消さない。300 通から外れても返事か別の送信まで残す。payload が null でも本文で読む', () => {
  const at = (m: number) => new Date(Date.parse('2026-11-22T00:00:00Z') + m * 60_000).toISOString()
  const q = (id: string, m: number) => ({ id, type: 'question', from_handle: 'structworker_x', to_handle: 'run:r', subject: `問い ${id}`, body: id, created_at: at(m) })
  assert.deepEqual(openQuestions([q('a', 0), q('b', 1)]).map((x) => x.id), ['a', 'b'])
  const carried = openQuestions([q('a', 0)])
  // a が新しい 300 通から外れた。返事も送信も無ければ残し、聞いた側が status を送ったら閉じる。
  assert.deepEqual(openQuestions([q('b', 1)], carried).map((x) => x.id), ['a', 'b'])
  assert.deepEqual(openQuestions([{ id: 's', type: 'status', from_handle: 'structworker_x', to_handle: 'run:r', created_at: at(2) }], carried), [])
  assert.deepEqual(openQuestions([{ ...q('n', 0), payload: 'null' }]).map((x) => x.text), ['n'])
})

test('端末で動く担当の worker の問いも、担当の仕事に結ぶ（端末の handle から担当の worktree を引く）', async () => {
  const ps: PsRow[] = [
    { worktreeId: 'w-main', path: '/w/main', parentWorktreeId: null, agents: [] },
    { worktreeId: 'w-lead', path: '/w/lead', parentWorktreeId: 'w-main', agents: [] },
    { worktreeId: 'w-kid', path: '/w/kid', parentWorktreeId: 'w-lead', agents: [] }
  ]
  const c = { main: { run_id: 'run_main' }, cards: [], tasks: [], streams: [{ id: 's9', title: '調査' }], owners: [{ id: 'o9', title: '調査', stream: 's9', terminal: 'term_lead' }] } as unknown as Parameters<typeof questionFacts>[0]
  const qs = openQuestions([{ id: 'q', type: 'question', from_handle: 'dispatch:ctx_kid', to_handle: 'run:run_lead', body: 'どちらにしますか', created_at: '2026-11-22T00:00:00Z', payload: JSON.stringify({ dispatchId: 'ctx_kid', question: 'どちらにしますか' }) }])
  const show = async (): Promise<WorkerShow> => ({ projection: { liveness: { verdict: 'live' }, workspace: { id: 'r::/w/kid' } } })
  const facts = await questionFacts(c, '/w/main', ps, qs, {}, {}, [], show, new Map([['term_lead', '/w/lead']]))
  assert.deepEqual(facts.map((f) => [f.to, f.stream]), [['owner', 's9']])
})

test('同じ thread の追質問では先の問いを消さない。終わった Dispatch の問いは ended に入れて持ち越しから外させる', async () => {
  const a = { id: 'a', type: 'question', from_handle: 'dispatch:ctx_1', to_handle: 'run:r', body: 'A', created_at: '2026-11-22T00:00:00Z' }
  const b = { ...a, id: 'b', body: 'B', thread_id: 'a', created_at: '2026-11-22T00:01:00Z' }
  assert.deepEqual(openQuestions([a, b]).map((x) => x.id), ['a', 'b'])
  const ps: PsRow[] = [{ worktreeId: 'w', path: '/w', parentWorktreeId: null, agents: [] }]
  const c = { main: { run_id: 'r' }, cards: [], tasks: [], streams: [] } as unknown as Parameters<typeof questionFacts>[0]
  const ended = new Set<string>()
  assert.deepEqual(await questionFacts(c, '/w', ps, openQuestions([a]), { ctx_1: null }, {}, [], async () => null, new Map(), ended), [])
  assert.deepEqual([...ended], ['a'])
})

test('担当の Run の worker: Run は新しい順に読み、知っている Run が出たページで止める。終わっていない worker だけを数え、読めなかった担当は入れない（t153）', async () => {
  const pages: Record<string, RunPage> = {
    first: { runs: [{ id: 'run_new', coordinator: 'structworker_a' }, { id: 'run_mid', coordinator: null }], next: 'p2' },
    p2: { runs: [{ id: 'run_old', coordinator: 'term_b' }] }
  }
  const asked: (string | undefined)[] = []
  const list = async (cursor?: string) => (asked.push(cursor), pages[cursor ?? 'first']!)
  const cache = new Map<string, string | null>()
  await readRuns(list, cache)
  assert.deepEqual([asked, [...cache]], [[undefined, 'p2'], [['run_new', 'structworker_a'], ['run_mid', null], ['run_old', 'term_b']]])
  asked.length = 0
  await readRuns(list, cache)
  assert.deepEqual(asked, [undefined], '2 回目は知っている Run が 1 ページ目に出るので止める')
  // 途中のページで失敗したら何も覚えず、次は 1 ページ目から読み直す（Codex 2）。
  const fresh = new Map<string, string | null>()
  await assert.rejects(readRuns(async (c) => (c ? Promise.reject(new Error('読めない')) : pages.first!), fresh))
  assert.equal(fresh.size, 0)
  // 上限のページで終わらなければ、途中までの一覧を確定しない（Codex 2 巡目 4）。
  const endless = async (c?: string) => ({ runs: [{ id: `run_${c ?? 0}`, coordinator: null }], next: `${Number(c ?? 0) + 1}` })
  await assert.rejects(readRuns(endless, fresh, 3))
  assert.equal(fresh.size, 0)

  const workers: Record<string, RunWorker[]> = {
    run_new: [
      { dispatchId: 'ctx_run', state: 'ready', liveness: 'live' }, { dispatchId: 'ctx_chat', state: 'ready', liveness: 'unverifiable' },
      { dispatchId: 'ctx_done', state: 'succeeded', liveness: 'live' }, { dispatchId: 'ctx_dead', state: 'ready', liveness: 'exited' },
      { dispatchId: 'ctx_fail', state: 'failed' }, { dispatchId: 'ctx_stop', state: 'stopped' }
    ],
    run_mid: [{ dispatchId: 'ctx_a', state: 'ready', handle: 'structworker_a', session: 'sess-a' }]
  }
  const calls: string[] = []
  const read = async (run: string) => {
    calls.push(run)
    if (run === 'run_old') throw new Error('読めない')
    return workers[run] ?? []
  }
  const owners = [{ id: 'o1', session: 'sess-a' }, { id: 'o2', handle: 'term_b' }, { id: 'o3', handle: 'term_none' }, { id: 'o4', session: 'sess-unknown' }]
  // handle の無い担当は窓口の Run（run_mid）の worker から session で引く。窓口の Run は 1 回だけ読む。
  assert.deepEqual(await coordinating(owners, cache, read, 'run_mid'), { o1: ['ctx_run', 'ctx_chat'], o3: [] })
  assert.deepEqual(calls.filter((r) => r === 'run_mid'), ['run_mid'])
  assert.deepEqual(await coordinating([{ id: 'o1', session: 'sess-a' }], cache, read), {}, '窓口の Run が無ければ handle を引けない')
  assert.equal(busyWorker({ dispatchId: 'x', state: 'dispatched' }), true)
})

test('読み直した担当の行には、同じターンの最後の返事を写す。ターンが変われば写さない（窓の題の入れ替わり。2026-11-23）', () => {
  // 本物の窓で、同じ state と updatedAt のまま last が有ると無いを行き来した値の組。
  const prev = [{ session: 'f75b', kind: 'chat' as const, state: 'done' as const, updatedAt: 1795423218378, last: '鍵の単位を足しました。\n\n前の URL は使えなくなりました。' }]
  const read = [{ session: 'f75b', kind: 'chat' as const, state: 'done' as const, updatedAt: 1795423218378 }]
  assert.deepEqual(carryLast(read, prev), prev)
  assert.deepEqual(carryLast([{ ...read[0]!, updatedAt: 1795423300000 }], prev), [{ ...read[0]!, updatedAt: 1795423300000 }])
  assert.deepEqual(carryLast([{ ...read[0]!, last: '新しい返事' }], prev)[0]!.last, '新しい返事')
  // 時刻の無い行と、作業中に戻った行には写さない（前のターンの返事を新しいターンに持ち込まない。Codex 2 巡目 3）。
  const bare = { session: 'f75b', kind: 'chat' as const, state: 'done' as const }
  assert.deepEqual(carryLast([bare], [{ ...bare, last: '前の問い？' }]), [bare])
  assert.deepEqual(carryLast([{ ...read[0]!, state: 'working' }], prev), [{ ...read[0]!, state: 'working' }])
})

test('11/28 13:44 の誤報: 200 字で切れた要約に上限の引用があっても、Orca が失敗と言っていなければ止まっていない。上限は Orca の失敗の failureKind と detail だけで決める', () => {
  // 窓口が定時ジョブの失敗を報告した長い文。Orca の worktree ps は lastAssistantMessage を 200 字で切り、outcome は success だった。
  const quoted = '受け取った依頼：\n- 失敗していた定時ジョブ knowledge-harvest（毎朝 6:00 に Claude で知識を集めるジョブ）をやり直す\n\n11/28 13:40 にいつもと同じ経路でやり直しましたが、同じ理由でまた失敗しました。Claude の週の利用枠を使い切っていて、ログには「You\'ve hit your weekly limit · resets Nov 30 at 4am (Asia/Tokyo)」と出ています。'.slice(0, 200)
  const main: PsAgent = { paneKey: 'structured-agent-session-ae54:x', orcaSessionId: 'ae54', state: 'done', stateStartedAt: 0, lastAssistantMessage: quoted, mainAgent: { outcome: 'success' } }
  assert.equal(stopReason(main), undefined)
  // 失敗でも、要約の文は見ない（failureKind も detail も無ければただのエラー）。
  assert.equal(stopReason({ ...main, mainAgent: { outcome: 'failure' } }), 'error')
  // Orca が付けた失敗の理由は今までどおり。戻る時刻は detail から読む。
  const f = { kind: 'usageLimitReached', detail: "You've hit your weekly limit · resets Nov 30 at 4am (Asia/Tokyo)", at: 0 }
  assert.equal(stopReason({ ...main, mainAgent: { outcome: 'failure' } }, f), 'limit')
  assert.equal(stopReason({ ...main, mainAgent: { outcome: 'failure' } }, { detail: f.detail, at: 0 }), 'limit')
  const [w] = orcaAgents('/ws', [{ worktreeId: 'r::ws', path: '/ws', parentWorktreeId: null, agents: [] }, { worktreeId: 'r::w', path: '/ws/w', parentWorktreeId: 'r::ws', agents: [{ ...main, mainAgent: { outcome: 'failure' } }] }], new Map(), undefined, {}, {}, { ae54: f }).workers
  assert.equal(w!.stop, 'limit')
  assert.equal(w!.reset, '11/30 04:00')
  // 成功のターンの要約に引用された上限から、戻る時刻を出さない。
  const [ok] = orcaAgents('/ws', [{ worktreeId: 'r::ws', path: '/ws', parentWorktreeId: null, agents: [] }, { worktreeId: 'r::w', path: '/ws/w', parentWorktreeId: 'r::ws', agents: [main] }], new Map(), undefined).workers
  assert.equal(ok!.stop, undefined)
  assert.equal(ok!.reset, undefined)
})

test('一覧から消えた担当は受け取りから続きをたどり、孫は直接のタスクがあるときだけ担当よりそちらを優先する', async () => {
  const { sample } = await import('../fixtures/sample.ts')
  const c = sample()[0]!.cockpit
  c.owners![0]!.worker = { run_id: 'run_aws', task_id: 'first' }
  const ps: PsRow[] = [
    { worktreeId: 'lead', path: '/lead', parentWorktreeId: null, agents: [] },
    { worktreeId: 'kid', path: '/kid', parentWorktreeId: 'lead', agents: [] }
  ]
  const chain = {
    tasks: async () => ['first', 'next'].map((id) => ({ id, status: 'done' })),
    link: async (id: string) => ({ dispatch: 'ctx_' + id, followUpOf: id === 'first' ? null : 'ctx_first' })
  }
  const paths = await ownerPaths(c, [], new Map(), chain, new Map(), async (id) => {
    assert.equal(id, 'ctx_next')
    return { projection: { workspace: { id: 'repo::/lead' } } }
  })
  const from = (active: string, current: Record<string, string> = {}) =>
    workspaceStreams(c, '/main', active, ps, new Map(), { workers: [], current, dispatches: { ctx_task: { state: 'dispatched', worktree: '/kid' } } }, paths)
  assert.deepEqual(from('/lead'), ['s2'])
  assert.deepEqual(from('/kid'), ['s2'])
  assert.deepEqual(from('/kid', { t1: 'ctx_task' }), ['s1'])
  c.owners![0]!.state = 'done'
  assert.deepEqual(from('/kid'), [])
})

test('5 許可待ちを挟んで再開しても、同じターンの始まりを保つ', async () => {
  const deps = (a: PsAgent) => ({
    orca: { ps: async () => [{ worktreeId: 'w', path: '/w', agents: [a] }], terminals: async () => [], plugins: async () => [], agents: async () => [], repos: async () => [] } as unknown as Orca,
    cache: emptyCache(), publish: () => {}, sync: async () => {}, workspaces: () => []
  })
  let snap = emptySnapshot()
  const at = async (state: PsAgent['state'], stateStartedAt: number) => {
    snap = await readSnapshot(deps(agent('p', { state, stateStartedAt })), snap)
    return snap.ps[0]!.agents[0]!.turnStartedAt
  }
  assert.equal(await at('working', 100), 100)
  assert.equal(await at('blocked', 200), 100)
  assert.equal(await at('working', 300), 100)
  assert.equal(await at('done', 400), 100)
  assert.equal(await at('done', 400), 100)
  assert.equal(await at('working', 500), 500)
})

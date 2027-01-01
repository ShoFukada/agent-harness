import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { Window } from 'happy-dom'
import { demoCards } from '../fixtures/demo.ts'
import { sample } from '../fixtures/sample.ts'
import { parseCockpit } from './model.ts'
import type { CockpitView } from './protocol.ts'
import { mount } from './controller.ts'
import type { Feed, Transport } from './controller-ctx.ts'

const NOW = Date.parse('2026-11-21T10:00:00+09:00')
const R = '/ws/aoba'

function view(i = 0, root = R): CockpitView {
  const w = sample(NOW)[i]!
  return { state: 'ok', root, cockpit: parseCockpit(JSON.stringify(w.cockpit)), log: structuredClone(w.log), archive: [], figures: {}, errors: [], workers: [], notifiedOp: 0 }
}

let close: (() => void) | undefined
afterEach(() => {
  close?.()
  close = undefined
})

function setup(views: CockpitView[] = [view()], opts: { panel?: boolean; window?: boolean } = { window: true }) {
  // 途中で落ちても前のテストの時計とグローバルを残さないよう、差し替える前に戻し方を決めておく。
  const g = globalThis as Record<string, unknown>
  let w: Window | undefined
  let saved: (readonly [string, PropertyDescriptor | undefined])[] = []
  close = () => {
    mock.timers.reset()
    for (const [k, d] of saved) d ? Object.defineProperty(g, k, d) : delete g[k]
    void w?.happyDOM.close()
  }
  mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: NOW })
  w = new Window({ url: 'http://127.0.0.1:47231/', width: 1440, height: 900 })
  const clip: string[] = []
  const globals: Record<string, unknown> = {
    window: w,
    document: w.document,
    localStorage: w.localStorage,
    matchMedia: w.matchMedia.bind(w),
    addEventListener: w.addEventListener.bind(w),
    // Orca のパネルと同じく、画面からの書き込みは断る。
    navigator: { clipboard: { writeText: async () => { throw new Error('Write permission denied.') } } }
  }
  saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const)
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(g, k, { value: v, configurable: true, writable: true })
  const calls: [string, ...unknown[]][] = []
  let opId = 100
  const t: Transport = {
    async op(input) {
      calls.push(['op', input])
      const v = structuredClone(views.find((x) => x.root === input.root)!)
      v.log.ops.push({ op_id: ++opId, at: new Date(Date.now()).toISOString(), item_id: input.item_id, item_rev: input.item_rev, type: input.type, text: input.text } as never)
      return { view: v }
    },
    talk: async (...a) => (calls.push(['talk', ...a]), { opened: true, how: '担当のチャット' }),
    notify: async (...a) => (calls.push(['notify', ...a]), { sent: true }),
    open: async (...a) => (calls.push(['open', ...a]), { opened: true }),
    openUrl: async (...a) => (calls.push(['openUrl', ...a]), { opened: true }),
    focusAgent: async (...a) => (calls.push(['focusAgent', ...a]), { focused: true, how: '端末' }),
    talkStream: async (...a) => (calls.push(['talkStream', ...a]), { opened: true, how: '担当のチャット' }),
    copy: async (text) => void clip.push(text),
    clip: async (...a) => (calls.push(['clip', ...a]), { copied: true, mentions: { leading: [], inline: [] } }),
    ask: async (input) => (calls.push(['ask', input]), { opened: true, ask: 'q9' }),
    askLookup: async (...a) => (calls.push(['askLookup', ...a]), { hits: [] }),
    askDecide: async (...a) => (calls.push(['askDecide', ...a]), { op: 1, sent: true }),
    askTab: async (...a) => (calls.push(['askTab', ...a]), { opened: true }),
    answer: async (input) => (calls.push(['answer', input]), { sent: true, how: '端末' })
  }
  const ctl = mount(t, opts)
  const feed: Feed = { views, focused: views[0]?.root }
  ctl.receive(feed)
  ctl.draw()
  const doc = w.document
  const $ = (sel: string) => doc.querySelector(sel) as unknown as HTMLElement | null
  const click = (sel: string) => {
    const el = $(sel)
    assert.ok(el, `${sel} が無い`)
    el!.click()
  }
  const key = (k: string) => doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true }) as never)
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise<void>((r) => queueMicrotask(r))
  }
  return { t, ctl, ui: ctl.ui, calls, clip, $, click, key, flush, doc, w }
}

test('窓を開くと要対応の先頭を選び、詳細を右に出す', () => {
  const s = setup()
  assert.ok(s.ui.sel?.startsWith(`${R}#`))
  assert.ok(s.$('.wdet'))
})

const ops = (s: { calls: [string, ...unknown[]][] }) => s.calls.filter((c) => c[0] === 'op').map((c) => c[1] as Record<string, unknown>)

test('選択肢を選んで「決める」と、op を送り、次の票へ進み、取り消しを 10 秒残す', async () => {
  const s = setup()
  s.click(`[data-sel="${R}#d21"]`)
  assert.equal(s.ui.sel, `${R}#d21`)
  s.click(`[data-pick="draw"][data-key="${R}#d21"]`)
  assert.equal(s.ui.picked[`${R}#d21`], 'draw')
  assert.equal((s.doc.activeElement as unknown as HTMLElement).dataset.act, 'decide', '選んだら確定のボタンに移す')
  s.click(`[data-act="decide"][data-key="${R}#d21"]`)
  await s.flush()
  assert.deepEqual(ops(s), [{ root: R, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'draw' }])
  assert.equal(s.ui.sel, `${R}#r5`)
  assert.equal(s.ui.picked[`${R}#d21`], undefined)
  assert.deepEqual(s.ui.undos.map((u) => [u.opId, u.itemId, u.label, u.to, u.until - NOW]), [[101, 'd21', '決めました「図に社内向けの入口を描き足す」', '窓口', 10_000]])
  assert.ok(s.$('[data-act="undo"][data-op="101"]'))
})

test('窓でもパネルでも、選択肢を押すと確定のボタンに移り、続く Enter で決まる（窓では移らなかった。2026-12-12）', async () => {
  for (const opts of [{ window: true }, { panel: true }]) {
    const s = setup([view()], opts)
    s.click(`[data-sel="${R}#d21"]`)
    s.click(`[data-pick="keep"][data-key="${R}#d21"]`)
    const active = s.doc.activeElement as unknown as HTMLButtonElement
    assert.deepEqual([active.dataset.act, active.dataset.key, active.disabled], ['decide', `${R}#d21`, false], JSON.stringify(opts))
    // ボタンの上の Enter はブラウザがボタンを押す。happy-dom は押さないので、押したことにする。
    active.click()
    await s.flush()
    assert.deepEqual(ops(s), [{ root: R, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'keep' }], JSON.stringify(opts))
    close?.()
    close = undefined
  }
})

test('「元に戻す」はその操作を undo で送り、戻した票を選ぶ。u キーは最後の操作を戻す', async () => {
  const s = setup()
  s.click(`[data-act="sent"][data-key="${R}#d22"]`)
  await s.flush()
  s.click(`[data-sel="${R}#r5"]`)
  s.click(`[data-act="accept"][data-key="${R}#r5"]`)
  await s.flush()
  assert.deepEqual(s.ui.undos.map((u) => u.label), ['送信済みにしました', '承認しました'])
  // 窓は最後の操作の「元に戻す」だけを出す。
  assert.deepEqual([...s.doc.querySelectorAll('[data-act="undo"]')].map((e) => (e as unknown as HTMLElement).dataset.op), ['102'])
  s.click('[data-act="undo"][data-op="102"]')
  await s.flush()
  assert.deepEqual(ops(s).at(-1), { root: R, item_id: 'r5', item_rev: 1, type: 'undo', undo_of: 102 })
  assert.equal(s.ui.sel, `${R}#r5`)
  assert.equal(s.ui.toast?.text, '元に戻しました')
  s.key('u')
  await s.flush()
  assert.deepEqual(ops(s).at(-1), { root: R, item_id: 'd22', item_rev: 2, type: 'undo', undo_of: 101 })
  assert.deepEqual(s.ui.undos, [])
})

test('u キーは今描いている案件の最後の操作を戻す（別の案件で後から操作していても）', async () => {
  const s = setup([view(0), view(1, '/ws/konan')])
  s.click(`[data-act="sent"][data-key="${R}#d22"]`)
  await s.flush()
  s.click('[data-filter="/ws/konan"]')
  s.click('[data-sel="/ws/konan#p7"]')
  s.click('[data-act="accept"][data-key="/ws/konan#p7"]')
  await s.flush()
  s.click(`[data-filter="${R}"]`)
  s.key('u')
  await s.flush()
  assert.deepEqual(ops(s).at(-1), { root: R, item_id: 'd22', item_rev: 2, type: 'undo', undo_of: 101 })
  assert.deepEqual(s.ui.undos.map((u) => u.opId), [102])
})

test('取り消しと知らせは時間がたつと消える', async () => {
  const s = setup()
  s.click(`[data-act="sent"][data-key="${R}#d22"]`)
  await s.flush()
  mock.timers.tick(5000)
  assert.equal(s.ui.undos.length, 1)
  mock.timers.tick(5000)
  assert.deepEqual(s.ui.undos, [])
  assert.equal(s.$('[data-act="undo"]'), null)
})

test('キーボード: j・k で選び、数字で選択肢を選び、Enter で決める。Esc で選択を外す', async () => {
  const s = setup()
  s.key('j')
  assert.equal(s.ui.sel, `${R}#d21`)
  s.key('k')
  assert.equal(s.ui.sel, `${R}#d22`)
  s.key('j')
  s.key('2')
  assert.equal(s.ui.picked[`${R}#d21`], 'draw')
  // ボタンの上の Enter はボタンの操作にする（キーの処理では決めない）。
  ;(s.$(`[data-act="decide"][data-key="${R}#d21"]`) as HTMLElement).dispatchEvent(new s.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  await s.flush()
  assert.deepEqual(ops(s), [])
  s.key('Enter')
  await s.flush()
  assert.deepEqual(ops(s), [{ root: R, item_id: 'd21', item_rev: 1, type: 'decide', option_id: 'draw' }])
  // 窓の要対応は選択を外しても、描き直しで表示の先頭を選び直す。
  s.key('Escape')
  assert.equal(s.ui.sel, `${R}#d22`)
})

test('「別の回答」を開いて書くと、停止でない票は直しを伝える（talk）として送る', async () => {
  const s = setup()
  s.click(`[data-act="other"][data-key="${R}#d22"]`)
  assert.equal(s.ui.otherOpen[`${R}#d22`], true)
  const ta = s.$(`textarea[data-other="${R}#d22"]`) as HTMLTextAreaElement
  assert.equal(s.doc.activeElement, ta as never)
  ta.value = '宛先に林さんを足して'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  assert.equal(s.ui.other[`${R}#d22`], '宛先に林さんを足して')
  s.click(`[data-act="decide"][data-key="${R}#d22"]`)
  await s.flush()
  assert.deepEqual(ops(s), [{ root: R, item_id: 'd22', item_rev: 2, type: 'talk', text: '宛先に林さんを足して' }])
  assert.equal(s.ui.undos[0]!.label, '直しを伝えました')
})

test('左の画面: 直しを伝える欄を開いたとき・打って欄が伸びたときに、送るボタンの帯を画面の中に残す', () => {
  const s = setup([view()], { panel: true })
  s.click(`[data-sel="${R}#d22"]`)
  const shown: string[] = []
  s.w.Element.prototype.scrollIntoView = function (this: { className: string }) { shown.push(this.className) } as never
  s.click(`[data-act="other"][data-key="${R}#d22"]`)
  const ta = s.$(`textarea[data-other="${R}#d22"]`) as HTMLTextAreaElement
  ta.value = '宛先に林さんを足して'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  assert.deepEqual(shown, ['acts', 'acts'])
})

test('停止の票の別の回答は、答えとして決める', async () => {
  const s = setup([view(1, '/ws/konan')])
  const k = '/ws/konan#k9'
  s.click(`[data-sel="${k}"]`)
  s.click(`[data-act="other"][data-key="${k}"]`)
  const ta = s.$(`textarea[data-other="${k}"]`) as HTMLTextAreaElement
  ta.value = '情報部に聞いてから'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  s.click(`[data-act="decide"][data-key="${k}"]`)
  await s.flush()
  assert.deepEqual(ops(s), [{ root: '/ws/konan', item_id: 'k9', item_rev: 1, type: 'decide', option_id: 'other', text: '情報部に聞いてから' }])
  assert.equal(s.ui.undos[0]!.label, '別の答えで決めました')
})

test('許可の票の「許可する」と「一任する」は許可の語で取り消しを残す', async () => {
  const s = setup([view(1, '/ws/konan')])
  s.click('[data-sel="/ws/konan#p7"]')
  s.click('[data-act="accept"][data-key="/ws/konan#p7"]')
  await s.flush()
  assert.deepEqual(ops(s), [{ root: '/ws/konan', item_id: 'p7', item_rev: 1, type: 'accept' }])
  assert.deepEqual(s.ui.undos.map((u) => [u.itemId, u.label, u.to]), [['p7', '許可しました', '窓口']])
})

test('「担当と話す」は前置きをコピーし、担当を開いて知らせる。t キーでも同じ', async () => {
  const s = setup()
  s.click(`[data-sel="${R}#c4"]`)
  s.click(`[data-act="talk"][data-key="${R}#c4"]`)
  await s.flush()
  assert.deepEqual(s.calls.filter((c) => c[0] === 'talk'), [['talk', R, 'c4', 3]])
  assert.equal(s.clip.length, 1)
  assert.ok(s.ui.toast?.text)
  s.key('t')
  await s.flush()
  assert.equal(s.calls.filter((c) => c[0] === 'talk').length, 2)
})

test('手作業のコマンドのコピーは、画面から直接書けない Orca のパネルでも入る', async () => {
  const v = view(1, '/ws/konan')
  v.cockpit!.cards.find((c) => c.id === 'p7')!.manual = { where: 'ターミナル', command: 'echo 日本語', steps: ['実行する'], check: '確認する' }
  const s = setup([v], { panel: true })
  s.click('[data-sel="/ws/konan#p7"]')
  s.click('[data-act="copycmd"][data-key="/ws/konan#p7"]')
  await s.flush()
  assert.deepEqual(s.clip, ['echo 日本語'])
  assert.equal(s.ui.toast?.text, 'コマンドをコピーしました')
})

test('書式の確認が済んでいない文面はコピーせず、済んだら書式つきだけでコピーしてスレッドを開く', async () => {
  const v = view()
  const s = setup([v])
  s.click(`[data-act="copy"][data-key="${R}#d22"]`)
  await s.flush()
  assert.equal(s.clip.length, 0)
  assert.match(s.ui.toast!.text, /書式の確認が済んでいない/)
  v.drafts = { d22: { format: 'slack', violations: [] } }
  s.ctl.draw()
  s.click(`[data-act="copy"][data-key="${R}#d22"]`)
  await s.flush()
  assert.equal(s.clip.length, 0)
  assert.deepEqual(s.calls.filter((c) => c[0] === 'clip' || c[0] === 'openUrl').map((c) => c[0]), ['clip', 'openUrl'])
  assert.match(s.ui.toast!.text, /^本文をSlackの書式でコピーし、スレッドを開きました。/)
})

for (const [host, format] of [
  ['example.slack.com', 'slack'], ['teams.microsoft.com', 'teams'], ['teams.cloud.microsoft', 'teams']
] as const) test(`${host} のスレッドはコピー後に既定ブラウザ、Shift なら Chrome で開く`, async () => {
  const v = view()
  const href = `https://${host}/thread/1`
  const card = v.cockpit!.cards.find((x) => x.id === 'd22')!
  card.draft = { ...card.draft!, via: '顧客', href }
  v.drafts = { d22: { format, violations: [] } }
  const s = setup([v])
  const button = `[data-act="copy"][data-key="${R}#d22"]`
  s.click(button)
  await s.flush()
  assert.deepEqual(s.calls.at(-1), ['openUrl', href, R, { cardId: 'd22', external: false, defaultBrowser: true }])
  s.doc.querySelector(button)!.dispatchEvent(new s.w.MouseEvent('click', { bubbles: true, shiftKey: true }))
  await s.flush()
  assert.deepEqual(s.calls.at(-1), ['openUrl', href, R, { cardId: 'd22', external: true }])
})

for (const [via, format, href, options] of [
  ['Slack', 'slack', 'https://github.com/example/project/issues/1', {}],
  ['メール', 'mail', 'https://teams.cloud.microsoft/l/message/1', { defaultBrowser: true }]
] as const) test(`${via} 書式でもコピー後のブラウザは ${href} のホストで決める`, async () => {
  const v = view()
  const card = v.cockpit!.cards.find((x) => x.id === 'd22')!
  card.draft = { ...card.draft!, via, href }
  v.drafts = { d22: { format, violations: [] } }
  const s = setup([v])
  s.click(`[data-act="copy"][data-key="${R}#d22"]`)
  await s.flush()
  assert.deepEqual(s.calls.find(([key]) => key === 'openUrl'), ['openUrl', href, R, { cardId: 'd22', external: false, ...options }])
})

test('タブ: 全体はタスクを選び、仕事の行は開け閉めし、対応済みは先頭を選ぶ。j・k は今のタブの中で動く', () => {
  const s = setup()
  s.click('[data-tab="whole"]')
  assert.equal(s.ui.tab, 'whole')
  const first = s.ui.task
  assert.ok(first)
  s.key('j')
  assert.notEqual(s.ui.task, first)
  const st = s.$('[data-stream][data-toggle]')!
  s.click(`[data-stream="${st.dataset.stream}"][data-toggle]`)
  assert.equal(s.ui.stream, st.dataset.stream)
  assert.equal(s.ui.task, undefined)
  s.click('[data-tab="done"]')
  assert.equal(s.ui.tab, 'done')
  assert.ok(s.ui.doneSel)
  s.click('[data-tab="todo"]')
  assert.equal(s.ui.sel, `${R}#d22`)
})

test('カードへ移る: 済んだカードは対応済みのタブで、開いたカードは要対応で開く', () => {
  const v = view()
  for (const c of v.cockpit!.cards) if (c.id === 'r5' || c.id === 'd19') c.tasks = ['t1']
  const s = setup([v])
  s.click('[data-tab="whole"]')
  assert.equal(s.ui.task, 't1')
  assert.deepEqual([...new Set([...s.doc.querySelectorAll('[data-jump]')].map((e) => (e as unknown as HTMLElement).dataset.jump))], [`${R}#r5`, `${R}#d19`])
  s.click(`[data-jump="${R}#d19"]`)
  assert.deepEqual([s.ui.tab, s.ui.doneSel], ['done', `${R}#d19`])
  s.click('[data-tab="whole"]')
  s.click(`[data-jump="${R}#r5"]`)
  assert.deepEqual([s.ui.tab, s.ui.sel], ['todo', `${R}#r5`])
})

test('整理・棚卸し: 種類を選ぶと既定の文を欄に入れ、同じ指示が反映待ちなら送らせず、送ると tidy の op と取り消しを残す', async () => {
  const s = setup()
  s.click('[data-tab="whole"]')
  s.click('[data-tidy="workers"]')
  assert.equal(s.ui.tidy, true)
  assert.equal(s.ui.tidyKind?.[R], 'workers')
  const ta = s.$('textarea[data-tidydraft]') as HTMLTextAreaElement
  assert.equal(s.doc.activeElement, ta as never)
  assert.equal(ta.value, s.ui.tidyDraft?.[R])
  assert.ok(ta.value)
  ta.value = `${ta.value}\n#pj-aoba も見て`
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  assert.equal(s.ui.tidyDraft?.[R], ta.value)
  // 描き直しても打った文は消えない（2026-11-25 の不具合）。
  s.ctl.draw()
  assert.equal((s.$('textarea[data-tidydraft]') as HTMLTextAreaElement).value, ta.value)
  const text = ta.value.trim()
  s.click('[data-tidy="send"]')
  await s.flush()
  assert.deepEqual(ops(s), [{ root: R, item_id: '', item_rev: 0, type: 'tidy', option_id: 'workers', text }])
  assert.equal(s.ui.tidyDraft?.[R], undefined)
  assert.equal(s.ui.tidySending, undefined)
  assert.deepEqual(s.ui.undos.map((u) => [u.itemId, u.label, u.title, u.to]), [['', '送りました', 'workerとworktreeの整理', '窓口']])
})

test('整理・棚卸し: 反映待ちと同じ文を打つと、送るを押せなくし添え書きを出す', () => {
  const v = view()
  v.log.ops.push({ op_id: 50, at: new Date(NOW - 60_000).toISOString(), item_id: '', item_rev: 0, type: 'tidy', option_id: 'cockpit', text: '操縦席を整理して' } as never)
  const s = setup([v])
  s.click('[data-tab="whole"]')
  s.click('[data-tidy="cockpit"]')
  const ta = s.$('textarea[data-tidydraft]') as HTMLTextAreaElement
  ta.value = '操縦席を整理して'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  assert.equal((s.$('button[data-tidy="send"]') as HTMLButtonElement).disabled, true)
  assert.equal((s.$('[data-tidysame]') as HTMLElement).hidden, false)
  ta.value = '操縦席を整理して。古いカードも'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  assert.equal((s.$('button[data-tidy="send"]') as HTMLButtonElement).disabled, false)
  assert.equal((s.$('[data-tidysame]') as HTMLElement).hidden, true)
})

test('窓から質問する: 判断の記録に当たれば止め、「それでも聞く」で引いた文を送り、答えが届くまで待つ表示を出す', async () => {
  const v = view()
  const s = setup([v])
  const hit = { id: 'R12', text: '構成案は CloudFront 1 つで説明する', at: '2026-11-20' }
  s.t.askLookup = async (...a) => (s.calls.push(['askLookup', ...a]), { hits: [hit] })
  s.click('[data-tab="asks"]')
  const key = `${R}#whole`
  const ta = s.$(`textarea[data-askdraft="${key}"]`) as HTMLTextAreaElement
  assert.equal((s.$(`button[data-ask="send"][data-scope="${key}"]`) as HTMLButtonElement).disabled, true)
  ta.value = '入口は 2 つ描くべき？'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  assert.equal((s.$(`button[data-ask="send"][data-scope="${key}"]`) as HTMLButtonElement).disabled, false)
  s.click(`[data-ask="send"][data-scope="${key}"]`)
  await s.flush()
  assert.deepEqual(s.calls.filter((c) => c[0] === 'askLookup'), [['askLookup', R, '入口は 2 つ描くべき？']])
  assert.deepEqual(s.ui.askHits[key], { q: '入口は 2 つ描くべき？', hits: [hit] })
  assert.equal(s.calls.filter((c) => c[0] === 'ask').length, 0)
  s.click(`[data-ask="go"][data-scope="${key}"]`)
  await s.flush()
  assert.deepEqual(s.calls.filter((c) => c[0] === 'ask'), [['ask', { root: R, question: '入口は 2 つ描くべき？' }]])
  assert.equal(s.ui.askHits[key], undefined)
  assert.equal(s.ui.askDraft[key], undefined)
  assert.deepEqual(Object.entries(s.ui.askWait).map(([k, w]) => [k, w.ask, w.answers, w.error]), [[key, 'q9', 0, undefined]])
  // 答えが控えに届いたら待つ表示をやめる。
  v.asks = [{ id: 'q9', path: '', returnsPath: '', at: '10:00', answers: 1, entries: [], returns: [] }]
  s.ctl.receive({ views: [v], focused: R })
  s.ctl.draw()
  assert.deepEqual(s.ui.askWait, {})
})

test('窓から質問する: 立てられなかったら理由を出し、閉じると消える', async () => {
  const s = setup()
  s.t.ask = async (input) => (s.calls.push(['ask', input]), Promise.reject(new Error('consult が見つかりません')))
  s.t.askLookup = undefined
  s.click('[data-tab="asks"]')
  const key = `${R}#whole`
  const ta = s.$(`textarea[data-askdraft="${key}"]`) as HTMLTextAreaElement
  ta.value = '質問'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  s.click(`[data-ask="send"][data-scope="${key}"]`)
  await s.flush()
  assert.equal(s.ui.askWait[key]?.error, 'consult が見つかりません')
  s.click(`[data-ask="dismiss"][data-scope="${key}"]`)
  assert.deepEqual(s.ui.askWait, {})
})

test('質問の答えの案を選んで返し、書いた文を返すと欄から消す', async () => {
  const v = view()
  v.asks = [{
    id: 'q3', path: '', returnsPath: '', at: '09:05', answers: 1, first: '入口は？', decide: { at: '09:11', head: '答え', n: 1 },
    entries: [{ kind: 'q', time: '09:10', text: '入口は？' }, { kind: 'a', time: '09:11', text: '答え' }], returns: [],
    choices: [{ key: 'A', title: '1 つで描く', pick: true }, { key: 'B', title: '2 つ描く' }]
  } as never]
  const s = setup([v])
  s.click('[data-tab="asks"]')
  assert.equal(s.ui.thread, 'q3')
  s.click('[data-ask="decide"][data-choice="B"]')
  await s.flush()
  assert.deepEqual(s.calls.filter((c) => c[0] === 'askDecide'), [['askDecide', R, 'q3', { at: '09:11', head: '答え', n: 1 }, { choice: 'B' }]])
  assert.equal(s.ui.toast?.text, '窓口に返すよう写しに届けました')
  const key = `${R}#id:q3`
  const ta = s.$(`textarea[data-askdraft="${key}"]`) as HTMLTextAreaElement
  ta.value = 'B で、図は 2 枚に'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  assert.equal((s.$(`button[data-ask="reply"][data-scope="${key}"]`) as HTMLButtonElement).disabled, false)
  s.click(`[data-ask="reply"][data-scope="${key}"]`)
  await s.flush()
  assert.deepEqual(s.calls.filter((c) => c[0] === 'askDecide').at(-1), ['askDecide', R, 'q3', { at: '09:11', head: '答え', n: 1 }, { text: 'B で、図は 2 枚に' }])
  assert.equal(s.ui.askDraft[key], undefined)
  assert.equal((s.$(`textarea[data-askdraft="${key}"]`) as HTMLTextAreaElement).value, '')
})

test('止まった問いに窓から答える: 選択肢は押した文を、書いた答えは欄の文を送り、届けたら欄から消す', async () => {
  const v = view()
  v.questions = [{ id: 'q1', at: NOW - 40 * 60_000, to: 'main', text: 'A と B のどちらですか', line: 'A と B のどちらですか', options: ['A', 'B'], byOwner: false } as never]
  const s = setup([v])
  const k = `${R}##ask:q1`
  s.click(`[data-sel="${k}"]`)
  // 票の選択肢（data-pick）と取り違えて、選ぶだけで送らないことがあった（2026-12-12）。
  s.click(`[data-act="answer"][data-key="${k}"][data-option="1"]`)
  await s.flush()
  assert.deepEqual(s.calls.filter((c) => c[0] === 'answer'), [['answer', { root: R, item_id: '#ask:q1', rev: NOW - 40 * 60_000, text: 'B' }]])
  assert.equal(s.ui.picked[k], undefined)
  assert.equal(s.ui.toast?.text, '端末に答えを届けました')
  const ta = s.$(`textarea[data-ansdraft="${k}"]`) as HTMLTextAreaElement
  ta.value = 'どちらでもない'
  ta.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  s.click(`[data-act="answer"][data-key="${k}"][data-write]`)
  await s.flush()
  assert.deepEqual((s.calls.filter((c) => c[0] === 'answer').at(-1)![1] as { text: string }).text, 'どちらでもない')
  assert.equal(s.ui.toast?.text, '端末に答えを届けました')
  assert.equal(s.ui.answerDraft?.[k], undefined)
  assert.equal((s.$(`textarea[data-ansdraft="${k}"]`) as HTMLTextAreaElement).value, '')
})

for (const opts of [{ panel: true }, { window: true }]) test(`${opts.panel ? 'パネル' : '窓'}: 書いているあいだに担当が替わったら、前の担当への下書きを新しい担当に送らない`, async () => {
  const v = view()
  v.cockpit!.streams.find((x) => x.id === 's2')!.form = 'cowork'
  const own = v.cockpit!.owners!.find((o) => o.stream === 's2')!
  const live = (session: string) => [{ session, kind: 'chat', state: 'done', updatedAt: NOW - 60_000, last: '費用と構成図のどちらを先に説明しますか？' }] as never
  v.owners = live(own.session!)
  const s = setup([v], opts)
  const k = `${R}##cowork:s2`
  if (opts.window) {
    s.ui.sel = k
    s.ctl.draw()
  }
  const box = () => s.$('textarea[data-ansdraft]') as HTMLTextAreaElement
  box().value = 'A 案で進めて'
  box().dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  const next = structuredClone(v)
  next.cockpit!.owners!.find((o) => o.id === own.id)!.session = 'sess-new'
  next.owners = live('sess-new')
  s.ctl.receive({ views: [next], focused: R })
  s.ctl.draw()
  assert.equal(box().value, '')
  s.$(`[data-act="answer"][data-key="${k}"][data-write]`)!.removeAttribute('disabled')
  s.click(`[data-act="answer"][data-key="${k}"][data-write]`)
  await s.flush()
  assert.equal(s.calls.filter((c) => c[0] === 'answer').length, 0)
  box().value = '費用を先に'
  box().dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  s.click(`[data-act="answer"][data-key="${k}"][data-write]`)
  await s.flush()
  assert.equal((s.calls.filter((c) => c[0] === 'answer').at(-1)![1] as { session: string }).session, 'sess-new')
})

test('明暗と案件の一覧の開閉は localStorage に覚える', () => {
  const s = setup()
  s.click('[data-theme="dark"]')
  assert.equal(s.w.localStorage.getItem('cockpit.theme'), 'dark')
  assert.equal(s.ui.dark, true)
  s.click('[data-side="toggle"]')
  assert.equal(s.w.localStorage.getItem('cockpit.side'), 'close')
  assert.equal(s.ui.sideOpen, false)
})

test('Orca で開く・案件の端末を開くは、結果を知らせる', async () => {
  const s = setup()
  s.click('[data-orca="open"]')
  await s.flush()
  assert.deepEqual(s.calls.at(-1), ['focusAgent', null, R])
  assert.equal(s.ui.toast?.text, '「青葉物流 配車アプリ」を Orca で開きました')
})

test('パネル: 票を押すと開け閉めし、案件で絞り、狭い幅の出し分けを切り替える', () => {
  const s = setup([view(0), view(1, '/ws/konan')], { panel: true })
  assert.equal(s.ui.sel, undefined)
  s.click(`[data-sel="${R}#d21"]`)
  assert.equal(s.ui.sel, `${R}#d21`)
  s.click(`[data-sel="${R}#d21"]`)
  assert.equal(s.ui.sel, undefined)
  s.key('j')
  assert.ok(s.ui.sel)
  const f = s.$('[data-filter]')
  if (f) {
    s.click(`[data-filter="${f.dataset.filter}"]`)
    assert.equal(s.ui.filter, f.dataset.filter || undefined)
  }
  const p = s.$('[data-pane]')
  if (p) {
    s.click(`[data-pane="${p.dataset.pane}"]`)
    assert.equal(s.ui.pane, p.dataset.pane === 'side' ? 'side' : 'queue')
  }
})

test('質問の欄を開くと書く欄に移り、済んだ質問は「すべて」で並べて開ける', () => {
  const v = view()
  v.asks = [{ id: 'q4', path: '', returnsPath: '', at: '09:05', answers: 1, first: '前の質問', entries: [{ kind: 'q', time: '09:10', text: '前の質問' }, { kind: 'a', time: '09:11', text: '答え' }], returns: [] } as never]
  const s = setup([v])
  s.click(`[data-ask="open"][data-scope="${R}#card:d22"]`)
  assert.equal(s.ui.open[`aski:${R}#card:d22`], true)
  assert.equal((s.doc.activeElement as unknown as HTMLElement).dataset.askdraft, `${R}#card:d22`)
  s.click('[data-tab="asks"]')
  assert.equal(s.$('[data-thread="q4"]'), null)
  s.click('[data-askall="1"]')
  assert.equal(s.ui.askAll, true)
  s.click('[data-thread="q4"]')
  assert.deepEqual([s.ui.tab, s.ui.thread], ['asks', 'q4'])
  s.click('[data-ask="tab"][data-id="q4"]')
  assert.deepEqual(s.calls.at(-1), ['askTab', R, 'q4'])
})

test('畳みの開け閉めを覚え、直しを頼んだ欄の開け閉めは描き直す', () => {
  const s = setup()
  const d = s.doc.createElement('details')
  d.dataset.fold = 'todo-fixing'
  s.doc.querySelector('.ck')!.append(d)
  d.open = true
  d.dispatchEvent(new s.w.Event('toggle') as never)
  assert.equal(s.ui.open['todo-fixing'], true)
})

test('操作の返事が後から届いても、別の画面の操作まで届いた固定ページを巻き戻さない', async () => {
  const s = setup([view()], { panel: true })
  s.click('[data-act="repeat"]')
  const latest = view()
  latest.here = []
  latest.worktreeName = '子の作業場所'
  latest.log.ops.push({ op_id: 102, type: 'repeat', item_id: '', item_rev: 0, at: new Date().toISOString() })
  s.ctl.receive({ views: [latest], focused: R })
  s.ctl.draw()
  await s.flush()
  assert.equal(s.$('.place')?.textContent, '子の作業場所')
})

test('記録の再読と、メインへの合図は op と notify を送って知らせる', async () => {
  const v = view()
  const s = setup([v])
  const b = s.doc.createElement('button')
  b.dataset.act = 'repeat'
  b.dataset.root = R
  s.doc.querySelector('.ck')!.append(b)
  b.click()
  await s.flush()
  assert.deepEqual(ops(s), [{ root: R, item_id: '', item_rev: 0, type: 'repeat' }])
  assert.equal(s.ui.toast?.text, '記録の再読を依頼しました')
  const n = s.doc.createElement('button')
  n.dataset.act = 'notify'
  s.doc.querySelector('.ck')!.append(n)
  n.click()
  await s.flush()
  assert.deepEqual(s.calls.at(-1), ['notify', R])
  assert.equal(s.ui.toast?.text, 'メインに届けました')
})

for (const opts of [{ window: true }, { panel: true }]) test(`${opts.panel ? 'パネル' : '窓'}の片付け候補から対象の担当だけを窓口に頼み、取り消せる`, async () => {
  const v = view()
  const c = v.cockpit!
  c.streams.find((x) => x.id === 's2')!.form = 'cowork'
  c.cards = []
  c.tasks = [{ ...c.tasks.find((x) => x.id === 't2')!, wait: { kind: 'person', who: '先方', what: '構成案の確認' } }]
  v.owners = [{ session: 'sess-aws', kind: 'chat', state: 'done', updatedAt: NOW - 86_400_000 }]
  const s = setup([v], opts)
  const button = '[data-act="cleanup"]'
  assert.equal(s.$(button)?.textContent, '片付ける')
  assert.match(s.$('.cleanup')!.textContent!, /残す理由：先方の返事待ち（構成案の確認）/)
  s.ui.tidyDraft = { [R]: '書きかけ' }
  s.click(button)
  await s.flush()
  const op = ops(s)[0]!
  assert.match(String(op.text), /担当の片付け（s2\/o1）/)
  assert.deepEqual(ops(s), [{ root: R, item_id: '', item_rev: 0, type: 'tidy', text: op.text }])
  assert.equal(s.ui.tidyDraft[R], '書きかけ')
  assert.equal(s.$(button), null)
  assert.match(s.$('.cleanup')!.textContent!, /依頼済み/)
  s.click('[data-act="undo"]')
  await s.flush()
  assert.equal(ops(s)[1]?.undo_of, 101)
  assert.ok(s.$(button))
})

for (const opts of [{ panel: true }, { window: true }]) test(`${opts.panel ? 'パネル' : '窓'}でカードの案件・番号とShiftを渡し、未固定の注意は1回だけ出す`, async () => {
  const v = view()
  v.noBrowserProfile = true
  const card = v.cockpit!.cards.find((x) => x.id === 'r5')!
  card.look_for = ['並べ替えの比較は docs/一覧.md を見る']
  const s = setup([v], opts)
  s.click(`[data-sel="${R}#r5"]`)
  const file = s.doc.querySelector('[data-file="docs/一覧.md"]')!
  assert.equal(file.getAttribute('title'), 'Shift＋クリックでChrome')
  file.dispatchEvent(new s.w.MouseEvent('click', { bubbles: true, shiftKey: true }))
  assert.deepEqual(s.calls.at(-1), ['open', R, 'docs/一覧.md', { external: true, cardId: 'r5' }])
  assert.equal(s.doc.body.textContent!.split('この案件用のログインは未設定です').length, 2)
  s.t.openUrl = async (...a) => (s.calls.push(['openUrl', ...a]), { opened: false, reason: 'タブを作れませんでした' })
  const link = `[data-url="${card.href}"]`
  s.click(link)
  await s.flush()
  assert.deepEqual(s.calls.at(-1), ['openUrl', card.href, R, { external: false, cardId: 'r5' }])
  assert.match(s.doc.body.textContent!, /タブを作れませんでした/)
  card.title = '管理者用の画面を確かめる'
  s.click(link)
  assert.equal(s.calls.filter(([k]) => k === 'openUrl').length, 1)
  assert.match(s.doc.body.textContent!, /管理者用のリンクは開きません/)
  card.href = 'plan.html'
  delete card.diff
  s.ctl.draw()
  assert.doesNotMatch(s.doc.body.textContent!, /この案件専用のログイン/)
})

for (const opts of [{ panel: true }, { window: true }]) {
  const where = opts.panel ? 'パネル' : '窓'
  test(`${where}の比較表・縦積み・数字キーは同じ案を1回だけ送る`, async () => {
    for (const way of ['表', '縦積み', 'キー']) {
      const v = view()
      v.cockpit!.cards = demoCards()
      const s = setup([v], opts)
      s.click(`[data-sel="${R}#d314"]`)
      const row = '[data-pick="2"]'
      assert.ok(!s.$(`${row} [data-act="decide"]`))
      assert.ok(!s.$('.opts'))
      {
        if (way === 'キー') s.key('2')
        else s.click(way === '縦積み' ? `${row} th button` : `${row} td`)
        assert.deepEqual(ops(s), [])
        assert.equal(s.$(`${row} th button`)!.getAttribute('aria-pressed'), 'true')
        assert.ok(s.doc.activeElement?.classList.contains('wide-choice'))
        s.click('.wide-choice')
      }
      await s.flush()
      assert.deepEqual(ops(s), [{ root: R, item_id: 'd314', item_rev: 1, type: 'decide', option_id: '2' }], way)
      close?.()
      close = undefined
    }
  })

  test(`${where}で先の手順を閉じたら次のコマンドをそのままコピーできる`, async () => {
    const v = view()
    const cards = demoCards()
    v.cockpit!.cards = cards
    const s = setup([v], opts)
    assert.ok(s.$('.standby'))
    cards.find((c) => c.id === 'p309')!.state = 'done'
    s.ctl.receive({ views: [v], focused: R })
    s.ctl.draw()
    assert.ok(!s.$('.standby'))
    s.click(`[data-sel="${R}#p310"]`)
    assert.match(s.$('.materials')!.textContent!, /手順2 \/ 2/)
    s.click('[data-act="copycmd"]')
    await s.flush()
    assert.deepEqual(s.clip, [cards.find((c) => c.id === 'p310')!.manual!.command])
  })

  test(`${where}の状況・許可・手順・順番待ちと、根拠や原文だけを畳む欄`, () => {
    const v = view()
    const cards = demoCards()
    v.cockpit!.cards = cards
    const s = setup([v], opts)
    const open = (id: string) => {
      s.click(`[data-sel="${R}#${id}"]`)
      return s.$(opts.panel ? '.strip[aria-expanded=true] .body' : '.wdet')!
    }
    const standby = s.$('details.standby')!
    assert.equal(standby.hasAttribute('open'), false)
    assert.ok(standby.textContent!.includes(`〈${cards.find((c) => c.id === 'p309')!.title}〉が済んだら出ます`))
    assert.ok(!s.$(`[data-sel="${R}#p310"]`))
    const decision = open('d314')
    assert.match(decision.querySelector('.situation')!.textContent!, /前の決定.*起きた問題.*決めること/)
    assert.equal(decision.querySelectorAll('.choices tbody tr').length, 3)
    assert.equal(decision.querySelector('details')!.textContent!.includes('返事が無いとき'), false)
    const permit = open('p312')
    assert.equal(permit.querySelectorAll('.impact tr').length, 3)
    assert.ok(permit.querySelector('.wide-choice:disabled'))
    assert.match(open('p309').textContent!, /人の手が要る理由[\s\S]*手順1 \/ 2（次は：[\s\S]*所要時間[\s\S]*操作後/)
    assert.equal(open('p308').querySelectorAll('.targets tbody tr').length, 2)
    const review = open('v299')
    assert.match(review.textContent!, /承認のあと[\s\S]*白紙で成果物を開く[\s\S]*差分を開く/)
    assert.match(review.querySelector('details')!.textContent!, /確認した結果[\s\S]*依頼の原文/)
    assert.match(open('s300').textContent!, /宛先[\s\S]*経路[\s\S]*添付ファイル[\s\S]*配車一覧の見本.pdf[\s\S]*送る文面/)
    assert.match(open('x216').querySelector('details')!.textContent!, /Session expired/)
    assert.equal(open('q154').querySelector('.pri[data-act="talk"]')?.textContent, '担当と話す')
    const report = open('r296')
    assert.equal(report.querySelectorAll('[data-act="revert"]').length, 1)
    assert.doesNotMatch(report.textContent!, /戻し方：なし/)
  })
}

for (const opts of [{ window: true }, { panel: true }]) test((opts.panel ? 'パネル' : '窓') + ' Neon は押した時だけ動き、選んだ全文をコピー・送信済みに使う', async () => {
  const v = view()
  const d = v.cockpit!.cards.find((x) => x.id === 'd22')!
  v.drafts = { d22: { format: 'slack', violations: [] } }
  const original = d.draft!.text
  const s = setup([v], opts)
  const polished = '変更\n\n末尾まで'
  let calls = 0
  s.t.polish = async (text) => {
    assert.equal(text, original)
    calls++
    return calls === 1 ? { reason: '失敗理由' } : { text: polished, check: { format: 'slack', violations: [] }, warning: '意味が変わったおそれ' }
  }
  if (opts.panel) s.click('[data-sel="/ws/aoba#d22"]')
  assert.equal(calls, 0)
  const run = '[data-act="polish"]'
  s.click(run)
  assert.ok(s.$(run)?.hasAttribute('disabled'))
  await s.flush()
  assert.match(s.doc.body.textContent!, /失敗理由/)
  s.click(run)
  await s.flush()
  assert.equal(calls, 2)
  assert.match(s.doc.body.textContent!, /元の文[\s\S]*磨いた文[\s\S]*意味が変わったおそれ[\s\S]*末尾まで/)
  s.click('[data-act="version"][data-version="original"]')
  s.click('[data-act="copy"]')
  await s.flush()
  s.click('[data-act="version"][data-version="polished"]')
  s.click('[data-act="copy"]')
  await s.flush()
  assert.deepEqual(s.clip, [])
  assert.deepEqual(s.calls.filter(([name]) => name === 'clip').map((c) => c[1]), [original, polished])
  if (opts.panel) {
    s.ctl.receive({ views: [view(1, '/ws/other')], focused: '/ws/other' })
    s.ctl.draw()
    s.ctl.receive({ views: [v], focused: R })
    s.ctl.draw()
  }
  s.click('[data-act="sent"]')
  await s.flush()
  assert.equal(ops(s)[0]?.text, polished)
  assert.equal(d.draft!.text, original)
  d.rev++
  s.ctl.receive({ views: [v], focused: R })
  s.ctl.draw()
  assert.doesNotMatch(s.doc.body.textContent!, /末尾まで/)
})

test('全種類の新旧カードで題と状況から順に読み、末尾の先頭ボタンで返す', () => {
  const v = view()
  const s = setup([v], { panel: true })
  const kinds = new Set<string>()
  const cards = [...demoCards(), ...sample(NOW).flatMap((w) => w.cockpit.cards), { id: 't9', kind: 'talk', title: '確認中', rev: 1, next: '次の連絡を待つ' } as const]
  for (const card of cards) {
    v.cockpit!.cards = [{ ...card, state: 'open', stream: 's1', tasks: [], owner: 'o1' }]
    v.log = { ops: [] }
    s.ctl.receive({ views: [v], focused: R })
    s.ui.sel = R + '#' + card.id
    s.ctl.draw()
    const item = s.$('.strip[aria-expanded="true"]')
    if (!item) continue
    kinds.add(card.kind)
    assert.ok(item.querySelector('.head .meta + .title, .head .meta ~ .title'), card.id)
    const body = item.querySelector('.body')!
    const actions = body.querySelector('.acts')!
    assert.equal(body.lastElementChild === actions, true, card.id)
    assert.ok(actions.querySelector('button:first-child.pri'), card.id)
    assert.equal(item.querySelectorAll('.acts').length, 1)
    for (const btn of body.querySelectorAll('[data-act]')) {
      if (!btn.closest('.acts')) assert.match(btn.getAttribute('data-act')!, /^(copycmd|copyas|url|open|pick|option)$/, card.id)
    }
    const order = ['何のため', '所要時間', '返事が無いとき', '根拠・原文'].map((label) => body.textContent!.indexOf(label)).filter((n) => n >= 0)
    assert.deepEqual(order, [...order].sort((a, b) => a - b), card.id)
  }
  assert.deepEqual([...kinds].sort(), ['consult', 'decide', 'inbox', 'permit', 'report', 'review', 'send', 'stuck', 'talk'])
})

test('ほかの案件を押すと本線に移り、開けないときは知らせる', async () => {
  const s = setup([view()], { panel: true })
  const dest = '/ws/minato'
  s.ctl.receive({ views: [view()], focused: R, summaries: [{ root: dest, name: 'みなと商事', total: 1, replies: 2, state: 'ok', counts: {}, errors: [] }] })
  s.ctl.draw()
  s.click('.project-link')
  assert.deepEqual(s.calls.at(-1), ['focusAgent', null, dest])
  s.t.focusAgent = async () => ({ focused: false })
  s.click('.project-link')
  await s.flush()
  assert.match(s.ui.toast!.text, /案件の本線を開けません/)
})

for (const opts of [{ window: true }, { panel: true }]) test((opts.panel ? 'パネル' : '窓') + 'で相談役の許可の問いを一度だけ出し、その場で答える', async () => {
  const v = view()
  v.cockpit!.streams.find((x) => x.id === 's1')!.form = 'cowork'
  v.workers = [{ terminalId: 'term_aoba_w1', title: '配車', state: 'blocked', stop: 'blocked', agent: 'claude', since: NOW,
    ask: { kind: 'permit', text: '読み込んでよいですか', sig: 's1', body: ['一覧を読む'], choices: [{ n: 1, label: '今回だけ' }, { n: 2, label: '断る' }] } }]
  const s = setup([v], opts)
  assert.equal(s.doc.querySelectorAll('[data-act="answer"][data-choice="1"]').length, 1)
  assert.match(s.$('.live-row')!.textContent!, /返事待ち.*一覧を読む/s)
  s.click('.live-row [data-choice="1"]')
  await s.flush()
  assert.deepEqual(s.calls.filter(([a]) => a === 'answer'), [['answer', { root: R, item_id: '#cowork:s1', rev: 0, choice: 1, sig: 's1' }]])
})

test('9 案件の往復と120秒超の間も同じ版は1回', async () => {
  const v = view()
  const s = setup([v], { panel: true })
  let calls = 0
  s.t.polish = async () => {
    calls++
    await new Promise(resolve => setTimeout(resolve, 121000))
    return { text: '時間をかけた文' }
  }
  s.click('[data-sel="/ws/aoba#d22"]')
  s.click('[data-act="polish"]')
  s.ctl.receive({ views: [], focused: '/ws/other' })
  s.ctl.draw()
  mock.timers.tick(121001)
  await s.flush()
  s.ctl.receive({ views: [v], focused: R })
  s.ctl.draw()
  assert.match(s.doc.body.textContent!, /時間をかけた文/)
  assert.equal(calls, 1)
})

for (const opts of [{ window: true }, { panel: true }]) test('10 旧判断の磨いた文を表示して決定 ' + (opts.panel ? '一覧' : '窓'), async () => {
  const v = view()
  const d = v.cockpit!.cards.find(x => x.id === 'd21')!
  delete d.situation
  for (const o of d.options!) delete o.what_happens
  d.draft = { to: '確認先', text: '原文' }
  const s = setup([v], opts)
  s.t.polish = async () => ({ text: '選んだ文' })
  s.click('[data-sel="/ws/aoba#d21"]')
  s.click('[data-act="polish"]')
  await s.flush()
  s.click('[data-version="polished"]')
  s.click('[data-pick="draw"]')
  s.click('[data-act="decide"]')
  await s.flush()
  assert.equal(ops(s)[0]?.text, '選んだ文')
})

test('16 原文が合格でも磨いた文の書式違反はコピーしない', async () => {
  const v = view()
  v.drafts = { d22: { format: 'slack', violations: [] } }
  const s = setup([v])
  s.t.polish = async () => ({ text: '違反の文', check: { format: 'slack', violations: [{ line: 1, rule: '書式', text: '違反の文', fix: '直す' }] } })
  s.click('[data-act="polish"]')
  await s.flush()
  s.click('[data-version="polished"]')
  s.click('[data-act="copy"]')
  await s.flush()
  assert.deepEqual(s.clip, [])
  assert.match(s.doc.body.textContent!, /書式に合わない/)
  s.click('[data-version="original"]')
  s.click('[data-act="copy"]')
  await s.flush()
  assert.equal(s.calls.filter(([name]) => name === 'clip').length, 1)
})

test('17 選択肢のない停止も別の回答を決定できる', async () => {
  const v = view()
  const card = v.cockpit!.cards.find(x => x.id === 'd21')!
  card.kind = 'stuck'
  card.reason = '停止'
  card.unblock = '再開する'
  delete card.options
  const s = setup([v])
  s.click('[data-sel="/ws/aoba#d21"]')
  s.click('[data-act="other"]')
  s.ui.other[R+'#d21'] = 'このまま続ける'
  s.ctl.draw()
  s.click('[data-act="decide"]')
  await s.flush()
  assert.equal(ops(s)[0]?.text, 'このまま続ける')
})

for (const opts of [{ panel: true }, { window: true }]) test(`${opts.panel ? 'パネル' : '窓'}の課題札はキーを保ち、案件の共通の開き方を使う`, async () => {
  const v = view()
  const url = 'https://example.backlog.jp/view/AOBA-122'
  v.cockpit!.tasks.find((t) => t.id === 't1')!.sources = [url]
  const s = setup([v], opts)
  if (opts.window) {
    s.click('[data-tab="whole"]')
    if (!s.$('.issue')) s.click('[data-stream="s1"][data-toggle]')
  }
  const button = s.$('.issue')!
  assert.equal(button.getAttribute('aria-label'), 'AOBA-122')
  assert.match(button.getAttribute('title')!, /AOBA-122/)
  s.t.openUrl = async (...a) => (s.calls.push(['openUrl', ...a]), { opened: true })
  s.click('.issue')
  await s.flush()
  assert.deepEqual(s.calls.at(-1), ['openUrl', url, R, { external: false }])
})

for (const format of ['slack', 'teams'] as const) test(`${format} のコピー結果と再コピーに手動選択する対象を表示する`, async () => {
  const v = view()
  const draft = v.cockpit!.cards.find((c) => c.id === 'd22')!.draft!
  draft.format = format
  draft.text = '@田中\n\n確認は @佐藤 にお願いします。'
  v.drafts = { d22: { format, violations: [] } }
  const panel = format === 'teams'
  const s = setup([v], panel ? { panel } : { window: true })
  if (panel) s.click(`[data-sel="${R}#d22"]`)
  const copy = async () => {
    s.click(`[data-act="copy"][data-key="${R}#d22"]`)
    await s.flush()
    return s.$('.toast .tx')!.textContent!
  }
  const notice = 'メンション対象あり（貼付後に@で選択）　先頭に追加 @田中　文中で置換 @佐藤'
  s.t.clip = async () => ({ copied: true, mentions: { leading: ['@田中'], inline: ['@佐藤'] } })
  const stillVisible = () => {
    mock.timers.tick(10000)
    s.ctl.draw()
    assert.ok(s.$('.toast .tx')?.textContent?.endsWith(notice))
  }
  assert.ok((await copy()).endsWith(notice))
  stillVisible()
  s.t.clip = async () => ({ copied: false, reason: '書き込み失敗', mentionNotice: notice })
  const failure = await copy()
  assert.match(failure, /書き込み失敗/)
  assert.ok(failure.endsWith(notice))
  stillVisible()
  assert.deepEqual(s.clip, [])
  const retried = await copy()
  assert.match(retried, /^本文を素の文字列でコピーし、スレッドを開きました/)
  assert.ok(retried.endsWith(notice))
  stillVisible()
  s.key('Escape')
  assert.equal(s.$('.toast .tx'), null)
  assert.deepEqual(s.clip, ['確認は @佐藤 にお願いします。'])
})

test('固定パネルの外観は配信で変わり、メニューは選択、外クリック、Escで閉じる', async () => {
  const s = setup([view()], { panel: true })
  const choices: string[] = []
  s.t.theme = async value => { choices.push(value) }
  const menu = () => s.$('.more-menu') as HTMLDetailsElement
  menu().open = true
  s.click('button[data-theme="dark"]')
  assert.deepEqual(choices, ['dark'])
  assert.equal(menu().open, false)
  s.ctl.receive({ views: [view()], theme: 'dark' })
  s.ctl.draw()
  assert.ok(s.$('.ck[data-theme="dark"]'))
  menu().open = true
  s.click('.place')
  assert.equal(menu().open, false)
  menu().open = true
  s.$('button[data-theme="light"]')!.focus()
  for (const key of ['j', '1', 'k']) s.key(key)
  assert.equal(s.ui.sel, undefined)
  assert.deepEqual(s.ui.picked, {})
  s.key('Escape')
  assert.equal(menu().open, false)
  assert.ok(document.activeElement === s.$('.more-menu summary'))
  menu().open = true
  s.$('button[data-theme="dark"]')!.focus()
  assert.ok(menu().open)
  s.$('button[data-pane="memo"]')!.focus()
  assert.equal(menu().open, false)
})

for (const panel of [true, false]) test((panel ? 'パネル' : '窓') + 'のメモは案件別に追加・編集・期限変更・送信・完了・取り消しができる', async () => {
  const v = view()
  const s = setup([v], { panel, window: !panel })
  const project = v.cockpit!.workspace.name
  const memos = [{ id: 'line', project, text: '本文', due: '2026-11-21' }]
  const calls: unknown[] = []
  s.t.memo = async op => { calls.push(op); return op.type === 'done' ? { undo: 'key' } : {} }
  s.ctl.receive({ views: [v], memos, focused: R })
  s.ctl.draw()
  s.click(panel ? 'button[data-pane="memo"]' : '[data-tab="memo"]')
  const press = (field: HTMLElement, key: string, isComposing = false) =>
    field.dispatchEvent(new s.w.KeyboardEvent('keydown', { key, bubbles: true, isComposing }) as never)
  for (const [period, due] of [['today', '2026-11-21'], ['3d', '2026-11-24'], ['all', undefined]]) {
    s.click(`[data-period="${period}"]`)
    const add = s.$('[data-add]') as HTMLInputElement
    add.focus()
    add.value = '追加'
    press(add, 'Enter', true)
    press(add, 'j')
    s.ctl.draw()
    assert.equal(add.value, '追加')
    press(add, 'Enter')
    await s.flush()
    assert.equal(add.value, '')
    assert.deepEqual(calls.splice(0), [{ type: 'add', project, text: '追加', due }])
  }
  const edit = s.$('[data-edit]') as HTMLTextAreaElement
  edit.focus()
  edit.value = '変更'
  press(edit, 'Enter')
  await s.flush()
  assert.deepEqual(calls.pop(), { type: 'edit', id: 'line', text: '変更' })
  s.click('[data-memo="due"]')
  await s.flush()
  assert.deepEqual(calls.pop(), { type: 'due', id: 'line', due: '2026-11-24' })
  s.click('[data-memo="cowork"]')
  await s.flush()
  assert.deepEqual(calls.pop(), { type: 'send', id: 'line', to: 'cowork' })
  s.click('[data-memo="done"]')
  await s.flush()
  assert.deepEqual(calls.pop(), { type: 'done', id: 'line' })
  s.click('[data-memo="undo"]')
  await s.flush()
  assert.deepEqual(calls.pop(), { type: 'undo', id: 'key' })
  s.click('[data-memo="done"]')
  await s.flush()
  mock.timers.tick(10_000)
  assert.equal(s.$('[data-memo="undo"]'), null)
  s.click('[data-memo="project"]')
  assert.equal(s.$('.memos'), null)
})

test('本文の保存中に窓口へ送ると、保存後のIDだけを渡す', async () => {
  const v = view()
  const s = setup([v])
  const memos = [{ id: 'old', project: v.cockpit!.workspace.name, text: '元', due: '2026-11-21' }]
  const gate = Promise.withResolvers<{ edited: string }>()
  const calls: unknown[] = []
  s.t.memo = async op => { calls.push(op); return op.type === 'edit' ? gate.promise : {} }
  s.ctl.receive({ views: [v], memos, focused: R })
  s.ctl.draw()
  s.click('[data-tab="memo"]')
  const edit = s.$('[data-edit]') as HTMLTextAreaElement
  edit.focus()
  edit.value = '新しい文'
  edit.blur()
  s.click('[data-memo="main"]')
  assert.equal(calls.length, 1)
  gate.resolve({ edited: 'new' })
  await s.flush()
  assert.deepEqual(calls, [{ type: 'edit', id: 'old', text: '新しい文' }, { type: 'send', id: 'new', to: 'main' }])
})

function memoPanel() {
  const v = view()
  const project = v.cockpit!.workspace.name
  const s = setup([v], { panel: true })
  s.w.happyDOM.setViewport({ width: 360, height: 800 })
  const memos = ['上', '下'].map(id => ({ id, project, text: id + 'の文', due: '2026-11-21' }))
  const show = (rows = memos) => {
    s.ctl.receive({ views: [v], focused: R, memos: rows })
    s.ctl.draw()
  }
  show()
  s.click('[data-pane="memo"]')
  const edit = s.$('[data-edit="上"]') as HTMLTextAreaElement
  const press = (field: HTMLElement, key: string) => field.dispatchEvent(new s.w.KeyboardEvent('keydown', { key, bubbles: true }) as never)
  const input = (value: string) => {
    edit.focus()
    edit.value = value
    edit.dispatchEvent(new s.w.Event('input', { bubbles: true }) as never)
  }
  const click = (action: string, row = '上') => {
    const button = s.$(`[data-row="${row}"] [data-memo="${action}"]`)!
    const down = new s.w.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
    button.dispatchEvent(down as never)
    assert.ok(down.defaultPrevented)
    assert.ok(document.activeElement === edit)
    button.click()
  }
  return { ...s, project, edit, input, show, press, memos, click }
}

test('2行目のメモ操作にフォーカスしたまま再描画しても同じ行の操作に留まる', () => {
  const s = memoPanel()
  for (const action of ['done', 'due', 'main', 'cowork']) {
    const selector = `[data-row="下"] [data-memo="${action}"]`
    const control = s.$(selector)!
    control.focus()
    s.ctl.draw()
    assert.ok(document.activeElement === control, action)
    assert.ok(s.$(selector) === control, action)
  }
})

for (const action of ['main', 'cowork', 'done', 'due', '下の行']) test('編集中に押した操作を保存後に1回だけ実行する ' + action, async () => {
  const s = memoPanel()
  const gate = Promise.withResolvers<{ edited: string }>()
  const calls: unknown[] = []
  s.t.memo = async op => { calls.push(op); return op.type === 'edit' ? gate.promise : {} }
  s.input('本文\n\t続き')
  if (action === '下の行') s.click('done', '下')
  else s.click(action)
  assert.deepEqual(calls, [{ type: 'edit', id: '上', text: '本文 続き' }])
  s.show([{ ...s.memos[0]!, id: '変更後', text: '本文 続き' }, s.memos[1]!])
  assert.equal(s.$('.memo-conflict'), null)
  gate.resolve({ edited: '変更後' })
  await s.flush()
  const id = '変更後'
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], action === '下の行' ? { type: 'done', id: '下' }
    : action === 'due' ? { type: 'due', id, due: '2026-11-24' }
    : action === 'done' ? { type: 'done', id } : { type: 'send', id, to: action })
  assert.equal(s.$('.memo-conflict'), null)
})

test('本文の保存に失敗しても下書きを保ち、送信を止め、Escapeで破棄する', async () => {
  const s = memoPanel()
  const calls: unknown[] = []
  s.t.memo = async op => { calls.push(op); throw Error('通信失敗') }
  s.input('失わない文')
  s.click('main')
  await s.flush()
  s.show()
  assert.deepEqual(calls, [{ type: 'edit', id: '上', text: '失わない文' }])
  assert.equal(s.edit.value, '失わない文')
  assert.match(s.$('.toast')!.textContent!, /通信失敗/)
  s.input('取り消す')
  s.press(s.edit, 'Escape')
  s.show()
  assert.equal(s.edit.value, '上の文')
  assert.ok(document.activeElement !== s.edit)
  assert.equal(calls.length, 1)
})

test('保存中に他の画面で行が変わっても下書きと新しい本文が両方残る', async () => {
  const s = memoPanel()
  s.t.memo = async () => { throw Error('このメモは変更または削除されました') }
  s.input('手元の下書き')
  s.edit.blur()
  s.show([{ ...s.memos[0]!, id: '外部', text: '外部の文' }])
  await s.flush()
  assert.equal((s.$('.memo-conflict textarea') as HTMLTextAreaElement).value, '手元の下書き')
  assert.equal((s.$('[data-edit="外部"]') as HTMLTextAreaElement).value, '外部の文')
  s.$('[data-memo="discard"]')!.click()
  assert.equal(s.$('.memo-conflict'), null)
})

test('追加欄の末尾にある実在日を期間より優先し、存在しない日付は本文に残す', async () => {
  const s = memoPanel()
  const calls: unknown[] = []
  s.t.memo = async op => { calls.push(op); return {} }
  const add = s.$('[data-add]') as HTMLInputElement
  add.focus()
  for (const date of ['2028-02-29', '2027-02-29']) {
    add.value = '確認\tする @' + date
    s.press(add, 'Enter')
    await s.flush()
    assert.equal(add.value, '')
  }
  assert.deepEqual(calls, [
    { type: 'add', project: s.project, text: '確認 する', due: '2028-02-29' },
    { type: 'add', project: s.project, text: '確認 する @2027-02-29', due: '2026-11-21' }
  ])
})

test('追加欄への貼り付けは改行が消える前にタブとまとめて空白に変える', async () => {
  const s = memoPanel()
  const calls: unknown[] = []
  s.t.memo = async op => { calls.push(op); return {} }
  const add = s.$('[data-add]') as HTMLInputElement
  add.focus()
  const clipboardData = new s.w.DataTransfer()
  clipboardData.setData('text/plain', '資料\r\n\t確認 @2027-01-04')
  const paste = new s.w.ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
  add.dispatchEvent(paste as never)
  assert.ok(paste.defaultPrevented)
  assert.equal(add.value, '資料 確認 @2027-01-04')
  s.press(add, 'Enter')
  await s.flush()
  assert.deepEqual(calls, [{ type: 'add', project: s.project, text: '資料 確認', due: '2027-01-04' }])
})

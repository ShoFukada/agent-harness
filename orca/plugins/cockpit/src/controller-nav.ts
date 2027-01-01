// 選ぶ・移る: 票と選択肢を選ぶ、窓のタブ・畳み・タスクの詳細・カードへ移る・案件の一覧・worker の端末・仕事の担当。
import { cssEsc, type Ctx } from './controller-ctx.ts'
import { focusMessage, talkMessage, type Ui } from './view.ts'
import { boardOf, doneFold, type Tab } from './window-view.ts'

export const SIDE_KEY = 'cockpit.side'
export const narrow = () => matchMedia('(max-width:640px)').matches

export const tabOf = (c: Ctx): Tab => (c.win ? c.ui.tab ?? 'todo' : 'todo')
/** 今のタブで右に出しているもの（j・k の今の位置）。全体はタスクの id。 */
export const current = (c: Ctx) => ({ memo: undefined, todo: c.ui.sel, whole: c.ui.task, asks: c.ui.thread, done: c.ui.doneSel })[tabOf(c)]
/** キーで返答・協議する票。全体では開いている受信だけ（要対応で選んだまま隠れた票に返答しない）。 */
export const cardKey = (c: Ctx) => ({ memo: undefined, todo: c.ui.sel, whole: openInbox(c), asks: undefined, done: c.ui.doneSel })[tabOf(c)]
/** 全体の「届いた連絡」に今出ている受信の票（案件が切り替わった・片付いたあとに前の票へ返答しない）。 */
function openInbox(c: Ctx): string | undefined {
  const r = c.rows.get(c.ui.sel ?? '')
  return r && r.root === c.shownRoot && r.status === 'mine' && r.card.kind === 'inbox' ? c.ui.sel : undefined
}

export function pickWhole(ui: Ui, p: { task?: string; stream?: string; watch?: string }): void {
  ui.tidy = undefined
  ui.tidyOp = undefined
  ui.task = p.task
  ui.stream = p.stream
  ui.watch = p.watch
}

/** 対応済みのカードを選ぶ。閉じた仕事の中のカードへ移ったら、その仕事を既定（開く）に戻して隠さない。 */
function pickDone(c: Ctx, k: string | undefined): void {
  c.ui.doneSel = k
  const card = k ? c.rows.get(k)?.card : undefined
  if (card) delete c.ui.open[doneFold(card)]
}

/** 選んだら確定のボタンに移す。題や選択肢のボタンに残ると、次の Enter がそのボタンを押して決まらないため。 */
export function pick(c: Ctx, k: string, optionId: string): void {
  c.ui.picked[k] = optionId
  c.ui.otherOpen[k] = false
  c.draw()
  const target = c.app.querySelector<HTMLButtonElement>(`[data-act="decide"][data-key="${cssEsc(k)}"]`)
  target?.focus()
}

/** 書く欄が伸びたり知らせの帯が出たりしても、次に押すボタンを画面の中に残す。 */
export const showActs = (c: Pick<Ctx, 'app'>, k: string) => c.app.querySelector(`[data-strip="${cssEsc(k)}"] .acts`)?.scrollIntoView({ block: 'nearest' })

export function select(c: Ctx, k: string | undefined): void {
  const { ui } = c
  const tb = tabOf(c)
  const task = tb === 'whole' && !!k && c.order.includes(k)
  if (tb === 'done') pickDone(c, k)
  else if (tb === 'asks') ui.thread = k
  else if (task) pickWhole(ui, { task: k })
  // 窓の要対応は詳細を常に開くので、押し直しても閉じない。全体の受信の票は開け閉めする。
  else {
    ui.sel = c.win && tb === 'todo' ? k : ui.sel === k ? undefined : k
    ui.auto = undefined
  }
  c.draw()
  const shown = task ? `[data-task="${cssEsc(k)}"]` : tb === 'asks' ? k && `[data-thread="${cssEsc(k)}"]` : tb === 'done' ? k && `[data-dsel="${cssEsc(k)}"]` : ui.sel && `[data-strip="${cssEsc(ui.sel)}"],[data-sel="${cssEsc(ui.sel)}"].cardrow`
  if (shown) c.app.querySelector(shown)?.scrollIntoView({ block: 'nearest' })
}

async function talkStream(c: Ctx, root: string, stream: string): Promise<void> {
  if (!c.t.talkStream) return
  try {
    c.toast(talkMessage(await c.t.talkStream(root, stream), false))
  } catch (e) {
    c.fail(e)
  }
}

/**
 * 窓だけの操作（タブ・畳み・タスクの詳細・カードへ移る・worker の端末・仕事の担当）。扱ったら true。
 * 質問の欄（data-ask）と整理・棚卸しの欄（data-tidy）は、それぞれの受け手に渡す。
 */
export function onWindow(c: Ctx, el: HTMLElement, to: { ask(el: HTMLElement): void; tidy(el: HTMLElement, root: string | undefined): void }): boolean {
  const { ui, t } = c
  const d = el.dataset
  const root = boardOf(c.model(Date.now()), ui.filter)?.root
  if (d.ask !== undefined) {
    to.ask(el)
    return true
  }
  if (d.tidy !== undefined) {
    to.tidy(el, root)
    return true
  }
  if (d.side !== undefined) {
    ui.sideOpen = d.side === 'toggle' ? !ui.sideOpen : d.side === 'open'
    try {
      localStorage.setItem(SIDE_KEY, ui.sideOpen ? 'open' : 'close')
    } catch {
      // 覚えられないだけで、この窓の開閉は切り替える。
    }
  } else if (d.filter !== undefined) {
    ui.filter = d.filter || undefined
    if (narrow()) ui.sideOpen = false
  } else if (d.orca === 'open') {
    if (root) {
      const name = c.feed.views.find((v) => v.root === root)?.cockpit?.workspace.name
      void t.focusAgent(null, root).then((x) => c.toast(x.focused ? `${name ? `「${name}」` : 'この案件'}を Orca で開きました` : 'この案件は Orca にありません'), c.fail)
    }
    return true
  } else if (d.orca === 'sync') {
    if (c.feed.views.some((v) => v.root === c.feed.focused && v.cockpit)) ui.filter = c.feed.focused
  }
  else if (d.tab !== undefined) {
    ui.tab = d.tab as Tab
    if (d.task || d.stream) pickWhole(ui, { task: d.task, stream: d.stream })
  }
  else if (d.stream !== undefined) {
    if (ui.stream === d.stream) ui.open[d.toggle!] = el.getAttribute('aria-expanded') !== 'true'
    else {
      pickWhole(ui, { stream: d.stream })
      ui.open[d.toggle!] = true
    }
  }
  else if (d.toggle !== undefined) ui.open[d.toggle] = el.getAttribute('aria-expanded') !== 'true'
  else if (d.task !== undefined) pickWhole(ui, { task: d.task })
  else if (d.watch !== undefined) pickWhole(ui, { watch: d.watch })
  else if (d.thread !== undefined) {
    ui.tab = 'asks'
    ui.thread = d.thread
    if (d.settled) ui.askAll = true
  } else if (d.askall !== undefined) ui.askAll = d.askall === '1'
  else if (d.jump !== undefined) {
    // 済んだカードは対応済みのタブで開く。
    if (c.rows.get(d.jump)?.status === 'closed') {
      ui.tab = 'done'
      pickDone(c, d.jump)
    } else {
      ui.tab = 'todo'
      ui.sel = d.jump
    }
  } else if (d.dsel !== undefined) pickDone(c, d.dsel)
  else if (d.term !== undefined) {
    void t.focusAgent(d.term || null, d.wt || undefined).then((x) => c.toast(focusMessage(x, d.who)), c.fail)
    return true
  } else if (d.talkstream !== undefined) {
    if (root) void talkStream(c, root, d.talkstream)
    return true
  } else return false
  c.draw()
  return true
}

// 票の返答のボタン（data-act）: 操作名から処理への表と、決める・協議・答える・開くの処理。
import { copier } from './controller-copy.ts'
import { answerKey } from './window-answer.ts'
import { showActs } from './controller-nav.ts'
import { cssEsc, type Ctx } from './controller-ctx.ts'
import { draftFormat, DRAFT_FORMATS, OTHER, UNDO_GRACE_MS, type DraftFormat, type OpType } from './model.ts'
import type { FocusResult, OpInput, TalkResult } from './protocol.ts'
import { adminLink, FIX_SENT, selectedDraft, chosenOption, keyOf, openedMessage, preface, talkMessage, talkVia, type VRow } from './view.ts'

/** 帯の印（Orca で止まった worker）を開いた結果を、担当と話すと同じ知らせにする。 */
const focusResult = (x: FocusResult, title: string): TalkResult =>
  x.focused ? { opened: true, how: x.how === '端末' || !x.how ? `${title}の端末` : x.how === '作業場所' ? `${title}の作業場所` : x.how } : { opened: false, how: `${title}の端末`, reason: `「${title}」の端末も worktree も Orca にありません` }

const LABEL: Partial<Record<OpType, string>> = { accept: '承認しました', sent: '送信済みにしました', skip: '見送りました', delegate: '許可し、以後は一任しました', ack: '既読にしました' }
/** 取り消しに出す語。許可の票の承認は「許可しました」、手作業の票の送信済みは「対応済みにしました」と読ませる。 */
const doneLabel = (name: 'accept' | 'sent' | 'skip' | 'delegate' | 'ack', r: VRow) =>
  r.card.kind === 'permit' && name === 'accept' ? '許可しました' : r.card.manual && name === 'sent' ? '対応済みにしました' : LABEL[name]!

export type Acts = {
  /** 返答のボタン。行を持たない操作（取り消し・再読・合図・見ていない案件）は r が無くても扱う。 */
  onAct(name: string, r: VRow | undefined, el: HTMLElement, external?: boolean): void
  decide(r: VRow): Promise<void>
  talk(r: VRow): Promise<void>
  openTarget(root: string, el: HTMLElement, external: boolean, r?: VRow): void
}

export function acts(c: Ctx): Acts {
  const { ui, t } = c
  const copy = copier(c)

  /** 押した票を閉じ、同じ列の次の票を開く（上から順に片付けられるように）。 */
  function advance(key: string): void {
    const i = c.order.indexOf(key)
    const next = c.order.filter((k) => k !== key)[Math.max(0, i)]
    ui.sel = next
    ui.auto = next
  }

  async function act(type: OpType, r: VRow, extra: Partial<OpInput> = {}, label: string): Promise<void> {
    const k = keyOf(r)
    try {
      if ((type === 'sent' || (type === 'decide' && extra.option_id !== OTHER)) && r.card.draft) extra.text = selectedDraft(r, ui)?.text
      const res = await t.op({ root: r.root, item_id: r.card.id, item_rev: r.card.rev, type, ...extra })
      const op = res.view.log.ops.at(-1)!
      delete ui.picked[k]
      delete ui.other[k]
      delete ui.otherOpen[k]
      if (type !== 'revert') advance(k)
      c.replace(res.view)
      ui.toast = undefined
      ui.undos.push({ root: r.root, opId: op.op_id, itemId: r.card.id, rev: r.card.rev, label, title: r.card.title, to: r.card.by ? '担当' : '窓口', until: Date.now() + UNDO_GRACE_MS })
      c.tick()
    } catch (e) {
      c.fail(e)
    }
  }

  async function talk(r: VRow): Promise<void> {
    // クリックの中でコピーする（ブラウザは操作の外のクリップボードへの書き込みを断る）。
    let copied = false
    try {
      await t.copy(preface(r))
      copied = true
    } catch {
      copied = false
    }
    try {
      // 帳簿に無い行を /api/talk のカードとして送らない（「カードが見つかりません」になる）。
      const via = talkVia(r)
      const res: TalkResult | undefined = via === 'focus' ? focusResult(await t.focusAgent(r.agent!.terminalId, r.agent!.worktree), r.owner.title)
        : via === 'card' ? await t.talk(r.root, r.card.id, r.card.rev)
        : via === 'stream' && t.talkStream ? await t.talkStream(r.root, r.card.stream!) : undefined
      if (!res) return c.toast('この行には協議の相手がいません。全体のタブでタスクを開いてください')
      c.toast(talkMessage(res, copied))
    } catch (e) {
      c.fail(e)
    }
  }

  async function decide(r: VRow): Promise<void> {
    const k = keyOf(r)
    const other = (ui.other[k] ?? '').trim()
    // 別の答えを開いている間は、その文だけで決める（空のままおすすめが決まらないように）。
    // 「直しを伝える」は片付けずに、本文つきの talk として渡す（カードは直し待ちになり、担当が書き換えると私の番に戻る。R115）。停止の別の回答だけは答えとして決める。
    if (ui.otherOpen[k] && r.card.kind !== 'stuck') return other ? act('talk', r, { text: other }, FIX_SENT) : undefined
    if (ui.otherOpen[k]) return other ? act('decide', r, { option_id: OTHER, text: other }, `別の答えで決めました`) : undefined
    const id = chosenOption(r, ui)
    const o = r.card.options?.find((x) => x.id === id)
    if (o) return act('decide', r, { option_id: o.id }, `${r.card.kind === 'permit' ? '許可しました' : '決めました'}「${o.label}」`)
  }

  async function answer(r: VRow, el: HTMLElement): Promise<void> {
    const k = answerKey(r)
    const ask = r.agent?.ask
    if (!t.answer || !ask || (ui.answering?.[k] && !ui.answering[k]!.error)) return
    const d = el.dataset
    const text = d.write ? (ui.answerDraft?.[k] ?? '').trim() : d.option !== undefined ? ask.options?.[Number(d.option)] : undefined
    const choice = d.choice ? Number(d.choice) : undefined
    if (!text && choice === undefined) return
    ;(ui.answering ??= {})[k] = {}
    c.draw()
    try {
      const x = await t.answer({ root: r.root, item_id: r.card.id, rev: r.card.rev, ...(text && { text }), ...(choice !== undefined && { choice }), ...(ask.sig && { sig: ask.sig }), ...(r.owner.session && { session: r.owner.session }) })
      if (!x.sent) {
        ui.answering[k] = { error: x.reason ?? '届けられませんでした' }
        return c.draw()
      }
      delete ui.answering[k]
      if (d.write && ui.answerDraft) delete ui.answerDraft[k]
      const ta = c.app.querySelector<HTMLTextAreaElement>(`textarea[data-ansdraft="${cssEsc(k)}"]`)
      if (d.write && ta) ta.value = ''
      c.toast(`${x.how ?? '宛先'}に答えを届けました${x.note ? `。${x.note}` : ''}`)
    } catch (e) {
      ui.answering[k] = { error: (e as Error).message }
    }
    c.draw()
  }

  function openTarget(root: string, el: HTMLElement, external: boolean, r?: VRow): void {
    const label = (el.querySelector('span') ?? el).textContent ?? ''
    const { url, file } = el.dataset
    const href = url || file
    if (!href) return
    if (adminLink(href, r?.card, label)) return c.toast('管理者用のリンクは開きません')
    const options = { external, ...(r && { cardId: r.card.id }) }
    void (url ? t.openUrl(url, root, options) : t.open(root, href, options)).then((x) =>
      c.toast(x.opened ? [openedMessage(label, href, x.how), x.note].filter(Boolean).join('。') : x.reason ?? '開けませんでした'), c.fail)
  }

  /** 行を持たない操作。 */
  const plain: Record<string, (el: HTMLElement) => void> = {
    undo(el) {
      // ボタンからはその操作、u キーからは最後の操作を戻す。
      const u = el.dataset.op ? ui.undos.find((x) => x.root === el.dataset.root && String(x.opId) === el.dataset.op) : ui.undos.filter((x) => !c.win || x.root === c.shownRoot).at(-1)
      if (!u) return
      ui.undos = ui.undos.filter((x) => x !== u)
      void t.op({ root: u.root, item_id: u.itemId, item_rev: u.rev, type: 'undo', undo_of: u.opId }).then((res) => {
        // 整理・棚卸しの指示はカードを持たないので、選ぶ行が無い。
        if (u.itemId) ui.sel = `${u.root}#${u.itemId}`
        c.replace(res.view)
        c.toast('元に戻しました')
      }, c.fail)
    },
    repeat(el) {
      const root = el.dataset.root
      if (root)
        void t.op({ root, item_id: '', item_rev: 0, type: 'repeat' }).then((res) => {
          c.replace(res.view)
          c.toast('記録の再読を依頼しました')
        }, c.fail)
    },
    project(el) {
      void t.focusAgent(null, el.dataset.root).then((x) => {
        if (!x.focused) c.toast('案件の本線を開けません。Orca の作業場所を確認してください')
      }, c.fail)
    },
    unseen() {
      ui.open.unseen = !ui.open.unseen
      c.draw()
    },
    notify(el) {
      const root = el.dataset.root ?? c.feed.views[0]?.root
      if (root) void t.notify(root).then((x) => c.toast(x.sent ? 'メインに届けました' : `届きませんでした: ${x.reason ?? ''}`), c.fail)
    }
  }

  /** 票の操作。 */
  const onRow: Record<string, (r: VRow, el: HTMLElement) => void> = {
    decide: (r) => void decide(r),
    async polish(r) {
      const k = keyOf(r)
      const { draft, rev } = r.card
      if (!draft || !t.polish || ui.polish[k]?.state === 'running') return
      const pending = ui.polish[k] = { rev, state: 'running' }
      c.draw()
      const result = await t.polish(draft.text, JSON.stringify([k, rev]), draftFormat(draft)).catch((e: Error) => ({ reason: e.message }))
      if (ui.polish[k] !== pending) return
      ui.polish[k] = 'reason' in result ? { rev, state: 'error', reason: result.reason }
        : { rev, state: 'ready', ...result, selected: 'original' }
      c.draw()
    },
    version(r, el) {
      const p = ui.polish[keyOf(r)]
      if (p?.state !== 'ready' || p.rev !== r.card.rev) return
      p.selected = el.dataset.version === 'polished' ? 'polished' : 'original'
      c.draw()
    },
    talk: (r) => void talk(r),
    copyas: (r, el) => void (DRAFT_FORMATS.includes(el.dataset.format as DraftFormat) && copy(r, el.dataset.format as DraftFormat)),
    copycmd: (r) => void t.copy(r.card.manual?.command ?? '').then(() => c.toast('コマンドをコピーしました'), c.fail),
    focus: (r) => void t.focusAgent(r.agent?.terminalId ?? null, r.agent?.worktree).then((x) => c.toast(talkMessage(focusResult(x, r.owner.title), false)), c.fail),
    other(r) {
      const k = keyOf(r)
      ui.otherOpen[k] = !ui.otherOpen[k]
      c.draw()
      if (ui.otherOpen[k]) {
        c.app.querySelector<HTMLTextAreaElement>(`textarea[data-other="${cssEsc(k)}"]`)?.focus()
        showActs(c, k)
      }
    },
    revert: (r, el) => void act('revert', r, { target: Number(el.dataset.target) }, '戻すよう依頼しました'),
    dismiss: (r) => void act('dismiss', r, {}, '対応済みにしました'),
    answer: (r, el) => void answer(r, el),
    ...Object.fromEntries((['accept', 'sent', 'skip', 'delegate', 'ack'] as const).map((name) => [name, (r: VRow) => void act(name, r, {}, doneLabel(name, r))]))
  }

  function onAct(name: string, r: VRow | undefined, el: HTMLElement, external = false): void {
    if (name === 'copy' && r) return void copy(r, undefined, external)
    if (Object.hasOwn(plain, name)) return plain[name]!(el)
    if (r && Object.hasOwn(onRow, name)) onRow[name]!(r, el)
  }

  return { onAct, decide, talk, openTarget }
}

// 整理・棚卸し（r132）: 種類を選ぶと既定の文を欄に入れ、右に欄を出す。「送る」は tidy の操作を書き、合図はほかの操作と同じく常駐のプロセスが窓口に送る。
import type { Row } from './state.ts'
import type { Ctx } from './controller-ctx.ts'
import { pickWhole } from './controller-nav.ts'
import { TIDY_KINDS, TIDY_LABEL, UNDO_GRACE_MS } from './model.ts'
import { boardOf } from './window-view.ts'
import { pendingSame, tidyDraftFor } from './window-tidy.ts'

export type Tidy = {
  /** 担当の行から窓口に直接頼む。整理の欄で書きかけの文は残す。 */
  cleanup(row?: Row): void
  /** 整理・棚卸しの欄のボタン（data-tidy）。root は窓が今描いている案件。 */
  onTidy(el: HTMLElement, root: string | undefined): void
  /** 指示の書きかけ（data-tidydraft）。描き直さずに覚え、送るのボタンと添え書きだけ切り替える。 */
  onInput(el: HTMLTextAreaElement, root: string): void
}

export function tidy(c: Ctx): Tidy {
  const { ui } = c

  function onTidy(el: HTMLElement, root: string | undefined): void {
    const k = el.dataset.tidy!
    if (!root) return
    if (k === 'send') return void tidySend(root)
    pickWhole(ui, {})
    ui.tab = 'whole'
    const drafts = (ui.tidyDraft ??= {})
    ui.tidy = true
    ui.tidyOp = k === 'open' ? Number(el.dataset.op) || undefined : undefined
    if (k !== 'open') {
      ;(ui.tidyKind ??= {})[root] = k
      drafts[root] = el.dataset.tidytext ?? tidyDraftFor(k, drafts[root] ?? '')
    }
    c.draw()
    if (k === 'open') return void c.app.querySelector(`[data-tidyitem="${ui.tidyOp}"]`)?.scrollIntoView({ block: 'nearest' })
    const ta = c.app.querySelector<HTMLTextAreaElement>('textarea[data-tidydraft]')
    if (!ta) return
    ta.focus()
    ta.setSelectionRange(ta.value.length, ta.value.length)
    ta.scrollIntoView({ block: 'nearest' })
  }

  function cleanup(row?: Row) {
    if (row?.cleanup && !row.cleanup.requested) void tidySend(row.root, row.cleanup.text)
  }

  async function tidySend(root: string, cleanup?: string): Promise<void> {
    const text = cleanup ?? (ui.tidyDraft?.[root] ?? '').trim()
    if (!text || ui.tidySending) return
    const kind = cleanup ? undefined : TIDY_KINDS.find((x) => x === ui.tidyKind?.[root])
    ui.tidySending = root
    c.draw()
    try {
      const res = await c.t.op({ root, item_id: '', item_rev: 0, type: 'tidy', ...(kind && { option_id: kind }), text })
      // 応答のログの末尾は、同じ案件に別の画面が続けて書いた操作のことがある。取り消しは自分の書いた指示を指す。
      const op = res.view.log.ops.at(-1)!
      // 送っているあいだに書き換えていたら、書きかけを残す。
      if (!cleanup && (ui.tidyDraft?.[root] ?? '').trim() === text) delete ui.tidyDraft![root]
      c.replace(res.view)
      ui.toast = undefined
      ui.undos.push({ root, opId: op.op_id, itemId: '', rev: 0, label: '送りました', title: cleanup ? '担当の片付け' : kind ? TIDY_LABEL[kind] : '自由な指示', to: '窓口', until: Date.parse(op.at) + UNDO_GRACE_MS })
      c.tick()
    } catch (e) {
      c.fail(e)
    } finally {
      ui.tidySending = undefined
      c.draw()
    }
  }

  function onInput(el: HTMLTextAreaElement, tk: string): void {
    ;(ui.tidyDraft ??= {})[tk] = el.value
    // 同じ指示が反映待ちなら送らせない（送っても store が断る）。描き直さずにボタンと添え書きだけ切り替える。
    const b = boardOf(c.model(Date.now()), ui.filter)
    const same = !!el.value.trim() && b?.root === tk && !!pendingSame(b, ui.tidyKind?.[tk], el.value)
    const send = el.closest('.tidyin')?.querySelector<HTMLButtonElement>('button[data-tidy="send"]')
    if (send) send.disabled = !el.value.trim() || ui.tidySending === tk || same
    const note = el.closest('.tidyin')?.querySelector<HTMLElement>('[data-tidysame]')
    if (note) note.hidden = !same
  }

  return { onTidy, onInput, cleanup }
}

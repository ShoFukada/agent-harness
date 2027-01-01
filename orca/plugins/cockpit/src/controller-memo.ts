import type { Ctx } from './controller-ctx.ts'
import { memoLimit, type MemoFilter, type MemoOp } from './memo.ts'

export function memoControls(c: Ctx) {
  const { app, t, ui } = c
  const drafts = new Map<string, string>()
  ui.memoDraft = drafts
  const pending = new Set<string>()
  // 本文を直してすぐ送信を押すと、clickより先にblurが保存を始める。保存後の行IDを使う。
  const edits = new WeakMap<HTMLElement, Promise<string | undefined>>()
  async function submit(op: MemoOp, field?: HTMLInputElement) {
    const key = op.type === 'add' ? 'add:' + op.project : op.id
    if (!t.memo || pending.has(key)) return
    pending.add(key)
    try {
      const { undo, edited } = await t.memo(op)
      if (op.type === 'edit') return edited
      if (op.type === 'add' && drafts.get(op.project)?.trim() === op.text) {
        drafts.delete(op.project)
        if (field) field.value = ''
        c.draw()
      }
      if (undo) {
        ui.toast = undefined
        ;(ui.memoUndos ??= []).push({ id: undo, until: Date.now() + 10_000 })
        c.tick()
      }
      if (op.type === 'undo') {
        ui.memoUndos = ui.memoUndos?.filter(x => x.id !== op.id)
        c.draw()
      }
      if (op.type === 'send') c.toast(op.to === 'main' ? '窓口へ送りました' : '相談役へ送りました')
    } catch (e) {
      c.fail(e)
    } finally {
      pending.delete(key)
    }
  }

  app.addEventListener('input', e => {
    const field = e.target as HTMLInputElement
    if (field.dataset.add) drafts.set(field.dataset.add, field.value)
  })
  app.addEventListener('keydown', e => {
    const field = e.target as HTMLInputElement
    const project = field.dataset.add
    if ((!project && !field.dataset.edit) || e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return
    e.preventDefault()
    if (!project) return field.blur()
    const text = field.value.trim()
    if (text) {
      drafts.set(project, field.value)
      void submit({ type: 'add', project, text, due: memoLimit(ui.memoFilter ?? 'today', Date.now()) }, field)
    }
  })
  app.addEventListener('blur', e => {
    const field = e.target as HTMLTextAreaElement
    const id = field.dataset.edit
    if (!id) return
    const old = c.feed.memos?.find(x => x.id === id)
    const text = field.value.trim()
    if (old && text !== old.text) {
      const saving = submit({ type: 'edit', id, text })
      edits.set(field, saving)
      void saving.then(next => { if (!next && edits.get(field) === saving) edits.delete(field) })
    }
  }, true)

  return async (el: HTMLElement) => {
    const action = el.dataset.memo
    if (action === 'filter') {
      ui.memoFilter = el.dataset.period as MemoFilter
      return c.draw()
    }
    if (action === 'project') {
      const root = el.dataset.root!
      if (c.win) {
        ui.filter = root
        ui.tab = 'todo'
      } else if (root === c.feed.focused) ui.pane = 'queue'
      else return void t.focusAgent(null, root).then(r => { if (!r.focused) c.toast('案件を開けません') }, c.fail)
      return c.draw()
    }
    if (action === 'undo') return void submit({ type: 'undo', id: el.dataset.id! })
    const item = el.closest<HTMLElement>('[data-row]')
    const row = c.feed.memos?.find(x => x.id === item?.dataset.row)
    if (!row || !item) return
    const edit = edits.get(item.querySelector('textarea')!)
    const id = edit ? await edit : row.id
    if (!id) return
    if (action === 'done') return void submit({ type: 'done', id })
    if (action === 'main' || action === 'cowork') return void submit({ type: 'send', id, to: action })
    if (action === 'due') {
      const now = Date.now()
      const today = memoLimit('today', now)
      const later = memoLimit('3d', now)
      const due = row.due === today ? later : row.due === later ? undefined : today
      void submit({ type: 'due', id, due })
    }
  }
}

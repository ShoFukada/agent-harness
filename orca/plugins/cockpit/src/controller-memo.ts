import type { Ctx } from './controller-ctx.ts'
import { memoBody, memoLimit, type MemoFilter, type MemoOp } from './memo.ts'

const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f]+/g, ' ')

export function memoControls(c: Ctx) {
  const { app, t, ui } = c
  const drafts = new Map<string, string>()
  const changes: NonNullable<typeof ui.memoEdits> = new Map()
  ui.memoDraft = drafts
  ui.memoEdits = changes
  const pending = new Set<string>()
  const edits = new Map<string, Promise<string | undefined>>()
  const rowOf = (id?: string) => c.feed.memos?.find(x => x.id === id)

  async function submit(op: MemoOp, field?: HTMLInputElement) {
    const key = op.type === 'add' ? 'add:' + op.project : op.id
    if (!t.memo || pending.has(key)) return
    pending.add(key)
    const original = field?.value
    try {
      const { undo, edited } = await t.memo(op)
      if (op.type === 'edit') {
        changes.delete(op.id)
        if (edited && rowOf(op.id)) {
          c.feed.memos = c.feed.memos!.map(x => x.id === op.id ? { ...x, text: op.text, id: edited } : x)
        }
        c.draw()
        return edited
      }
      if (op.type === 'add' && drafts.get(op.project) === original) {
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
      if (op.type === 'edit') {
        const draft = changes.get(op.id)
        if (draft) draft.saving = false
      }
      c.fail(e)
    } finally {
      pending.delete(key)
    }
  }

  function remember(field: HTMLInputElement | HTMLTextAreaElement) {
    if (field.dataset.add) {
      drafts.set(field.dataset.add, field.value)
      return
    }
    if (!field.dataset.edit || field.readOnly) return
    const row = rowOf(field.dataset.edit)
    if (!row) return
    const text = oneLine(field.value).trim()
    if (field.value === row.text || text === row.text) changes.delete(row.id)
    else changes.set(row.id, { ...row, text })
  }

  function save(id: string) {
    const draft = changes.get(id)
    if (!draft || edits.has(id)) return edits.get(id)
    if (pending.has(id) || !t.memo) return Promise.resolve(undefined)
    draft.saving = true
    const saving = submit({ type: 'edit', id, text: draft.text })
    edits.set(id, saving)
    void saving.finally(() => edits.delete(id))
    return saving
  }

  app.addEventListener('paste', e => {
    const field = e.target as HTMLInputElement
    if (field.readOnly || (!field.dataset.add && !field.dataset.edit)) return
    const text = e.clipboardData?.getData('text/plain')
    if (!text || text === oneLine(text)) return
    e.preventDefault()
    field.setRangeText(oneLine(text), field.selectionStart!, field.selectionEnd!, 'end')
    remember(field)
  })
  app.addEventListener('input', e => remember(e.target as HTMLInputElement | HTMLTextAreaElement))
  app.addEventListener('keydown', e => {
    const field = e.target as HTMLInputElement
    const { add: project, edit } = field.dataset
    if ((!project && !edit) || e.isComposing || e.keyCode === 229) return
    if (edit && !field.readOnly && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      field.value = rowOf(edit)?.text ?? ''
      changes.delete(edit)
      return field.blur()
    }
    if (e.key !== 'Enter') return
    e.preventDefault()
    if (!project) return field.blur()
    const { text, due } = memoBody(oneLine(field.value).trim())
    if (text) {
      drafts.set(project, field.value)
      void submit({ type: 'add', project, text, due: due ?? memoLimit(ui.memoFilter ?? 'today', Date.now()) }, field)
    }
  })
  app.addEventListener('blur', e => {
    const field = e.target as HTMLTextAreaElement
    const id = field.dataset.edit
    if (!id || !rowOf(id)) return
    remember(field)
    const saving = save(id)
    if (saving) {
      field.readOnly = true
      void saving.finally(() => { field.readOnly = false })
    }
  }, true)

  // blurで保存すると行IDが変わり、押したボタンがclickの前にDOMから消える。
  app.addEventListener('mousedown', e => {
    if (e.button === 0 && document.activeElement?.matches('textarea[data-edit]') &&
        (e.target as Element).closest('button[data-memo], input[data-memo]')) e.preventDefault()
  })

  return async (el: HTMLElement) => {
    const action = el.dataset.memo
    const row = rowOf(el.closest<HTMLElement>('[data-row]')?.dataset.row)
    const active = document.activeElement as HTMLTextAreaElement | null
    const edit = active?.dataset.edit
    if (active && edit) {
      active.blur()
      const saving = edits.get(edit)
      if (edit !== row?.id && saving && !await saving) return
    }
    if (action === 'discard') {
      changes.delete(el.dataset.id!)
      return c.draw()
    }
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
    if (!row) return
    const saving = save(row.id)
    const id = saving ? await saving : row.id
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

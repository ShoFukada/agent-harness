import { tokyoDay } from './dates.ts'
import { filterMemos, memoLimit, UNFILED, type Memo, type MemoFilter } from './memo.ts'
import { dueDays } from './state.ts'
import { esc, type Model, type Ui } from './view.ts'

const filters = { today: '今日', '3d': '3日以内', all: 'すべて' }
export const todayCount = (m: Model, now: number) => filterMemos(m.memos ?? [], 'today', now).length

function memoRow(row: Memo, ui: Ui, send: boolean, today: string, later: string) {
  const { due, text } = row
  const id = esc(row.id)
  const draft = ui.memoEdits?.get(row.id)
  const label = !due ? '期限なし' : due === today ? '今日' : due === later ? '3日後' : due.slice(5).replace('-', '/')
  const next = due === today ? '3日後' : due === later ? '期限なし' : '今日'
  return `<li class="memo-row" data-row="${id}">
    <input type="checkbox" data-memo="done" data-id="${id}" aria-label="完了にする（${esc(text)}）">
    <textarea rows="1" data-edit="${id}" aria-label="メモ本文"${draft?.saving ? ' readonly' : ''}>${esc(draft?.text ?? text)}</textarea>
    <button class="memo-date${due && due < today ? ' overdue' : ''}" data-memo="due" data-id="${id}" title="${due ?? label}。押すと${next}に変更">${label}</button>
    ${send ? `<span class="memo-send"><button data-memo="main" data-id="${id}">窓口へ</button><button data-memo="cowork" data-id="${id}">相談役へ</button></span>` : ''}
  </li>`
}

export function memoHtml(m: Model, ui: Ui, now: number) {
  if (!m.memos) return '<p class="mut">メモは操縦席の窓か作業場所のタブで開けます。</p>'
  const today = tokyoDay(now)
  const later = memoLimit('3d', now)!
  const filter = ui.memoFilter ?? 'today'
  const tabs = (Object.keys(filters) as MemoFilter[]).map(k =>
    `<button data-memo="filter" data-period="${k}" aria-pressed="${filter === k}">${filters[k]} <span>${filterMemos(m.memos!, k, now).length}</span></button>`).join('')
  const boards = m.summaries?.filter(s => !s.unreadable) ?? m.boards.map(({ v, d, root }) => ({
    root, name: v.cockpit!.workspace.name, total: d.total,
    dueDays: dueDays(d.queue)
  }))
  const total = boards.reduce((n, x) => n + x.total, 0)
  const due = boards.reduce((n, x) => n + (x.dueDays ?? []).filter(day => day === today).length, 0)
  const front = boards.find(x => x.root === m.focused)?.name ?? (m.panel ? UNFILED : boards[0]?.name ?? UNFILED)
  const missing = [...(ui.memoEdits?.values() ?? [])].filter(d => !d.saving && !m.memos!.some(r => r.id === d.id))
  const projects = new Set([front, ...boards.map(x => x.name), ...m.memos.map(x => x.project), ...missing.map(x => x.project), UNFILED])
  const rows = filterMemos(m.memos, filter, now)
  const visible: string[] = []
  const folded: string[] = []
  for (const project of projects) {
    const board = boards.find(x => x.name === project)
    const items = rows.filter(r => r.project === project)
    const drafts = missing.filter(d => d.project === project).map(d => `<div class="memo-conflict">
      元の行が変わりました。必要な文をコピーしてください。
      <textarea readonly aria-label="未保存の下書き">${esc(d.text)}</textarea>
      <button data-memo="discard" data-id="${esc(d.id)}">下書きを破棄</button>
    </div>`).join('')
    const link = board?.total ? `<button data-memo="project" data-root="${esc(board.root)}">私の番 ${board.total}</button>` : ''
    const group = `<section data-project="${esc(project)}">
      <h2>${esc(project)}${link}</h2>
      <ul>${items.map(row => memoRow(row, ui, !!board && project !== UNFILED, today, later)).join('')}</ul>
      ${drafts}
      <input type="text" data-add="${esc(project)}" aria-label="${esc(project)}に追加" placeholder="＋ 追加…" value="${esc(ui.memoDraft?.get(project))}">
    </section>`
    if (project === front || items.length || drafts || filter === 'all') visible.push(group)
    else folded.push(group)
  }
  return `<div class="memos">
    <div class="period" role="group" aria-label="メモの期限">${tabs}</div>
    <div class="memo-total">操縦席の「私の番」: 今日期限${due}件（全体${total}件）</div>
    ${visible.join('')}
    ${folded.length ? `<details data-fold="memoMore"${ui.open.memoMore ? ' open' : ''}><summary>ほかの案件${rows.some(r => r.project === UNFILED) || front === UNFILED ? '' : '・未分類'}に書く</summary>${folded.join('')}</details>` : ''}
  </div>`
}

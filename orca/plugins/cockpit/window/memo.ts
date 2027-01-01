import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { lockMemo, writeAtomic } from '../src/store.ts'
import { memoLimit, type Memo, type MemoTarget } from '../src/memo.ts'
import { HttpError } from './actions.ts'

const heading = /^##[ \t]+(.+)$/
const suffix = /\s+@(\d{4}-\d{2}-\d{2})$/
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s)
const single = (v: unknown) => typeof v === 'string' && !/[\x00-\x1f\x7f]/.test(v) && v.trim()

export function dueDay(value: unknown, now = Date.now()) {
  if (value === undefined || value === 'none') return undefined
  if (value === 'today' || value === '3d') return memoLimit(value, now)
  if (typeof value === 'string' && isDay(value)) return value
  throw new HttpError(400, '期限はtoday、3d、YYYY-MM-DD、noneのいずれかで指定してください')
}

type Section = { name: string; start: number; end: number }
export type Removed = { project: string; offset: number; raw: string; section: number }
type Entry = { row: Memo; index: number; section: Section }

function parse(source: string) {
  const lines = source ? source.split(/\r?\n/) : []
  const entries: Entry[] = []
  const sections: Section[] = []
  const groups = new Map<string, Memo[]>()
  let section: Section | undefined
  let fence = ''
  for (const [index, line] of lines.entries()) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = ''
      continue
    }
    if (mark) { fence = mark; continue }
    if (/^#{1,2}\s/.test(line)) {
      if (section) section.end = index
      const name = heading.exec(line)?.[1]?.trim()
      section = name ? { name, start: index, end: lines.length } : undefined
      if (section) sections.push(section)
      continue
    }
    if (!section || !/^-\s+/.test(line)) continue
    const body = line.slice(1).trim()
    if (/^\[[xX]\]/.test(body) || body === '[ ]') continue
    const value = body.replace(/^\[ \]\s+/, '').trim()
    const date = suffix.exec(value)?.[1]
    const due = date && isDay(date) ? date : undefined
    const text = due ? value.replace(suffix, '') : value
    if (!text) continue
    const project = section.name
    const key = JSON.stringify([project, text, due])
    const group = groups.get(key) ?? []
    const row = { id: '', project, text, due }
    group.push(row)
    groups.set(key, group)
    entries.push({ row, index, section })
  }
  // 同文の1行目が消えると、古い1行目のIDで次の行まで送れてしまう。重複数が変わったらIDを替える。
  for (const [key, group] of groups) {
    const hash = createHash('sha256').update(key + group.length).digest('hex').slice(0, 16)
    group.forEach((row, i) => { row.id = hash + '-' + (i + 1) })
  }
  return { lines, entries, sections }
}

const file = (dir: string) => path.join(dir, 'memo.md')
async function read(dir: string) {
  try { return await fs.readFile(file(dir), 'utf8') }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw e
  }
}

export async function listMemos(dir: string) {
  return parse(await read(dir)).entries.map(e => e.row)
}

function format(text: string, due?: string) {
  if (!due && isDay(suffix.exec(text)?.[1] ?? '')) throw new HttpError(400, '末尾の@YYYY-MM-DDは期限用です。本文と期限を分けてください')
  return '- [ ] ' + text + (due ? ' @' + due : '')
}

type Hooks = {
  select?(rows: Memo[]): string
  send?(row: Memo, to: MemoTarget): Promise<void>
  restore?(id: string): Removed | undefined
  removed?(item: Removed): string
}

export async function changeMemo(dir: string, b: Record<string, unknown>, hooks: Hooks = {}) {
  const release = await lockMemo(dir)
  try {
    const source = await read(dir)
    const { lines, sections, entries } = parse(source)
    let removed: Removed | undefined
    let sent = false
    let edited: number | undefined
    if (b.type === 'add' || b.type === 'undo') {
      const undo = b.type === 'undo' && typeof b.id === 'string' ? hooks.restore?.(b.id) : undefined
      if (b.type === 'undo' && !undo) throw new HttpError(409, '元に戻せる時間を過ぎました')
      const project = undo?.project || single(b.project)
      const text = undo?.raw || single(b.text)
      if (!project || !text) throw new HttpError(400, '案件名と本文をそれぞれ1行で書いてください')
      const line = undo?.raw ?? format(text, dueDay(b.due))
      const section = sections.filter(s => s.name === project)[undo?.section ?? 0]
      if (section) {
        let end = section.end
        while (end > section.start + 1 && !lines[end - 1]!.trim()) end--
        lines.splice(undo ? Math.min(section.start + undo.offset, section.end) : end, 0, line)
      } else {
        if (lines.length && lines.at(-1)) lines.push('')
        if (lines.length) lines.push('')
        lines.push('## ' + project, line, '')
      }
    } else {
      const id = hooks.select?.(entries.map(e => e.row)) ?? b.id
      const entry = entries.find(e => e.row.id === id)
      if (!entry) throw new HttpError(409, 'このメモは変更または削除されました')
      const { index, row, section } = entry
      if (b.type === 'edit') {
        const text = single(b.text)
        if (!text) throw new HttpError(400, '本文を1行で書いてください')
        lines[index] = format(text, row.due)
        edited = index
      } else if (b.type === 'due') {
        lines[index] = format(row.text, dueDay(b.due))
      } else if (b.type === 'send' || b.type === 'done') {
        if (b.type === 'send') {
          if (!hooks.send || (b.to !== 'main' && b.to !== 'cowork') || 'text' in b || !single(row.text))
            throw new HttpError(400, '保存済みのメモを選んでください')
          await hooks.send(row, b.to)
          sent = true
        } else {
          removed = { project: row.project, raw: lines[index]!, offset: index - section.start, section: sections.filter(s => s.name === row.project).indexOf(section) }
        }
        lines.splice(index, 1)
      } else throw new HttpError(400, 'メモの操作が違います')
    }
    const eol = source.includes('\r\n') ? '\r\n' : '\n'
    const next = lines.join(eol)
    try {
      if (source !== await read(dir)) throw new HttpError(409, 'メモが外部で変更されました')
      await writeAtomic(file(dir), next)
    } catch (e) {
      if (sent) throw new HttpError(409, '送信済みです。メモを削除できなかったため、再送せずに完了にしてください')
      throw e
    }
    return { undo: removed && hooks.removed?.(removed), edited: edited === undefined ? undefined : parse(next).entries.find(e => e.index === edited)?.row.id }
  } finally {
    await release()
  }
}

export function memoActions(dir: string, send: NonNullable<Hooks['send']>) {
  const undo = new Map<string, Removed>()
  return async (b: Record<string, unknown>) => {
    const result = await changeMemo(dir, b, {
      send, restore: id => undo.get(id),
      removed(item) {
        const id = crypto.randomUUID()
        undo.set(id, item)
        setTimeout(() => undo.delete(id), 11_000).unref()
        return id
      }
    })
    if (b.type === 'undo') undo.delete(String(b.id))
    return result
  }
}

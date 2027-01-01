import { DAY, tokyoDay } from './dates.ts'

export const UNFILED = '未分類'
export type Memo = { id: string; project: string; text: string; due?: string }
export type MemoFilter = 'today' | '3d' | 'all'
export type MemoTarget = 'main' | 'cowork'
export type MemoOp =
  | { type: 'add'; project: string; text: string; due?: string }
  | { type: 'edit'; id: string; text: string }
  | { type: 'due'; id: string; due?: string }
  | { type: 'done' | 'undo'; id: string }
  | { type: 'send'; id: string; to: MemoTarget }

export function memoLimit(filter: MemoFilter, now: number) {
  return filter === 'all' ? undefined : tokyoDay(now + (filter === '3d' ? 3 * DAY : 0))
}

export function filterMemos(rows: Memo[], filter: MemoFilter, now: number) {
  const limit = memoLimit(filter, now)
  return limit ? rows.filter(row => row.due && row.due <= limit) : rows
}

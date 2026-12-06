// 日付と期限の道具（東京の暦日・表示の形・期限の区切り）。窓・パネル・状態の判定が同じものを使う。
import type { CardKind, Milestone } from './model.ts'

const WEEK = '日月火水木金土'
/** ISO 8601 の日付・日時を「11/19(水) 18:00」にする。読めなければそのまま出す。 */
/** 手元の時計での今日の YYYY-MM-DD（toISOString は UTC の日付になり、日本時間の朝 9 時前は前日になる）。 */
export const localDay = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
/** 東京の暦日の YYYY-MM-DD と、その日の 0:00 の時刻。確認日（R171）は手元の時計に依らず東京の日付で決める。 */
export const tokyoDay = (t: number) => new Date(t + 9 * 3_600_000).toISOString().slice(0, 10)
export const tokyoStart = (day: string) => Date.parse(`${day}T00:00:00+09:00`)
export function fmtDate(iso: string | undefined): string {
  if (!iso) return ''
  // 日付だけの値は手元の 0 時として読む（new Date('YYYY-MM-DD') は UTC の 0 時になる）。
  const d = new Date(iso.length > 10 ? iso : `${iso}T00:00:00`)
  if (Number.isNaN(d.getTime())) return iso
  const day = `${d.getMonth() + 1}/${d.getDate()}(${WEEK[d.getDay()]})`
  return iso.length > 10 ? `${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : day
}
export function nearDate(iso: string | undefined, now: number): string {
  if (!iso) return ''
  const t = new Date(iso.length > 10 ? iso : `${iso}T00:00:00`).getTime()
  if (Number.isNaN(t)) return iso
  const days = Math.round((dayOf(t) - dayOf(now)) / DAY)
  if (days < -1 || days > 1) return fmtDate(iso)
  const word = days === -1 ? '昨日' : days === 1 ? '明日' : '今日'
  if (iso.length <= 10) return `${word}中`
  return days === 0 ? hhmm(t) : `${word} ${hhmm(t)}`
}
export const hhmm = (t: number) => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
export const dueAt = (iso: string) => new Date(iso.length > 10 ? iso : `${iso}T23:59:59`).getTime()
export const isOver = (iso: string | undefined, now: number) => {
  if (!iso) return false
  const t = dueAt(iso)
  return !Number.isNaN(t) && t < now
}
const dayOf = (t: number) => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
export const DAY = 86_400_000

/** 今日以降の節目を近い順に。left は今日からの日数（0 が今日）。 */
export function upcomingMilestones(ms: Milestone[] | undefined, now: number): (Milestone & { left: number })[] {
  return (ms ?? [])
    .map((m) => ({ ...m, t: new Date(m.date.length > 10 ? m.date : `${m.date}T00:00:00`).getTime() }))
    .filter((m) => !Number.isNaN(m.t) && dayOf(m.t) >= dayOf(now))
    .sort((a, b) => a.t - b.t)
    .map(({ t, ...m }) => ({ ...m, left: Math.round((dayOf(t) - dayOf(now)) / DAY) }))
}

/** 期限の区切り。1 列の見出しになる。止まっているもの（詰まり）は期限に関係なく先頭に置く。 */
export type Bucket = 'stuck' | 'over' | 'today' | 'tomorrow' | 'week' | 'later' | 'none'
export const BUCKET_LABEL: Record<Bucket, string> = { stuck: '止まっている', over: '期限切れ', today: '今日', tomorrow: '明日', week: '今週', later: 'それより先', none: '期限なし' }
export function bucketOf(due: string | undefined, now: number, kind?: CardKind): Bucket {
  if (kind === 'stuck') return 'stuck'
  if (!due) return 'none'
  const t = dueAt(due)
  if (Number.isNaN(t)) return 'none'
  if (t < now) return 'over'
  const days = Math.round((dayOf(t) - dayOf(now)) / DAY)
  return days === 0 ? 'today' : days === 1 ? 'tomorrow' : days < 7 ? 'week' : 'later'
}
/** 期限まで 24 時間を切ったか過ぎた。朱で出すのはこれだけ。 */
export const isHot = (due: string | undefined, now: number) => !!due && !Number.isNaN(dueAt(due)) && dueAt(due) - now < DAY

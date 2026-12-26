// 画面が使う案件だけを読む。要求中の変更はまとめて取り直し、前面や内容が古くなった返事は描かない。
import type { Changed, CockpitView, Summary } from './protocol.ts'

export function subscribe(load: (root: string) => Promise<CockpitView>, show: (view: CockpitView | undefined, errors: string[], allTotal: number, boards: Summary['boards'], root?: string, reading?: '読み込み中' | '読み込み失敗') => void) {
  let root: string | undefined
  let current: CockpitView | undefined
  let boards: Summary['boards'] = []
  let allTotal = 0
  let errors: string[] = []
  let notes: string[] = []
  let readErrors: string[] = []
  // 読み直しに失敗しても、同じ案件の読めた内容が残っていればカードを消さず、理由だけを添える。
  const draw = () => show(current, [...notes, ...errors, ...readErrors], allTotal, boards, root,
    current?.cockpit ? undefined : current?.state === 'ok' || readErrors.length ? '読み込み失敗' : root && !current ? '読み込み中' : undefined)
  let generation = 0
  let moved = false
  let reading = false

  async function read() {
    generation++
    if (reading) return
    reading = true
    try {
      while (root) {
        const started = generation
        try {
          const view = await load(root)
          if (started !== generation) continue
          current = view
          readErrors = []
        } catch (e) {
          if (started !== generation) continue
          readErrors = [`案件を読めません: ${(e as Error).message}`]
        }
        break
      }
      draw()
    } finally {
      reading = false
    }
  }

  return {
    initial(summary: Summary) {
      notes = summary.errors
      boards = summary.boards
      // 初回の一覧より先に前面が切り替わった場合は、その知らせを優先する。
      if (moved) return
      allTotal = summary.boards.reduce((n, b) => n + b.total, 0)
      root = summary.focused
      return read()
    },
    summaries(summary: Summary) {
      boards = summary.boards
      notes = summary.errors
      draw()
    },
    changed(change: Changed) {
      if (change.allTotal !== undefined) allTotal = change.allTotal
      if (change.focused !== undefined) {
        moved = true
        if (root !== change.focused) {
          root = change.focused ?? undefined
          current = undefined
          readErrors = []
          draw()
        }
      } else if (!root || !change.roots.includes(root)) {
        if (change.allTotal !== undefined) draw()
        return
      }
      return read()
    },
    // controller が操作直後に描いた版を、次の Orca の知らせで操作前の版に戻さない。
    recorded(view: CockpitView) {
      if (root !== view.root) return
      current = view
      readErrors = []
      generation++
    },
    report(next: string[]) {
      errors = next
      draw()
    }
  }
}

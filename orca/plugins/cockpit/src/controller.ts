// クリック・キーボードを操作につなぐ。パネルと窓のページが共有し、送り先（Transport）だけが違う。
// ここは画面の組み立てとイベントの結線だけを持ち、操作の中身は controller-*.ts に分ける。
import { memoControls } from './controller-memo.ts'
import { acts } from './controller-acts.ts'
import { asks } from './controller-asks.ts'
import type { Ctx, Feed, Transport } from './controller-ctx.ts'
import { cardKey, current, narrow, onWindow, pick, select, showActs, SIDE_KEY, tabOf } from './controller-nav.ts'
import { tidy } from './controller-tidy.ts'
import { morph } from './morph.ts'
import type { CockpitView } from './protocol.ts'
import { sanitize } from './sanitize.ts'
import { FRESH_WAIT_MS, seenTracker } from './since.ts'
import { byUrgency } from './state.ts'
import { CSS } from './style.ts'
import { boardsOf, keyOf, newUi, render, tighten, type Model, type Theme, type Ui } from './view.ts'
import { boardOf, doneOrder, renderWindow, taskOrder, todoOrder, todoRows } from './window-view.ts'
import { askOrder, askRows } from './window-asks.ts'

const THEME_KEY = 'cockpit.theme'

export function mount(t: Transport, opts: { panel?: boolean; window?: boolean } = {}) {
  const win = !!opts.window
  const style = document.createElement('style')
  style.textContent = `${CSS}\nhtml,body{margin:0}`
  document.head.append(style)
  const app = document.createElement('div')
  document.body.append(app)

  const ui: Ui = newUi()
  const dark = matchMedia('(prefers-color-scheme: dark)')
  try {
    if (!t.theme) ui.theme = (localStorage.getItem(THEME_KEY) as Theme | null) ?? 'auto'
  } catch {
    // 保存できない画面（パネルのサンドボックス）ではOrcaの外観を使う。
  }
  try {
    const side = localStorage.getItem(SIDE_KEY)
    ui.sideOpen = side ? side === 'open' : !narrow()
  } catch {
    ui.sideOpen = true
  }
  // 前に見たときの控え（追加 24）。読めない・書けないブラウザ（保存できない・壊れた）では印と帯を出さないだけ。
  const seen = seenTracker({
    get: (k) => {
      try {
        return localStorage.getItem(k)
      } catch {
        return null
      }
    },
    set: (k, v) => localStorage.setItem(k, v)
  }, win && document.hasFocus(), Date.now())
  if (win) {
    const front = () => {
      seen.focus(Date.now())
      draw()
      setTimeout(draw, FRESH_WAIT_MS)
    }
    const back = (hidden: boolean) => {
      seen.blur(hidden)
      draw()
    }
    addEventListener('focus', front)
    addEventListener('blur', () => back(false))
    addEventListener('pagehide', () => back(true))
    document.addEventListener('visibilitychange', () => (document.hidden ? back(true) : document.hasFocus() && front()))
  }
  const applyTheme = () => (ui.dark = ui.theme === 'dark' || (ui.theme === 'auto' && dark.matches))
  applyTheme()
  dark.addEventListener('change', () => {
    applyTheme()
    draw()
  })

  const svgCache = new Map<string, string>()
  const svg = (raw: string) => {
    let s = svgCache.get(raw)
    if (s === undefined) svgCache.set(raw, (s = sanitize(raw)))
    return s
  }

  const c: Ctx = { t, ui, app, win, feed: { views: [] }, rows: new Map(), order: [], model, draw, tick, toast, fail: (e) => toast(`できませんでした: ${(e as Error).message}`), replace }

  function model(now: number): Model {
    const { feed } = c
    const boards = boardsOf(feed.views, now)
    c.rows = new Map()
    for (const b of boards)
      for (const k of ['queue', 'cowork', 'fixing', 'waiting', 'reports', 'settled'] as const) for (const r of b.d[k]) c.rows.set(keyOf(r), { ...r, v: b.v })
    for (const [key, p] of Object.entries(ui.polish))
      if (c.rows.has(key) && c.rows.get(key)!.card.rev !== p.rev) delete ui.polish[key]
    const shown = ui.filter ? boards.filter((b) => b.root === ui.filter) : boards
    c.order = shown.flatMap((b) => b.d.queue.map((r) => ({ ...r, v: b.v }))).sort(byUrgency).map(keyOf)
    // 操縦席はあるが読めない案件（版 1 のまま・壊れた JSON）は、黙って外さず「見ていない」に理由つきで出す。
    const unreadable = feed.views
      .filter((v) => v.root && !v.cockpit && v.state === 'ok')
      .map((v) => ({ name: v.root!.split('/').pop() ?? v.root!, path: v.root!, why: v.errors[0] ?? '操縦席が読めません' }))
    // 窓は 1 案件だけを描き、操縦席の無いワークスペースは並べない（R39）。読めない操縦席だけ理由つきで出す。
    const m: Model = { memos: feed.memos, reading: feed.reading, boards, summaries: feed.summaries, allTotal: feed.allTotal, focused: feed.focused ?? feed.views[0]?.root, unseen: win ? unreadable : [...(feed.unseen ?? []), ...unreadable], live: feed.live, errors: feed.errors ?? [], panel: opts.panel, orcaZoom: feed.orcaZoom }
    if (win) {
      const b = boardOf(m, ui.filter)
      c.shownRoot = b?.root
      ui.since = b ? seen.since(b, now) : undefined
      // 答えが控えに届いた質問は、待つ表示をやめる（送った時点より答えの節が増えた）。送った案件の控えで見る。
      for (const [k, w] of Object.entries(ui.askWait))
        if (w.ask && !w.error && (feed.views.find((v) => v.root === w.root)?.asks ?? []).some((a) => a.id === w.ask && a.answers > w.answers)) delete ui.askWait[k]
      c.order = ui.tab === 'done' ? doneOrder(b) : ui.tab === 'whole' ? taskOrder(b) : ui.tab === 'asks' ? askOrder(b, ui) : todoOrder(b, ui)
      // 要対応は先頭を選んで右に詳細を常に開く。対応済みも先頭を選ぶ。
      // 選んだままにするのは要対応のタブの全部の行（畳んだ直しを頼んだ欄も）と報告。選び直すときは表示の先頭か報告の先頭で、畳んだ欄の行を選ばない（Astra）。
      const reports = b ? b.d.reports.map((r) => keyOf(r)) : []
      const kept = b ? todoRows(b).map((r) => keyOf(r)) : []
      if ((ui.tab ?? 'todo') === 'todo' && !(ui.sel && (kept.includes(ui.sel) || reports.includes(ui.sel)))) ui.sel = c.order[0] ?? reports[0]
      // 対応済みはタスクの詳細から開いた期間外のカードも選んだまま出す（今の案件のものだけ）。
      if (ui.tab === 'done' && !(ui.doneSel && (c.order.includes(ui.doneSel) || b?.d.settled.some((r) => keyOf(r) === ui.doneSel)))) ui.doneSel = c.order[0]
      if (ui.tab === 'whole') {
        if (ui.stream && !b?.d.jobs.some((j) => j.id === ui.stream)) ui.stream = undefined
        if (!ui.tidy && !ui.stream && !ui.watch && !(ui.task && b?.d.tasks.has(ui.task))) ui.task = c.order[0]
        if (!ui.tidy && !ui.stream && !ui.watch && !ui.task) ui.stream = b?.d.jobs.find((j) => j.state !== 'done')?.id
      }
      if (ui.tab === 'asks' && !(ui.thread && b && askRows(b, ui).some((r) => r.id === ui.thread))) ui.thread = c.order[0]
    }
    return m
  }

  function draw(): void {
    const now = Date.now()
    if (ui.filter && !c.feed.views.some((v) => v.root === ui.filter)) ui.filter = undefined
    const html = tighten(win ? renderWindow(model(now), ui, now, svg) : render(model(now), ui, now, svg))
    const tpl = document.createElement('template')
    tpl.innerHTML = html
    for (const button of tpl.content.querySelectorAll<HTMLElement>('[data-url],[data-file]')) {
      if (button.dataset.url || /\.(?:html|md)(?::\d+)?$/i.test(button.dataset.file ?? '')) button.title = [button.title, 'Shift＋クリックでChrome'].filter(Boolean).join('・')
    }
    morph(app, tpl.content, document.activeElement)
  }

  // 知らせと「元に戻す」は別に持つ。次の票で別の知らせが出ても、取り消しは 10 秒残す。
  let toastTimer: ReturnType<typeof setInterval> | undefined
  function tick(): void {
    clearInterval(toastTimer)
    toastTimer = setInterval(() => {
      const now = Date.now()
      if (ui.toast && ui.toast.until <= now) ui.toast = undefined
      ui.undos = ui.undos.filter((u) => u.until > now)
      ui.memoUndos = ui.memoUndos?.filter(u => u.until > now)
      if ((!ui.toast || ui.toast.until === Infinity) && !ui.undos.length && !ui.memoUndos?.length) clearInterval(toastTimer)
      draw()
    }, 1000)
    draw()
  }
  function toast(text: string, keep = false): void {
    ui.toast = { text, until: keep ? Infinity : Date.now() + 5000 }
    if (keep) draw()
    else tick()
  }

  // 貼付先から戻るまで対象一覧を残す。操作中の要素を描き直すのはイベントの後にする。
  function dismissKeptToast(): void {
    if (ui.toast?.until !== Infinity) return
    ui.toast = undefined
    queueMicrotask(draw)
  }

  function replace(v: CockpitView): void {
    // 操作の返事より先に、その操作以降の配信が届いたら画面を巻き戻さない。
    const op = v.log.ops.at(-1)?.op_id
    c.feed = { ...c.feed, views: c.feed.views.map(x => {
      if (x.root !== v.root || (op !== undefined && (x.log.ops.at(-1)?.op_id ?? 0) >= op)) return x
      return v
    }) }
    draw()
  }

  const onMemo = memoControls(c)
  function closeMenu() {
    const menu = app.querySelector<HTMLDetailsElement>('.more-menu[open]')
    if (!menu) return
    menu.open = false
    ui.open.menu = false
  }
  document.addEventListener('click', e => {
    if (!(e.target as Element).closest?.('.more-menu summary')) closeMenu()
  }, true)
  document.addEventListener('focusin', e => {
    if (!(e.target as Element).closest?.('.more-menu')) closeMenu()
  })
  const act = acts(c)
  const ask = asks(c)
  const tid = tidy(c)
  const rowOfEl = (el: HTMLElement) => {
    const k = el.dataset.key ?? el.closest<HTMLElement>('[data-strip]')?.dataset.strip ?? el.closest<HTMLElement>('[data-card]')?.dataset.card
    return k ? c.rows.get(k) : undefined
  }

  app.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-memo],[data-sel],[data-filter],button[data-pane],[data-pick],[data-act],[data-url],[data-file],button[data-theme],[data-tab],[data-toggle],[data-task],[data-jump],[data-dsel],[data-term],[data-talkstream],[data-ask],[data-side],[data-orca],[data-watch],[data-thread],[data-askall],[data-stream],[data-tidy]')
    if (!el || !app.contains(el)) return
    dismissKeptToast()
    if (el.dataset.memo) {
      if (el.dataset.memo === 'done') e.preventDefault()
      return onMemo(el)
    }
    if (win && onWindow(c, el, { ask: ask.onAsk, tidy: tid.onTidy })) return
    if (el.dataset.sel !== undefined) return select(c, el.dataset.sel)
    if (el.dataset.pane !== undefined) {
      ui.pane = el.dataset.pane as Ui['pane']
      return draw()
    }
    if (el.dataset.filter !== undefined) {
      ui.filter = el.dataset.filter || undefined
      return draw()
    }
    if (el.dataset.pick !== undefined) return pick(c, el.dataset.key!, el.dataset.pick)
    if (el.dataset.theme !== undefined) {
      if (t.theme) return void t.theme(el.dataset.theme as Theme).catch(c.fail)
      ui.theme = el.dataset.theme as Theme
      try {
        localStorage.setItem(THEME_KEY, ui.theme)
      } catch {
        // 保存できなくても今の画面は切り替える。
      }
      applyTheme()
      return draw()
    }
    if (el.dataset.act === 'cleanup') return tid.cleanup(rowOfEl(el))
    const r = rowOfEl(el)
    if (el.dataset.act !== undefined && el.dataset.act !== 'url') return act.onAct(el.dataset.act, r, el, e.shiftKey)
    const root = r?.root ?? (win ? c.shownRoot : undefined) ?? c.feed.views[0]?.root
    if (root) act.openTarget(root, el, e.shiftKey, r)
  })
  app.addEventListener('toggle', (e) => {
    const d = e.target as HTMLDetailsElement
    if (d.dataset?.fold) ui.open[d.dataset.fold] = d.open
    // 直しを頼んだ欄の開閉は j・k の順を変えるので描き直す。
    if (d.dataset?.fold === 'todo-fixing') draw()
  }, true)
  app.addEventListener('input', (e) => {
    dismissKeptToast()
    const el = e.target as HTMLTextAreaElement
    const { askdraft, tidydraft, ansdraft } = el.dataset
    if (askdraft !== undefined) ask.onInput(el, askdraft)
    if (tidydraft !== undefined) tid.onInput(el, tidydraft)
    if (ansdraft !== undefined) {
      ;(ui.answerDraft ??= {})[ansdraft] = el.value
      const send = el.closest('.ansin')?.querySelector<HTMLButtonElement>('button[data-write]')
      if (send) send.disabled = !el.value.trim() || !!(ui.answering?.[ansdraft] && !ui.answering[ansdraft]!.error)
    }
    if (el.dataset.other) {
      ui.other[el.dataset.other] = el.value
      draw()
      showActs(c, el.dataset.other)
    }
  })

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return
    if (app.querySelector('.more-menu[open]')) {
      if (e.key === 'Escape') {
        closeMenu()
        app.querySelector<HTMLElement>('.more-menu summary')?.focus()
      }
      return
    }
    if (/^(Escape|Enter|j|k|t|u|[1-9])$/.test(e.key)) dismissKeptToast()
    const typing = (e.target as Element).closest?.('textarea,input')
    // ボタンやリンクの上の Enter はその操作にする（選んだあと「担当と話す」に移って Enter で決まらないように）。
    const onControl = (e.target as Element).closest?.('button,a,summary')
    // 狭い幅で案件の一覧を重ねているあいだは、背面の票を操作させない（Esc で一覧を閉じる）。
    if (win && narrow() && ui.sideOpen) {
      if (e.key === 'Escape') {
        ui.sideOpen = false
        draw()
      }
      return
    }
    if (e.key === 'Escape') {
      ui.sel = undefined
      ;(document.activeElement as HTMLElement | null)?.blur()
      return draw()
    }
    if (typing || (win ? ui.tab : ui.pane) === 'memo') return
    // 片付いた・顧客待ちの票は読み返すだけ。キーで選んだり決めたりしない。
    const ck = cardKey(c)
    const cur = ck ? c.rows.get(ck) : undefined
    const sel = cur && (cur.status === 'mine' || cur.status === 'fixing') ? cur : undefined
    if (e.key === 'j' || e.key === 'k') {
      if (!c.order.length) return
      const at = current(c)
      const i = at ? c.order.indexOf(at) : -1
      const n = i < 0 ? 0 : Math.min(c.order.length - 1, Math.max(0, i + (e.key === 'j' ? 1 : -1)))
      if (tabOf(c) === 'todo') ui.sel = undefined
      e.preventDefault()
      return select(c, c.order[n])
    }
    // 手作業の票（manual）は選択肢を出さないので、数字と Enter で決めない。
    if (/^[1-9]$/.test(e.key) && sel?.card.options && !(sel.card.kind === 'permit' && sel.card.manual)) {
      const o = sel.card.options[Number(e.key) - 1]
      if (o) pick(c, keyOf(sel), o.id)
      return
    }
    // 打鍵ひとつで決めない。選んでから Enter。
    if (e.key === 'Enter' && !onControl && sel && (ui.picked[keyOf(sel)] || (ui.otherOpen[keyOf(sel)] && ui.other[keyOf(sel)]?.trim()))) {
      e.preventDefault()
      return void act.decide(sel)
    }
    // 協議のボタンを出さない票（片付いた・顧客待ち）では、キーでも協議を始めない。
    if (e.key === 't' && cur && cur.status !== 'closed' && cur.status !== 'waiting') return void act.talk(cur)
    if (e.key === 'u' && ui.undos.some((x) => !win || x.root === c.shownRoot)) return act.onAct('undo', undefined, app)
  })

  return {
    receive(next: Feed): void {
      // 繋がらないときの描き直しは、前の配信の同じ一覧で来る。新しい配信のときだけ印を付ける。
      if (next.views !== c.feed.views) seen.feed()
      if (next.theme) {
        ui.theme = next.theme
        applyTheme()
      }
      c.feed = next
    },
    draw,
    ui
  }
}

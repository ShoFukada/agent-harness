// 窓から質問する: 質問の欄（新しい質問・続き）、判断の記録を引く、答えを待つ、答えの案か書いた文を窓口に返す。
import { cssEsc, type Ctx } from './controller-ctx.ts'
import type { AskInput } from './protocol.ts'
import { askOpened, askPending, askStarted, parseAskKey } from './window-asks.ts'

export type Asks = {
  /** 質問の欄のボタン（data-ask）。 */
  onAsk(el: HTMLElement): void
  /** 質問の書きかけ（data-askdraft）。覚えるだけで描き直さない（描き直すと打っている欄の中身を差し替えるため）。 */
  onInput(el: HTMLTextAreaElement, key: string): void
}

export function asks(c: Ctx): Asks {
  const { ui, t } = c

  /** 待っている質問があるあいだだけ、経った秒を 1 秒ごとに描き直す。 */
  let askTimer: ReturnType<typeof setInterval> | undefined
  function askTick(): void {
    if (askTimer) return
    askTimer = setInterval(() => {
      if (!Object.values(ui.askWait).some((w) => !w.error)) {
        clearInterval(askTimer)
        askTimer = undefined
      }
      c.draw()
    }, 1000)
  }

  function askTarget(key: string): { root: string } & Pick<AskInput, 'ask' | 'card' | 'task' | 'stream'> {
    const { root, scope: s } = parseAskKey(key)
    return { root, ...(s.kind === 'id' ? { ask: s.id } : s.kind === 'card' ? { card: s.id } : s.kind === 'task' ? { task: s.id } : s.kind === 'stream' ? { stream: s.id } : {}) }
  }

  /** 判断の記録を引いているあいだの欄（二度押しで写しを 2 つ立てない。Codex 中 1）。 */
  const askLooking = new Set<string>()

  const draftArea = (key: string) => c.app.querySelector<HTMLTextAreaElement>(`textarea[data-askdraft="${cssEsc(key)}"]`)

  /** 質問を送る。新しい質問は先に判断の記録を引き、当たれば原文を出して止める（足りなければ「それでも窓口の写しに聞く」で送る）。 */
  async function askSend(key: string, lookup: boolean): Promise<void> {
    const { root, ...target } = askTarget(key)
    // 「それでも窓口の写しに聞く」は引いた文を送る（引いたあとに書き換えた文を、引かずに送らない。Codex 2 回目 中 2）。
    const q = (lookup ? ui.askDraft[key] ?? '' : ui.askHits[key]?.q ?? ui.askDraft[key] ?? '').trim()
    const busy = (ui.askWait[key] && !ui.askWait[key]!.error) || (target.ask && askPending(ui, root, target.ask))
    if (!root || !q || !t.ask || busy || askLooking.has(key)) return
    askLooking.add(key)
    try {
      if (lookup && !target.ask && t.askLookup) {
        try {
          const { hits } = await t.askLookup(root, q)
          // 引いているあいだに欄を書き換えたら、古い文の当たりは出さず、送りもしない。
          if ((ui.askDraft[key] ?? '').trim() !== q) return
          if (hits.length) {
            ui.askHits[key] = { q, hits }
            return c.draw()
          }
        } catch (e) {
          // 引けなくても質問はできるので、知らせだけ出して送る。
          c.toast(`判断の記録を引けませんでした: ${(e as Error).message}`)
        }
      }
      delete ui.askHits[key]
      const thread = (c.feed.views.find((v) => v.root === root)?.asks ?? []).find((a) => a.id === target.ask)
      askStarted(ui, key, { root, at: Date.now(), q, answers: thread?.answers ?? 0, ...(target.ask && { ask: target.ask }) })
    } finally {
      askLooking.delete(key)
    }
    askTick()
    c.draw()
    try {
      const res = await t.ask({ root, question: q, ...target })
      if (!ui.askWait[key]) return
      askOpened(ui, key, res)
      if (res.opened) {
        // 送っているあいだに次の文を書いていたら残す。打っていた欄は描き直しで触らない（morph）ので、送れた文はここで消す。
        if ((ui.askDraft[key] ?? '').trim() === q) delete ui.askDraft[key]
        const ta = draftArea(key)
        if (ta && ta.value.trim() === q) ta.value = ''
      }
    } catch (e) {
      if (ui.askWait[key]) ui.askWait[key]!.error = (e as Error).message
    }
    c.draw()
  }

  /** 案を選んで（choice）か、書いた文で（text）窓口に返す。書いた文は、届けたら欄から消す。 */
  async function askReply(el: HTMLElement, how: { choice?: string; text?: string }, key?: string): Promise<void> {
    const d = el.dataset
    const root = c.shownRoot
    if (!root || !d.id || !t.askDecide) return
    try {
      const x = await t.askDecide(root, d.id, { at: d.at ?? '', head: d.head ?? '', n: Number(d.n) }, how)
      c.toast(x.again ? '同じ返し方でもう窓口に返しています' : x.sent ? '窓口に返すよう写しに届けました'
        : `窓口に返す記録はしました。写しの会話に届けられなかったので、届けられるようになったら窓が送り直します${x.reason ? `（${x.reason}）` : ''}`)
      if (key && how.text !== undefined && (ui.askDraft[key] ?? '').trim() === how.text) {
        delete ui.askDraft[key]
        const ta = draftArea(key)
        if (ta && ta.value.trim() === how.text) ta.value = ''
        c.draw()
      }
    } catch (e) {
      c.fail(e)
    }
  }

  function onAsk(el: HTMLElement): void {
    const d = el.dataset
    const root = c.shownRoot
    const key = d.scope ?? ''
    switch (d.ask) {
      case 'send': return void askSend(key, true)
      case 'go': return void askSend(key, false)
      case 'open':
        ui.open[`aski:${key}`] = true
        c.draw()
        draftArea(key)?.focus()
        return
      case 'clear':
        delete ui.askHits[key]
        return c.draw()
      case 'dismiss':
        delete ui.askWait[key]
        return c.draw()
      case 'tab':
        if (root && d.id && t.askTab) void t.askTab(root, d.id).then((x) => c.toast(x.opened ? '写しの会話を前に出しました' : x.reason ?? '開けませんでした'), c.fail)
        return
      case 'decide':
        if (d.choice) return void askReply(el, { choice: d.choice })
        return
      case 'reply': {
        const text = (ui.askDraft[key] ?? '').trim()
        if (text) return void askReply(el, { text }, key)
        return
      }
    }
  }

  function onInput(el: HTMLTextAreaElement, k: string): void {
    ui.askDraft[k] = el.value
    // 空の欄では「送る」を押させない。描き直さずにボタンだけ切り替える（Neon 1 巡目）。
    const send = el.closest('.askin')?.querySelector<HTMLButtonElement>('button[data-ask="send"]')
    if (send) send.disabled = !el.value.trim() || !!(ui.askWait[k] && !ui.askWait[k]!.error)
    const reply = el.closest('.askin')?.querySelector<HTMLButtonElement>('button[data-ask="reply"]')
    if (reply) reply.disabled = !el.value.trim()
  }

  return { onAsk, onInput }
}

// 窓の画面の操作の表（/api/<名前> の受け口）。常駐のプロセス（server.ts）が ctx を渡して作る。
import path from 'node:path'
import { UNFILED } from '../src/memo.ts'
import { memoActions } from './memo.ts'
import { deliveryUnknown } from './answer.ts'
import { endpoint } from './lead.ts'
import { ASK_ID, askItem, escapeAskSections, overlay, textError, unanswered, type Card, type Cockpit } from '../src/model.ts'
import { polish } from '../src/polish.ts'
import { clipDraft, isDraftFormat } from '../src/clip.ts'
import type { AskDecideResult, AskResult, ClipResult, CockpitView, FocusResult, OpenResult, OpInput, RulingHit, TalkResult } from '../src/protocol.ts'
import { ownerName } from '../src/names.ts'
import { matchRulings } from '../src/rulings-lookup.ts'
import { appendOpOnce, lastAskDecide, readAsks, reserveAskId, writeAskTab, type Files } from '../src/store.ts'
import type { askTabs } from './ask-tabs.ts'
import { openTarget } from './open.ts'
import { mailboxOf, type MailOrca } from './mail.ts'
import type { signals } from './notify.ts'
import { agentsIn, automationFact, type OrcaSnapshot } from './orca-snapshot.ts'
import { CHAT_HANDLE, descendants, screenAsk } from './orca-state.ts'
import type { Options } from './server.ts'
import type { Ws } from './boards.ts'
import { answers, HttpError, ownerFor, recordOp, str } from './actions.ts'

export type ApiCtx = {
  workspaces: () => Ws[]
  opts: Options
  active: () => Promise<{ path?: string; active?: string }>
  /** 今の Orca の事実（読み終えた回）。 */
  snap: () => OrcaSnapshot
  /** 読み直しの途中か、前に読んでから間が空いた。 */
  stale: () => boolean
  refresh: () => Promise<void>
  background: () => void
  /** 開いたばかりのチャットの相談を、開いているものとして持つ。 */
  openedChat: (handle: string) => void
  liveTerminal: (t: string | null | undefined) => t is string
  knownWs: (root: unknown) => Ws
  opView: (root: string, at: string | null) => Promise<CockpitView>
  broadcast: () => void
  reload: (ws: Ws) => Promise<void>
  inQueue: <T>(root: string, fn: () => Promise<T>) => Promise<T>
  sig: ReturnType<typeof signals>
  asks: ReturnType<typeof askTabs<Ws>>
}

export type Api = Record<string, (b: Record<string, unknown>, at?: string | null) => Promise<unknown>>

export function createApi(ctx: ApiCtx): Api {
  const { opts, sig, asks, knownWs, broadcast, opView, background, inQueue, reload, liveTerminal } = ctx
  const { orca } = opts
  const answer = answers({
    ...ctx, orca, from: (root) => mailboxOf(orca as MailOrca, opts.dir, root),
    recorded: (ws) => { broadcast(); sig.soon(ws) }
  })
  const rowOf = (root: string) => ctx.snap().ps.find((r) => r.path === root)
  const agentsOf = (root: string, files: Files) => agentsIn(ctx.snap(), root, files)

  async function open(b: Record<string, unknown>, web: boolean): Promise<OpenResult> {
    const { active, path } = await ctx.active()
    if (b.at && active !== b.at) return { opened: false, reason: '作業場所が切り替わりました' }
    if (web && !str(b.url)) return { opened: false, reason: 'http と https の URL だけ開きます' }
    const ws = knownWs(b.root ?? (web ? path : undefined))
    const row = rowOf(ws.root)
    return openTarget({
      ws, orca, dir: opts.dir, rows: ctx.snap().ps, active: active && rowOf(active)?.path, window: true, home: opts.home,
      roots: async () => row ? descendants(ctx.snap().ps, row).map((r) => r.path) : [ws.root],
      editor: orca.openFile
    }, { root: ws.root, cardId: str(b.cardId), external: b.external === true, defaultBrowser: b.defaultBrowser === true,
      ...(web ? { url: str(b.url) } : { path: str(b.path) }) })
  }

  const chatsAt = (root: string) => ctx.snap().owners.filter(x => x.kind === 'chat' && x.worktree === root)

  function memoMain(ws: Ws) {
    const { main, owners } = ws.files.cockpit!
    if (main?.terminal || main?.session || ctx.snap().ownersStale) return main ?? {}
    const desks = chatsAt(ws.root).filter(x => x.title?.includes('窓口'))
    const session = desks.length === 1 ? desks[0]?.session : undefined
    return { session: owners?.some(o => o.session === session) ? undefined : session }
  }

  async function checkTerminal(ws: Ws, terminal: string) {
    const { main, workers } = agentsOf(ws.root, ws.files)
    const stop = [main, ...workers].find(a => a?.terminalId === terminal)?.stop
    if (stop === 'dead') throw Error('送信先の端末が閉じています')
    const waiting = '送信先の端末が確認待ちで止まっています。先に確認へ答えてください'
    if (stop === 'blocked' || stop === 'waiting') throw Error(waiting)
    if (orca.screen) {
      const lines = await orca.screen(terminal)
      if (screenAsk(lines, 'permit') || screenAsk(lines, 'question')) throw Error(waiting)
    }
  }

  const updateMemo = memoActions(opts.dir, async (row, to) => {
    const matches = ctx.workspaces().filter(w => w.files.cockpit?.workspace.name === row.project)
    if (row.project === UNFILED || matches.length !== 1) throw new HttpError(409, '送信先の案件を特定できません')
    const ws = matches[0]!
    const c = ws.files.cockpit!
    const advisors = (c.owners ?? []).filter(o => o.state !== 'done' && c.streams.some(s => s.id === o.stream && s.form === 'cowork'))
    const advisor = advisors.find(o => o.title?.includes('相談')) ?? advisors[0]
    if (to === 'cowork' && !advisor) throw new HttpError(409, '稼働中の相談役がいません')
    let sending = false
    try {
      const target = to === 'main' ? memoMain(ws) : await endpoint(c, advisor!, orca)
      if (liveTerminal(target.terminal)) {
        await checkTerminal(ws, target.terminal)
        sending = true
        return await orca.send(target.terminal, row.text)
      }
      if (!target.session || !orca.tell) throw Error('送信先のチャットまたは端末が見つかりません')
      sending = true
      await orca.tell(target.session, row.text)
    } catch (e) {
      if (sending && deliveryUnknown(e)) throw new HttpError(409, '届いたか確かめられません。再送する前に相手のチャットや端末を確認してください')
      throw new HttpError(409, (e as Error).message)
    }
  })

  type Target = { terminal: string; how: string } | { worktree: string; how: string; tab?: string } | { how: string; reason: string }
  /**
   * 担当と話す先。端末の担当はその端末、チャットの担当はチャットのある worktree（Orca にはチャットのタブを前に出す手段が無い）、
   * 担当の無いカードは窓口。開けないときは理由を返す。
   */
  function talkTarget(ws: Ws, c: Cockpit, card: Card): Target {
    const s = ctx.snap()
    const o = ownerFor(ctx.snap(), ws, c, card)
    if (o.how === 'main') {
      const terminal = c.main?.terminal ? [c.main.terminal, agentsOf(ws.root, ws.files).main?.terminalId].find(liveTerminal) : undefined
      const tab = chatsAt(ws.root)
        .sort((x, y) => Number(x.state === 'done') - Number(y.state === 'done') || (y.updatedAt ?? 0) - (x.updatedAt ?? 0))[0]?.title
      return terminal ? { terminal, how: '窓口の端末' } : { worktree: ws.root, how: '窓口', tab: tab ?? '窓口' }
    }
    const who = `担当「${o.title}」`
    if (o.how === 'terminal') {
      if (liveTerminal(o.terminal)) return { terminal: o.terminal, how: `${o.title}の端末` }
      return { how: `${o.title}の端末`, reason: `${who}の端末（${o.terminal}）が Orca にありません。閉じたか、開き直して handle が変わりました。窓口に操縦席の担当の記録を修正するよう依頼してください` }
    }
    if (!o.session)
      return { how: `${o.title}のチャット`, reason: `${who}のチャットが分かりません。操縦席の担当の記録に session が無く、記録の Dispatch からも引けません。窓口に担当の記録を修正するよう依頼してください` }
    const chat = s.owners.find((x) => x.session === o.session)
    if (!chat)
      return { how: `${o.title}のチャット`, reason: s.ownersStale ? 'Orca からチャットの一覧を読めません。少し待ってもう一度押してください' : `${who}のチャットが Orca にありません。閉じられたようです` }
    if (!chat.worktree || !rowOf(chat.worktree))
      return { how: `${o.title}のチャット`, reason: `${who}のチャットの居場所の worktree${chat.worktree ? `（${path.basename(chat.worktree)}）` : ' '}が Orca にありません。片付けられたようです` }
    return { worktree: chat.worktree, how: `${o.title}の担当`, tab: chat.title ?? (o.owner ? ownerName(c, o.owner) : o.title) }
  }

  /**
   * 私の番で、まだ話し中の印が無いときだけ記録する（取り消したあとにもう一度押したときも記録する）。印が付いてもカードは私の番に残る。
   * カードの相談はタブの handle を残し、別のタブで話し中なら（閉じて立て直した）新しいタブで記録し直す。
   */
  async function markTalk(ws: Ws, c: Cockpit, card: Card, rev: unknown): Promise<void> {
    const now = overlay(c, ws.files.log, [], liveTerminal).find((v) => v.card.id === card.id)
    if (now?.status !== 'mine' || (now.talking && !now.talking.terminal) || card.kind === 'report' || rev !== card.rev) return
    await recordTalk(ws, c, { root: ws.root, item_id: card.id, item_rev: card.rev, type: 'talk' })
  }
  /**
   * 開いた相談のタブは、種類や状態（報告・修正待ち・片付いた）に関わらず handle を残す（片付いたあとに残るタブを stale_consults で探すため）。
   * 同じタブの記録の重なりは追記のロックの中で省く。古い版で押したなら版の食い違いとして断る。
   */
  async function markConsult(ws: Ws, c: Cockpit, card: Card, rev: unknown, terminal: string): Promise<void> {
    if (typeof rev !== 'number') throw new HttpError(400, '版がありません')
    await recordTalk(ws, c, { root: ws.root, item_id: card.id, item_rev: rev, type: 'talk', terminal })
  }
  async function recordTalk(ws: Ws, c: Cockpit, input: OpInput): Promise<void> {
    const { log, added } = await appendOpOnce(ws.root, c, input)
    ws.files = { ...ws.files, log }
    // 同じ協議の記録が既にあれば追記は省かれる。省かれた呼び出しは合図を送らない。
    if (!added) return
    broadcast()
    sig.soon(ws)
  }

  return {
    answer,
    async memo(b) {
      if (b.type === 'send' && ctx.stale()) await ctx.refresh()
      return updateMemo(b)
    },
    async op(b, at = null) {
      const ws = knownWs(b.root)
      const log = await recordOp(ws, b)
      broadcast()
      await sig.auto(ws)
      // 応答のログはこの追記の直後のものにする（末尾がこの操作。待つあいだに別の画面が追記しても、画面が取り消す番号を取り違えない）。
      return { view: { ...(await opView(ws.root, at)), log } }
    },
    /** 担当と話す。担当の端末かチャットのワークスペースを Orca で前に出し、開けたらカードに話し中の印を付ける（私の番に残す）。 */
    async talk(b): Promise<TalkResult> {
      const ws = knownWs(b.root)
      const c = ws.files.cockpit
      // 全体のタブの「担当と話す」は仕事（stream）で頼む。カードが無いので話し中の印は付けない。
      const card: Card | undefined = typeof b.stream === 'string'
        ? (c?.streams.some((x) => x.id === b.stream) ? { id: '', rev: 0, kind: 'consult', state: 'open', title: '', stream: b.stream } : undefined)
        : c?.cards.find((x) => x.id === b.item_id)
      if (!c || !card) throw new HttpError(409, typeof b.stream === 'string' ? '仕事が見つかりません。再読み込みしてからもう一度押してください' : 'カードが見つかりません。再読み込みしてからもう一度押してください')
      // 読み直しの途中なら終わりを待つ。チャットの担当は Dispatch から引くため。
      if (ctx.stale()) await ctx.refresh()
      // 担当のいない帳簿のカードは、カードの相談のタブを立てる（2 回目は consult が同じタブを前に出す）。
      // 全体のタブの仕事の協議（id の空の仮のカード）は相談に分けない（設計 10.7 の 7）。
      let note: string | undefined
      if (card.id && opts.consult && ownerFor(ctx.snap(), ws, c, card).how === 'main') {
        let handle: string | undefined
        try {
          handle = await opts.consult(ws.root, card.id)
        } catch (e) {
          note = `相談のタブを開けませんでした（${(e as Error).message}）`
        }
        if (handle) {
          // 立てたタブを端末の一覧に入れる（入るまでは協議中の印が外れて見える）。チャットは consult が開いたばかりなので開いているとして持つ。
          if (handle.startsWith(CHAT_HANDLE)) {
            ctx.openedChat(handle)
          }
          await ctx.refresh()
          // タブは開いたので、記録できなくても窓口には回さない（版が変わったなど。開いたタブはそのまま使える）。
          return markConsult(ws, c, card, b.item_rev, handle).then(
            () => ({ opened: true, how: '相談のタブ' }),
            (e: Error) => ({ opened: true, how: '相談のタブ', reason: e.message, terminal: handle })
          )
        }
      }
      const to = talkTarget(ws, c, card)
      // 開けないのに話し中の印を付けると、誰とも話していないのに話し中に見える。
      if ('reason' in to) return { opened: false, how: to.how, reason: to.reason, ...(note && { note }) }
      // 前に出せてから記録する（調べた直後に端末が閉じられても、話し中にだけ移らないように）。
      try {
        if ('terminal' in to) await orca.switchTerminal(to.terminal)
        else await orca.activate(to.worktree)
      } catch (e) {
        return { opened: false, how: to.how, reason: `Orca が前に出せませんでした: ${(e as Error).message}`, ...(note && { note }) }
      }
      await markTalk(ws, c, card, b.item_rev)
      return { opened: true, how: to.how, ...('worktree' in to && { tab: to.tab }), ...(note && { note }) }
    },
    /** 窓から質問する。新しい質問は id を採って consult --ask で質問のタブを立て、続きは同じ id で開いているタブに送る。 */
    async ask(b): Promise<AskResult> {
      const ws = knownWs(b.root)
      const c = ws.files.cockpit
      if (!c) throw new HttpError(409, '操縦席がありません')
      const question = str(b.question)?.trim() && escapeAskSections(str(b.question)!.trim())
      if (!question) throw new HttpError(400, '質問を書いてください')
      const bad = textError(question)
      if (bad) throw new HttpError(400, bad)
      const cont = str(b.ask)
      if (cont !== undefined && !(ASK_ID.test(cont) && ws.files.asks.some((a) => a.id === cont))) throw new HttpError(409, `質問 ${cont} が見つかりません。再読み込みしてからもう一度押してください`)
      const card = cont ? undefined : str(b.card)
      const task = cont ? undefined : str(b.task)
      const stream = cont ? undefined : str(b.stream)
      // consult は結び先を 1 つしか受けない（--on-card・--on-task・--on-stream）。
      if ([card, task, stream].filter(Boolean).length > 1) throw new HttpError(400, '質問を結ぶ先はカード・タスク・仕事のどれか 1 つです')
      if (card && !c.cards.some((x) => x.id === card)) throw new HttpError(409, 'カードが見つかりません。再読み込みしてからもう一度押してください')
      if (task && !c.tasks.some((x) => x.id === task)) throw new HttpError(409, 'タスクが見つかりません。再読み込みしてからもう一度押してください')
      if (stream && !c.streams.some((x) => x.id === stream)) throw new HttpError(409, '仕事が見つかりません。再読み込みしてからもう一度押してください')
      if (!opts.ask) return { opened: false, reason: '質問の道具（consult --ask）が渡されていません' }
      return inQueue(ws.root, async (): Promise<AskResult> => {
        // 新しい質問は id を予約し、consult が控えの頭を書くまでほかのプロセスにも採らせない。
        const r = cont ? undefined : await reserveAskId(ws.root)
        const id = cont ?? r!.id
        try {
          // 続きは順番が来た時点の控えで、前の質問の答えが届いているかを見る（別の窓・開き直した窓から重ねて送らない）。
          if (cont && unanswered((await readAsks(ws.root)).find((a) => a.id === cont)?.entries ?? [])) return { opened: false, ask: cont, reason: '前の質問の答えを待っています。答えが届いてから続けて聞いてください' }
          // まだ写しに届いていない「窓口に返す」があれば、続きより先に届け、届けたらその答えを待ってから続けて聞かせる（Codex 1）。
          // 届けられない（タブが閉じた）ときは、続きで consult にタブを立て直させる。続きが控えに入ると、その op は会話が先に進んだものとして送り直さない。
          if (cont) {
            await reload(ws)
            const due = asks.undelivered(ws, await asks.sentOf(ws.root)).filter((x) => x.id === cont)
            let delivered = false
            for (const { op } of due) delivered = (await asks.deliver(ws, cont, op)).sent || delivered
            if (delivered) {
              broadcast()
              return { opened: false, ask: cont, reason: '先に窓口に返した言葉を写しの会話に届けました。その答えが届いてから続けて聞いてください' }
            }
          }
          // 題のタブが無いときだけ consult が端末を立てる。立てた端末だけを窓のものとして覚える（開いているタブに送った分は覚え直さない）。
          const before = cont ? await asks.find(ws, cont).catch(() => undefined) : { reason: '' }
          const handle = await opts.ask!(ws.root, id, { card, task, stream, question })
          if (before && 'reason' in before) await writeAskTab(opts.dir, ws.root, id, handle).catch((e: Error) => console.error(`asktabs.json: ${e.message}`))
        } catch (e) {
          return { opened: false, ask: cont, reason: (e as Error).message }
        } finally {
          await r?.release()
        }
        // consult が書いた控えの頭をすぐ読み、窓の「答えを待っています」を質問に結ぶ（見張りの知らせを待たない）。
        await reload(ws)
        broadcast()
        return { opened: true, ask: id }
      })
    },
    /** 質問の前に、判断の記録から有効な判断を語で引く。 */
    async asklookup(b): Promise<{ hits: RulingHit[] }> {
      const ws = knownWs(b.root)
      const q = str(b.q) ?? ''
      return { hits: matchRulings(ws.files.rulings, q).map((r) => ({ id: r.id, at: r.at, kind: r.kind, text: r.text!, quote: r.quote })) }
    },
    /**
     * 窓口に返す。案を選んだ（choice）か、書いた文（text）で返す。op を先に書き、そのあと質問のタブに深田さんの言葉と「返しを書いて」を送る
     * （タブが見つからなくても op は残り、窓が見回りで送り直す）。どちらも無いのは古い画面の「この答えを窓口に返す」。
     */
    async askdecide(b): Promise<AskDecideResult> {
      const ws = knownWs(b.root)
      const id = str(b.ask)
      const a = ws.files.asks.find((x) => x.id === id)
      if (!id || !a) throw new HttpError(409, '質問が見つかりません。再読み込みしてからもう一度押してください')
      const ans = b.answer as { at?: unknown; head?: unknown; n?: unknown } | undefined
      const answer = { at: str(ans?.at) ?? '', head: str(ans?.head) ?? '', n: typeof ans?.n === 'number' ? ans.n : 0 }
      if (b.choice !== undefined && typeof b.choice !== 'string') throw new HttpError(400, '案の記号の形が違います')
      if (b.text !== undefined && typeof b.text !== 'string') throw new HttpError(400, '窓口に返す文の形が違います')
      const how = { ...(b.choice !== undefined && { choice: b.choice as string }), ...(b.text !== undefined && { text: escapeAskSections((b.text as string).trim()) }) }
      // 記録から知らせまでを、タブを自動で閉じる処理と同じ順番に並べる（返しを待つタブを閉じない。Codex 36 2 巡目 2）。
      return inQueue(ws.root, async (): Promise<AskDecideResult> => {
        const { log, added } = await appendOpOnce(ws.root, ws.files.cockpit, { root: ws.root, item_id: askItem(id), item_rev: 0, type: 'ask_decide', answer, ...how })
        if (!added) {
          ws.files = { ...ws.files, log }
          broadcast()
          return { op: lastAskDecide(log, askItem(id), answer, how)?.op_id ?? 0, sent: false, again: true }
        }
        ws.files = { ...ws.files, log }
        broadcast()
        const r = await asks.deliver(ws, id, added)
        if (r.sent) broadcast()
        return { op: added.op_id, ...r }
      })
    },
    /** 質問のタブを前に出す。閉じていれば立て直さずに理由を返す（立て直すと窓口の会話をもう一度読み込むため、続きを聞いたときだけ立てる）。 */
    async asktab(b): Promise<OpenResult> {
      const ws = knownWs(b.root)
      const id = str(b.ask)
      if (!id || !ws.files.asks.some((x) => x.id === id)) throw new HttpError(409, '質問が見つかりません。再読み込みしてからもう一度押してください')
      const tab = await asks.find(ws, id)
      if ('reason' in tab) return { opened: false, reason: tab.reason }
      await orca.switchTerminal(tab.handle)
      return { opened: true }
    },
    async notify(b) {
      const ws = knownWs(b.root)
      const r = await sig.notify(ws)
      ws.signal = r.sent ? undefined : { state: 'failed', reason: r.reason }
      broadcast()
      return r
    },
    open: (b) => open(b, false),
    openurl: (b) => open(b, true),
    async polish(b) {
      if (typeof b.text !== 'string') throw new HttpError(400, '本文の形が違います')
      return polish(b.text, { format: isDraftFormat(b.format) ? b.format : undefined })
    },
    async clip(b): Promise<ClipResult> {
      if (typeof b.text !== 'string' || !isDraftFormat(b.format)) throw new HttpError(400, '本文か書式の形が違います')
      return (opts.clip ?? clipDraft)(b.text, b.format)
    },
    async activate(b) {
      const root = str(b.root)
      if (!root || !rowOf(root)) throw new HttpError(409, 'Orca にないワークスペースです')
      await orca.activate(root)
      return { ok: true }
    },
    async focus(b): Promise<FocusResult> {
      const terminal = str(b.terminalId)
      if (liveTerminal(terminal)) {
        await orca.switchTerminal(terminal)
        return { focused: true, how: '端末' }
      }
      if (terminal && [...ctx.snap().autoRuns].some(([id, x]) => x.run?.chat === terminal && automationFact(id, ctx.snap().autos?.find((a) => a.id === id), x).last)) {
        await orca.switchTerminal(terminal)
        return { focused: true, how: 'Bot の実行のチャット' }
      }
      const wt = str(b.worktree)
      if (wt && rowOf(wt)) {
        await orca.activate(wt)
        return { focused: true, how: '作業場所' }
      }
      return { focused: false }
    }
  }
}

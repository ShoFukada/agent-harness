// 窓の画面の操作の表（/api/<名前> の受け口）。常駐のプロセス（server.ts）が ctx を渡して作る。
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ASK_ID, askItem, COWORK_ID, escapeAskSections, isAnswerItem, OP_TYPES, overlay, textError, unanswered, type Card, type Cockpit, type OpType } from '../src/model.ts'
import { clipDraft, isDraftFormat } from '../src/clip.ts'
import type { AnswerResult, AskDecideResult, AskResult, ClipResult, CockpitView, FocusResult, OpenResult, OpInput, RulingHit, TalkResult } from '../src/protocol.ts'
import { ownerName } from '../src/names.ts'
import { matchRulings } from '../src/rulings-lookup.ts'
import { agentCardId, ownerOf } from '../src/state.ts'
import { appendOp, appendOpOnce, lastAskDecide, readAsks, reserveAskId, splitLine, writeAskTab, type Files } from '../src/store.ts'
import { deliverAnswer, type AnswerPlan } from './answer.ts'
import type { askTabs } from './ask-tabs.ts'
import { localPage, openInChrome } from './local-page.ts'
import { mailboxOf, type MailOrca } from './mail.ts'
import type { signals } from './notify.ts'
import { agentsIn, automationFact, type OrcaSnapshot } from './orca-snapshot.ts'
import { CHAT_HANDLE, descendants } from './orca-state.ts'
import type { Options, Ws } from './server.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

export type ApiCtx = {
  opts: Options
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
  cockpitView: (root: string | undefined, slim?: boolean) => Promise<CockpitView>
  broadcast: () => void
  reload: (ws: Ws) => Promise<void>
  inQueue: <T>(root: string, fn: () => Promise<T>) => Promise<T>
  sig: ReturnType<typeof signals>
  asks: ReturnType<typeof askTabs<Ws>>
}

export type Api = Record<string, (b: Record<string, unknown>) => Promise<unknown>>

export function createApi(ctx: ApiCtx): Api {
  const { opts, sig, asks, knownWs, broadcast, cockpitView, background, inQueue, reload, liveTerminal } = ctx
  const { orca } = opts
  /** 窓から答えを送っている端末の handle と行の id。 */
  const answering = new Set<string>()
  const rowOf = (root: string) => ctx.snap().ps.find((r) => r.path === root)
  const agentsOf = (root: string, files: Files) => agentsIn(ctx.snap(), root, files)
  const workersOf = (root: string, files: Files) => agentsOf(root, files).workers

  type Target = { terminal: string; how: string } | { worktree: string; how: string; tab?: string } | { how: string; reason: string }
  /**
   * 担当と話す先。端末の担当はその端末、チャットの担当はチャットのある worktree（Orca にはチャットのタブを前に出す手段が無い）、
   * 担当の無いカードは窓口。開けないときは理由を返す。
   */
  const ownerFor = (ws: Ws, c: Cockpit, card: Card) => ownerOf(c, card, { workers: workersOf(ws.root, ws.files), dispatches: ctx.snap().facts.get(ws.root), owners: ctx.snap().owners, current: ctx.snap().currents.get(ws.root) })
  function talkTarget(ws: Ws, c: Cockpit, card: Card): Target {
    const s = ctx.snap()
    const o = ownerFor(ws, c, card)
    if (o.how === 'main') {
      // cockpit.json の main が古い（開き直した）ときは、本線に 1 つだけいるエージェントの端末を使う。窓口がチャット（main.terminal が空）なら推さない。
      const t = o.terminal ? [o.terminal, agentsOf(ws.root, ws.files).main?.terminalId].find(liveTerminal) : undefined
      if (t) return { terminal: t, how: '窓口の端末' }
      // 窓口はチャット。本線を開き、本線で動いているチャット（済んでいないもの、新しいもの）の題を案内する。
      const chat = s.owners
        .filter((x) => x.kind === 'chat' && x.worktree === ws.root)
        .sort((x, y) => Number(x.state === 'done') - Number(y.state === 'done') || (y.updatedAt ?? 0) - (x.updatedAt ?? 0))[0]
      return { worktree: ws.root, how: '窓口', tab: chat?.title ?? '窓口' }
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

  function answerPlan(ws: Ws, c: Cockpit, id: string): AnswerPlan | { reason: string } {
    const agents = agentsOf(ws.root, ws.files)
    const keysTo = (a: (typeof agents.workers)[number], who: string): AnswerPlan | { reason: string } =>
      a.chat ? { reason: 'チャットの問いは窓から選べません。チャットを開いて答えてください' }
        : !a.terminalId || !a.ask?.sig ? { reason: '端末の画面から問いを読めていません。端末を開いて答えてください' }
        : { via: 'keys', terminal: a.terminalId, kind: a.ask.kind, how: `${who}の端末` }
    if (id.startsWith('#ask:')) {
      const msg = id.slice('#ask:'.length)
      const q = ctx.snap().questionsBy.get(ws.root)?.find((x) => x.id === msg)
      const open = ctx.snap().questions.find((x) => x.id === msg)
      if (!q || !open) return { reason: 'この問いはもう答えが付いたか、聞いた worker が終わっています' }
      const task = c.tasks.find((t) => t.id === q.task)
      const stream = c.streams.find((s) => s.id === (task?.stream ?? q.stream))
      const who = q.byOwner ? `担当（${stream?.title ?? q.asker ?? '名前不明'}）` : `worker（${task?.title ?? stream?.title ?? q.asker ?? '名前不明'}）`
      return { via: 'reply', id: msg, copyTo: `run:${open.run}`, who, line: q.line, how: `${who}と${q.to === 'main' ? '窓口' : '担当'}` }
    }
    if (id.startsWith('#agent:')) {
      const a = [agents.main, ...agents.workers].find((x) => x && agentCardId(x) === id && (x.stop === 'blocked' || x.stop === 'waiting'))
      return a ? keysTo(a, a.title ?? 'エージェント') : { reason: '止まっていたエージェントが見つかりません。もう動き出したか、閉じられました' }
    }
    const stream = c.streams.find((s) => `${COWORK_ID}${s.id}` === id)
    if (!stream) return { reason: '仕事が見つかりません。再読み込みしてからもう一度押してください' }
    const o = ownerFor(ws, c, { id: '', rev: 0, kind: 'talk', state: 'open', title: '', stream: stream.id })
    if (o.how === 'main') return { reason: `「${stream.title}」に担当がいません` }
    const self = (x: { session?: string; terminalId: string | null }) => (!!o.session && x.session === o.session) || (!!o.terminal && x.terminalId === o.terminal)
    const asked = agents.workers.find((x) => self(x) && !!x.ask && (x.stop === 'blocked' || x.stop === 'waiting'))
    if (asked) return keysTo(asked, `担当「${o.title}」`)
    const handle = o.owner?.terminal
    const d = Object.entries(ctx.snap().facts.get(ws.root) ?? {}).find(([, f]) => f && ((!!o.session && f.session === o.session) || (!!handle && f.terminal === handle))
      && f.state !== 'succeeded' && f.state !== 'failed' && f.liveness !== 'exited')
    if (!d) return { reason: `担当「${o.title}」の今の Dispatch が見つかりません。${o.how === 'chat' ? 'チャット' : '端末'}を開いて答えてください` }
    return { via: 'dispatch', to: `dispatch:${d[0]}`, how: `担当「${o.title}」` }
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
    async op(b) {
      const ws = knownWs(b.root)
      if (!OP_TYPES.includes(b.type as OpType) || typeof b.item_id !== 'string' || typeof b.item_rev !== 'number')
        throw new HttpError(400, '操作の形が違います')
      if (b.type === 'ask_decide') throw new HttpError(400, '「これで決める」は質問の欄から押してください')
      if (b.type === 'answer') throw new HttpError(400, '答えは停止の行の答えの欄から送ってください')
      const input: OpInput = {
        root: ws.root, item_id: b.item_id, item_rev: b.item_rev, type: b.type as OpType,
        option_id: str(b.option_id), undo_of: typeof b.undo_of === 'number' ? b.undo_of : undefined,
        target: typeof b.target === 'number' ? b.target : undefined, text: typeof b.text === 'string' ? b.text : undefined
      }
      const log = await appendOp(ws.root, ws.files.cockpit, input)
      ws.files = { ...ws.files, log }
      broadcast()
      await sig.auto(ws)
      // 応答のログはこの追記の直後のものにする（末尾がこの操作。待つあいだに別の画面が追記しても、画面が取り消す番号を取り違えない）。
      return { view: { ...(await cockpitView(ws.root, true)), log } }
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
      if (card.id && opts.consult && ownerFor(ws, c, card).how === 'main') {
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
    async answer(b): Promise<AnswerResult> {
      const ws = knownWs(b.root)
      const c = ws.files.cockpit
      if (!c) throw new HttpError(409, '操縦席がありません')
      const id = str(b.item_id)
      if (!id || !isAnswerItem(id) || typeof b.rev !== 'number' || !Number.isInteger(b.rev)) throw new HttpError(400, '答える行の形が違います')
      if (b.text !== undefined && typeof b.text !== 'string') throw new HttpError(400, '答えの形が違います')
      if (b.choice !== undefined && !(typeof b.choice === 'number' && Number.isInteger(b.choice) && b.choice > 0)) throw new HttpError(400, '選んだ番号の形が違います')
      const text = (b.text as string | undefined)?.trim() || undefined
      const choice = b.choice as number | undefined
      if (!text && choice === undefined) throw new HttpError(400, '答えを書くか、選択肢を選んでください')
      const bad = textError(text)
      if (bad) throw new HttpError(400, bad)
      if (ctx.stale()) await ctx.refresh()
      const plan = answerPlan(ws, c, id)
      if ('reason' in plan) return { sent: false, reason: plan.reason }
      // 見ていた画面と届け方が食い違えば送らない（端末の問いに書いた文を担当への知らせにしない・その逆もしない）。
      if ((plan.via === 'keys') !== (typeof b.sig === 'string')) return { sent: false, reason: '答える先の様子が変わりました。読み直してから、もう一度答えてください' }
      if (plan.via !== 'keys' && choice !== undefined) throw new HttpError(400, 'この問いには番号ではなく文で答えてください')
      // 同じ端末・同じ行へ重ねて送らない（2 つの窓から同時に押すと、両方が同じ画面で照合を通り、後の番号が次の問いに入る）。
      const lock = plan.via === 'keys' ? plan.terminal : `${ws.root}\n${id}`
      if (answering.has(lock)) return { sent: false, reason: '同じ問いに答えを送っている途中です。少し待って、画面を確かめてください' }
      answering.add(lock)
      const r = await deliverAnswer(plan, { text, choice, sig: b.sig as string | undefined }, { orca, from: () => mailboxOf(orca as MailOrca, opts.dir, ws.root) })
        .finally(() => answering.delete(lock))
      if (!r.sent) return r
      background()
      try {
        const log = await appendOp(ws.root, c, { root: ws.root, item_id: id, item_rev: b.rev, type: 'answer', text: r.text, via: plan.via, to: r.to, ...(r.key !== undefined && { key: r.key }) })
        ws.files = { ...ws.files, log }
        broadcast()
        sig.soon(ws)
        return { sent: true, how: plan.how, op: log.ops.at(-1)?.op_id, ...(r.note && { note: r.note }) }
      } catch (e) {
        return { sent: true, how: plan.how, note: `${r.note ? `${r.note}。` : ''}答えは届けましたが、操作の記録に残せませんでした: ${(e as Error).message}` }
      }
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
    async open(b): Promise<OpenResult> {
      const ws = knownWs(b.root)
      const href = str(b.path)
      if (!href) return { opened: false, reason: '開く先がありません' }
      const page = await localPage(href, opts.pagesDir)
      if (page) return 'reason' in page ? { opened: false, reason: page.reason } : (await (opts.openPage ?? openInChrome)(page.file), { opened: true, how: 'Chrome' })
      const { file, line } = splitLine(href.startsWith('file://') ? fileURLToPath(href) : href)
      // 開けるのは、操縦席のある本線と、orca worktree ps で本線の子孫（担当とその worker）と分かる worktree の中のファイルだけ。
      const row = rowOf(ws.root)
      const roots = row ? descendants(ctx.snap().ps, row).map((r) => r.path) : [ws.root]
      const real = await fsp.realpath(path.resolve(ws.root, file)).catch(() => '')
      if (!real) return { opened: false, reason: `ファイルが見つかりません: ${file}` }
      for (const root of roots) {
        const base = await fsp.realpath(root).catch(() => '')
        if (base && real.startsWith(base + path.sep)) {
          if (!(await fsp.stat(real)).isFile()) return { opened: false, reason: `ファイルではありません（フォルダ）: ${file}` }
          await orca.openFile(root, real, line)
          return { opened: true }
        }
      }
      return { opened: false, reason: `ワークスペースと、その担当・worker の worktree の外のファイルは開かない: ${file}` }
    },
    async clip(b): Promise<ClipResult> {
      if (typeof b.text !== 'string' || !isDraftFormat(b.format)) throw new HttpError(400, '本文か書式の形が違います')
      return (opts.clip ?? clipDraft)(b.text, b.format)
    },
    async openurl(b) {
      const url = str(b.url)
      let u: URL | undefined
      try {
        u = url ? new URL(url) : undefined
      } catch {
        u = undefined
      }
      if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return { opened: false, reason: 'http と https の URL だけ開きます' }
      await orca.openUrl(u.href)
      return { opened: true }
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

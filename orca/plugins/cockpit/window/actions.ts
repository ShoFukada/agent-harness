// 操作の検査・追記と、停止の行への回答。合図や配信は呼び出し元が受け持つ。
import { COWORK_ID, isAnswerItem, OP_TYPES, textError, type Card, type Cockpit, type OpType } from '../src/model.ts'
import type { AnswerResult, OpInput } from '../src/protocol.ts'
import { agentCardId, ownerOf } from '../src/state.ts'
import { appendOp } from '../src/store.ts'
import { deliverAnswer, type AnswerPlan } from './answer.ts'
import type { Orca } from './orca-cli.ts'
import { agentsIn, type OrcaSnapshot } from './orca-snapshot.ts'
import type { Ws } from './boards.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

export async function recordOp(ws: Ws, b: Record<string, unknown>) {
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
  return log
}

export function ownerFor(s: OrcaSnapshot, ws: Ws, c: Cockpit, card: Card) {
  return ownerOf(c, card, { workers: agentsIn(s, ws.root, ws.files).workers, dispatches: s.facts.get(ws.root), owners: s.owners, current: s.currents.get(ws.root) })
}

export function answers(ctx: {
  orca: Orca
  snap: () => OrcaSnapshot
  stale: () => boolean
  refresh: () => Promise<void>
  knownWs: (root: unknown) => Ws
  from: (root: string) => Promise<string>
  background: () => void
  recorded: (ws: Ws) => void
}) {
  const { orca, knownWs } = ctx
  const answering = new Set<string>()
  function answerPlan(ws: Ws, c: Cockpit, id: string): AnswerPlan | { reason: string } {
    const agents = agentsIn(ctx.snap(), ws.root, ws.files)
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
    const o = ownerFor(ctx.snap(), ws, c, { id: '', rev: 0, kind: 'talk', state: 'open', title: '', stream: stream.id })
    if (o.how === 'main') return { reason: `「${stream.title}」に担当がいません` }
    const self = (x: { session?: string; terminalId: string | null }) => (!!o.session && x.session === o.session) || (!!o.terminal && x.terminalId === o.terminal)
    const asked = agents.workers.find((x) => self(x) && !!x.ask && (x.stop === 'blocked' || x.stop === 'waiting'))
    if (asked) return keysTo(asked, `担当「${o.title}」`)
    // 担当の Dispatch は、終わったあとや owners[] だけに記録があるときに引けない。チャットの会話は Dispatch に関係なく続く。
    if (o.how === 'chat' && o.session) return { via: 'chat', session: o.session, how: `担当「${o.title}」` }
    const handle = o.owner?.terminal
    const d = Object.entries(ctx.snap().facts.get(ws.root) ?? {}).find(([, f]) => f && !!handle && f.terminal === handle
      && f.state !== 'succeeded' && f.state !== 'failed' && f.liveness !== 'exited')
    if (!d) return { reason: `担当「${o.title}」の今の Dispatch が見つかりません。端末を開いて答えてください` }
    return { via: 'dispatch', to: `dispatch:${d[0]}`, how: `担当「${o.title}」` }
  }

  return async function answer(b: Record<string, unknown>): Promise<AnswerResult> {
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
    // 書いているあいだに担当が替わったら、前の担当への返事を新しい担当に届けない。
    if (plan.via === 'chat' && plan.session !== b.session) return { sent: false, reason: '担当が替わりました。読み直して、今の担当の話を確かめてから答えてください' }
    // 見ていた画面と届け方が食い違えば送らない（端末の問いに書いた文を担当への知らせにしない・その逆もしない）。
    if ((plan.via === 'keys') !== (typeof b.sig === 'string')) return { sent: false, reason: '答える先の様子が変わりました。読み直してから、もう一度答えてください' }
    if (plan.via !== 'keys' && choice !== undefined) throw new HttpError(400, 'この問いには番号ではなく文で答えてください')
    // 同じ端末・同じ行へ重ねて送らない（2 つの窓から同時に押すと、両方が同じ画面で照合を通り、後の番号が次の問いに入る）。
    const lock = plan.via === 'keys' ? plan.terminal : `${ws.root}\n${id}`
    if (answering.has(lock)) return { sent: false, reason: '同じ問いに答えを送っている途中です。少し待って、画面を確かめてください' }
    answering.add(lock)
    const r = await deliverAnswer(plan, { text, choice, sig: b.sig as string | undefined }, { orca, from: () => ctx.from(ws.root) })
      .finally(() => answering.delete(lock))
    if (!r.sent) return r
    ctx.background()
    try {
      const log = await appendOp(ws.root, c, { root: ws.root, item_id: id, item_rev: b.rev, type: 'answer', text: r.text, via: plan.via, to: r.to, ...(r.key !== undefined && { key: r.key }) })
      ws.files = { ...ws.files, log }
      ctx.recorded(ws)
      return { sent: true, how: plan.how, op: log.ops.at(-1)?.op_id, ...(r.note && { note: r.note }) }
    } catch (e) {
      return { sent: true, how: plan.how, note: `${r.note ? `${r.note}。` : ''}答えは届けましたが、操作の記録に残せませんでした: ${(e as Error).message}` }
    }
  }
}

// 取り消しの猶予が過ぎた操作を、窓の郵便受けからカードを書いた相談役か窓口の Run に知らせる。
import { CHAT_HANDLE, type Cockpit, type Op, type Owner } from '../src/model.ts'
import { endpoint } from './lead.ts'
import type { CockpitView, NotifyResult } from '../src/protocol.ts'
import { leadTimes, notifyMain, readReceipts, runSignalBody, SIGNAL, signalPlan, writeNotified, type Files, type SendRun } from '../src/store.ts'
import { mailboxOf, sendFromMailbox, type MailOrca } from './mail.ts'
import type { Orca } from './orca-cli.ts'

/**
 * 合図が見る案件の様子。signal は窓の上の帯に出す送れなかった理由、signalTimer は次に猶予が過ぎる時刻の見張り、
 * sending は送っている最中の合図（notify を案件ごとに 1 つずつにする）、warnings は最後に送れた合図への Orca の注意書き（届かない知らせの帯の補足）。
 */
export type SignalWs = { root: string; files: Files; signal?: CockpitView['signal']; signalTimer?: ReturnType<typeof setTimeout>; sending?: Promise<unknown>; warnings?: string[] }
export type SignalDeps = {
  orca: Orca
  /** 窓の置き場所（notified.json・mailbox.json）。 */
  dir: string
  broadcast: () => void
}

export function signals(d: SignalDeps) {
  const { orca, dir } = d

  async function address(c: Cockpit, o: Owner) {
    const target = await endpoint(c, o, orca)
    if (target.session && (await orca.agents()).some((a) => a.session === target.session)) return CHAT_HANDLE + target.session
    if (target.terminal && (await orca.terminals()).some((a) => a.handle === target.terminal)) return target.terminal
  }

  async function deliver(ws: SignalWs, c: Cockpit, ops: Op[]) {
    const remaining = new Set(ops)
    if (!orca.sendTo || !orca.mailbox) return ops
    for (const owner of c.owners ?? []) {
      if (owner.state === 'done') continue
      const batch = ops.filter((op) => c.cards.some((x) => x.id === op.item_id && x.by === owner.id))
      if (!batch.length) continue
      const to = await address(c, owner).catch(() => undefined)
      if (!to) continue
      const from = await mailboxOf(orca as MailOrca, dir, ws.root).catch(() => undefined)
      if (!from) continue
      try {
        await orca.sendTo(from, to, SIGNAL, runSignalBody(c, batch) + '\n対象の操作（op_id）: ' + batch.map((op) => op.op_id).join('、'))
      } catch (e) {
        // 送信後に応答だけ失われた可能性がある。未反映なら10分後に窓口へ回す。
        if ((e as NodeJS.ErrnoException).code !== 'ETIMEDOUT') continue
      }
      await writeNotified(dir, ws.root, 0, { to, ops: batch, applied: c.applied_ops })
      for (const op of batch) remaining.delete(op)
    }
    return [...remaining]
  }

  const sendRun = (root: string): SendRun | undefined => {
    if (!orca.notifyRun || !orca.mailbox) return undefined
    const box = orca as MailOrca
    return async (runId, subject, body) => ({ sent: true, warnings: (await sendFromMailbox(box, dir, root, runId, subject, body)).warnings })
  }

  /**
   * now は送る時機を決める時刻。押して送り直すときは Infinity（猶予中の操作も送る）。
   * 自動と押した送り直しが重なっても同じ操作を 2 度送らないよう、案件ごとに 1 つずつ送り、送る直前に送った位置を読み直す。
   */
  function notify(ws: SignalWs, now = Infinity): Promise<NotifyResult> {
    const run = async (): Promise<NotifyResult> => {
      const c = ws.files.cockpit
      if (!c) return { sent: false, reason: 'cockpit.json に main がありません' }
      const receipts = await readReceipts(dir, ws.root)
      const { due: planned } = signalPlan(c, ws.files.log, receipts, now)
      const times = leadTimes(receipts)
      const due = await deliver(ws, c, planned.filter((o) => times[o.op_id] === undefined))
      due.push(...planned.filter((o) => times[o.op_id] !== undefined))
      if (!due.length) return { sent: true }
      // run_id の無い帳簿は notifyMain が理由を返す（窓の上の帯に出し、押した操作が黙って届かないままにしない）。
      const r = await notifyMain(c, due, sendRun(ws.root) ?? (async () => ({ sent: false, reason: 'Orca に送る口がありません' })))
      if (r.lastOp !== undefined) await writeNotified(dir, ws.root, r.lastOp, undefined, due)
      if (r.sent) {
        ws.warnings = r.warnings ?? []
        if (ws.warnings.length) console.error(`窓口への合図に Orca の注意（${ws.root}）: ${ws.warnings.join(' / ')}`)
      }
      return r.sent ? { sent: true } : { sent: false, reason: r.reason }
    }
    const p = (ws.sending ?? Promise.resolve()).then(run, run).then(async (result) => {
      const c = ws.files.cockpit
      if (c) schedule(ws, signalPlan(c, ws.files.log, await readReceipts(dir, ws.root), Date.now()).nextAt)
      return result
    })
    ws.sending = p.catch(() => {})
    return p
  }

  function schedule(ws: SignalWs, nextAt?: number) {
    clearTimeout(ws.signalTimer)
    if (nextAt !== undefined) {
      ws.signalTimer = setTimeout(() => soon(ws), nextAt - Date.now() + 50)
      ws.signalTimer.unref()
    }
  }

  /** 取り消しの猶予が過ぎた操作があれば、窓口の Run に合図を送る（Orca が窓口の手が空いたときに届ける。R191）。 */
  async function auto(ws: SignalWs): Promise<void> {
    clearTimeout(ws.signalTimer)
    const c = ws.files.cockpit
    if (!c) return void (ws.signal = undefined)
    const plan = signalPlan(c, ws.files.log, await readReceipts(dir, ws.root), Date.now())
    schedule(ws, plan.nextAt)
    if (!plan.due.length) return void (ws.signal = undefined)
    const r = await notify(ws, Date.now())
    ws.signal = r.sent ? undefined : { state: 'failed', reason: r.reason }
  }

  /** auto を待たずに走らせ、終わったら窓に送り直す。 */
  function soon(ws: SignalWs): void {
    void auto(ws).then(d.broadcast, (e) => console.error(e))
  }

  return { notify, auto, soon }
}

import { CHAT_HANDLE, type Cockpit, type Owner } from '../src/model.ts'
import { dispatchFact, workerDispatches } from './orca-state.ts'
import type { Orca } from './orca-cli.ts'

type Lookup = Pick<Orca, 'runTasks' | 'taskLink' | 'show'>

/** 受け取りだけが残る相談役は、タスクの続き（やり直しを含む）の最後から引く。 */
export async function endpoint(c: Cockpit, o: Owner, orca: Lookup) {
  if (o.session) return { session: o.session }
  if (o.terminal?.startsWith('term_')) return { terminal: o.terminal }
  const records = o.worker ? [o] : c.tasks.filter((t) => t.worker && t.state !== 'ok')
  const { current } = await workerDispatches(records, { tasks: orca.runTasks, link: orca.taskLink }, new Map())
  for (const dispatch of Object.values(current)) {
    const shown = await orca.show(dispatch)
    if (!shown) continue
    const f = dispatchFact(shown)
    if (!o.worker && (!o.terminal || f.terminal !== o.terminal)) continue
    if (f.session || f.terminal?.startsWith('term_')) return f
  }
  throw Error('担当 ' + o.id + ' の Dispatch から session・端末を引けません。窓口に居場所の確認を依頼してください')
}

export async function writer(c: Cockpit, orca: Lookup, env: NodeJS.ProcessEnv) {
  if (env.ORCA_WORKER === '1') throw Error('worker は書けません。結果を窓口に送ってください')
  const session = env.ORCA_AGENT_SESSION_ID?.replace(CHAT_HANDLE, '')
  const terminal = env.ORCA_TERMINAL_HANDLE
  if (!session && !terminal) return
  const active = (c.owners ?? []).filter((o) => o.state !== 'done')
  const matches = (x: { session?: string; terminal?: string | null }) =>
    (session && session === x.session) || (terminal && terminal === x.terminal)
  let own = active.find(matches)
  if (!own) {
    for (const o of active) {
      if (o.session || o.terminal?.startsWith('term_') || (!o.worker && !o.terminal)) continue
      const target = await endpoint(c, o, orca).catch((e: Error) => { throw Error('Dispatch を読めません。' + e.message) })
      if (matches(target)) { own = o; break }
    }
  }
  if (!own) return
  if (!c.streams.some((s) => s.id === own.stream && s.form === 'cowork'))
    throw Error('担当 ' + own.id + ' は書けません。結果を窓口に送ってください')
  return own
}

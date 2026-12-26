import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { lockTurns, writeAtomic } from '../src/store.ts'
import type { PsAgent, PsRow } from './orca-state.ts'

// done の stateStartedAt は終了時刻。作業中は許可待ちや再開でも変わるので、開始とは別に控える。
type Turn = { start: number; state: PsAgent['state']; since: number }
type Turns = Record<string, Turn>
const agents = (rows: PsRow[]) => rows.flatMap((r) => r.agents)
const key = (a: PsAgent) => a.orcaSessionId || a.paneKey

async function read(file: string): Promise<Turns> {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch { return {} }
}

function matching(a: PsAgent, old?: Turn) {
  return old && old.state === a.state && old.since === a.stateStartedAt && Number.isFinite(old.start) && old.start > 0 && old.start <= old.since ? old.start : undefined
}

// 単発の CLI は同じ停止だけを読む。作業中の控えから終了までに別のターンが挟まったかは分からない。
export async function restoreTurns(dir: string, rows: PsRow[]) {
  const turns = await read(path.join(dir, 'turns.json'))
  for (const a of agents(rows)) if (a.orcaSessionId && a.state === 'done') a.turnStartedAt ??= matching(a, turns[a.orcaSessionId])
}

/** 開始を rows に入れ、控えの書き込みを待つ関数を返す。書き込みを公開の前で待つと、起動直後の操作を断る時間が延びる。 */
export async function observeTurns(dir: string | undefined, rows: PsRow[], prev: PsRow[]): Promise<() => Promise<void>> {
  const previous = new Map(agents(prev).map((a) => [key(a), a]))
  const current = agents(rows)
  // 別のプロセスが途中の終了や次の開始を見ていたら、こちらの古い作業中の行からは引き継がない。
  function continued(a: PsAgent, saved?: Turn) {
    const old = previous.get(key(a))
    if (!old || old.stateStartedAt > a.stateStartedAt) return
    if (saved && saved.since > old.stateStartedAt && (saved.state === 'done' || saved.start !== old.turnStartedAt)) return
    if (old.state === 'done') return a.state === 'done' && old.stateStartedAt === a.stateStartedAt ? old.turnStartedAt : undefined
    if (a.state !== 'working' || old.state === 'blocked' || old.state === 'waiting' || old.stateStartedAt === a.stateStartedAt)
      return old.turnStartedAt
  }
  const update = (saved: Turns) => {
    const next: Turns = Object.create(null)
    for (const a of current) {
      const id = a.orcaSessionId
      const old = id ? saved[id] : undefined
      a.turnStartedAt ??= matching(a, old) ?? continued(a, old) ?? (a.state === 'working' ? a.stateStartedAt : undefined)
      if (!id) continue
      // 遅れて届いた一覧で新しい観測を巻き戻さない。
      if (old && old.since > a.stateStartedAt) next[id] = old
      else if (a.turnStartedAt) next[id] = { start: a.turnStartedAt, state: a.state, since: a.stateStartedAt }
    }
    return next
  }
  const differs = (saved: Turns, next: Turns) => Object.keys(saved).length !== Object.keys(next).length || Object.entries(next).some(([id, t]) => {
    const old = saved[id]
    return old?.start !== t.start || old.state !== t.state || old.since !== t.since
  })
  const file = dir && path.join(dir, 'turns.json')
  const first = file ? await read(file) : {}
  const changed = differs(first, update(first))
  if (!file || !changed) return async () => {}
  const writing = (async () => {
    const release = await lockTurns(dir)
    try {
      const saved = await read(file)
      const next = update(saved)
      if (differs(saved, next)) await writeAtomic(file, JSON.stringify(next) + '\n')
    } finally { await release() }
  })().catch((e) => console.error('ターンの控え', e))
  return () => writing
}

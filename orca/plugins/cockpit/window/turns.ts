import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { PsRow } from './orca-state.ts'

/**
 * 発言を受けた hook（claude/hooks/compaction-keep.py の note_turn）が書いたターンの始まりを、会話に付ける。
 * Orca の一覧には無い（done の stateStartedAt は終わりの時刻で、作業中も許可待ちから戻ると変わる）。hook の無い会話は分からないまま。
 */
export async function readTurns(dir: string, rows: PsRow[]): Promise<void> {
  await Promise.all(rows.flatMap((r) => r.agents).map(async (a) => {
    // チャットは Orca の会話の id、端末は枠の id で控える
    for (const id of [a.orcaSessionId, a.paneKey]) {
      const at = id && Number(await readFile(path.join(dir, 'turns', id.replace(/[^A-Za-z0-9_-]/g, '_')), 'utf8').catch(() => ''))
      if (at) return void (a.turnStartedAt ??= at)
    }
  }))
}

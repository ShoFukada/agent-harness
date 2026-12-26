import os from 'node:os'
import path from 'node:path'
import { runBin } from './clip.ts'
import type { PolishResult } from './protocol.ts'

export async function polish(text: string, opts: { script?: string; env?: NodeJS.ProcessEnv } = {}): Promise<PolishResult> {
  const script = opts.script ?? path.join(os.homedir(), '.claude/skills/ja-writing/polish.py')
  const out = await runBin('python3', [script], { input: text, env: opts.env, timeoutMs: 310_000 })
  if (out.timedOut) return { reason: 'Neon が時間内に終わりませんでした' }
  if (out.code !== 0 || !out.stdout.trim()) return { reason: out.stderr.trim() || out.error?.message || '磨いた文を読み取れませんでした' }
  return { text: out.stdout.replace(/\n$/, ''), warning: out.stderr.trim() }
}

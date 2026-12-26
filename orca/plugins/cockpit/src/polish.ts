import os from 'node:os'
import path from 'node:path'
import { checkDrafts } from './lint.ts'
import type { DraftFormat } from './model.ts'
import { runBin } from './clip.ts'
import type { PolishRequest, PolishReply, PolishResult } from './protocol.ts'

export async function polish(text: string, opts: { format?: DraftFormat; script?: string; env?: NodeJS.ProcessEnv } = {}): Promise<PolishResult> {
  const script = opts.script ?? path.join(os.homedir(), '.claude/skills/ja-writing/polish.py')
  const out = await runBin('python3', [script], { input: text, env: opts.env, timeoutMs: 310_000 })
  if (out.timedOut) return { reason: 'Neon が時間内に終わりませんでした' }
  if (out.code !== 0 || !out.stdout.trim()) return { reason: out.stderr.trim() || out.error?.message || '磨いた文を読み取れませんでした' }
  const body = out.stdout.replace(/\n$/, '')
  const check = opts.format && (await checkDrafts([{ id: 'draft', to: opts.format, text: body }], { env: opts.env })).draft
  return { text: body, warning: out.stderr.trim(), check }
}

/** 画面の要求はすぐ返し、実行中の同じカード・版には同じ番号を返す。 */
export function polishJobs(run: typeof polish = polish) {
  let seq = 0
  const running = new Map<string, number>()
  const jobs = new Map<number, PolishReply>()
  return async (input: PolishRequest): Promise<PolishReply> => {
    if ('job' in input) return jobs.get(input.job) ?? { reason: '磨いた結果を取得できませんでした' }
    const { key, text } = input
    if (typeof text !== 'string') return { reason: '本文の形が違います' }
    const current = running.get(key)
    if (current !== undefined) return { job: current }
    const job = ++seq
    running.set(key, job)
    jobs.set(job, { job })
    void run(text, { format: input.format }).catch((e: Error) => ({ reason: e.message })).then((result) => {
      running.delete(key)
      jobs.set(job, result)
      setTimeout(() => jobs.delete(job), 600_000).unref()
    })
    return { job }
  }
}

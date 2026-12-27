// 送る文面を宛先の書式でクリップボードに入れる。書式の変換と pasteboard への書き込みは clip-draft（nix-darwin の claude/bin）に任せ、
// 窓の常駐のプロセスとパネルの worker の両方がこれを呼ぶ（書式を操縦席の側で二重に持たない）。
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DRAFT_FORMATS, type DraftFormat } from './model.ts'
import type { ClipResult } from './protocol.ts'

export type ClipOpts = { bin?: string; pasteboard?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }

export const isDraftFormat = (v: unknown): v is DraftFormat => DRAFT_FORMATS.includes(v as DraftFormat)

export type RunOut = { code: number | null; timedOut: boolean; stdout: string; stderr: string; error?: Error }

/**
 * 外の道具を起こして終わりを待つ。PATH は、Orca の worker が GUI の PATH で動き、nix-darwin が入れる道具（pandoc・python3）が見えないことがあるため足す。
 * 期限切れでは道具が起こした子（clip-draft の swift など）ごと止める（残すと、あとで古い本文をクリップボードに書く）。execFile は detached でもプロセスのまとまりを分けないので spawn を使う。
 */
export function runBin(bin: string, args: string[], o: { env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string } = {}): Promise<RunOut> {
  const base = o.env ?? process.env
  const env = { ...base, PATH: [base.PATH, '/run/current-system/sw/bin', '/usr/bin', '/bin'].filter(Boolean).join(':') }
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, detached: true, stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout!.setEncoding('utf8').on('data', (c: string) => (stdout += c))
    child.stderr!.setEncoding('utf8').on('data', (c: string) => (stderr += c))
    // 起動できなかったとき（ENOENT）は stdin への書き込みも EPIPE で失敗する。理由は 'error' の方で返す。
    child.stdin?.on('error', () => {})
    child.stdin?.end(o.input)
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        // 既に終わっている。
      }
    }, o.timeoutMs ?? 60_000)
    child.on('error', (error: Error) => {
      clearTimeout(timer)
      resolve({ code: null, timedOut, stdout, stderr, error })
    })
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      resolve({ code, timedOut, stdout, stderr })
    })
  })
}

/** 素の文字列を入れる。GUI から起きた worker には LANG が無く、pbcopy が日本語を化かすので UTF-8 を指定する。 */
export async function clipText(text: string, opts: ClipOpts = {}): Promise<ClipResult> {
  const out = await runBin(opts.bin ?? '/usr/bin/pbcopy', opts.pasteboard ? ['-pboard', opts.pasteboard] : [], { env: { ...(opts.env ?? process.env), LC_ALL: 'en_US.UTF-8' }, timeoutMs: opts.timeoutMs ?? 10_000, input: text })
  if (out.code === 0) return { copied: true }
  return { copied: false, reason: out.timedOut ? 'pbcopy が時間内に終わりませんでした' : (out.stderr.trim().split('\n')[0] || out.error?.message || `pbcopy が ${out.code} で終わりました`).slice(0, 300) }
}

export async function clipDraft(text: string, format: DraftFormat, opts: ClipOpts = {}): Promise<ClipResult> {
  const bin = opts.bin ?? process.env.COCKPIT_CLIP_DRAFT ?? path.join(os.homedir(), '.local/bin/clip-draft')
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cockpit-clip-'))
  try {
    const file = path.join(dir, 'draft')
    await fsp.writeFile(file, text)
    const args = ['--json', '--to', format, ...(opts.pasteboard ? ['--pasteboard', opts.pasteboard] : []), file]
    // clip-draft の一時ファイルもここに置き、期限切れで止めたときも finally で一緒に消す。
    const out = await runBin(bin, args, { env: { ...(opts.env ?? process.env), TMPDIR: dir }, timeoutMs: opts.timeoutMs })
    if (out.timedOut) return { copied: false, reason: 'clip-draft が時間内に終わりませんでした' }
    if (out.code !== 0) {
      const [first, ...rest] = out.stderr.trim().split(/\r?\n/)
      const reason = (first || out.error?.message || `clip-draft が ${out.code} で終わりました`).slice(0, 300)
      const mentionNotice = rest.find((line) => line.startsWith('メンション対象あり（貼付後に@で選択）'))
      return mentionNotice ? { copied: false, reason, mentionNotice } : { copied: false, reason }
    }
    // 旧版の空出力とメール件名も受ける。書き込み済みなので再実行しない。
    const output = out.stdout.trim()
    if (!output) return format === 'slack' || format === 'teams'
      ? { copied: false, reason: 'clip-draft の応答が空で、宛名の処理を確認できませんでした' }
      : { copied: true }
    if (format === 'mail' && output.startsWith('件名: ')) return { copied: true, subject: output.slice(4) }
    const result = JSON.parse(output) as { subject: string | null; mentions: NonNullable<ClipResult['mentions']> }
    const { subject, mentions } = result ?? {}
    const names = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string')
    if (!names(mentions?.leading) || !names(mentions?.inline) || (subject !== null && typeof subject !== 'string')) {
      return { copied: false, reason: 'clip-draft の応答の形が違います' }
    }
    return { copied: true, ...(subject === null ? {} : { subject }), mentions }
  } catch (e) {
    if (e instanceof SyntaxError) return { copied: false, reason: 'clip-draft の応答を読み取れませんでした' }
    throw e
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

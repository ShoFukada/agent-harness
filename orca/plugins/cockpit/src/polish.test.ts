import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { polish } from './polish.ts'

test('Neon の偽物に stdin で渡し、意味の警告・失敗理由を返す', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'polish-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const script = path.resolve(import.meta.dirname, '../../../../claude/skills/ja-writing/polish.py')
  const scripts = dir + '/skills/yomiyasu/scripts'
  mkdirSync(scripts, { recursive: true })
  writeFileSync(scripts + '/yomiyasu_diff.py', 'print(\'{"meaning_risks":[{"kind":"number"}]}\')')
  const env = { JA_YOMIYASU_DIR: dir, HOME: dir, NEON_LAUNCH_TMP: dir, PATH: dir + ':' + process.env.PATH }
  writeFileSync(dir + '/agy', '#!/bin/sh\ngrep -q "123" || exit 1\necho \'{"event":"result","result":{"status":"SUCCESS","response":"456 件です。"}}\'\n', { mode: 0o755 })
  const ok = await polish('123 件です。', { script, env })
  assert.ok('text' in ok, JSON.stringify(ok))
  assert.equal(ok.text, '456 件です。')
  assert.match(ok.warning ?? '', /意味/)
  const bad = await polish('失敗', { script, env })
  assert.ok('reason' in bad && bad.reason.includes('失敗'))
})

test('9 121秒の処理を短い要求で受け取り、同じ版を重ねない', async (t) => {
  const { polishJobs } = await import('./polish.ts')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const request = polishJobs(async () => {
    calls++
    await new Promise(resolve => setTimeout(resolve, 121000))
    return { text: '完成' }
  })
  const input = { key: 'a#d1:1', text: '原文' }
  const first = await request(input)
  assert.ok('job' in first)
  assert.deepEqual(await request(input), first)
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30000)
    assert.deepEqual(await request(first), first)
  }
  t.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await request(first), { text: '完成' })
  assert.equal(calls, 1)
})

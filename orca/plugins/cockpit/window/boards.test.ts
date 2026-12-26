import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { createBoards } from './boards.ts'
import type { Orca } from './orca-cli.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('見張り: 中身の変わらない通知では知らせず、変わったときと、知らせずに読み直したあとは知らせる', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'boards-'))
  const file = path.join(root, '.orca/cockpit.json')
  const cockpit = sample()[0]!.cockpit!
  const save = (name: string) => writeFileSync(file, JSON.stringify({ ...cockpit, workspace: { name } }))
  mkdirSync(path.dirname(file))
  save('前')
  const told: (string | undefined)[] = []
  const boards = createBoards({
    dir: root, orca: {} as Orca, lint: async () => ({}), roots: () => new Set([root]),
    changed: async (ws) => void told.push(ws.files.cockpit?.workspace.name)
  })
  t.after(() => {
    boards.close()
    rmSync(root, { recursive: true, force: true })
  })
  const until = async (n: number) => {
    for (const end = Date.now() + 20_000; told.length < n && Date.now() < end; ) await sleep(20)
  }
  // 見張る直前に書いた分の通知も、見張り始めたあとに届く。
  await boards.syncRoots(new Set([root]))
  await sleep(400)
  save('前')
  await sleep(400)
  assert.deepEqual(told, [])
  save('後')
  await until(1)
  assert.deepEqual(told, ['後'])
  save('先に読んだ')
  await boards.reload(boards.knownWs(root))
  assert.equal(boards.knownWs(root).files.cockpit?.workspace.name, '先に読んだ')
  await until(2)
  assert.deepEqual(told, ['後', '先に読んだ'])
})

import { execFile } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { memoLimit, type Memo } from '../src/memo.ts'
import { changeMemo, listMemos, memoActions } from './memo.ts'

function setup(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'memo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'memo.md')
  const bin = path.resolve(import.meta.dirname, '../bin/cockpit-memo')
  const cli = async (...args: string[]) => (await promisify(execFile)(bin, args, {
    env: { ...process.env, COCKPIT_DIR: dir, COCKPIT_ORCA: path.join(dir, 'orca') }
  })).stdout.trim()
  const list = async (...args: string[]) => JSON.parse(await cli('list', '--json', ...args)) as Memo[]
  return { dir, file, cli, list }
}

test('cockpit-memoは本線・子・案件名を同じ見出しにまとめ、東京の日付で絞り、部分一致と行IDで操作する', async t => {
  const { dir, file, cli, list } = setup(t)
  const main = path.join(dir, '本線')
  const child = path.join(dir, '別の場所')
  const project = '社内｜資料'
  mkdirSync(path.join(main, '.orca'), { recursive: true })
  mkdirSync(child)
  writeFileSync(path.join(main, '.orca/cockpit.json'), JSON.stringify({ workspace: { name: project } }))
  const worktrees = [{ worktreeId: 'p', path: main, agents: [] }, { worktreeId: 'c', parentWorktreeId: 'p', path: child, agents: [] }]
  writeFileSync(path.join(dir, 'orca'), `#!/bin/sh\ncat <<'END'\n${JSON.stringify({ result: { worktrees } })}\nEND\n`, { mode: 0o755 })
  const special = '--会議 "案" <A&B> $() ￥ @仕事'
  await cli('add', '--project', main, '--due', 'today', '--', special)
  await cli('add', '--project', child, '--due', '3d', '会議の前に')
  await cli('add', '--project', '未分類', '--due', 'none', 'そのうち')
  const today = await list('--project', child)
  assert.equal(today.length, 1)
  assert.equal(today[0]!.project, project)
  assert.equal(today[0]!.text, special)
  assert.equal(today[0]!.due, memoLimit('today', Date.now()))
  assert.equal((await list('--filter', '3d'))[1]!.due, memoLimit('3d', Date.now()))
  assert.equal((await list('--filter', 'all')).length, 3)
  assert.equal(readFileSync(file, 'utf8').match(/## 社内｜資料/g)?.length, 1)
  await assert.rejects(cli('done', '--project', project, '会議'), /複数/)
  await assert.rejects(cli('due', '--project', project, '--due', '2027-02-29', '前に'), /期限/)
  await cli('due', '--project', project, '--due', 'none', '前に')
  const before = readFileSync(file, 'utf8')
  const restore = await cli('done', '--project', main, today[0]!.id)
  assert.equal((await list('--filter', '3d')).length, 0)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /案/)
  await cli(...restore.split(' ').slice(1))
  assert.equal(readFileSync(file, 'utf8'), before)
  await assert.rejects(cli('add', '--project', project, '本文\n## 混入'), /1行/)
})

test('cockpit-memoの並行追加で重複行も失わず、古いIDで別の行を消さない', async t => {
  const { cli, list } = setup(t)
  await Promise.all(['同じ', '同じ', 'A', 'B', 'C', 'D'].map(text => cli('add', '--project', '未分類', text)))
  const rows = await list()
  assert.deepEqual(rows.map(x => x.text).sort(), ['A', 'B', 'C', 'D', '同じ', '同じ'])
  assert.equal(new Set(rows.map(x => x.id)).size, rows.length)
  const id = rows.find(x => x.text === 'A')!.id
  await cli('due', '--project', '未分類', '--due', '2029-03-01', id)
  await assert.rejects(cli('done', '--project', '未分類', id), /見つかりません/)
})

test('完了と取り消しで元の位置と期限を復元し、外部の完了行・コード・未知の行・改行形式を保つ', async t => {
  const { dir, file } = setup(t)
  const initial = ['# メモ', '## 社内｜試験', '- [x] 済', '- [X] 済', '注記', '- 手書き @2026-12-31', '- [ ] 次', '~~~', '- コード', '~~~', '', '## 未分類', '- 対象外', ''].join('\r\n')
  writeFileSync(file, initial)
  const rows = await listMemos(dir)
  assert.deepEqual(rows.map(x => x.text), ['手書き', '次', '対象外'])
  const op = memoActions(dir, async () => { throw Error('拒否') })
  const { undo } = await op({ type: 'done', id: rows[0]!.id })
  assert.equal(readFileSync(file, 'utf8'), initial.replace('- 手書き @2026-12-31\r\n', ''))
  await op({ type: 'undo', id: undo })
  assert.equal(readFileSync(file, 'utf8'), initial)
  await assert.rejects(op({ type: 'undo', id: undo }))
  await changeMemo(dir, { type: 'edit', id: rows[0]!.id, text: '新しい本文' })
  assert.equal(readFileSync(file, 'utf8'), initial.replace('- 手書き', '- [ ] 新しい本文'))
  await assert.rejects(op({ type: 'send', id: rows[0]!.id, to: 'main' }), /変更/)
})

test('同文のメモを二重送信せず、送信中の外部編集は上書きしない', async t => {
  const { dir, file } = setup(t)
  const source = '## 案件A\n- 同文\n- 同文\n'
  writeFileSync(file, source)
  let delivered = 0
  const op = memoActions(dir, async () => { delivered++ })
  const request = { type: 'send', id: (await listMemos(dir))[0]!.id, to: 'main' }
  const results = await Promise.allSettled([op(request), op(request)])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(delivered, 1)
  assert.equal((await listMemos(dir)).length, 1)
  const changed = '## 案件A\n- 外部の編集\n'
  const sending = memoActions(dir, async () => { writeFileSync(file, changed) })
  await assert.rejects(sending({ ...request, id: (await listMemos(dir))[0]!.id }), /送信済み/)
  assert.equal(readFileSync(file, 'utf8'), changed)
})

test('cockpit-memoは子のサブディレクトリから別リポジトリの親案件を選び、一覧の取得失敗時は本線に書かない', async t => {
  const { dir, file, cli, list } = setup(t)
  const parent = path.join(dir, '依頼元')
  const main = path.join(dir, '資料')
  const child = path.join(dir, '作業中')
  const sub = path.join(child, 'src', 'docs')
  for (const root of [parent, main]) {
    mkdirSync(path.join(root, '.orca'), { recursive: true })
    writeFileSync(path.join(root, '.orca/cockpit.json'), JSON.stringify({ workspace: { name: path.basename(root) } }))
  }
  await promisify(execFile)('git', ['init', '-q', main])
  await promisify(execFile)('git', ['-C', main, '-c', 'user.name=Test', '-c', 'user.email=t@example.org', 'commit', '-qm', 'initial', '--allow-empty'])
  await promisify(execFile)('git', ['-C', main, 'worktree', 'add', '-q', '--detach', child])
  mkdirSync(sub, { recursive: true })
  const worktrees = [
    { worktreeId: 'p', path: parent, repoId: 'parent', agents: [] },
    { worktreeId: 'm', path: main, repoId: 'docs', isMainWorktree: true, agents: [] },
    { worktreeId: 'c', path: child, repoId: 'docs', parentWorktreeId: 'p', agents: [] }
  ]
  const bin = path.join(dir, 'orca')
  writeFileSync(bin, `#!/bin/sh\ncat <<'END'\n${JSON.stringify({ result: { worktrees } })}\nEND\n`, { mode: 0o755 })
  await cli('add', '--project', sub, '子から追加')
  assert.equal((await list())[0]!.project, '依頼元')
  const before = readFileSync(file, 'utf8')
  writeFileSync(bin, '#!/bin/sh\necho \'{"ok":false,"error":{"message":"一覧取得失敗"}}\'\nexit 1\n')
  await assert.rejects(cli('add', '--project', sub, '誤記'), /一覧取得失敗/)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('新しい見出しの前は末尾の改行数によらず空行を1つだけ入れる', async t => {
  const { dir, file } = setup(t)
  for (const end of ['', '\n', '\n\n', '\n \n\n']) {
    writeFileSync(file, '## 前\n- 本文' + end)
    await changeMemo(dir, { type: 'add', project: '次', text: '追加' })
    assert.equal(readFileSync(file, 'utf8'), '## 前\n- 本文\n\n## 次\n- [ ] 追加\n')
  }
})

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { resolveWorkspace, workspaceMap, type Worktree } from './workspace.ts'

const row = (path: string, parent: string | null, repoId: string, main = false): Worktree =>
  ({ path, worktreeId: 'id:' + path, parentWorktreeId: parent && 'id:' + parent, repoId, isMainWorktree: main })
const rows = [
  row('/client', null, 'client', true), row('/lead', '/client', 'client'), row('/draft', '/lead', 'docs'),
  row('/docs', null, 'docs', true), row('/client/app', null, 'app', true), row('/outside', null, 'app')
]
const roots = new Set(['/client', '/docs'])
const mapping = new Map([['/draft', '/docs'], ['/outside', '/docs']])

test('自分の帳簿、帳簿のない親を挟んだ別リポジトリの祖先、同じリポジトリの本線、対応表の順に探す', () => {
  assert.deepEqual(resolveWorkspace('/draft', rows, new Set([...roots, '/draft']), mapping), { root: '/draft', via: 'self' })
  assert.deepEqual(resolveWorkspace('/draft', rows, roots, mapping), { root: '/client', via: 'parent' })
  assert.deepEqual(resolveWorkspace('/draft', rows, new Set([...roots, '/lead']), mapping), { root: '/lead', via: 'parent' })
  assert.deepEqual(resolveWorkspace('/draft', rows.slice(2), roots, mapping), { root: '/docs', via: 'main' })
})

test('親が消えたときも、循環の中に帳簿が無いときも本線へ進む。どこにも無ければ未対応', () => {
  const loop = [row('/a', '/b', 'docs'), row('/b', '/a', 'client'), ...rows]
  assert.deepEqual(resolveWorkspace('/a', loop, roots, mapping), { root: '/docs', via: 'main' })
  assert.equal(resolveWorkspace('/a', loop, new Set(), mapping), undefined)
  assert.deepEqual(resolveWorkspace('/a', loop.slice(0, 1).concat(rows), roots, mapping), { root: '/docs', via: 'main' })
  assert.equal(resolveWorkspace('/a', [row('/a', '/a', 'docs')], roots, mapping), undefined)
})

test('入れ子が2段でも最寄りの帳簿を選ぶ。別の場所に作った子は本線の入れ子も対応表より先に見る', () => {
  const child = '/client/app/sub'
  assert.deepEqual(resolveWorkspace(child, rows, roots, mapping), { root: '/client', via: 'folder' })
  assert.deepEqual(resolveWorkspace(child, rows, new Set([...roots, '/client/app']), mapping), { root: '/client/app', via: 'folder' })
  assert.deepEqual(resolveWorkspace('/outside', rows, roots, mapping), { root: '/client', via: 'folder' })
  assert.equal(resolveWorkspace('/client2/app', rows, roots, mapping), undefined)
})

test('対応表の指定は列挙済みの帳簿だけに着く。設定があれば既定の対応を置き換える', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cockpit-map-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const harness = path.join(homedir(), '.config/agent-harness')
  const nix = path.join(homedir(), '.config/nix-darwin')
  assert.deepEqual(resolveWorkspace(harness, [], new Set([nix]), workspaceMap(dir)), { root: nix, via: 'mapping' })
  writeFileSync(path.join(dir, 'workspaces.json'), JSON.stringify({ '/other': '/docs', '/invalid': '/unknown' }))
  const map = workspaceMap(dir)
  assert.deepEqual(resolveWorkspace('/other', rows, roots, map), { root: '/docs', via: 'mapping' })
  assert.equal(resolveWorkspace('/invalid', rows, roots, map), undefined)
  assert.equal(resolveWorkspace(harness, [], new Set([nix]), map), undefined)
})

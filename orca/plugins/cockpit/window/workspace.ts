// 操縦席を探す範囲は、呼び出し側が Orca のローカルの一覧から集めた帳簿だけ。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export type Worktree = {
  worktreeId: string
  path: string
  parentWorktreeId: string | null
  repoId?: string
  isMainWorktree?: boolean
}
type Match = { root: string; via: 'self' | 'parent' | 'main' | 'folder' | 'mapping' }

/** 自分から親へ。消えた親や循環では、そこまでに分かった行を返す。 */
export function lineage(rows: Worktree[], active: string): Worktree[] {
  const tree: Worktree[] = []
  let row = rows.find((r) => r.path === active)
  while (row && !tree.includes(row)) {
    tree.push(row)
    const parent = row.parentWorktreeId
    row = parent ? rows.find((r) => r.worktreeId === parent) : undefined
  }
  return tree
}

/** 案件をまたぐ対応は窓とパネルが共有する COCKPIT_DIR に置く。キーも値も正確なパスで指定する。 */
export function workspaceMap(dir: string): Map<string, string> {
  const expand = (p: string) => p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p
  try {
    const data = JSON.parse(readFileSync(path.join(dir, 'workspaces.json'), 'utf8'))
    return new Map(Object.entries(data).flatMap(([from, to]) => typeof to === 'string' ? [[expand(from), expand(to)] as const] : []))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      return new Map([[expand('~/.config/agent-harness'), expand('~/.config/nix-darwin')]])
    console.error(`workspaces.json を読めません: ${(e as Error).message}`)
    return new Map()
  }
}

export function resolveWorkspace(active: string, rows: Worktree[], roots: Set<string>, mapping: Map<string, string>): Match | undefined {
  if (roots.has(active)) return { root: active, via: 'self' }
  // 別リポジトリで作る顧客向けの資料は、資料のリポジトリより依頼元の案件を優先する。
  const [self, ...parents] = lineage(rows, active)
  for (const p of parents) if (roots.has(p.path)) return { root: p.path, via: 'parent' }
  const main = self?.repoId && rows.find((r) => r.repoId === self.repoId && r.isMainWorktree)?.path
  if (main && roots.has(main)) return { root: main, via: 'main' }
  // 外に切った worktree では本線のフォルダも見る。文字列の前方一致では隣の案件まで拾ってしまう。
  const candidates = main && main !== active ? [active, main] : [active]
  for (const p of candidates) {
    for (let dir = path.dirname(p); ; dir = path.dirname(dir)) {
      if (roots.has(dir)) return { root: dir, via: 'folder' }
      if (dir === path.dirname(dir)) break
    }
  }
  for (const p of candidates) {
    const root = mapping.get(p)
    if (root && roots.has(root)) return { root, via: 'mapping' }
  }
}

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { filterMemos } from '../src/memo.ts'
import { changeMemo, listMemos, type Removed } from './memo.ts'
import { orcaCli } from './orca-cli.ts'
import { resolveWorkspace, workspaceMap } from './workspace.ts'

function ancestor(active: string, matches: (dir: string) => boolean) {
  for (let dir = active; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (matches(dir)) return dir
  }
}

async function projectOf(value: string, dir: string) {
  if (!path.isAbsolute(value) && !value.startsWith('.') && !value.startsWith('~/') && (value.includes('｜') || !existsSync(value))) return value.trim()
  const active = path.resolve(value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value)
  const file = (root: string) => path.join(root, '.orca', 'cockpit.json')
  const hasBoard = (root: string) => existsSync(file(root))
  const gitRoot = ancestor(active, d => existsSync(path.join(d, '.git')))
  let root = [active, gitRoot].find((d): d is string => !!d && hasBoard(d))
  if (!root) {
    const rows = await orcaCli(process.env.COCKPIT_ORCA ?? 'orca').ps()
    const mapping = workspaceMap(dir)
    const roots = new Set<string>()
    const tree = ancestor(active, d => d === gitRoot || rows.some(r => r.path === d) || mapping.has(d)) ?? active
    const candidates = [tree, ...rows.map(r => r.path), ...mapping.values()]
    let main: string | undefined
    try {
      const common = execFileSync('git', ['-C', active, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      main = path.dirname(common.trim())
      candidates.push(main)
    } catch {
      // OrcaにはGitの管理外の作業場所もある。
    }
    for (const p of candidates) {
      const board = ancestor(p, hasBoard)
      if (board) roots.add(board)
    }
    root = resolveWorkspace(tree, rows, roots, mapping)?.root
    if (!root && main) root = resolveWorkspace(main, [], roots, mapping)?.root
  }
  const name = root && JSON.parse(readFileSync(file(root), 'utf8')).workspace?.name
  if (typeof name !== 'string' || !name.trim()) throw Error('案件名を解決できません。' + active)
  return name.trim()
}

async function run() {
  const dir = process.env.COCKPIT_DIR ?? path.join(os.homedir(), 'Library/Application Support/cockpit')
  const { values, positionals: [type, arg, ...rest] } = parseArgs({
    options: { project: { type: 'string' }, filter: { type: 'string' }, due: { type: 'string' }, json: { type: 'boolean' } },
    allowPositionals: true
  })
  if (type === 'restore' && arg && !rest.length) {
    const item: Removed = JSON.parse(Buffer.from(arg, 'base64url').toString('utf8'))
    if (!Number.isInteger(item.offset) || item.offset < 1 || !Number.isInteger(item.section) || item.section < 0 ||
        typeof item.project !== 'string' || !item.project.trim() || typeof item.raw !== 'string' || !item.raw.startsWith('- ') ||
        /[\r\n]/.test(item.project + item.raw)) throw Error('復元する行が不正です')
    return changeMemo(dir, { type: 'undo', id: arg }, { restore: () => item })
  }
  const project = values.project === undefined ? undefined : await projectOf(values.project, dir)
  if (type === 'list') {
    const filter = values.filter ?? 'today'
    if (arg !== undefined || values.due !== undefined || (filter !== 'today' && filter !== '3d' && filter !== 'all'))
      throw Error('list [--project 案件] [--filter today|3d|all] [--json]')
    const rows = filterMemos(await listMemos(dir), filter, Date.now()).filter(row => project === undefined || row.project === project)
    if (values.json) console.log(JSON.stringify(rows))
    else for (const row of rows) console.log([row.id, row.project, row.text, row.due ? '@' + row.due : ''].join('\t').trimEnd())
    return
  }
  if (!project || !arg?.trim() || rest.length || values.json || values.filter !== undefined)
    throw Error('add|done|due --project 案件 [--due today|3d|YYYY-MM-DD|none] 本文または行ID')
  if (type === 'add') return changeMemo(dir, { type, project, text: arg, due: values.due ?? 'today' })
  if ((type !== 'due' && type !== 'done') || (type === 'due') !== (values.due !== undefined))
    throw Error('doneは本文または行ID、dueはさらに--dueで期限を指定してください')
  const { undo } = await changeMemo(dir, { type, due: values.due }, {
    select(all) {
      const rows = all.filter(row => row.project === project)
      const byId = rows.find(row => row.id === arg)
      if (byId) return byId.id
      const hits = rows.filter(row => row.text.includes(arg))
      if (hits.length !== 1) throw Error(hits.length ? '複数のメモが一致しました。行IDを指定してください' : 'メモが見つかりません')
      return hits[0]!.id
    },
    removed: item => Buffer.from(JSON.stringify(item)).toString('base64url')
  })
  if (undo) console.log('cockpit-memo restore ' + undo)
}

run().catch(e => {
  console.error('cockpit-memo: ' + e.message)
  process.exitCode = 1
})

// パネルと窓の共通の開き方。ファイルの所属・ログインは票の案件、表示先は前面の作業場所。
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { markdown } from '../src/markdown.ts'
import { isChatThreadUrl } from '../src/model.ts'
import type { OpenInput, OpenResult } from '../src/protocol.ts'
import { splitLine, writeAtomic } from '../src/store.ts'
import { adminLink, esc } from '../src/view.ts'
import type { Ws } from './boards.ts'
import { localPage } from './local-page.ts'
import type { Orca, RepoRow } from './orca-cli.ts'
import type { Worktree } from './workspace.ts'

export function projectRepo(repos: RepoRow[] | undefined, root: string, rows: Worktree[]) {
  const id = rows.find((w) => w.path === root)?.repoId
  return repos?.find((r) => id ? r.id === id : r.path === root)
}

type Context = {
  orca: Pick<Orca, 'repos' | 'browser' | 'chrome' | 'openDefault' | 'reveal'>
  active?: string
  ws: Ws
  rows: Worktree[]
  roots(file: string): Promise<string[]>
  editor: Orca['openFile']
  home?: string
  window?: boolean
  dir?: string
}

const failed = (reason: string): OpenResult => ({ opened: false, reason })
const admin = '管理者用のリンクは開きません'
const login = 'ログインを求められたら、そこではログインせず窓口に知らせてください'
const missing = '確認専用のプロファイルが見つかりません。窓口に知らせてください'

async function browserProfile(c: Context, local: boolean): Promise<{ id?: string } | { reason: string }> {
  let id: string | null | undefined
  if (!local) {
    const repo = projectRepo(await c.orca.repos(), c.ws.root, c.rows)
    if (!repo) throw Error()
    id = repo.browserProfileId
    if (id == null) return {}
    if (typeof id !== 'string' || !id) throw Error()
  }
  const { profiles } = await c.orca.browser(['tab', 'profile', 'list'])
  if (!Array.isArray(profiles)) throw Error()
  const matches = profiles.filter((p) => local ? p.label === '確認専用' : p.id === id)
  if (matches.length !== 1 || typeof matches[0]?.id !== 'string' || !matches[0].id || typeof matches[0].label !== 'string') {
    if (local) return { reason: missing }
    throw Error()
  }
  return /admin/i.test(matches[0].label) ? { reason: admin } : { id: matches[0].id }
}

async function preview(file: string): Promise<string> {
  const dir = path.join(os.tmpdir(), 'cockpit-md')
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  for (const name of await fs.readdir(dir)) {
    if (!/^\d+-[\da-f-]+\.html$/.test(name) || Date.now() - Number(name.split('-')[0]) < 86_400_000) continue
    await fs.rm(path.join(dir, name), { force: true })
  }
  const dest = path.join(dir, `${Date.now()}-${crypto.randomUUID()}.html`)
  const body = markdown(await fs.readFile(file, 'utf8'), undefined, true)
  await fs.writeFile(dest, `<!doctype html><html lang="ja"><meta charset="utf-8"><title>${esc(path.basename(file))}</title>
<style>:root{color-scheme:only light;background:white;color:#182536;font:16px/1.8 system-ui}body{max-width:54rem;margin:auto;padding:2rem;overflow-wrap:anywhere}
.mdh{font-size:1.25em;margin:1.6em 0 .4em}h4.mdh{font-size:1.6em}pre,.mdtbl{overflow:auto}pre,.code{background:#f3f5f8;padding:.2em;font-family:monospace}
table{border-collapse:collapse}th,td{border:1px solid #cad2dc;padding:.4em .7em}th{background:#edf2f7}</style>${body}</html>`, { mode: 0o600, flag: 'wx' })
  return dest
}

export async function arrangeEnabled(dir: string): Promise<boolean> {
  try { return JSON.parse(await fs.readFile(path.join(dir, 'arrange.json'), 'utf8'))?.enabled === true }
  catch { return false }
}

// パネルと窓は別プロセス。枠を作るのは常駐側だけにし、明示的に開いたページを次の巡回に渡す。
export async function requestedPage(dir: string, root: string) {
  const file = path.join(dir, 'open-page.json')
  try {
    const p = JSON.parse(await fs.readFile(file, 'utf8'))
    if (p.root === root && typeof p.id === 'string' && Date.now() - p.at < 30_000) return { file, id: p.id as string }
  } catch {}
}

async function tab(c: Context, url: string, profile: string | undefined, light: boolean): Promise<OpenResult> {
  if (!c.active) return failed('前面の作業場所を確認できませんでした')
  const run = (...args: string[]) => c.orca.browser([...args, '--worktree', `path:${c.active}`])
  const dir = c.dir ?? process.env.COCKPIT_DIR ?? path.join(os.homedir(), 'Library/Application Support/cockpit')
  const arrange = await arrangeEnabled(dir)
  const list = arrange ? { tabs: [] } : await run('tab', 'list').catch(() => undefined)
  if (!Array.isArray(list?.tabs)) return failed('ブラウザのタブを確認できませんでした')
  const existing = arrange || list.tabs.some((t) => !t.openerBrowserPageId && !t.browserPageId?.startsWith('popup-'))
  // 既存枠では作成時に --focus を渡すとチャット側に入り、--split だと右にもう一枠できる。
  // 手元の資料は空のページを明るくしてから開く。開いたあとに変えると、読み込みの時に配色を読むページが暗いまま残る。
  const created = await run('tab', 'create', '--url', light ? 'about:blank' : url, ...(profile ? ['--profile', profile] : []),
    ...(existing ? [] : ['--split', 'right', '--focus'])).catch(() => undefined)
  const id = created?.browserPageId
  if (!id || typeof id !== 'string') return failed('タブを作れませんでした')
  const notes: string[] = []
  if (light) {
    try { await run('set', 'media', '--page', id, '--color-scheme', 'light') }
    catch { notes.push('明るくできませんでした') }
    try { await run('goto', '--page', id, '--url', url) }
    catch { return failed('タブを作りましたが、ページを開けませんでした') }
  }
  try {
    if (arrange) await writeAtomic(path.join(dir, 'open-page.json'), JSON.stringify({ root: c.active, id, at: Date.now() }))
    if (existing) await run('tab', 'switch', '--page', id, '--focus')
    if (c.window) await c.orca.reveal?.()
  } catch {
    notes.unshift('タブを作りましたが、前に出せませんでした')
    return failed(notes.join('。'))
  }
  if (!light) notes.push(login)
  return { opened: true, how: 'Orca', ...(notes.length && { note: notes.join('。') }) }
}

async function open(c: Context, input: OpenInput): Promise<OpenResult> {
  const href = input.url ?? input.path
  if (!href || typeof href !== 'string') return failed('開く先がありません')
  const { files, root } = c.ws
  const card = files.cockpit?.cards.find((x) => x.id === input.cardId) ?? files.archive.find((x) => x.id === input.cardId)
  if (adminLink(href, card)) return failed(admin)
  let target: string
  const local = input.url === undefined
  if (!local) {
    const u = URL.parse(href)
    if (!u || !['http:', 'https:'].includes(u.protocol) || u.username || u.password) return failed('http と https の URL だけ開きます')
    target = u.href
    if (adminLink(target, card)) return failed(admin)
  } else {
    const { file, line } = splitLine(href.startsWith('file://') ? fileURLToPath(href) : href)
    const page = await localPage(file, c.home)
    if (page && 'reason' in page) return failed(page.reason)
    if (page) target = page.file
    else {
      const real = await fs.realpath(path.resolve(root, file)).catch(() => '')
      if (!real) return failed(`ファイルが見つかりません: ${file}`)
      let owner: string | undefined
      for (const candidate of await c.roots(file)) {
        const base = await fs.realpath(candidate).catch(() => '')
        if (base && real.startsWith(base + path.sep)) { owner = candidate; break }
      }
      if (!owner) return failed(`作業場所の外のファイルは開かない: ${file}`)
      if (!(await fs.stat(real)).isFile()) return failed(`ファイルではありません（フォルダ）: ${file}`)
      if (!/\.(html|md)$/i.test(real)) {
        await c.editor(owner, real, line)
        return { opened: true }
      }
      target = real
    }
  }

  const profile = await browserProfile(c, local).catch(() => ({
    reason: local ? '確認専用のプロファイルを読めませんでした。窓口に知らせてください' : '案件のログイン設定を確認できませんでした'
  }))
  if ('reason' in profile) return failed(profile.reason)
  if (local && /\.md$/i.test(target)) target = await preview(target)
  if (input.external === true) {
    await c.orca.chrome(target)
    return { opened: true, how: 'Chrome', ...(!local && { note: login }) }
  }
  if (!local && input.defaultBrowser === true && isChatThreadUrl(target)) {
    try {
      await (c.orca.openDefault ?? c.orca.chrome)(target)
      return { opened: true, how: '既定のブラウザ' }
    } catch {
      return failed('既定のブラウザで開けませんでした')
    }
  }
  return tab(c, local ? pathToFileURL(target).href : target, profile.id, local)
}

const opening = new Map<string, Promise<OpenResult>>()
export function openTarget(c: Context, input: OpenInput): Promise<OpenResult> {
  const key = c.active ?? c.ws.root
  const run = (opening.get(key) ?? Promise.resolve()).then(() => open(c, input))
    .catch(() => failed(input.external ? 'Chromeで開けませんでした' : 'ファイルを開けませんでした'))
  opening.set(key, run)
  void run.then(() => { if (opening.get(key) === run) opening.delete(key) })
  return run
}

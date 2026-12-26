// 手元の成果物のうち、作業場所の外で開いてよいものは、ページの ~/orca-pages と下書きの ~/drafts の HTML と Markdown だけ。
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PAGE_FOLDERS = ['orca-pages', 'drafts']

const pageFile = (file: string) => /\.(html|md)$/i.test(file)

/**
 * カードの成果物の href が上の 2 つの置き場所の下を指していれば、開いてよいページの実体のパスか断る理由を返す。指していなければ undefined
 * （ワークスペースの中のファイルとして今までどおり開く）。開けるのは置き場所の下の .html と .md だけで、
 * 窓のサーバーが任意のファイルを開く口にならないよう、.. と、シンボリックリンクで置き場所の外を指すものは断る。
 */
export async function localPage(href: string, home = os.homedir()): Promise<{ file: string } | { reason: string } | undefined> {
  const raw = href.startsWith('file://') ? fileURLToPath(href) : href.startsWith('~/') ? path.join(home, '/') + href.slice(2) : href
  const name = PAGE_FOLDERS.find((x) => raw.startsWith(path.join(home, x) + path.sep))
  if (!name) return undefined
  const dir = path.join(home, name)
  if (raw.split(path.sep).includes('..')) return { reason: `.. を含むパスは開かない: ${href}` }
  if (!pageFile(raw)) return { reason: `~/${name} の下で開くのは .html と .md だけ: ${href}` }
  // 置き場所そのものがリンクだと、リンク先が許可範囲の基準になり外の HTML が通るため断る。検査のあとの差し替え（TOCTOU）には備えない:
  // 同じ利用者だけが書けるディレクトリで、単一利用者の Mac のため。
  if ((await fsp.lstat(dir).catch(() => undefined))?.isSymbolicLink()) return { reason: `~/${name} そのものがシンボリックリンクなので開かない: ${href}` }
  const [real, base] = await Promise.all([fsp.realpath(raw).catch(() => ''), fsp.realpath(dir).catch(() => '')])
  if (!real) return { reason: `ファイルが見つかりません: ${href}` }
  if (!base || !real.startsWith(base + path.sep) || !pageFile(real)) return { reason: `~/${name} の外を指すファイルは開かない: ${href}` }
  if (!(await fsp.stat(real)).isFile()) return { reason: `ファイルではありません: ${href}` }
  return { file: real }
}

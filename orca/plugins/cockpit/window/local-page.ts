// 手元の成果物のうち、作業場所の外で開いてよいものは ~/orca-pages の HTML と Markdown だけ。
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PAGES_DIR = path.join(os.homedir(), 'orca-pages')

const pageFile = (file: string) => /\.(html|md)$/i.test(file)

/**
 * カードの成果物の href が ~/orca-pages の下を指していれば、開いてよいページの実体のパスか断る理由を返す。指していなければ undefined
 * （ワークスペースの中のファイルとして今までどおり開く）。開けるのは ~/orca-pages の下の .html と .md だけで、
 * 窓のサーバーが任意のファイルを開く口にならないよう、.. と、シンボリックリンクで外を指すものは断る。
 */
export async function localPage(href: string, dir = PAGES_DIR): Promise<{ file: string } | { reason: string } | undefined> {
  const raw = href.startsWith('file://') ? fileURLToPath(href) : href.startsWith('~/orca-pages/') ? dir + href.slice('~/orca-pages'.length) : href
  if (!raw.startsWith(dir + path.sep)) return undefined
  if (raw.split(path.sep).includes('..')) return { reason: `.. を含むパスは開かない: ${href}` }
  if (!pageFile(raw)) return { reason: `~/orca-pages の下で開くのは .html と .md だけ: ${href}` }
  // 置き場所そのものがリンクだと、リンク先が許可範囲の基準になり外の HTML が通るため断る。検査のあとの差し替え（TOCTOU）には備えない:
  // 同じ利用者だけが書けるディレクトリで、単一利用者の Mac のため。
  if ((await fsp.lstat(dir).catch(() => undefined))?.isSymbolicLink()) return { reason: `~/orca-pages そのものがシンボリックリンクなので開かない: ${href}` }
  const [real, base] = await Promise.all([fsp.realpath(raw).catch(() => ''), fsp.realpath(dir).catch(() => '')])
  if (!real) return { reason: `ファイルが見つかりません: ${href}` }
  if (!base || !real.startsWith(base + path.sep) || !pageFile(real)) return { reason: `~/orca-pages の外を指すファイルは開かない: ${href}` }
  if (!(await fsp.stat(real)).isFile()) return { reason: `ファイルではありません: ${href}` }
  return { file: real }
}

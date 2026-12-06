// 名前の決まり（Orca のサイドバーに出る仕事・担当・worker の名前と、案件の名前の形）。
import type { Cockpit, Owner, Stream, StreamForm } from './model.ts'

/** サイドバーは 20 文字ほどで切れる。仕事の名前はこれ以内にし、何の仕事かを先頭に置く。bin/orca-launch がこの行と WORKER_HEAD の行を文字列で読むので、1 行の形を変えない。 */
export const NAME_MAX = 20
/**
 * Orca のタブと worktree の名前の頭（R146）。仕事の形を付けて成果物の名前を続ける。見張るは R146 に無いので、ほかと同じ形で「見張る」を頭にする。
 * 形の無い仕事の担当は、今までどおり「<題>（担当）」。worker は「作業｜<題>」（bin/orca-launch が付ける）。窓口は「<案件の役割> 窓口」（R146）。
 */
export const NAME_HEAD: Record<StreamForm, string> = { cowork: '一緒に', delegate: '任せる', watch: '見張る' }
export const WORKER_HEAD = '作業'
const headed = (head: string, title: string) => `${head}｜${title}`
/** 仕事（worktree の表示名）の名前。形の無い仕事は題のまま。 */
export const streamName = (s: Pick<Stream, 'title' | 'form'>) => (s.form ? headed(NAME_HEAD[s.form], s.title) : s.title)
/** 担当のタブの名前。 */
export const ownerName = (c: Pick<Cockpit, 'streams'>, o: Pick<Owner, 'title' | 'stream'>) => {
  const form = c.streams.find((s) => s.id === o.stream)?.form
  return form ? headed(NAME_HEAD[form], o.title) : `${o.title}（担当）`
}
export const workerName = (title: string) => headed(WORKER_HEAD, title)

/** 案件の名前の区切りと形の言い方（R165）。hook は checks.workspace_name.message を流すだけにし、形をここ 1 か所に持つ（R181）。 */
export const WORKSPACE_NAME_SEP = '｜'
export const WORKSPACE_NAME_FORM = `「<顧客>${WORKSPACE_NAME_SEP}<案件>」（社内は「社内${WORKSPACE_NAME_SEP}<案件>」）`
/** 案件の名前が「顧客｜案件」の形か（R165）。全角の｜でちょうど 2 つに分かれ、前後の空白を外して両方が空でないこと。 */
export const workspaceNameOk = (name: string) => {
  const parts = name.trim().split(WORKSPACE_NAME_SEP)
  return parts.length === 2 && parts.every((p) => p.trim() !== '')
}
/** 直し方は書く道具で示す。移し替えたあとの帳簿の直書きは hook が断るため（監査 13:50 の重大 1）。 */
const WORKSPACE_NAME_FIX = 'cockpit-write に { "workspace": { "name": "…" } } を渡して直す（R165）'
export const workspaceNameCheck = (name: unknown, fix = WORKSPACE_NAME_FIX): { name: string; message: string } | null =>
  typeof name !== 'string' || !name.trim()
    ? { name: '', message: `案件の名前（cockpit.json の workspace.name）が無い。${WORKSPACE_NAME_FORM}の形で、${fix}` }
    : workspaceNameOk(name) ? null
    : { name, message: `案件の名前「${name}」が${WORKSPACE_NAME_FORM}の形になっていない。${fix}` }

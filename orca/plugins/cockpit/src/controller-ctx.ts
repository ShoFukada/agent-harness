// 操作のつなぎ（controller-*.ts）が共有する、送り先と画面の文脈。
import type { AskAnswer, DraftFormat } from './model.ts'
import type { AnswerInput, AnswerResult, AskDecideResult, AskInput, AskResult, ClipResult, CockpitView, FocusResult, NotifyResult, OpenOptions, OpenResult, OpInput, RulingHit, TalkResult } from './protocol.ts'
import type { Model, Ui, VRow } from './view.ts'

export type Transport = {
  theme?(theme: Ui['theme']): Promise<void>
  memo?(op: import('./memo.ts').MemoOp): Promise<{ undo?: string; edited?: string }>
  op(input: OpInput): Promise<{ view: CockpitView }>
  /** カードの担当を開く。cockpit.json にあるカードなら、話し中にする操作も記録する。 */
  talk(root: string, itemId: string, itemRev: number): Promise<TalkResult>
  notify(root: string): Promise<NotifyResult>
  open(root: string, path: string, options: OpenOptions): Promise<OpenResult>
  openUrl(url: string, root: string, options: OpenOptions): Promise<OpenResult>
  focusAgent(terminalId: string | null, worktree?: string): Promise<FocusResult>
  /** 仕事の担当（無ければ窓口）を開く。窓の全体のタブが使う。カードが無いので話し中の印は付けない。 */
  talkStream?(root: string, stream: string): Promise<TalkResult>
  /** 素の文字列をクリップボードに入れる。Orca のパネルは navigator.clipboard を断られるので、画面ごとに入れ方を渡す。 */
  copy(text: string): Promise<void>
  /** 送る文面を宛先の書式でクリップボードに入れる（clip-draft を呼ぶ）。 */
  polish?(text: string, key: string, format?: DraftFormat): Promise<import('./protocol.ts').PolishResult>
  clip(text: string, format: DraftFormat): Promise<ClipResult>
  /** 窓から質問する（consult --ask）・質問の前に判断の記録を引く・「これで決める」・質問のタブを開く。窓だけが持つ。 */
  ask?(input: AskInput): Promise<AskResult>
  askLookup?(root: string, q: string): Promise<{ hits: RulingHit[] }>
  askDecide?(root: string, ask: string, answer: AskAnswer, how?: { choice?: string; text?: string }): Promise<AskDecideResult>
  askTab?(root: string, ask: string): Promise<OpenResult>
  answer?(input: AnswerInput): Promise<AnswerResult>
}
export type Feed = { orcaZoom?: number; theme?: Ui['theme']; memos?: Model['memos']; reading?: Model['reading']; summaries?: import('./protocol.ts').BoardSummary[]; views: CockpitView[]; allTotal?: number; focused?: string; unseen?: Model['unseen']; live?: number; errors?: string[] }

/**
 * mount が 1 つ作り、操作のまとまりに渡す。feed・rows・order・shownRoot は描くたびに mount が差し替えるので、使うときに読む（控えて持たない）。
 * model は描くのと同じく選んだ行を選び直す（呼ぶと ui が変わる）。
 */
export type Ctx = {
  t: Transport
  ui: Ui
  app: HTMLElement
  win: boolean
  feed: Feed
  /** 今描いている行（key → 行）。押したボタンから行を引く。 */
  rows: Map<string, VRow>
  /** j・k で動く順（今のタブの表示の順）。 */
  order: string[]
  /** 窓が今描いている案件（前面の案件）。 */
  shownRoot?: string
  model(now: number): Model
  draw(): void
  /** 知らせと取り消しの残り時間を 1 秒ごとに描き直す。 */
  tick(): void
  toast(text: string, keep?: boolean): void
  fail(e: unknown): void
  replace(v: CockpitView): void
}

export const cssEsc = (s: string) => (window.CSS?.escape ? window.CSS.escape(s) : s.replace(/"/g, '\\"'))

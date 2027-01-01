// 表示の状態から HTML を作る（DOM に触らない）。窓とパネルが同じ関数を使う。
import { WORKSPACE_NAME_SEP, workspaceNameOk } from './names.ts'
import { memoHtml, todayCount } from './memo-view.ts'
import type { Memo, MemoFilter } from './memo.ts'
import { issues } from './issues.ts'
import { answerHtml, answerActs, answerWay } from './window-answer.ts'
import { actionVerb, CHAT_HANDLE, isNewCard, CONTEXT_FIELDS, COUNTED, COWORK_ID, dismissable, DRAFT_FORMATS, draftFormat, FORMAT_LABEL, KIND_LABEL, OTHER, permitEffect, permitTarget, TEXT_MAX, UNDO_GRACE_MS, type Card, type CardKind, type Repo } from './model.ts'
import type { CockpitView, FocusResult, OwnerLive, RulingHit, TalkResult, Theme } from './protocol.ts'
import type { Since } from './since.ts'
import { BUCKET_LABEL, bucketOf, dueAt, fmtDate, hhmm, isHot, isOver, localDay, nearDate, upcomingMilestones, type Bucket } from './dates.ts'
import { JOB_LABEL, REPLY_LABEL, byUrgency, countedRow, derive, routeProblem, type Derived, type Gap, type JobView, type OrcaFacts, type OwnerRef, type Row } from './state.ts'

export type Board = { root: string; v: CockpitView; d: Derived }
export type Model = {
  reading?: '読み込み中' | '読み込み失敗'
  memos?: Memo[]
  boards: Board[]
  summaries?: import('./protocol.ts').BoardSummary[]
  focused?: string
  /** 見ていない本線。why があれば操縦席はあるが読めない（版 1 のままなど）。 */
  unseen: { name: string; path: string; why?: string }[]
  live?: number
  errors: string[]
  /** パネル（Orca の右のサイドバー、前面の案件 1 つ）。 */
  panel?: boolean
  orcaZoom?: number
  allTotal?: number
}
export type { Theme }
type PolishState = { rev: number } & ({ state: 'running' } | { state: 'error'; reason: string } | { state: 'ready'; text: string; check?: import('./model.ts').DraftCheck; warning?: string; selected: 'original' | 'polished' })
export type Ui = {
  polish: Record<string, PolishState>
  /** 案件で絞る（root）。無ければ全案件。窓では案件のサイドバーで選んだ案件で、無ければ Orca の前面の案件に付いていく。 */
  filter?: string
  /** 窓の案件のサイドバーを開いているか（localStorage に覚える）。 */
  sideOpen?: boolean
  /** 開いている票（root#id）。 */
  sel?: string
  /** 操作のあとに自動で開いた票（root#id）。押していないのに開いたことを票の頭に出す。 */
  auto?: string
  /** 選んだ選択肢（root#id → option id）。 */
  picked: Record<string, string>
  /** 別の答えの書きかけ（root#id → 文）。 */
  other: Record<string, string>
  otherOpen: Record<string, boolean>
  /** 右の列の畳み（名前 → 開いているか）。 */
  open: Record<string, boolean>
  toast?: { text: string; until: number }
  /** 取り消せる操作（10 秒）。続けて決めても前の操作を猶予の間は戻せるよう、操作ごとに持つ。label は「送信済みにしました」など、to は届け先（担当・窓口）。 */
  undos: { root: string; opId: number; itemId: string; rev: number; label: string; title: string; to: string; until: number }[]
  memoFilter?: MemoFilter
  memoDraft?: Map<string, string>
  memoEdits?: Map<string, Memo & { saving?: boolean }>
  memoUndos?: { id: string; until: number }[]
  pane?: 'queue' | 'side' | 'memo'
  tab?: 'todo' | 'whole' | 'asks' | 'done' | 'memo'
  /** 窓の対応済みで開いている票（root#id）。要対応の sel と分けて持つ。 */
  doneSel?: string
  /** 窓の全体で右に詳細を出しているタスクの id。 */
  task?: string
  /** 窓の全体で右に詳細を出している見張る仕事（root#仕事の id）。タスクの詳細と入れ替わりに出す。 */
  watch?: string
  stream?: string
  thread?: string
  askAll?: boolean
  theme: Theme
  dark: boolean
  /** 窓からの質問の書きかけ（欄の鍵 → 文）。欄の鍵は <root>#whole・<root>#card:<id>・<root>#task:<id>・<root>#stream:<id>（新しい質問）と <root>#id:<質問 id>（続き）。 */
  askDraft: Record<string, string>
  /** 質問の前に判断の記録から引いた行（欄の鍵 → 引いた質問の文と当たり）。 */
  askHits: Record<string, { q: string; hits: RulingHit[] }>
  /** 送って答えを待っている質問（欄の鍵 → 送った時刻・文・質問 id・送った時点の答えの数・立てられなかった理由）。 */
  askWait: Record<string, AskWait>
  answerDraft?: Record<string, string>
  answering?: Record<string, { error?: string }>
  /** 窓の全体の右に「整理・棚卸し」の欄を出しているか。タスク・仕事・見張るの詳細と入れ替わりに出す。 */
  tidy?: boolean
  /** 選んでいる指示の種類（案件の root → TidyKind か free）。文と同じく案件ごとに持つ（別の案件で選んだ種類で送らない）。 */
  tidyKind?: Record<string, string>
  /** 先頭の行から開いた指示（op_id）。右の送った指示の一覧で、その指示に選んだ印を付ける。 */
  tidyOp?: number
  /** 整理・棚卸しの指示の書きかけ（案件の root → 文）。 */
  tidyDraft?: Record<string, string>
  /** 整理・棚卸しの指示を送っている案件（二度押しで 2 通送らない）。 */
  tidySending?: string
  /** 窓を前に見たときからの変化（追加 24）。描くたびに controller がブラウザの控えから作る。控えが無ければ無い。 */
  since?: Since
}
export type AskWait = { root: string; at: number; q: string; ask?: string; answers: number; error?: string }
/** 票の中身を描くのに要る、その案件の図。 */
export type VRow = Row & { v?: CockpitView }
export const newUi = (): Ui => ({ polish: {}, picked: {}, other: {}, otherOpen: {}, open: {}, undos: [], theme: 'auto', dark: false, askDraft: {}, askHits: {}, askWait: {} })

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
export const keyOf = (r: { root: string; card: { id: string } }) => `${r.root}#${r.card.id}`

export function boardsOf(views: CockpitView[], now: number): Board[] {
  return views
    .filter((v): v is CockpitView & { root: string; cockpit: NonNullable<CockpitView['cockpit']> } => !!v.root && !!v.cockpit)
    .map((v) => {
      const facts: OrcaFacts = { live: v.live, workers: v.workers, dispatches: v.dispatches, owners: v.owners, ownersStale: v.ownersStale, current: v.current, terminals: v.terminals, terminalsPartial: v.terminalsPartial, questions: v.questions, coordinating: v.coordinating }
      return { root: v.root, v, d: derive(v.cockpit, v.log, v.archive, v.root, facts, now, { utterances: v.utterances, returned: v.returned, firstSeen: v.firstSeen, taskSeen: v.taskSeen }) }
    })
}


/** リンクの種類の印。URL のドメインから決める。 */
export function linkKind(href: string): string {
  if (!/^https?:/i.test(href)) return 'ファイル'
  if (/github\.com\/.+\/pull\//.test(href)) return 'PR'
  if (/github\.com/.test(href)) return 'GitHub'
  if (/docs\.google|drive\.google/.test(href)) return 'Drive'
  if (/slack\.com/.test(href)) return 'Slack'
  if (/teams\.microsoft/.test(href)) return 'Teams'
  if (/sharepoint\.com/.test(href)) return 'SharePoint'
  return 'ページ'
}
const namesAdmin = (text: string) =>
  /admin@|管理者用/i.test(text.replace(/(?:admin@[a-z0-9._-]*|管理者用)\s*[はを]?\s*(?:使わない|使用しない|利用しない)/gi, ''))
/**
 * 管理者のログインで開く URL か。見るのは URL の中の指定・リンクの名前・カードの題・手作業の場所だけ。
 * 本文は見ない: 請求書の宛先や席の名前として admin@ に触れるだけのカードが多く、関係のないリンクまで開けなくなる。
 */
export function adminLink(href: string, card?: Card, label = ''): boolean {
  if (!isWebUrl(href)) return false
  let decoded = href
  try { decoded = decodeURIComponent(href) } catch { /* 壊れたエスケープでも生の指定は確認する。 */ }
  if (/admin@|管理者用/i.test(decoded)) return true
  if (href.includes('?') && [...new URLSearchParams(href.slice(href.indexOf('?') + 1)).values()].some((v) => /admin@/i.test(v))) return true
  const named = card?.links?.filter((l) => l.href === href).map((l) => l.label) ?? []
  return [label, card?.title, card?.manual?.where, ...named].some((t) => !!t && namesAdmin(t))
}

export const isWebUrl = (s: string) => /^https?:\/\//i.test(s)
/** 開いた知らせ。開く先は窓の外（Orca のエディタかブラウザ）で窓が変わらないので、押して開いたかを知らせる。label はボタンの語。 */
export function openedMessage(label: string, href: string, how?: string): string {
  const name = label.trim().replace(/を?開く$/, '')
  const what = !name || name === 'リンク' ? linkKind(href) : name
  return isWebUrl(href) && !how ? `「${what}」をブラウザで開きました` : `「${what}」を ${how ?? 'Orca'} で開きました`
}
/** 元の連絡を開く先。ほかの会話から届いた知らせの宛名（orca_session_id:…）は開く先ではないので出さない。 */
export const fromHref = (c: Pick<Card, 'from'>) => c.from?.href?.startsWith(CHAT_HANDLE) ? undefined : c.from?.href
export const linkBtn = (label: string, href: string) =>
  `<button class="lk" type="button" ${isWebUrl(href) ? `data-url="${esc(href)}"` : `data-file="${esc(href)}"`}><i>${esc(linkKind(href))}</i><span>${esc(label)}</span></button>`

/** 本文の URL と #123（リポジトリが 1 つのとき）を押せる形にし、「- 」の行を箇条にする。 */
/** タグ ｜ `囲み` ｜ コミット（範囲も） ｜ スラッシュと数字を含むブランチ ｜ snake_case ｜ ADR-12 のような ID。 */
const CODE = /(<[^>]+>)|`([^`<]+)`|\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}(?:\.\.[0-9a-f]{7,40})?\b|\b[A-Za-z][\w-]*\/[\w./-]*\d[\w./-]*|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[A-Z]{2,}-\d+\b/g

const monoPart = (m: string, tag?: string, quoted?: string) => (tag ? tag : `<span class="code">${quoted ?? m}</span>`)
/** HTML の中のコミット・ブランチ・識別子・ID を等幅にする（タグの中は触らない）。 */
export const mono = (html: string) => html.replace(CODE, monoPart)

const JA = String.raw`[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー々〆、。「」『』（）・：？！…]`
const GAP = new RegExp(String.raw`(?<=${JA}) (?=[A-Za-z0-9])|(?<=[A-Za-z0-9]) (?=${JA})`, 'gu')
const VOID = /^(br|hr|img|input|wbr|meta|link|source)$/
/**
 * 日本語と英数字のあいだの半角の空白 1 つを、表示の HTML の文の部分から除く（R85。帳簿は書き換えない。間隔は CSS の text-autospace が付ける）。
 * pre・code・kbd・textarea と class に code・cmd・msg・verb を持つ要素の中（コマンド・パス・コード・送る文面・手作業の場所と手順・入力中の文）と、タグの属性は触らない。
 */
export function tighten(html: string): string {
  // 属性の値の中の > でタグを切らない（引用符の中は読み飛ばす）。
  const parts = html.split(/(<(?:[^>"']|"[^"]*"|'[^']*')*>)/)
  const stack: boolean[] = []
  const skip: boolean[] = []
  for (let i = 0; i < parts.length; i++) {
    const t = parts[i]!
    if (i % 2 === 1) {
      const m = /^<(\/)?([a-zA-Z][\w-]*)/.exec(t)
      if (!m) continue
      if (m[1]) stack.pop()
      else if (!VOID.test(m[2]!.toLowerCase()) && !t.endsWith('/>')) stack.push(/^(pre|code|kbd|textarea|script|style)$/i.test(m[2]!) || /class="[^"]*\b(code|cmd|msg|verb)\b/.test(t))
    } else skip[i] = stack.some(Boolean)
  }
  // 境目の判定にはタグをまたいだ前後の 1 文字を使う（「工程 <span>2/5</span> 決める」の空白も詰める）。
  const chars = (i: number, dir: 1 | -1): string => {
    for (let j = i + 2 * dir; j >= 0 && j < parts.length; j += 2 * dir) if (parts[j]) return dir === 1 ? parts[j]![0]! : parts[j]!.slice(-1)
    return ''
  }
  for (let i = 0; i < parts.length; i += 2) {
    if (skip[i] || !parts[i]!.includes(' ')) continue
    const prev = chars(i, -1)
    const next = chars(i, 1)
    parts[i] = (prev + parts[i] + next).replace(GAP, '').slice(prev.length, next ? -next.length : undefined)
  }
  return parts.join('')
}

const RULINGS = /[（(]\s*R\d+(?:\s*[・、,，]\s*R\d+)*\s*[）)]/g
/**
 * 窓口が書いた説明の文（何のため・なぜ今・判断の材料など）から、判断の記録の番号の括弧（「（R46・R47）」）を除く。窓から開けない場所を指すため（info-needs Q2）。
 * HTML にする前の文にだけかける。送る文面・コマンド・引用の原文・対象・パス・リンクの値は帳簿のまま出す（「対象機種（R2）」を消すと、見た文と写す文が食い違う）。
 */
// 括弧の中で他の語と並んだ番号（「（21:40 の依頼、R79）」「（R79、21:40）」）は番号だけを除く。
const RULING_TAIL = /\s*[・、,，]\s*R\d+(?:\s*[・、,，]\s*R\d+)*(?=\s*[）)])/g
const RULING_HEAD = /(?<=[（(])\s*R\d+(?:\s*[・、,，]\s*R\d+)*\s*[・、,，]\s*/g
export const dropRulings = (text: string) => text.replace(RULINGS, '').replace(RULING_TAIL, '').replace(RULING_HEAD, '')
/** 説明の文を表示の形にする（判断の記録の番号を除いて esc）。 */
export const note = (text: string | undefined) => esc(text ? dropRulings(text) : text)
export const linkedNote = (text?: string, repo?: Repo) => text ? inlineRich(dropRulings(text), repo) : ''

export function inlineLink(url: string, label: string, standalone: boolean): string {
  if (standalone) return adminLink(url, undefined, label) ? esc(label) : `<a href="${esc(url)}" rel="noreferrer">${esc(label)}</a>`
  return `<button class="inl" type="button" data-url="${esc(url)}">${esc(label)}</button>`
}

// タグを作る前に切り分ける。URL の中の / や Markdown の置き換えの印をファイル名に含めない。
const TOKEN = new RegExp([
  /`[^`\n]+`/,
  /https?:\/\/[^\s<>"'`）)、。「」『』\uE000-\uE003]+/,
  /(?<=^|[\s「『（(、。：:"'\uE002])#\d+\b/,
  /(?:file:\/\/|~\/(?:orca-pages|drafts)\/|(?<=^|[\s「『（(、。：:"'\uE002])\/(?!\/))[^\s<>"'`）)、。「」『』\uE000-\uE003]+/,
  // フォルダの付かない名前（「手順書.md」「青葉 版の手順書.md」）は置き場所が分からず、押しても開けないのでリンクにしない。
  /(?<=^|[\s「『（(、。：:"'\uE002])[^\s:~<>"'`（()）、。「」『』/\uE000-\uE003]*\/[^\s:~<>"'`（()）、。「」『』\uE000-\uE003]+\.(?:html|md)(?::\d+)?(?![\w./])/
].map((re) => re.source).join('|'), 'gi')

export function inlineRich(s: string, repo?: Repo, standalone = false): string {
  let html = '', pos = 0
  for (const m of s.matchAll(TOKEN)) {
    // 日本語の助詞が直後に続くパスも、ファイル名の末尾までにする。
    const part = /^(?:\/|~\/|file:\/\/)/.test(m[0]) ? m[0].replace(/(\.(?:md|html))(?=[をにはでがとへも]).*$/i, '$1') : m[0]
    html += mono(esc(s.slice(pos, m.index)))
    pos = m.index + part.length
    if (part.startsWith('`')) html += mono(esc(part))
    else if (isWebUrl(part)) html += inlineLink(part, linkKind(part) === 'PR' ? 'PR' : 'リンク', standalone)
    else if (part.startsWith('#')) html += typeof repo === 'string' ? inlineLink(`https://github.com/${repo}/pull/${part.slice(1)}`, part, standalone) : esc(part)
    else html += standalone ? esc(part) : `<button class="inl" type="button" data-file="${esc(part)}">${esc(part)}</button>`
  }
  return html + mono(esc(s.slice(pos)))
}

export const loginNotice = (v: CockpitView | undefined, html: string) =>
  v?.noBrowserProfile && /data-url="https?:/i.test(html) ? '<p class="mut login">リンク先でログインを求められたら、窓口に知らせてください（この案件用のログインは未設定です）</p>' : ''

/** 本文。keep は対象など帳簿の値をそのまま見せる欄（判断の記録の番号を除かない）。 */
export function rich(text: string | undefined, repo?: Repo, keep = false): string {
  if (!text) return ''
  if (!keep) text = dropRulings(text)
  const inline = (s: string) => inlineRich(s, repo)
  const lines = text.split('\n')
  const out: string[] = []
  let list: string[] = []
  const flush = () => {
    if (list.length) out.push(`<ul>${list.map((l) => `<li>${inline(l)}</li>`).join('')}</ul>`)
    list = []
  }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!
    const fence = /^\s*(```|~~~)/.exec(l)
    if (fence) {
      flush()
      const start = ++i
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) i++
      out.push(`<pre>${esc(lines.slice(start, i).join('\n'))}</pre>`)
      continue
    }
    const m = /^\s*[-・]\s+(.*)$/.exec(l)
    if (m) list.push(m[1]!)
    else {
      flush()
      if (l.trim()) out.push(`<p>${inline(l)}</p>`)
    }
  }
  flush()
  return `<div class="rich">${out.join('')}</div>`
}

/**
 * 期限。赤は期限切れだけにし、24 時間以内は濃い無彩色にする（塗りの札にしない。R82・R91）。窓とパネルで同じ語と色にする。
 */
export function dueHtml(due: string | undefined, now: number): string {
  if (!due) return ''
  if (Number.isNaN(dueAt(due))) return `<span class="due">${esc(due)}</span>`
  return isOver(due, now) ? `<span class="due dover">期限切れ ${esc(nearDate(due, now))}</span>` : `<span class="due dnext${isHot(due, now) ? ' soon' : ''}">${esc(nearDate(due, now))} まで</span>`
}

export const ago = (iso: string | undefined, now: number) => {
  const t = iso ? Date.parse(iso) : NaN
  if (Number.isNaN(t)) return ''
  const m = Math.max(0, Math.round((now - t) / 60_000))
  return m < 60 ? `${m} 分` : m < 60 * 48 ? `${Math.round(m / 60)} 時間` : `${Math.round(m / 1440)} 日`
}

export const OWNER_STATE: Record<string, string> = { working: '作業中', blocked: '許可待ち', waiting: '入力待ち', done: '待機' }
/**
 * 担当の行。owners を渡す窓では、担当の端末かチャットを前に出すボタンにする（「チャット」「端末」の語だけでは押せるか分からない。Neon 追加 22）。
 * チャットは Orca がタブを前に出せないので、居場所の worktree が分かるときだけボタンにする。
 */
export function ownerHtml(o: OwnerRef, owners?: OwnerLive[] | false, same?: string): string {
  // 「端末」「チャット」の語は前に出せるときのボタンにだけ使い、押せない語として並べない（Neon 追加 23・初見 2 巡目）。
  const where = o.how === 'main' || owners === false ? '' : o.how === 'chat' ? 'チャット' : '端末'
  const wt = o.how === 'chat' && o.session && owners ? owners.find((x) => x.session === o.session)?.worktree : undefined
  const open = owners && (o.how === 'terminal' ? !!o.terminal : !!wt)
    ? `<button type="button" class="act" data-term="${esc(o.how === 'terminal' ? o.terminal : '')}" data-wt="${esc(wt ?? '')}" data-who="${esc(`${o.title}の担当`)}">${where}を開く</button>`
    : ''
  // 役割・名前・状態・操作の順（全体のタスクの進め手の行と同じ。Neon 追加 23）。
  // 担当の名前が仕事の名前と同じなら名前を重ねない（初見 2 巡目 3）。
  const name = o.title === same ? '' : `<b>${esc(o.title)}</b>`
  const state = o.state ? `<span>${OWNER_STATE[o.state] ?? esc(o.state)}</span>` : ''
  if (!name && !state && !open) return ''
  return `<span class="owner"><span>担当</span>${name}${state}${open}</span>`
}

/** 閉じた票に出す 1 行（HTML）。開くまで中身を読まなくても何の票かが分かるように。 */
function peek(c: Card, now: number): string {
  const pl = (label: string | undefined, text: string | undefined) => `${label ? `<b class="pl">${esc(label)}</b>` : ''}${esc(text ?? '')}`
  switch (c.kind) {
    case 'inbox': return pl(c.from?.who, c.asked)
    case 'send': return c.draft ? pl('宛先', c.draft.to) : ''
    case 'decide': {
      const rec = c.options?.find((o) => o.recommended)
      return rec ? pl('おすすめ', rec.label) : esc(c.purpose ?? '')
    }
    case 'review': return esc(c.look_for?.[0] ?? c.purpose ?? '')
    case 'permit': return isNewCard(c) ? esc(c.manual?.why_human ?? c.situation?.ask) : c.manual?.command ? `<span class="code">${esc(c.manual.command)}</span>` : esc(c.target && c.target !== c.title ? c.target : c.effect ?? '')
    case 'stuck': return isNewCard(c) ? esc(c.situation?.problem) : sp([esc(c.answerable ? '答えれば進む' : '私では直せない'), c.since && esc(`止まって ${ago(c.since, now)}`)])
    case 'consult': return esc(c.issue ?? '')
    case 'talk': return esc(c.next ?? c.last?.text ?? '')
    case 'report': return esc(c.done?.map((d) => d.what).join(' / ') ?? '')
  }
}

/** 補足の並び。「・」で繋がず、余白で区切る（html を受ける）。 */
export const sp = (xs: (string | false | undefined)[]) => xs.filter(Boolean).map((x) => `<span class="pt">${x}</span>`).join('')

/** 欄を外して読めた知らせ（1 枚のカードの書き間違い）か。読めない・繋がらない知らせと分ける。 */
export const isSoft = (e: string) => /その欄を(外して|出さずに)/.test(e)
/**
 * 窓口の仕事（30 分を過ぎた帳簿の未記入・発言の仕分けと、欄の形の違い）は、1 件ずつ並べず種類ごとの件数の 1 行にする（追加 32）。
 * 深田さんが片付けるものではなく、窓口には checks と状態の CLI で名指しが届くため。
 */
export function choresHtml(gaps: Gap[], soft: number, cls: string): string {
  const n = (kind: Gap['kind']) => gaps.filter((g) => g.kind === kind).length
  const late = [n('utterance') && `発言の仕分け ${n('utterance')} 件`, n('card') && `カードの記入 ${n('card')} 件`, n('request') && `依頼の記入 ${n('request')} 件`].filter(Boolean).join('・')
  const parts = [late && `${late}（30 分超過）`, soft && `帳簿の形式不備 ${soft} 件`].filter(Boolean)
  return parts.length ? `<div class="${cls}" role="status"><b>窓口の未処理</b>${esc(parts.join('・'))}<span class="by">窓口が対応します（操作は不要）</span></div>` : ''
}

export const fld = (label: string, html: string) => (html ? `<div class="fld"><span class="lb">${esc(label)}</span><div>${html}</div></div>` : '')

// 先に選んでおくのは決めるだけ。許す・詰まりは戻せない操作を含むので、利用者が選ぶまで押せない。
export const chosenOption = (r: Row, ui: Ui): string | undefined =>
  ui.picked[keyOf(r)] ?? (r.card.kind === 'decide' ? r.card.options?.find((o) => o.recommended)?.id : undefined)

export function optionsHtml(r: Row, ui: Ui): string {
  const c = r.card
  if (!c.options?.length) return ''
  const cur = chosenOption(r, ui)
  const k = keyOf(r)
  return `<div class="opts" role="radiogroup" aria-label="選択肢">${c.options.map((o, n) =>
    `<button class="opt" type="button" role="radio" aria-checked="${cur === o.id}" data-pick="${esc(o.id)}" data-key="${esc(k)}">
      <span class="key">${n + 1}</span><span><span class="lbl">${esc(o.label)}</span>${o.recommended ? '<span class="rec">おすすめ</span>' : ''}${o.example ? `<span class="ex">${esc(o.example)}</span>` : ''}</span></button>`
  ).join('')}</div>`
}

export function otherHtml(r: Row, ui: Ui): string {
  const k = keyOf(r)
  if (!ui.otherOpen[k]) return ''
  const text = ui.other[k] ?? ''
  // 停止の「別の回答」だけは答えとして決める。ほかの種類は担当への直し（本文つきの協議。R115 の「直しを伝える」）。
  const label = r.card.kind === 'stuck' ? '別の回答' : '担当に伝える内容'
  return `<div class="other fld"><label class="lb" for="other-${esc(k)}">${label}</label>
    <textarea id="other-${esc(k)}" data-other="${esc(k)}" maxlength="${TEXT_MAX + 200}">${esc(text)}</textarea>
    <span class="cnt">あと ${TEXT_MAX - text.length} 字</span></div>`
}

/** 手作業の頼み。どこで → 打つコマンド（写すボタンつき）→ 手順 → 済ませたあと窓口が確かめること。 */
export function manualHtml(r: Row): string {
  const m = r.card.manual!
  return [
    // どこで・手順は利用者がそのまま打つ・開く値なので、表示で空白を詰めない（verb）。
    fld('どこで', m.where ? `<div class="verb">${esc(m.where)}</div>` : ''),
    m.targets ? `<table class="grid targets verb"><thead><tr>${m.targets.columns.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${m.targets.rows.map((row) => `<tr>${row.map((x, i) => `<td><b class="narrow">${esc(m.targets!.columns[i])}</b>${inlineRich(x, r.card.repo)}</td>`).join('')}</tr>`).join('')}</tbody></table>` : '',
    m.command ? `<div class="fld"><span class="lb">打つコマンド</span><div class="cmd"><pre class="msg code">${esc(m.command)}</pre><button class="btn" type="button" data-act="copycmd" data-key="${esc(keyOf(r))}">コピー</button></div></div>` : '',
    m.steps?.length ? fld('手順', `<ol class="rich verb">${m.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`) : '',
    fld('済ませたあと', esc(m.check))
  ].join('')
}

/** いきさつ・比較・図・原文。パネルは「背景と比較」に畳み、窓は「詳しく」に入れる。 */
export function backgroundParts(r: Row, svg: (raw: string) => string, figures: Record<string, string>): string[] {
  const c = r.card
  const parts: string[] = []
  if (c.background) parts.push(fld('いきさつ', `${rich(c.background.text, c.repo)}${c.background.quote ? `<div class="quote">${esc(c.background.quote)}${c.background.date ? `（${esc(fmtDate(c.background.date))}）` : ''}</div>` : ''}`))
  if (c.compare && typeof c.compare !== 'string')
    parts.push(fld('選んだら起きること', `<div class="tblwrap"><table class="cmp"><tr>${c.compare.columns.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${c.compare.rows.map((row) => `<tr>${row.map((x) => `<td>${esc(x)}</td>`).join('')}</tr>`).join('')}</table></div>`))
  const fig = c.figure ?? (typeof c.compare === 'string' ? c.compare : undefined)
  if (fig && figures[fig]) parts.push(`<div class="fig">${svg(figures[fig]!)}</div>`)
  // 送信前の相手の発言は本文の上に出すので重ねない。
  if (c.quote && c.kind !== 'send') parts.push(fld('原文', `<div class="quote">${esc(c.quote)}</div>`))
  return parts
}

function detailsHtml(r: Row, ui: Ui, svg: (raw: string) => string, figures: Record<string, string>): string {
  const c = r.card
  // 判断の材料の残り（これは何かは選択肢の前に出したので重ねない）も畳む。開いた票が操作の帯の下に長く続かないように（窓の「詳細」と同じ。Neon 初見 2 巡目）。
  const ctx = c.kind === 'decide' && c.context && CONTEXT_FIELDS.some(([k]) => k !== 'what' && c.context?.[k])
    ? `<dl class="ctx">${CONTEXT_FIELDS.filter(([k]) => k !== 'what' && c.context?.[k]).map(([k, l]) => `<dt>${esc(l)}</dt><dd>${rich(c.context![k], c.repo)}</dd>`).join('')}</dl>`
    : ''
  const parts = [ctx, ...backgroundParts(r, svg, figures),
    fld('依頼の原文', c.request ? `<div class="quote verb">${esc(c.request)}</div>` : ''),
    fld('確認した結果', c.evidence?.length ? `<ul class="rich">${c.evidence.map((x) => `<li>${inlineRich(x, c.repo)}</li>`).join('')}</ul>` : '')
  ].filter(Boolean)
  if (!parts.length) return ''
  // 開閉を ui.open に残す（1 分ごとの描き直しで、読んでいる途中に閉じないように）。
  const key = `more:${keyOf(r)}`
  return `<details class="more" data-fold="${esc(key)}"${ui.open[key] ? ' open' : ''}><summary>根拠・原文</summary><div>${parts.join('')}</div></details>`
}

/**
 * 見てほしい点。「1 …」と番号を書いた項目は番号付きの一覧にし（印と番号を二重にしない）、番号の無い項目（返し方の説明など）は一覧の下に添える。
 */
export function points(xs: string[] | undefined): string {
  if (!xs?.length) return ''
  const NUM = /^\s*(\d+)(?:[\s.．、)）]\s*|(?=[「『（(]))/
  if (Number(NUM.exec(xs[0]!)?.[1]) !== 1) return `<ol class="rich">${xs.map((x) => `<li>${linkedNote(x)}</li>`).join('')}</ol>`
  // 番号は 1 から順に続くものだけを番号と読む（「6 点ともおすすめなら」のような文の頭の数字を拾わない）。
  let next = 1
  const isNum = xs.map((x) => Number(NUM.exec(x)?.[1]) === next && ++next > 0)
  const num = xs.filter((_, i) => isNum[i])
  const rest = xs.filter((_, i) => !isNum[i])
  return `<ol class="rich">${num.map((x) => `<li value="${NUM.exec(x)![1]}">${linkedNote(x.replace(NUM, ''))}</li>`).join('')}</ol>${rest.map((x) => `<p class="mut">${linkedNote(x)}</p>`).join('')}`
}

/** 同じ行を、枠が狭いときには上から順に読む。選択は行、確定は末尾で行う。 */
function comparison(r: Row, ui: Ui): string {
  const c = r.card
  if (!c.options?.length) return ''
  const k = keyOf(r)
  const active = r.status !== 'closed' && r.status !== 'waiting'
  const cur = chosenOption(r, ui)
  const attrs = `data-key="${esc(k)}"`
  const rows = c.options.map((o, i) => {
    const name = `案${i + 1}　${esc(o.label)}${o.recommended ? '<strong>おすすめ</strong>' : ''}`
    const pick = active ? ` data-pick="${esc(o.id)}" ${attrs}` : ''
    return `<tr${pick}><th scope="row">${active ? `<button type="button" aria-pressed="${cur === o.id}">${name}</button>` : name}</th>
      <td><b class="narrow">どうなるか</b>${linkedNote(o.what_happens, c.repo)}</td>
      <td><b class="narrow">良い点</b>${linkedNote(o.pros, c.repo)}</td>
      <td><b class="narrow">リスク・手間</b>${linkedNote(o.risk_and_effort, c.repo)}</td></tr>`
  })
  return `<table class="grid choices"><thead><tr><th>案${active ? '（押して選択）' : ''}</th><th>選ぶとどうなるか</th><th>良い点</th><th>リスクと手間</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
}

function situation(c: Card): string {
  const permit = c.kind === 'permit'
  const s = c.situation
  return `<div class="situation">${fld('前の決定', linkedNote(s?.prior, c.repo))}${fld(permit ? '何の作業中か' : '起きた問題', linkedNote(s?.problem, c.repo))}${fld(permit ? '許可が要る理由' : '決めること', linkedNote(s?.ask, c.repo))}</div>`
}

function reportHtml(r: Row): string {
  const c = r.card
  const rows = (c.done ?? []).map((d) => {
    const undo = d.undo?.trim()
    const canUndo = undo && !/^(?:なし|無し|ない|不要)[。.]?$/.test(undo)
    return `<tr><th scope="row">${inlineRich(d.what, c.repo)}</th><td>${linkedNote(d.why, c.repo)}</td><td>${canUndo ? inlineRich(undo, c.repo) : ''}</td></tr>`
  })
  return `<table class="grid done-list"><thead><tr><th>やったこと</th><th>選んだ理由</th><th>戻し方</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
}

/** パネルと窓で同じ判断材料を同じ順に出す。前の形の判断・許可・停止と next の無い確認は各画面の従来の表示を使う。 */
export function cardContent(r: VRow, ui: Ui, svg: (raw: string) => string): { first: string; more: string } | undefined {
  const c = r.card
  const m = c.manual
  const list = (xs?: string[]) => xs?.length ? `<ul class="rich">${xs.map((x) => `<li>${linkedNote(x, c.repo)}</li>`).join('')}</ul>` : ''
  const purpose = fld('何のため', linkedNote(c.purpose, c.repo))
  const first: string[] = []
  const more: string[] = []
  switch (c.kind) {
    case 'permit':
    case 'decide':
      if (!isNewCard(c)) return
      if (c.kind === 'permit' && m) {
        first.push(fld('人の手が要る理由', linkedNote(m.why_human, c.repo)), fld('終わると進むこと', linkedNote(c.purpose, c.repo)))
        if (r.step) first.push(`<b>${esc(r.step)}</b>`)
        first.push(`<div class="timing"><b>所要時間　${esc(m.time)}</b>${m.hold ? `<strong>操作後　${esc(m.hold)}</strong>` : ''}</div>`, manualHtml(r))
      } else {
        first.push(situation(c))
        if (c.kind === 'permit') first.push(`<table class="grid impact"><tbody>
          <tr><th scope="row">実行すること</th><td>${rich(c.target, c.repo, true)}</td></tr>
          <tr><th scope="row">影響範囲と増える権限</th><td>${rich(c.effect, c.repo)}</td></tr>
          <tr><th scope="row">戻し方</th><td>${linkedNote(c.undo, c.repo)}</td></tr></tbody></table>`)
        first.push(comparison(r, ui))
      }
      break
    case 'review':
      if (!c.next) return
      first.push(purpose, fld('承認のあと', linkedNote(c.next, c.repo)))
      if (c.href || c.diff) first.push(`<div class="links main">${c.href ? linkBtn('白紙で成果物を開く', c.href) : ''}${c.diff ? linkBtn('差分を開く', c.diff) : ''}</div>`)
      first.push(fld('確認してほしい点', points(c.look_for)), sampleHtml(r, ui))
      more.push(fld('確認した結果', list(c.evidence)))
      break
    case 'send':
      first.push(purpose, c.quote ? fld('相手の発言', `<div class="quote verb">${esc(c.quote)}</div>`) : '')
      if (m) first.push(manualHtml(r))
      first.push(optionsHtml(r, ui))
      break
    case 'stuck':
      if (!isNewCard(c)) return
      first.push(fld('止まった原因', linkedNote(c.situation?.problem, c.repo)), fld('再開するには', linkedNote(c.unblock, c.repo)), m ? manualHtml(r) : optionsHtml(r, ui))
      if (c.reason) more.push(fld('停止の原文', `<div class="quote code">${esc(c.reason)}</div>`))
      break
    case 'consult':
      first.push(fld('論点', linkedNote(c.issue, c.repo)), fld('担当の今の考え', rich(c.stance, c.repo)))
      if (c.href) first.push(`<div class="links main">${linkBtn('たたき台を開く', c.href)}</div>`)
      first.push(fld('分かっていること', list(c.known)), fld('話して決めたいこと', list(c.undecided)))
      break
    case 'report':
      first.push(reportHtml(r))
      break
    default: return
  }
  const d = c.draft
  if (d && c.kind !== 'review') {
    first.push(fld('宛先', `<b class="verb">${esc(d.to)}</b>`), fld('経路', esc(d.via)),
      fld('添付ファイル', d.attachments?.map((x) => `<strong class="verb">${esc(x)}</strong>`).join('<br>') ?? ''),
      fld('送る文面', draftText(r, ui)), lintHtml(r, ui))
  }
  if (c.elements?.length) first.push(fld('承認する要素', `<ol class="rich">${c.elements.map((e) => `<li value="${e.n}">${mono(esc(e.text))}</li>`).join('')}</ol>`))
  first.push(fld('返事が無いとき', linkedNote(c.fallback, c.repo)))
  if (c.request) more.push(fld('依頼の原文', `<div class="quote verb">${esc(c.request)}</div>`))
  const sources = c.kind === 'decide' || c.kind === 'permit' ? { ...r, card: { ...c, compare: undefined } } : r
  more.push(fld('なぜ今', rich(c.why, c.repo)), ...backgroundParts(sources, svg, r.v?.figures ?? {}))
  const links = [
    fromHref(c) && linkBtn('元の連絡', fromHref(c)!), d?.href && linkBtn('元のスレッド', d.href),
    c.href && c.kind !== 'review' && c.kind !== 'consult' && linkBtn('開く', c.href),
    c.diff && c.kind !== 'review' && linkBtn('差分', c.diff),
    ...(c.links ?? []).map((l) => linkBtn(l.label, l.href))
  ].filter(Boolean)
  if (links.length) more.push(`<div class="links">${links.join('')}</div>`)
  return { first: `<div class="materials">${first.join('')}</div>`, more: more.join('') }
}

export function standbyHtml(boards: Board[], ui: Ui): string {
  const waiting = boards.flatMap((b) => b.d.standby.map(({ card }) => {
    const before = b.v.cockpit!.cards.find((x) => x.id === card.after_card)
    return `<li><b>${esc(card.title)}</b><div>〈${esc(before?.title)}〉が済んだら出ます</div></li>`
  }))
  return waiting.length ? `<details class="standby" data-fold="standby"${ui.open.standby ? ' open' : ''}><summary>順番待ち ${waiting.length}</summary><ul>${waiting.join('')}</ul></details>` : ''
}

export const excerptHtml = (r: Row) => r.excerpt ? `<span class="excerpt">${esc(r.excerpt)}</span>` : ''

function bodyHtml(r: VRow, ui: Ui, now: number, svg: (raw: string) => string, figures: Record<string, string>): string {
  const c = r.card
  const content = cardContent(r, ui, svg)
  if (content) {
    const key = `more:${keyOf(r)}`
    const more = content.more ? `<details class="more" data-fold="${esc(key)}"${ui.open[key] ? ' open' : ''}><summary>根拠・原文</summary><div>${content.more}</div></details>` : ''
    const fix = r.fix || r.fixed ? fld('依頼した修正', `<div class="quote">${esc(r.fix ?? r.fixed)}</div>`) : ''
    return content.first + fix + more + loginNotice(r.v, content.first + more) + ownerHtml(r.owner, undefined, r.stream?.title) + otherHtml(r, ui)
  }
  const parts: string[] = []
  // 何のためも、ほかの欄と同じ小見出しと値の形にする（Neon 初見 2 巡目の任意）。
  if (c.manual?.why_human) parts.push(fld('人の手が要る理由', linkedNote(c.manual.why_human, c.repo)))
  if (c.purpose) parts.push(fld(c.manual ? '終わると進むこと' : '何のため', linkedNote(c.purpose, c.repo)))
  switch (c.kind) {
    case 'inbox':
      if (c.from) parts.push(fld('届いた連絡', `<span class="sp">${sp([esc(c.from.who), c.from.via && esc(c.from.via), c.from.at && esc(fmtDate(c.from.at))])}</span>`))
      parts.push(fld('聞かれていること', esc(c.asked)), fld('振り分け', esc(c.routed)))
      if (c.reply) parts.push(fld('返事', c.reply === 'needed' ? '要る（担当が下書きを作成する）' : '要らない'))
      break
    case 'decide':
      if (c.context?.what) parts.push(fld('これは何か', rich(c.context.what, c.repo)))
      if (c.why) parts.push(fld('なぜ今決めるか', rich(c.why, c.repo)))
      parts.push(optionsHtml(r, ui))
      if (c.draft) parts.push(`<div class="fld"><span class="lb">送る文面</span><div class="msg-to">宛先 <b>${esc(c.draft.to)}</b></div>${draftText(r, ui)}</div>`)
      break
    case 'review':
      if (c.look_for?.length) parts.push(fld('確認してほしい点', `<ul class="rich">${c.look_for.map((x) => `<li>${linkedNote(x, c.repo)}</li>`).join('')}</ul>`))
      parts.push(sampleHtml(r, ui))
      if (r.fix || r.fixed) parts.push(fld('依頼した修正', `<div class="quote">${esc(r.fix ?? r.fixed)}</div>`))
      break
    case 'permit':
      if (c.manual) {
        if (r.step) parts.push(`<b>${esc(r.step)}</b>`)
        parts.push(fld('所要時間', esc(c.manual.time)), manualHtml(r))
        break
      }
      // 版 2 の許可は対象と影響を判断の材料（context）に書いたものがある。必須の判定と同じ選び方で出す。
      parts.push(fld('影響', rich(permitEffect(c), c.repo)), fld('対象', rich(permitTarget(c), c.repo, true)), fld('戻し方', esc(c.undo)))
      parts.push(optionsHtml(r, ui))
      break
    case 'stuck':
      parts.push(fld('理由', c.reason ? `<div class="quote code">${esc(c.reason)}</div>` : ''))
      if (c.since) parts.push(fld('止まってから', `${ago(c.since, now)}（${esc(fmtDate(c.since))}）`))
      parts.push(fld('私が答えれば進むか', `${c.answerable ? '進む' : '私では直せない'}${c.unblock ? `。${esc(c.unblock)}` : ''}`))
      parts.push(optionsHtml(r, ui))
      break
    case 'talk':
      if (c.last) parts.push(fld('最後のやり取り', `<div class="quote">${esc(c.last.text)}</div>${c.last.at ? `<span class="mut">${esc(fmtDate(c.last.at))}</span>` : ''}`))
      parts.push(fld('次', linkedNote(c.next, c.repo)))
      break
  }
  const links = [
    ...(fromHref(c) ? [{ label: '元の連絡', href: fromHref(c)! }] : []),
    ...(c.draft?.href ? [{ label: '元のスレッド', href: c.draft.href }] : []),
    ...(c.href ? [{ label: c.kind === 'review' ? '成果物' : '開く', href: c.href }] : []),
    ...(c.diff ? [{ label: '差分', href: c.diff }] : []),
    ...(c.links ?? [])
  ]
  if (links.length) parts.push(`<div class="links">${links.map((l) => linkBtn(l.label, l.href)).join('')}</div>`)
  parts.push(fld('返事が無いとき', linkedNote(c.fallback, c.repo)), detailsHtml(r, ui, svg, figures))
  parts.push(loginNotice(r.v, parts.join('')))
  parts.push(`<div>${ownerHtml(r.owner, undefined, r.stream?.title)}</div>`)
  parts.push(otherHtml(r, ui))
  return parts.filter(Boolean).join('')
}

/**
 * 見てのカードの、宛先ごとの書式でコピーする見本（追加 25）。貼って崩れないかを深田さんが確かめるためのもので、
 * 変換は送る前のコピーと同じ clip-draft を使う（controller.ts の copyas）。
 */
export function sampleHtml(r: VRow, ui: Ui): string {
  const d = r.card.draft
  if (r.card.kind !== 'review' || !d) return ''
  const k = esc(keyOf(r))
  const btns = DRAFT_FORMATS.map((f) => `<button class="btn" type="button" data-act="copyas" data-format="${f}" data-key="${k}">${FORMAT_LABEL[f]}の書式でコピー</button>`).join('')
  return `<div class="fld"><span class="lb">コピーの見本（元の文）</span><div class="msg-to"><span class="sp">${sp([`宛先 <b>${esc(d.to)}</b>`, d.via && esc(d.via)])}</span></div>${draftText(r, ui)}${lintHtml(r, ui)}<div class="links">${btns}</div></div>`
}

/** 文面の書式の確認で止めた理由（違反の行と直し方・確認できない理由）。コピーのボタンと同じ所に出す（controller.ts の copyBlock と同じ結果を見る）。 */
export function selectedCheck(r: VRow, ui?: Ui) {
  const p = ui?.polish[keyOf(r)]
  return p?.state === 'ready' && p.rev === r.card.rev && p.selected === 'polished' ? p.check : r.v?.drafts?.[r.card.id]
}

export function lintHtml(r: VRow, ui?: Ui): string {
  const d = r.card.draft
  const f = d && draftFormat(d)
  const chk = f ? selectedCheck(r, ui) : undefined
  if (!f || !chk || chk.format !== f) return ''
  const box = (head: string, rows: string[]) => `<div class="notes warn" role="status"><b>${head}</b>${rows.map((x) => `<div>${x}</div>`).join('')}</div>`
  if ('error' in chk) return box('書式の確認（確認できないのでコピーしない）', [esc(chk.error)])
  return chk.violations.length ? box(`書式の確認（${FORMAT_LABEL[f]}の書式に合わない行があるのでコピーしない）`, chk.violations.map((v) => `${v.line} 行目「${esc(v.text)}」: ${esc(v.fix)}（${esc(v.rule)}）`)) : ''
}

/** 送る前の「送った」のボタンの名前（コピーのあとの知らせもこれを案内する）。 */
/** 直しを頼んだ操作の名前。直した版は私の番に戻るので、知らせの文を変える。 */
export const FIX_SENT = '直しを伝えました'
export const SENT_LABEL = '送信済みにする'

export type RowSource = 'card' | 'agent' | 'ask' | 'dispatch' | 'cowork'
export const rowSource = (id: string): RowSource =>
  id.startsWith(COWORK_ID) ? 'cowork' : id.startsWith('#agent:') ? 'agent' : id.startsWith('#ask:') ? 'ask' : id.startsWith('#dispatch:') ? 'dispatch' : 'card'
/**
 * dismiss は /api/op（帳簿に無い行で受けるのは済ませただけ）。
 * talk は帳簿のカードなら /api/talk のカード、dispatch の行は /api/talk の仕事（stream。パネルには仕事の協議の口が無いので窓だけ）。
 */
export const ROW_ACTS: Record<RowSource, readonly string[]> = {
  card: ['accept', 'decide', 'other', 'sent', 'skip', 'delegate', 'ack', 'revert', 'talk', 'copy', 'polish', 'version', 'copyas', 'copycmd', 'url', 'undo'],
  agent: ['focus', 'answer', 'dismiss', 'undo'],
  ask: ['focus', 'answer', 'dismiss', 'undo'],
  cowork: ['focus', 'answer'],
  dispatch: ['talk', 'dismiss', 'undo']
}
export const talkVia = (r: Pick<Row, 'card' | 'agent'>): 'focus' | 'card' | 'stream' | undefined =>
  r.agent ? 'focus' : rowSource(r.card.id) === 'card' ? 'card' : rowSource(r.card.id) === 'dispatch' && r.card.stream ? 'stream' : undefined

/** 種類ごとの返答のボタン。押すと data-act の操作になる（controller.ts）。 */
export function actsHtml(r: Row, ui: Ui, win = false): string {
  const c = r.card
  const k = esc(keyOf(r))
  const b = (act: string, label: string, cls = '', extra = '') => `<button class="btn ${cls}" type="button" data-act="${act}" data-key="${k}" ${extra}>${esc(label)}</button>`
  // 窓は話す相手で名前を変える（担当の無い仕事のカードは窓口と話す）。
  const talk = (label = win && r.owner.how === 'main' ? '窓口と協議' : '担当と協議') => b('talk', label, c.kind === 'inbox' || c.kind === 'talk' || (c.kind === 'stuck' && !c.options?.length && !ui.otherOpen[keyOf(r)]) ? 'pri' : 'talk')
  const picked = chosenOption(r, ui)
  const otherOpen = ui.otherOpen[keyOf(r)]
  const otherText = otherOpen && (ui.other[keyOf(r)] ?? '').trim()
  const decideLabel = otherOpen ? (c.kind === 'stuck' ? '別の回答で決定' : '伝える') : !picked ? '選択肢を選択' : `${c.options?.find((o) => o.id === picked)?.label ?? picked}で決める`
  const ready = otherOpen ? otherText : picked
  const wide = !otherOpen && (c.kind === 'decide' || c.kind === 'permit') && isNewCard(c)
  const decideBtn = c.options?.length || otherOpen ? b('decide', decideLabel, wide ? 'pri wide-choice' : 'pri', ready ? '' : 'disabled') : ''
  const other = b('other', otherOpen ? '別の回答を閉じる' : '別の回答', 'quiet')
  // 「直しを伝える」（R115）: 書いた文を担当に届け（直し待ちになる）、担当と話す画面も開ける。欄を開いているあいだは、伝える・話す・やめるだけを出す。
  const fix = otherOpen ? [decideBtn, talk('チャットで話す'), b('other', 'やめる', 'quiet')] : [b('other', '直しを伝える')]
  let btns: string[]
  // Orca から作った詰まり: 開いて直し、直したら「済ませた」で隠す（同じ失敗のあいだ。次に止まればまた出る）。
  const dismiss = dismissable(c) ? [b('dismiss', '対応済みにする', '', 'title="同じ停止のあいだは隠す。次に止まったときはまた出る"')] : []
  // orchestration の question の行は、聞かれた側（窓口か担当）を開く。
  const whose = c.id.startsWith('#ask:') || c.id.startsWith(COWORK_ID) ? (r.owner.how === 'main' ? '窓口の' : '担当の') : ''
  const via = talkVia(r)
  if (r.agent) btns = [b('focus', `${whose}${r.agent.chat ? 'チャット' : '端末'}を開く`, 'pri'), ...dismiss]
  else if (rowSource(c.id) !== 'card') btns = [...(via === 'stream' && win ? [talk(r.owner.how === 'main' ? '窓口と話す' : '担当と話す')] : []), ...dismiss]
  else switch (c.kind) {
    case 'inbox': btns = [talk(), b('skip', '返信不要'), ...(fromHref(c) ? [b('url', '元の連絡を開く', 'quiet', `data-url="${esc(fromHref(c)!)}"`)] : [])]; break
    case 'send': {
      const copy = c.draft && draftFormat(c.draft) === 'line' ? 'LINE用の本文をコピー' : '本文をコピー'
      btns = otherOpen ? fix : [b('copy', c.draft?.href ? 'コピーしてスレッドを開く' : copy, 'pri'), b('sent', SENT_LABEL), ...fix, b('skip', '送信しない', 'quiet'), ...(c.options?.length ? [decideBtn] : [])]
      break
    }
    case 'decide': btns = otherOpen ? fix : [decideBtn, ...fix]; break
    case 'review': btns = otherOpen ? fix : [b('accept', '承認', 'pri'), ...fix]; break
    case 'permit': btns = otherOpen ? fix : c.manual ? [b('sent', '対応済みにする', 'pri'), ...fix]
      : c.options?.length ? [decideBtn, ...fix] : [b('accept', '許可', 'pri'), b('delegate', `${c.scope ? `この案件の ${c.scope} は` : 'この案件では'}一任する`), ...fix, b('skip', '却下', 'quiet')]; break
    case 'stuck': btns = [...(decideBtn ? [decideBtn] : []), talk(c.options?.length ? '担当と協議' : '担当を開く'), ...dismiss, ...(dismiss.length ? [] : [other])]; break
    case 'consult': btns = [b('talk', '担当と話す', 'pri')]; break
    case 'talk': btns = [talk('協議を続ける')]; break
    case 'report': {
      const revert = (c.done ?? []).flatMap((d, n) => d.undo?.trim() && !/^(?:なし|無し|ない|不要)[。.]?$/.test(d.undo.trim())
        ? [b('revert', `${n + 1}件目を戻させる`, 'quiet', `data-target="${n}"`)] : [])
      btns = [b('ack', '既読にする', 'pri'), talk(), ...revert]
      break
    }
  }
  if (c.draft && r.status === 'mine' && !otherOpen) {
    const running = ui.polish[keyOf(r)]?.state === 'running'
    btns.push(b('polish', running ? '整えています…' : 'Neonで言い回しを整える', 'quiet', running ? 'disabled' : ''))
  }
  // 片付いた・顧客待ちの票には、片付ける操作を出さない（開いて読み返すだけ）。
  if (r.status === 'closed' || r.status === 'waiting') btns = btns.filter((x) => x.includes('data-act="url"'))
  if (r.status !== 'mine' && c.kind !== 'talk') btns = btns.filter((x) => !x.includes('data-act="talk"')).concat(talk('協議を続ける'))
  // 期限切れの undo は controller の tick が ui.undos から外すので、ここでは until を見ない。
  const u = ui.undos.find((x) => x.root === r.root && x.itemId === c.id && x.rev === c.rev)
  if (u) btns = [`<button class="btn" type="button" data-act="undo" data-op="${u.opId}" data-root="${esc(u.root)}" title="${esc(u.label)}">この操作を元に戻す</button>`, ...btns]
  const hint = c.options?.length && !otherOpen && btns.some((x) => x.includes('data-act="decide"')) ? `<span class="hint"><kbd>1</kbd>〜<kbd>${Math.min(9, c.options.length)}</kbd> で選び <kbd>Enter</kbd></span>` : ''
  const step = c.kind === 'send' && c.draft && !win && !otherOpen && r.status === 'mine' ? `<p class="mut step">コピーして送ったあとに「${SENT_LABEL}」を押します</p>` : ''
  return `${step}<div class="acts">${btns.join('')}${hint}</div>`
}

/**
 * 要対応の行に出す ID（R67・追加 40）。深田さんが質問で「d21 が〜」と打てるように。帳簿のカードはカードの id、
 * 一緒に作る仕事の行は仕事の id（tasks にはその仕事の済んでいないタスクが全部入り、先頭が今の話とは限らない）。
 * ほかの Orca から作った行（止まった問いなど）は指すタスク。タスクの無い問いは出さない（仕事の id では問いを指せない）。
 */
export const rowId = (r: Pick<Row, 'card'>): string | undefined =>
  r.card.id.startsWith(COWORK_ID) ? r.card.stream : r.card.id.startsWith('#') ? r.card.tasks?.[0] : r.card.id
export const rowIdHtml = (r: Pick<Row, 'card'>) => {
  const id = rowId(r)
  // 「番号」を添えて、隣の時刻（期限切れ 10:12 など）と読み違えないようにする（初見の目）。詳細の下の「番号 d21」と同じ語。
  return id ? `<span class="cid">番号<span class="cv">${esc(id)}</span></span>` : ''
}

/** 行を開くボタンと片付けを頼むボタンを入れ子にしない。 */
export function cleanupRow(r: Row, head: string): string {
  if (!r.cleanup) return head
  const { reason, requested } = r.cleanup
  return `<div class="cleanup">${head}${reason ? `<span class="keep">${esc(reason)}</span>` : ''}
    ${requested ? '<span>片付けを依頼済み</span>' : `<button type="button" class="btn" data-act="cleanup" data-key="${esc(keyOf(r))}" aria-label="片付ける（${esc(r.stream?.title)}）">片付ける</button>`}</div>`
}

export function stripHtml(r: VRow, ui: Ui, now: number, svg: (raw: string) => string, showWs: boolean, withId = false): string {
  const c = r.card
  const k = keyOf(r)
  const open = ui.sel === k
  const fig = r.v?.figures ?? {}
  const meta = [
    `<span class="kind">${r.status === 'mine' ? actionVerb(c, r.agent?.ask?.kind) : KIND_LABEL[c.kind]}</span>`,
    // 幅が足りないと末尾から省くので、印は前に置く。
    r.fixed ? '<b class="fixed">依頼後に更新</b>' : '',
    withId ? rowIdHtml(r) : '',
    showWs ? `<span class="ws">${esc(r.ws)}</span>` : '',
    r.stream && !c.title.includes(r.stream.title) ? `<span class="jobname">${esc(r.stream.title)}</span>` : '',
    r.status === 'fixing' ? `<span>${r.pending ? '修正依頼済み（受領待ち）' : '修正待ち'}</span>` : r.talking ? '<span>協議中</span>' : ''
  ].filter(Boolean).join('')
  return `<article class="strip k-${c.kind}${isHot(c.due, now) ? ' hot' : ''}" aria-expanded="${open}" data-strip="${esc(k)}" id="s-${esc(k)}">
    ${cleanupRow(r, `<button class="head" type="button" data-sel="${esc(k)}" aria-label="${esc(r.cleanup ? r.stream?.title : KIND_LABEL[c.kind])}: ${esc(c.title)}${r.excerpt ? `　${esc(r.excerpt)}` : ''}">
      <span class="meta">${meta}</span>${dueHtml(c.due, now)}<span class="title">${esc(c.title)}</span>${excerptHtml(r)}${open || r.cleanup || r.excerpt ? '' : `<span class="peek sp">${mono(peek(c, now))}</span>`}
    </button>`)}
    ${open ? `<div class="body">${ui.auto === k ? '<p class="auto" role="status">前の件の操作が済んだので、次の件を開きました</p>' : ''}${bodyHtml(r, ui, now, svg, fig)}${actsHtml(r, ui)}</div>` : ''}
  </article>`
}

function queueHtml(rows: VRow[], now: number, ui: Ui, svg: (raw: string) => string, showWs: boolean): string {
  const lanes = new Map<Bucket, VRow[]>()
  for (const r of rows) {
    const b = bucketOf(r.card.due, now, r.card.kind)
    lanes.set(b, [...(lanes.get(b) ?? []), r])
  }
  const upcoming: Bucket[] = ['today', 'tomorrow', 'week', 'later', 'none']
  const order: Bucket[] = ['stuck', 'over', ...upcoming]
  const out: string[] = []
  for (const b of order) {
    const list = lanes.get(b)
    if (b === 'today' && out.length && upcoming.some(key => lanes.has(key))) {
      out.push(`<div class="now-line" aria-hidden="true"><span>今 ${hhmm(now)}</span><i></i></div>`)
    }
    if (!list) continue
    const sub = b === 'today' ? fmtDate(localDay(now)) : b === 'over' || b === 'stuck' ? `${list.length} 件` : ''
    out.push(`<section class="lane ${b}" aria-label="${BUCKET_LABEL[b]}"><div class="when">${BUCKET_LABEL[b]}${sub ? `<small>${esc(sub)}</small>` : ''}</div>
      <div class="strips">${list.map((r) => stripHtml(r, ui, now, svg, showWs, true)).join('')}</div></section>`)
  }
  return out.join('')
}

function casesHtml(m: Model, ui: Ui, now: number): string {
  const total = m.boards.reduce((n, b) => n + b.d.total, 0)
  const row = (b: Board) => {
    const counted = b.d.queue.filter(countedRow)
    const over = counted.filter((r) => bucketOf(r.card.due, now, r.card.kind) === 'over').length
    const today = counted.filter((r) => bucketOf(r.card.due, now, r.card.kind) === 'today').length
    const sub = sp([
      b.d.counts.stuck && `止まっている ${b.d.counts.stuck}`,
      over && `<b class="hot">期限切れ ${over}</b>`,
      today && `今日 ${today}`,
      b.d.talking.length && `話し中 ${b.d.talking.length}`
    ].map((x) => x || undefined))
    return `<button class="case${b.d.total ? '' : ' zero'}" type="button" data-filter="${esc(b.root)}" aria-current="${ui.filter === b.root}">
      <span class="nm">${esc(b.v.cockpit!.workspace.name)}${m.focused === b.root ? '<span class="here" title="Orca で表示中"></span>' : ''}</span><span class="n">${b.d.total}</span>${sub ? `<span class="sub sp">${sub}</span>` : ''}</button>`
  }
  const sorted = [...m.boards].sort((a, b) => b.d.total - a.d.total || a.v.cockpit!.workspace.name.localeCompare(b.v.cockpit!.workspace.name, 'ja'))
  return `<nav class="cases" aria-label="案件で絞る"><h3>案件</h3>
    <button class="case" type="button" data-filter="" aria-current="${!ui.filter}"><span class="nm">全案件</span><span class="n">${total}</span></button>
    ${sorted.map(row).join('')}</nav>`
}

function unseenList(m: Model, now: number): string[] {
  return [
    ...m.unseen.map((u) => (u.why ? `${u.name}: ${u.why}` : `操縦席の無い案件: ${u.name}`)),
    ...m.boards.flatMap((b) => (b.v.cockpit?.routes ?? []).map((r) => routeProblem(r, now)).filter((x): x is string => !!x).map((x) => `${b.v.cockpit!.workspace.name}: ${x}`))
  ]
}

export function issueBadges(sources?: string[]): string {
  const buttons = issues(sources).map(({ provider, key, url }) => {
    const label = provider === 'github' ? key.slice(key.indexOf('#')) : key
    return `<button class="issue" type="button" data-url="${esc(url)}" title="${esc(key)}" aria-label="${esc(key)}">${esc(label)}</button>`
  }).join('')
  return buttons ? `<span class="issues">${buttons}</span>` : ''
}

const JOB_TITLE = { ...JOB_LABEL, mine: '私の番', stopped: '停止中', done: '完了' }

function jobDetail(j: JobView, count = ''): string {
  if (j.state === 'mine') return [j.reply && REPLY_LABEL, j.mine && `${count}${j.mine} 件`].filter(Boolean).join('・')
  if ((j.state === 'customer' || j.state === 'outside') && j.label !== JOB_TITLE[j.state]) return j.label
  return ''
}

/** mine は、その画面のタブの名前（パネルは「私の番」、窓は「要対応」）。 */
export function jobStatus(j: JobView, mine = JOB_TITLE.mine): string {
  const detail = jobDetail(j)
  const title = j.state === 'mine' ? mine : JOB_TITLE[j.state]
  if (!detail) return title
  return [title, detail].join(j.state === 'mine' && !j.reply ? ' ' : '・')
}

function jobHtml(j: JobView, b: Board, grouped: boolean): string {
  const ownerText = (j: JobView) => {
    const o = j.owner
    if (!o) return ''
    const status = o.state ? OWNER_STATE[o.state] ?? o.state : ''
    const st = status === JOB_TITLE[j.state] ? '' : status
    return o.title === j.title ? st : st ? `${o.title}（${st}）` : o.title
  }
  const who = ownerText(j)
  const parent = issueBadges(b.v.cockpit!.streams.find((s) => s.id === j.id)?.sources)
  const children = [...b.d.tasks.values()].filter((t) => t.task.stream === j.id && t.state !== 'ok' && t.task.sources?.length).map(({ task, label }) => {
    const badges = issueBadges(task.sources)
    const worker = b.v.workers.find((w) => w.task === task.id)?.title
    return badges ? `<span class="nx issue-task">${badges}${esc(task.title)}<span class="mut">${esc([label, worker].filter(Boolean).join('・'))}</span></span>` : ''
  }).join('')
  const detail = grouped ? jobDetail(j, '要対応 ') : jobStatus(j)
  const since = j.since ? `（${fmtDate(j.since.slice(0, 10))} から）` : ''
  return `<li class="job"><span class="t">${parent}${esc(j.title)}</span>${detail || since ? `<span class="st">${esc(detail + since)}</span>` : ''}
    ${j.next || who ? `<span class="nx sp">${sp([j.next && `<b class="pl">次</b>${mono(note(j.next))}`, who && `<span class="nw"><b class="pl">担当</b>${esc(who)}</span>`])}</span>` : ''}${children}</li>`
}

function jobsHtml(b: Board, now: number, label: string): string {
  const c = b.v.cockpit!
  const ms = upcomingMilestones(c.workspace.milestones, now).slice(0, 3)
  const here = b.d.jobs.filter((j) => b.v.here?.includes(j.id))
  const live = b.d.jobs.filter((j) => j.state !== 'done' && !b.v.here?.includes(j.id))
  const groups = [...new Set(live.map((j) => j.state))].map((state) => {
    const rows = live.filter((j) => j.state === state).map((j) => jobHtml(j, b, true))
    return `<h3 class="job-title">${JOB_TITLE[state]}</h3><ul class="jobs">${rows.join('')}</ul>`
  }).join('')
  const done = b.d.jobs.filter((j) => j.state === 'done').length
  return `<section class="pane" aria-label="案件の今">${label ? `<h2>${esc(c.workspace.name)} <small>${esc(label)}</small></h2>` : ''}
    ${here.length ? `<h3 class="job-title">この作業場所の仕事</h3><ul class="jobs">${here.map((j) => jobHtml(j, b, false)).join('')}</ul>` : ''}
    ${ms.length ? `<ul class="ms">${ms.map((x) => `<li><b>${x.left === 0 ? '今日' : `あと ${x.left} 日`}</b><span>${esc(x.label)}</span></li>`).join('')}</ul>` : ''}
    ${groups || (b.v.here?.length ? '' : '<p class="mut">動いている仕事はありません</p>')}
    ${done ? `<p class="mut" style="margin:4px 0 0;font-size:var(--fs-xs)">済んだ仕事 ${done}</p>` : ''}</section>`
}

function miniList(name: string, title: string, rows: VRow[], ui: Ui, now: number, svg: (raw: string) => string, showWs: boolean, right: (r: Row) => string, openByDefault: boolean): string {
  if (!rows.length) return ''
  const open = ui.open[name] ?? openByDefault
  return `<section class="pane"><details data-fold="${name}" ${open ? 'open' : ''}><summary><h2>${esc(title)} <small>${rows.length}</small></h2></summary>
    <ul class="mini">${rows.map((r) => ui.sel === keyOf(r)
      ? `<li>${stripHtml(r, ui, now, svg, showWs)}</li>`
      : `<li><button class="row" type="button" data-sel="${esc(keyOf(r))}"><span class="t">${showWs ? `<i>${esc(r.ws)}</i>　` : ''}${esc(r.card.title)}</span>${right(r)}</button></li>`).join('')}</ul></details></section>`
}

export function render(m: Model, ui: Ui, now: number, svg: (raw: string) => string): string {
  const shown = ui.filter ? m.boards.filter((b) => b.root === ui.filter) : m.boards
  const showWs = !m.panel && !ui.filter && m.boards.length > 1
  const all = <K extends 'queue' | 'talking' | 'fixing' | 'waiting' | 'reports' | 'closed'>(k: K) => shown.flatMap((b) => b.d[k].map((r) => ({ ...r, v: b.v })))
  const queue = all('queue').sort(byUrgency)
  const total = shown.reduce((n, b) => n + b.d.total, 0)
  const unseen = unseenList(m, now)
  const sideCount = all('fixing').length + all('waiting').length
  const board = shown[0]
  const here = board?.d.jobs.find((j) => board.v.here?.includes(j.id))
  const name = board?.v.cockpit?.workspace.name ?? m.focused?.split('/').at(-1) ?? '操縦席'
  const reading = m.reading
  const place = reading ? reading : !board ? '操縦席なし' : here
    ? `${here.title}・${here.owner?.state ? `担当 ${OWNER_STATE[here.owner.state]}` : jobStatus(here)}` : board.v.worktreeName ?? (board.v.here ? '作業場所' : '窓口の作業場所')
  const top = `<header class="top">
    <div class="project"><b>${esc(name)}</b>${moreMenu(ui, shown)}</div>
    <div class="place" title="${esc(place)}">${esc(place)}</div>
    ${paneSwitch(ui, reading ? undefined : total, sideCount, todayCount(m, now))}
  </header>`
  const notes = [...m.errors, ...shown.flatMap((b) => b.v.errors.map((e) => `${b.v.cockpit?.workspace.name ?? ''}: ${e}`))]
  const errs = notes.filter((e) => !isSoft(e))
  const zoom = m.panel && m.orcaZoom && m.orcaZoom !== 1 ? ` style="--orca-zoom:${esc(m.orcaZoom)}"` : ''
  const start = `<div class="ck${m.panel ? ' pnl' : ''}" data-theme="${ui.dark ? 'dark' : 'light'}"${zoom}>${top}
    <main class="board${m.panel ? ' panel' : ''}" data-pane="${ui.pane ?? 'queue'}">
      ${errs.length ? `<div class="errs" role="alert">${errs.map((e) => `<div>${esc(e)}</div>`).join('')}</div>` : ''}`
  const end = `</main>${toastsHtml(ui, now)}</div>`
  if (ui.pane === 'memo') return start + memoHtml(m, ui, now) + end
  const focusBoard = m.boards.find((b) => b.root === (ui.filter ?? m.focused)) ?? (m.panel ? m.boards[0] : undefined)
  const side = [
    focusBoard ? jobsHtml(focusBoard, now, m.panel ? '' : ui.filter ? '案件の今' : 'Orca で表示中') : '',
    miniList('fixing', '修正待ち', all('fixing'), ui, now, svg, showWs, (r) => `<span class="r${r.pending ? ' pend' : ''}">${r.pending ? '受領待ち' : '修正待ち'}</span>`, true),
    miniList('waiting', '返事待ちの連絡', all('waiting'), ui, now, svg, showWs, (r) => {
      const a = r.card.awaiting
      const late = a?.remind_at && Date.parse(a.remind_at) < now
      return `<span class="r sp${late ? ' hot' : ''}">${a ? sp([esc(a.who), `${esc(fmtDate(a.since.slice(0, 10)))} から`, late && '催促の日を過ぎた']) : ''}</span>${a?.resumes ? `<small><b class="pl">返事で再開</b>${esc(a.resumes)}</small>` : ''}`
    }, true),
    miniList('reports', '報告', all('reports'), ui, now, svg, showWs, (r) => `<span class="r">${esc(nearDate(r.card.at, now))}</span>`, false),
    miniList('closed', '片付いた', all('closed').slice(0, 40), ui, now, svg, showWs, (r) => `<span class="r ${r.pending ? 'pend' : 'recv'}">${r.pending ? '受け取り待ち' : '受け取った'}</span><small class="sp">${sp([esc(r.how), r.when && esc(nearDate(r.when, now))])}</small>`, false)
  ].join('')
  const cards = queue.length ? queueHtml(queue, now, ui, svg, showWs) : '<p class="mut">ありません</p>'
  return `${start}${choresHtml(shown.flatMap((b) => b.d.gaps), notes.filter(isSoft).length, 'chores')}
      ${unseen.length ? `<button class="flag warn" type="button" data-act="unseen" aria-expanded="${!!ui.open.unseen}">窓口が読めていない連絡・案件 ${unseen.length}</button>` : ''}
      ${unseen.length && ui.open.unseen ? `<div class="notes warn" role="status"><b>窓口が読めていないもの</b>${unseen.map((x) => `<div>${esc(x)}</div>`).join('')}<div>窓口が直すので、ここで押すものはありません</div></div>` : ''}
      ${handoffHtml(shown, now)}
      ${m.panel ? '' : casesHtml(m, ui, now)}
      <div class="queue" aria-label="私の番">${coworkHtml(shown, ui, reading)}
        ${board || reading ? `<h2 class="section-title">私の番 ${reading ? '' : total}</h2>${reading ?? cards}${standbyHtml(shown, ui)}` : ''}${otherBoards(m, board?.root ?? m.focused, ui)}</div>
      <aside class="side">${reading || side || '<p class="mut">ありません</p>'}</aside>
    ${end}`
}

/**
 * 知らせがあればそれを、無ければ最後の操作の取り消しを出す（操作すると controller の act が知らせを消すので、知らせが最新）。
 * root を渡すと、その案件の取り消しだけを出す（窓は 1 案件を描くので、別の案件の操作を取り消させない）。
 */
export function toastsHtml(ui: Ui, now: number, root?: string): string {
  const undos = ui.undos.filter((u) => u.until > now && (!root || u.root === root))
  const undo = undos.at(-1)
  const more = undos.length - 1
  const cut = undo?.label.indexOf('「') ?? -1
  const [verb, opt] = undo && cut > 0 ? [undo.label.slice(0, cut), undo.label.slice(cut)] : [undo?.label ?? '', '']
  const memo = ui.memoUndos?.filter(u => u.until > now).at(-1)
  const html = ui.toast && ui.toast.until > now
    ? `<div class="toast" role="status"><span class="tx" title="${esc(ui.toast.text)}">${esc(ui.toast.text)}</span></div>`
    : memo ? `<div class="toast undo" role="status">メモを完了にしました<button data-memo="undo" data-id="${esc(memo.id)}">元に戻す</button></div>`
    : undo
      ? `<div class="toast undo" role="status"><span class="tm" title="${esc(`${undo.label}「${undo.title}」。${undo.to}に届けます${more ? `。前の${more}件は各カードの「この操作を元に戻す」で戻せます` : ''}`)}"><span class="tv">${esc(verb)}</span>${opt ? `<span>${esc(opt)}</span>` : ''}${undo.label === FIX_SENT ? '<span>。直ると私の番に戻るので、待たずに次の件へ進めます</span>' : `<span class="tt">「${esc(undo.title)}</span><span>」。${esc(undo.to)}に届けます</span>`}</span>${more ? `<span class="more">前の${more}件は各カードの「この操作を元に戻す」で戻せます</span>` : ''}<button type="button" data-act="undo" data-op="${undo.opId}" data-root="${esc(undo.root)}">元に戻す</button></div>`
      : ''
  return html && `<div class="toasts">${html}</div>`
}


function paneSwitch(ui: Ui, total: number | undefined, sideCount: number, today: number): string {
  const tab = (pane: Ui['pane'], label: string, count?: number) =>
    `<button type="button" role="tab" data-pane="${pane}" aria-selected="${(ui.pane ?? 'queue') === pane}">${label}${count ? ` <span class="count">${count}</span>` : ''}</button>`
  return `<div class="paneswitch" role="tablist" aria-label="出すもの">
    ${tab('queue', '私の番', total)}${tab('side', '案件の今・待ち', total === undefined ? undefined : sideCount)}${tab('memo', 'メモ', today)}</div>`
}

export function themeSwitch(ui: Ui) {
  return `<span class="seg" role="group" aria-label="外観">${(['auto', 'dark', 'light'] as const).map(t => `<button type="button" data-theme="${t}" aria-pressed="${ui.theme === t}">${t === 'light' ? '明' : t === 'dark' ? '暗' : '自動'}</button>`).join('')}</span>`
}

function moreMenu(ui: Ui, shown: Board[]) {
  const repeat = shown.length === 1 ? `<button class="repeat" type="button" data-act="repeat" data-root="${esc(shown[0]!.root)}">前に伝えたことが抜けている</button>
    <small>窓口が発言・判断記録を読み直します（2回で新チャットへ引き継ぎ）</small>` : ''
  return `<details class="more-menu" data-fold="menu"${ui.open.menu ? ' open' : ''}><summary aria-label="その他">⋯</summary>
    <div><div>外観${themeSwitch(ui)}</div>${repeat}</div></details>`
}

/** 窓口を新しいチャットに引き継いだ知らせ。古い知らせで今のチャットを取り違えないよう、1 日だけ出す。 */
function handoffHtml(shown: Board[], now: number): string {
  const lines = shown
    .filter((b) => b.v.handoff && now - Date.parse(b.v.handoff.at) < 86_400_000)
    .map((b) => `<div>${esc(b.v.cockpit?.workspace.name ?? '')}: 窓口を新しいチャットに引き継ぎました（${esc(fmtDate(b.v.handoff!.at))} ${esc(b.v.handoff!.reason)}）。Orca のチャットの一覧から新しいチャットを開いてください</div>`)
  return lines.length ? `<div class="notes" role="status">${lines.join('')}</div>` : ''
}

/** 担当・worker の端末かチャットを開いた知らせ。who は誰のものか（「AWS 構成案の担当」）で、ワークスペースの内部の名前は出さない。 */
export function focusMessage(x: FocusResult, who?: string): string {
  if (!x.focused) return '端末も worktree も Orca にありません'
  const of = who ? `${who}の` : ''
  if (!x.how || x.how === '端末') return `${of}端末を前に出しました`
  // チャットは Orca がタブを前に出せないので、チャットのある作業場所を開く。
  if (x.how === '作業場所') return `${of}作業場所を Orca で開きました。チャットはその作業場所のタブから開いてください`
  return `${x.how}を前に出しました`
}

export function talkMessage(res: TalkResult, copied: boolean): string {
  const paste = copied ? '書き出しをコピーしたので、貼って話してください' : '話してください'
  const head = res.note ? `${res.note}。窓口に回します。` : ''
  // 開けたが協議中の印を残せなかった（版が変わったなど）。
  if (res.reason && res.opened) return `${head}${res.how}を開きました。協議中の記録は残せませんでした: ${res.reason}`
  if (res.reason) return `${head}開けませんでした: ${res.reason}`
  // チャットの担当は、Orca にチャットのタブを前に出す手段が無いので作業場所を開き、開くチャットの題を案内する。
  if (res.tab) return `${head}${res.how}の作業場所を Orca で開きました。チャットの「${res.tab}」を開き、${paste}`
  return head + (res.opened ? `${res.how}を開きました。${paste}` : `${res.how}を開けませんでした。Orca で開き、${paste}`)
}

/** 担当のチャットに貼る書き出し。どのカードの話かを説明し直さずに済むように。 */
export function preface(r: Row): string {
  const c = r.card
  return [`【操縦席 ${c.id}・${KIND_LABEL[c.kind]}】${c.title}`, c.purpose ? `何のため: ${c.purpose}` : '', 'この件で: '].filter(Boolean).join('\n')
}

export { UNDO_GRACE_MS, OTHER }

export function coworkHtml(boards: Board[], ui: Ui, reading?: Model['reading']): string {
  const rows = boards.flatMap((b) => b.d.cowork.map((r) => ({ ...r, v: b.v })))
  if (!rows.length && !reading) return ''
  const waiting = boards.reduce((sum, b) => sum + b.d.replies, 0)
  const line = (name: string, text: string) => `<div class="live-line"><b>${name}</b><span>${linkedNote(text.replace(/^#{1,6}\s+/, ''))}</span></div>`
  const items = rows.map((r) => {
    const { agent, summary } = r
    const ask = agent?.ask
    const context = ask?.body?.length ? `<div class="quote${ask.kind === 'permit' ? ' code' : ''}">${esc(ask.body.join('\n'))}</div>` : ''
    const options = !answerWay(r) && ask?.options?.length ? `<ul class="rich">${ask.options.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>` : ''
    const at = summary?.at ?? r.card.since ?? (agent?.since ? new Date(agent.since).toISOString() : undefined)
    const time = at ? `${fmtDate(at)}${r.staleSummary ? 'の要約' : ' 更新'}` : ''
    const status = r.cleanup ? '片付け候補' : agent?.ask ? '返事待ち' : r.failed ? JOB_LABEL.stopped : r.ownerUnknown ? '状況不明' : r.leadTurn ? '担当の番' : '作業中'
    return `<article class="live-row" data-card="${esc(keyOf(r))}">
      <div class="live-head"><b>${esc(r.card.title)}</b><strong>${status}</strong></div>
      ${summary ? line('決定済み', summary.decided) : ''}
      ${line('今の話', r.cleanup ? r.stream?.status || '残る作業はありません' : r.excerpt ?? '—')}
      <div class="live-info">${esc(r.owner.title)} ${esc(time)}${summary === null ? '　要約を読めません' : ''}</div>
      ${context}${options}${answerHtml(r, ui)}
      ${cleanupRow(r, `<div class="live-actions">${answerActs(r, ui)}<button class="btn quiet" type="button" data-act="focus" data-key="${esc(keyOf(r))}">担当の${agent?.chat ? 'チャット' : '端末'}を開く</button></div>`)}
    </article>`
  })
  return `<section class="cowork-list"><h2 class="section-title">一緒に進めている仕事 ${reading ? '' : rows.length}${waiting ? `<span>返事待ち ${waiting}</span>` : ''}</h2>${reading || items.join('')}</section>`
}

function otherBoards(m: Model, root: string | undefined, ui: Ui) {
  const others = (m.summaries ?? []).filter((x) => x.root !== root).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'ja'))
  const row = (x: (typeof others)[number]) => {
    const [client, project] = x.name.split(WORKSPACE_NAME_SEP)
    const name = workspaceNameOk(x.name) ? `<small>${esc(client.trim())}${WORKSPACE_NAME_SEP}</small>${esc(project.trim())}` : esc(x.name)
    const info = x.unreadable ? '読めません。' + esc(x.errors[0] ?? '')
      : (x.replies ? `返事 ${x.replies}` : '') + (x.total ? `<b class="count">${x.total}</b>` : '')
    return `<button class="project-link" type="button" data-act="project" data-root="${esc(x.root)}"><span>${name}</span>${info ? `<span>${info}</span>` : ''}</button>`
  }
  const zero = others.filter((x) => !x.total && !x.unreadable)
  return `<section><h2 class="section-title">ほかの案件の私の番 ${others.reduce((n, x) => n + x.total, 0)}</h2>
    ${others.filter((x) => x.total || x.unreadable).map(row).join('') || '<p class="mut">ありません</p>'}
    <details class="zero-fold" data-fold="zero"${ui.open.zero ? ' open' : ''}><summary>私の番なし ${zero.length}</summary>${zero.map(row).join('')}</details></section>`
}

export function selectedDraft(r: VRow, ui: Ui) {
  const p = ui.polish[keyOf(r)]
  const draft = r.card.draft
  return draft && p?.rev === r.card.rev && p.state === 'ready' && p.selected === 'polished' ? { ...draft, text: p.text } : draft
}

export function draftText(r: VRow, ui: Ui) {
  const k = keyOf(r)
  const p = ui.polish[k]
  const msg = (text: string) => `<div class="msg">${esc(text)}</div>`
  const original = msg(r.card.draft!.text)
  if (!p || p.rev !== r.card.rev || p.state === 'running') return original
  const warning = (text?: string) => text ? `<p class="warn" role="alert">${esc(text)}</p>` : ''
  if (p.state === 'error') return original + warning(p.reason)
  const choice = (version: 'original' | 'polished', label: string, body: string) =>
    `<div><button class="btn" type="button" aria-pressed="${p.selected === version}" data-act="version" data-key="${esc(k)}" data-version="${version}">${label}${p.selected === version ? '（選択中）' : 'を使う'}</button>${body}</div>`
  return `<div class="versions">${choice('original', '元の文', original)}${choice('polished', '磨いた文', warning(p.warning) + msg(p.text))}</div>`
}

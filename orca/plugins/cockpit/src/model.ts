// .orca/cockpit.json（メインが書く、形の版 2）と .orca/cockpit.user.json（画面が書く操作ログ）の形と、
// その 2 つを重ねてカードの今の状態を決める純粋な関数。窓・パネル・hook が使う。

import type { DispatchFact } from './protocol.ts'

export const VERSION = 2

/** 画面と hook に出すタスクの状態。帳簿には書かず、state.ts が事実から決める（R204）。 */
export type TaskState = 'stop' | 'run' | 'wait' | 'idle' | 'ok'
/** 窓口が書くタスクの state。開いているか済かだけで、動いている・待ち・止まりは state.ts が事実から決める（R204）。 */
export type TaskMark = 'open' | 'ok'
export const TASK_MARKS: TaskMark[] = ['open', 'ok']
/**
 * カードの種類。件数に数えるのは send・decide・review・permit・stuck の 5 種類。consult（相談）は要対応に並べるが、深田さんに聞くまで数えない（R52・v40）。
 * inbox は振り分けが済むまで、report は件数に入れない。talk は閉じた記録と画面で組み立てる協議の行だけに使う。
 */
export type CardKind = 'inbox' | 'send' | 'decide' | 'review' | 'permit' | 'stuck' | 'consult' | 'talk' | 'report'
export const KINDS: CardKind[] = ['inbox', 'send', 'decide', 'review', 'permit', 'stuck', 'consult', 'talk', 'report']
export const COUNTED: CardKind[] = ['stuck', 'permit', 'decide', 'send', 'review']
/** 深田さんに返事か相談を頼む種類。必須の欄を検査し、欠けていれば窓に出さない（R46-4）。 */
export const ASKING: CardKind[] = [...COUNTED, 'consult']
export const KIND_LABEL: Record<CardKind, string> = {
  inbox: '受信', send: '送信前', decide: '判断', review: '確認', permit: '許可', stuck: '停止', consult: '相談', talk: '協議中', report: '報告'
}
/** 要対応の行の先頭に出す、深田さんがすること（R115）。種類の名前ではなく動作の語にする。 */
export function actionVerb(c: Pick<Card, 'kind' | 'manual'> & { id?: string }, ask?: 'question' | 'permit'): string {
  if (c.kind === 'stuck') return ask === 'question' ? '答える' : ask === 'permit' ? '許可' : '再開'
  // 一緒に作る仕事の問いも、窓の右の欄から担当に返事を送れる（d209 で「チャットで答える」から戻した）。
  if (c.id?.startsWith(COWORK_ID)) return ask === 'question' ? '答える' : '確認'
  if (c.kind === 'permit' && c.manual) return '対応'
  return ACTION_VERB[c.kind]
}
const ACTION_VERB: Record<CardKind, string> = {
  inbox: '返信', send: '送る', decide: '決める', review: '承認・直し', permit: '許可', stuck: '再開', consult: '相談', talk: '協議', report: '見る'
}

export type Milestone = { date: string; label: string }
export type Repo = string | Record<string, string>
export type DoneEntry = string | { text: string; at?: string }
export const doneText = (d: DoneEntry) => (typeof d === 'string' ? d : d.text)

export type Task = {
  id: string
  stream: string
  phase: string
  title: string
  /** 窓口が書くのは open と ok だけ。 */
  state: TaskMark
  /** 外の理由の待ち 1 つ（R193・R204）。深田さんを待つものは書かない（カードの tasks から決める）。 */
  wait?: Wait
  /** 前提のタスク。全部が済になるまで「前提待ち」。 */
  after?: string[]
  goal?: string
  next?: string
  done?: DoneEntry[]
  sources?: string[]
  repo?: Repo
  /**
   * このタスクを進める worker の、Orca の orchestration の Run と最初の Task（orca-launch の受け取りの runId・taskId）。
   * 担当の受け取りはここに書かず owners[].worker に書く（担当はタスクでなく仕事を受け持つ。書く道具が兼用を断る。t159）。
   * 今の Dispatch は窓が Run の Task の続き（follow_up_of）をたどって引く。併記された dispatch_id は参照しない。
   */
  worker?: TaskWorker
  /** 見直した判断（rulings.jsonl の id）。判断の affects に挙がったタスクは、見直したらその id を足す（9.5）。 */
  reviewed_for?: string[]
}
/**
 * 外の理由の待ち（R193）。person は外の相手の返事、event は起きれば分かる出来事、date はその日にならないと取れないデータ・起きない出来事、
 * slot は空き枠の順番待ち。person・event は解いた事実（met: 発言 u-…・知らせ n-…・操作 op:…・議事録などの場所）が need 件そろうと解ける。
 * date は東京の日付が on に来ると「着手できる」になるだけで、済の証拠にはしない（Astra 2 の 5）。slot は窓口が外すまで残る。
 */
export type WaitKind = 'person' | 'event' | 'date' | 'slot'
export const WAIT_KINDS: WaitKind[] = ['person', 'event', 'date', 'slot']
export type WaitMet = { by: string; at: string; note?: string }
export type Wait = { kind: WaitKind; who?: string; what?: string; where?: string; since?: string; on?: string; why?: string; probe?: string; need?: number; met?: WaitMet[] }
/** 解けた person・event の待ちか（met が need 件そろった）。 */
/** person・event の待ちが解けたか。同じ証拠（by）は 1 件に数える（同じ知らせを 3 行書いて 3 件にしない。Astra 4 の重大 2）。 */
export const metCount = (w: Wait) => new Set((w.met ?? []).map((m) => m.by)).size
export const waitMet = (w: Wait) => (w.kind === 'person' || w.kind === 'event') && metCount(w) >= (w.need ?? 1)
export type TaskWorker = { task_id: string; run_id: string; dispatch_id?: string }
/** タスク id → 中身の印と、その印になった時刻（taskseen.json）。 */
export type TaskSeen = Record<string, { sig: string; at: string }>
/** 放置の検出で「動いた」とみなす欄。窓口が状態・工程・次・待つ相手・worker・済んだことを書き換えたら変わる。 */
export const taskSig = (t: Task) => JSON.stringify([t.state, t.phase, t.next ?? '', t.wait ?? null, t.after ?? [], t.worker?.task_id ?? '', t.done?.length ?? 0])
/** 仕事の形（R51）。delegate: 任せる・cowork: 一緒に作る・watch: 見張る。タスクは仕事の形を引き継ぐ。 */
export type StreamForm = 'delegate' | 'cowork' | 'watch'
export const FORMS: StreamForm[] = ['cowork', 'delegate', 'watch']
export const FORM_LABEL: Record<StreamForm, string> = { delegate: '任せる', cowork: '一緒に作る', watch: '見張る' }
/**
 * 見張る仕事の Bot（R152）。automation は orca automations の id、targets は見張る対象の名前、to は気づいたことの送り先。
 * Bot の名前・頻度・有効か・前回の結果は帳簿に書かず、窓が Orca から引く。
 */
export type StreamWatch = { automation: string; targets: string[]; to: string }
/** 仕事（大タスク）。担当のチャットは仕事ごとに 1 つまで。watch は form が watch の仕事だけが持ち、その仕事には要る。 */
/**
 * status: 今どうなっていて次に何を待つかを、初見で分かる文で（R188・R203）。状態の語（作業中など）は窓が前に付けるので書かない。
 * status_basis: 書く道具が控える、status を書いたときの元の事実（state.ts の streamBasis）。今の事実と違えば status は古い（R204）。
 */
export type Stream = { id: string; title: string; summary?: string; status?: string; status_basis?: string[]; lead_basis?: string[]; sources?: string[]; form?: StreamForm; watch?: StreamWatch }
/** status の上限の字数。窓の全体のタブの仕事の行で 3 行に収まる長さ（幅 1280 で案件の一覧を開いた形が 1 行 34 字）。超えたら書く道具が断る（窓では切らない）。 */
export const STATUS_MAX = 100

/**
 * 仕事の担当。仕事が終わるまで残る、話し相手のエージェント（Orca のチャットか端末）。
 * 担当が無い仕事のカードは、案件の窓口（main）と話す。
 */
export type Owner = {
  id: string
  /** 仕事の名前。サイドバーと画面にこの名前で出る。 */
  title: string
  /** 担当の仕事（streams の id）。 */
  stream?: string
  agent?: string
  /** Orca のチャットのセッション ID（orca agent list の orcaSessionId）。 */
  session?: string
  /** 担当が端末で動くときの handle（term_…）。 */
  terminal?: string
  /** 担当を立てたときの受け取り（orca-launch --lead の runId・taskId）。タスクの worker と同じ形で、タスクには書かない。 */
  worker?: TaskWorker
  state?: 'open' | 'done'
  /** 一緒に作る担当の片付けを深田さんが指示した発言・操作・判断のid。 */
  closed_by?: string
}

/** 自由な指示（tidy）。担当を立て直したあとも、押したときの担当だけを指す。 */
const CLEANUP = '担当の片付け（'
export const isCleanupOp = (op: Op) => op.type === 'tidy' && op.text?.startsWith(CLEANUP)
export const cleanupText = (o: Owner) => `${CLEANUP}${o.stream}/${o.id}）。この担当だけを片付け、外の待ちは残す。作業が再開していれば片付けずに報告する。`

/** 連絡を拾う経路（Slack・Teams・メール）。見張りが読んだ時刻を書く。止まっていれば画面が「見ていない」と出す。 */
export type Route = { id: string; label: string; read_at?: string; error?: string; stale_minutes?: number }

type CardTable = { columns: string[]; rows: string[][] }
/** 利用者に頼む手作業。command か steps のどちらかは書く。 */
export type Manual = {
  where?: string; command?: string; steps?: string[]; check?: string
  why_human?: string; time?: string; hold?: string; targets?: CardTable
}
export type Option = { id: string; label: string; recommended?: boolean; example?: string; body?: string; what_happens?: string; pros?: string; risk_and_effort?: string }
export type Link = { label: string; href: string }
export type DecisionContext = { what?: string; now?: string; how?: string; gain?: string; cost?: string }
export const CONTEXT_FIELDS: [keyof DecisionContext, string][] = [
  ['what', 'これは何か'], ['now', '今どうなっているか'], ['how', '入れるならどうするか'], ['gain', '得られること'], ['cost', '失うこと']
]

/** 送る文面を貼る先の書式。clip-draft の --to と同じ名前。 */
export const FORMAT_LABEL = { slack: 'Slack', teams: 'Teams', mail: 'メール', line: 'LINE' } as const
export type DraftFormat = keyof typeof FORMAT_LABEL
export const DRAFT_FORMATS = Object.keys(FORMAT_LABEL) as DraftFormat[]
export type Draft = { to: string; via?: string; text: string; href?: string; format?: DraftFormat; attachments?: string[] }
/** 書式の検査（dev-standards の draft-format-lint）が返す違反の 1 件。 */
export type LintViolation = { line: number; rule: string; text: string; fix: string }
/** カードの文面を format の書式で検査した結果。error は検査の CLI を起動できなかった・出力が読めなかった理由（fail closed で扱う）。 */
export type DraftCheck = { format: DraftFormat; violations: LintViolation[] } | { format: DraftFormat; error: string }

/** 元のスレッドのホスト（そのサブドメインも）→ 書式。部分一致にすると mailchimp.com のような別のサービスをメールと取り違える。 */
const FORMAT_HOSTS: [string, DraftFormat][] = [
  ['slack.com', 'slack'], ['teams.microsoft.com', 'teams'], ['teams.cloud.microsoft', 'teams'], ['teams.live.com', 'teams'],
  ['mail.google.com', 'mail'], ['outlook.office.com', 'mail'], ['outlook.office365.com', 'mail'], ['outlook.live.com', 'mail'], ['line.me', 'line']
]

/** 貼る先の書式。format が無ければ経路から推す。決まらなければ素の文字列で写す。 */
export const draftFormat = (d: Draft): DraftFormat | undefined => d.format ?? draftRoute(d)

/**
 * 経路（via、優先）と元のスレッドのリンク（href、補完）だけから推した宛先。format は見ない（書く道具が format と食い違うかを照合する）。
 * 推せない経路（GitHub の Issue など）は undefined。
 */
export function draftRoute(d: Pick<Draft, 'via' | 'href'>): DraftFormat | undefined {
  const via = d.via ?? ''
  if (/slack/i.test(via)) return 'slack'
  if (/teams/i.test(via)) return 'teams'
  if (/\bline\b/i.test(via)) return 'line'
  if (/メール|mail|outlook/i.test(via)) return 'mail'
  let u: URL
  try {
    u = new URL(d.href ?? '')
  } catch {
    return undefined
  }
  if (u.protocol === 'mailto:') return 'mail'
  return FORMAT_HOSTS.find(([h]) => u.hostname === h || u.hostname.endsWith(`.${h}`))?.[1]
}

export function isChatThreadUrl(href: string): boolean {
  const route = draftRoute({ href })
  return route === 'slack' || route === 'teams'
}

export type LiveSummary = { decided: string; now: string; ball: 'you' | 'lead'; at: string }
export type Live = Record<string, LiveSummary | null>

export type Card = {
  /** 最後に中身を書いた相談役。窓口が書いたものには付けない。 */
  by?: string
  /** 承認の rev を上げない書き込みの通し番号。 */
  write_seq?: number
  id: string
  rev: number
  kind: CardKind
  title: string
  /** open: 担当か利用者の手の中、waiting: 送ったあと顧客の返事を待つ、done: 済み。 */
  state: 'open' | 'waiting' | 'done'
  /** 出た時刻（ISO 8601）。 */
  at?: string
  /** 版 2 の頃に一部のカードが書いた出た時刻。at が無いときに使う（移し替えで at に写す）。 */
  created_at?: string
  due?: string
  /** 仕事（streams の id）。担当と、案件の今の行に結ぶ。 */
  stream?: string
  tasks?: string[]
  /** 担当（owners の id）。無ければ仕事の担当、それも無ければ窓口。 */
  owner?: string
  /** 何のため 1 行。 */
  purpose?: string

  /** inbox: 送り主・場所・時刻と、元の連絡へのリンク。 */
  from?: { who: string; via?: string; at?: string; href?: string }
  /** inbox: 聞かれていること 1 行。 */
  asked?: string
  /** inbox: 振り分け（どの担当が何を始めたか）。 */
  routed?: string
  /** inbox: 返事が要るか。 */
  reply?: 'needed' | 'none'

  /**
   * send（と、送る文面のある decide）: 宛先と本文。href は元のスレッド。
   * review: 宛先ごとの書式でコピーして貼って確かめる見本（追加 25）。format と href は見ない（押したボタンの書式で入れ、スレッドは開かない）。
   */
  draft?: Draft

  situation?: { prior?: string; problem?: string; ask?: string }
  /** 窓口がこのカードを閉じてから要対応に出す。 */
  after_card?: string
  /** decide: なぜ今決めるか。 */
  why?: string
  context?: DecisionContext
  options?: Option[]
  /** 返事が無いときにどうするか。 */
  fallback?: string
  figure?: string
  compare?: CardTable | string
  background?: { text: string; quote?: string; date?: string }

  /** review: 依頼の原文。 */
  request?: string
  look_for?: string[]
  /** review: 見れば判断できる証拠（確かめた結果・変わったところ）。 */
  evidence?: string[]
  href?: string
  diff?: string

  /** permit: 許す対象（commit の範囲・送る本文・書き換える行）。 */
  target?: string
  effect?: string
  undo?: string
  /** permit: 繰り返す許可の種類（push など）。「この案件では任せる」の単位。 */
  scope?: string
  /**
   * permit: 利用者の手作業を頼むカード（darwin-rebuild switch・プラグインの承認・ログインなど）。どこで・打つコマンド・手順・窓口の確かめ方を、
   * そのまま写せる形で書く。ボタンは「済ませた」（sent の操作）と担当と話すだけにする。
   */
  manual?: Manual

  /** stuck: 止まった理由（原文）と、止まった時刻。 */
  reason?: string
  since?: string
  /** stuck: 私が答えれば進むか。 */
  answerable?: boolean
  unblock?: string

  /** consult: 論点 1 行・担当の今の考え・分かっていること・決めかねていること。 */
  issue?: string
  stance?: string
  known?: string[]
  undecided?: string[]
  /** 依頼の帳簿（requests[]）のどの依頼の確認か。request は依頼の原文で、こちらは id。 */
  request_id?: string

  /** 協議の行に出す最後のやり取りと、次に待つもの。 */
  last?: { text: string; at?: string; by?: string }
  /** 確認では承認後に進む工程。 */
  next?: string

  /** report: したこと。理由と戻し方つき。 */
  done?: { what: string; why?: string; undo?: string; task?: string }[]

  /** waiting: 何の返事を待ち、いつから、返事で何を再開し、いつ催促するか。 */
  awaiting?: { who: string; what: string; since: string; resumes?: string; remind_at?: string }

  links?: Link[]
  quote?: string
  repo?: Repo

  resolved_by?: 'user' | 'owner'
  resolved_at?: string
  /** 移し替え（migrate-v3）が resolved_at を操作や作った時刻から推して補った。 */
  resolved_at_inferred?: boolean
  /** 見てを、深田さんの操作（これでよい・直し・話す）が無いまま窓口が閉じた（移し替えが付ける）。対応済みに印を出す。 */
  closed_without_review?: boolean
  resolved_option?: string
  resolved_text?: string

  /** decide・review の、この版で承認を求める要素（9.2）。提案のページの「要素の一覧」はここから作る。 */
  elements?: { n: number; text: string }[]
  /** 反映し終えたカードの相談の返し（return_id）。窓口が判断の記録と帳簿に入れたら足す（設計 10.7 の 1）。 */
  from_returns?: string[]
  /** 版の違い・増えた判断で保留にした返し。相談が返し直すまで残す。 */
  held_returns?: string[]
  /** 要素ごとの行き先。task（タスクの id）・request（「r30#2」の形で依頼と済の条件の番号）・skip（やらない理由）のどれか 1 つ。 */
  element_map?: ElementMap[]
  /**
   * 1 枚のカードに「済になるタスク」と「着手するタスク」が混ざるときだけ書く、結び付きごとの効果（タスクの id → done・start・none）。
   * 書かなければ種類の今の意味で決める（state.ts の cardEffect。R204）。
   */
  effects?: Record<string, CardEffect>
  /**
   * 窓の「整理・棚卸し」の指示（tidy の op_id）への結果の報告（kind: report）が、どの指示に答えたか。重なった指示は 1 枚で全部の番号を並べる。
   * 書く道具は、このカードを書いた同じ書き込みでこれらの番号を applied_ops に足す（報告の無い反映済みを作らない。t163）。
   */
  tidy_ops?: number[]
  /** tidy_ops の前の形（1 つの番号）。読むときだけ tidy_ops と同じに扱い、新しく書くカードには使わない（tidyOpsOf）。 */
  tidy_op?: number
}
/** カードを押したときに、結んだタスクに起きること。done: 済、start: このカードの待ちが解けて着手できる、none: 何も起きない。 */
export type CardEffect = 'done' | 'start' | 'none'
export const CARD_EFFECTS: CardEffect[] = ['done', 'start', 'none']
export type ElementMap = { n: number; task?: string; request?: string; skip?: string }
/** 行き先（element_map）の無い要素の番号。 */
export const unmappedElements = (c: Pick<Card, 'elements' | 'element_map'>) =>
  (c.elements ?? []).map((e) => e.n).filter((n) => !(c.element_map ?? []).some((m) => m.n === n))

export type RequestKind = 'work' | 'question' | 'decide' | 'send'
export const REQUEST_KINDS: RequestKind[] = ['work', 'question', 'decide', 'send']
export type EvidenceKind = 'commit' | 'pr' | 'url' | 'answer' | 'op' | 'post'
export const EVIDENCE_KINDS: EvidenceKind[] = ['commit', 'pr', 'url', 'answer', 'op', 'post']
/**
 * 済の条件（done_when の番号、0 始まり）を満たした証拠。op は「これでよい」「送った」などの操作で、どのカードのどの版に押したかを持つ。
 * post は見張りが読み取った相手のスレッドへの投稿の URL（送るの済。読み取る仕組みは版 3 ではまだ無い）。
 */
export type Evidence = { /** 済の条件の番号（1 始まり）。 */ when: number; kind: EvidenceKind; ref: string; card?: string; rev?: number }
/**
 * 依頼の帳簿の 1 行。state は版 2 の古い行だけが持つ（新しい行の状態は state.ts が証拠から決める）。legacy は移し替えの時点にあった行の印で、
 * 発言と済の条件を検査しない。deliverables は版 1 から写した成果物の記録で、画面は読まない。
 */
export type Request = {
  id: string; at: string; title: string; quote?: string; state?: 'open' | 'done'; tasks?: string[]; deliverables?: unknown[]
  utterances?: { id: string; quote: string }[]
  kind?: RequestKind
  done_when?: string[]
  evidence?: Evidence[]
  check?: boolean
  legacy?: boolean
  /** 発言の記録（utterances.jsonl）で結べない依頼・窓口の約束の出典（9.1）。utterances か source のどちらかが要る。 */
  source?: { session?: string; at: string; quote: string }
  /** 台帳の行の id（照合と再生のため）。 */
  ledger?: string[]
  /** カードの相談の返しから起こした依頼なら、その return_id。 */
  from_return?: string
}
/** 発言の仕分けの位置（utterances.jsonl の id）。through までの発言は、依頼に結んだか none に入れてある。 */
/**
 * notices_through は Orca の知らせ（notices.jsonl の n-…）の仕分けの位置。no_wait は、開いた person・event の待ちと照らして、
 * どの待ちも解かなかった発言・知らせの id（解いたものは tasks[].wait.met の by が指す。R204）。
 */
export type Intake = { through?: string; none?: string[]; checked_through?: string; notices_through?: string; no_wait?: string[] }
/** .orca/cockpit/rulings.jsonl の 1 行のうち、窓が読む欄。affects は範囲を変える判断で見直すタスク（9.5）。 */
export type Ruling = {
  id: string; affects?: string[]; from_return?: string
  at?: string; kind?: string; text?: string; quote?: string; dec?: string; supersedes?: string[]
  scope?: string; allow?: boolean
}
/**
 * カードの相談が窓口に返したもの（返しの記録 <カード id>.returns.jsonl の行。consult-return が番号を付けて書く）。窓は読むだけで、反映は窓口が書く道具で行う。
 * card は行に無ければ記録のファイル名のカード。
 */
export type ConsultReturn = {
  return_id: string; card?: unknown; rev?: number; choice?: string | null
  decisions?: { text?: string; quote?: string; utterance?: string }[]; requests?: { quote?: string; utterance?: string }[]; open?: string[]
  conflict_of?: unknown
}
/** 返しの照合に使う、帳簿と移したカードの生の欄（画面の形の検査で外したカードも含める。consult_returns.py の ledger_cards と同じ）。 */
export type ReturnMark = { id: unknown; from_returns?: unknown[]; held_returns?: unknown[] }
/** カードの相談。path は相談のメモ（<root>/.orca/consult/<カード id>.md）、returnsPath は返しの記録（<カード id>.returns.jsonl）の絶対パス。 */
export type ConsultMemo = { card: string; path: string; returnsPath: string; returns: ConsultReturn[] }
export const ASK_ID = /^ask\d+$/
/** 「これで決める」の op の item_id（#ask:<質問 id>）。orchestration の question の行（#ask:msg_…）とは id の形で分ける。 */
export const askItem = (id: string) => `#ask:${id}`
export const isAskItem = (id: string) => /^#ask:ask\d+$/.test(id)
/** 帳簿の asks[] の 1 行（窓口が返しを反映したら書く。cockpit skill の schema.md）。 */
export type AskRecord = {
  id: string; card?: string; task?: string; stream?: string; memo?: string
  from_returns?: string[]; held_returns?: string[]
  notify?: { return_id: string; task?: string; message_id?: string }[]
}
/** 返しの照合に使う、帳簿と移したものの生の asks[]（id が文字列の行だけ）。 */
export type AskMark = { id: string; from_returns?: unknown; held_returns?: unknown; notify?: unknown }
export type AskReturn = { return_id: string; op?: unknown; decisions?: { text?: string; utterance?: string }[]; requests?: { utterance?: string }[] }
/** 質問と答えの控え（ask-<id>.md）の節。q: 深田さんの質問、a: 答え、n: 窓・窓口からの知らせ。time は HH:MM。 */
export type AskEntry = { kind: 'q' | 'a' | 'n'; time: string; text: string; utterance?: string }
/**
 * 窓からの質問 1 つ。path・returnsPath は絶対パス。at は写した窓口の会話の時点（「22:40」）。結び先（card・task・stream）は 1 つまで。
 * first は最初の質問の文（一覧の題）、updated は控えか返しの記録を最後に書いた時刻（ISO。一覧の時刻と並び）、
 * omitted は窓に送るときに外した古い節の数。
 */
export type AskThread = {
  id: string; path: string; returnsPath: string; card?: string; task?: string; stream?: string; at?: string
  entries: AskEntry[]; returns: AskReturn[]
  answers: number
  first?: string
  updated?: string
  omitted?: number
  decide?: AskAnswer
  /** decide の答えの【選べる案】（無ければ無い）。 */
  choices?: AskChoice[]
}
/** どの答えで決めたか。n は控えの中の答えの通番（同じ分・同じ書き出しの別の答えと分ける）、head は読むための頭 80 字。 */
export type AskAnswer = { at: string; head: string; n: number }

export function answerParts(text: string): { at?: string; body: string } {
  const lines = text.split('\n')
  const at = /^\s*窓口の会話\s*(.+?)\s*時点/.exec(lines[0] ?? '')?.[1]
  const rest = (at ? lines.slice(1) : lines).join('\n')
  const cut = rest.search(/^【窓口への返し】/m)
  return { ...(at && { at }), body: (cut >= 0 ? rest.slice(0, cut) : rest).trim() }
}
/** 決める候補の頭の文。太字の記号は外して読む（本文は窓が Markdown で描く。R167）。 */
export const answerHead = (text: string) => answerParts(text).body.replace(/\*\*(.+?)\*\*/g, '$1').replace(/\s+/g, ' ').slice(0, 80)
/** 最後の質問より後の、最後の答えの節。 */
function latestAnswerEntry(entries: AskEntry[]): AskEntry | undefined {
  const lastQ = entries.findLastIndex((e) => e.kind === 'q')
  return entries.slice(lastQ + 1).findLast((e) => e.kind === 'a')
}
export function latestAnswer(entries: AskEntry[]): AskAnswer | undefined {
  const a = latestAnswerEntry(entries)
  return a && { at: a.time, head: answerHead(a.text), n: entries.filter((e) => e.kind === 'a').length }
}
/** 答えの末尾の【選べる案】の 1 行（写しが書く。nix-darwin の claude/roles/ask.md）。pick は推しの案。 */
export type AskChoice = { key: string; title: string; pick?: true }
/**
 * 答えの中で最後の「【選べる案】」の行から続く「- A: 題」の行（2〜5 行）。閉じたコードフェンスの中は読まない（控えの節の見出しと同じ扱い）。
 * 形の違う行で止め、形が無い・行数が合わない答えは空（文章から案を推し量らない）。
 */
export const askChoices = (text: string): AskChoice[] => choiceBlock(text)?.choices ?? []
export function withoutChoices(text: string): string {
  const b = choiceBlock(text)
  return b ? (b.text.slice(0, b.start) + b.text.slice(b.end)).trim() : text
}
function choiceBlock(text: string): { text: string; start: number; end: number; choices: AskChoice[] } | undefined {
  const t = text.replace(/\r\n?/g, '\n')
  const fenced: [number, number][] = []
  for (let m, re = /^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm; (m = re.exec(t)); ) fenced.push([m.index, m.index + m[0].length])
  const mark = [...t.matchAll(/^【選べる案】[ \t]*$/gm)].filter((m) => !fenced.some(([a, b]) => m.index! > a && m.index! < b)).at(-1)
  if (!mark) return undefined
  const out: AskChoice[] = []
  let end = mark.index! + mark[0].length
  for (const line of t.slice(end + 1).split('\n')) {
    const m = /^- ([A-Z]): (.+?)[ \t]*$/.exec(line)
    if (!m || out.some((c) => c.key === m[1])) break
    const pick = /（推し）$/.test(m[2]!)
    const title = m[2]!.replace(/[ \t]*（推し）$/, '')
    if (!title) break
    out.push({ key: m[1]!, title, ...(pick && { pick: true as const }) })
    end += line.length + 1
  }
  return out.length >= 2 && out.length <= 5 ? { text: t, start: mark.index!, end, choices: out } : undefined
}
/** 最後の質問より後の、最後の答えの【選べる案】。 */
export function latestChoices(entries: AskEntry[]): AskChoice[] {
  const a = latestAnswerEntry(entries)
  return a ? askChoices(answerParts(a.text).body) : []
}
/** 「窓口に返す」で写しに届ける深田さんの言葉。案を選んだら「案 A で。」、書いたらその文。どちらも無い古い op は無い。 */
export const askWords = (o: Pick<Op, 'choice' | 'text'>): string | undefined => (o.choice ? `案 ${o.choice} で。` : o.text?.trim() || undefined)
export const unanswered = (entries: AskEntry[]) => entries.filter((e) => e.kind !== 'n').at(-1)?.kind === 'q'
/** 窓から送る質問の中の、控えの節の見出しと同じ形の行（貼ったログの例など）を 1 字下げる。hook は本文をそのまま控えに書くため（Codex 2 回目 重大 1）。 */
export const escapeAskSections = (q: string) => q.replace(/^(?=### (?:質問|答え|知らせ) \d{1,2}:\d{2})/gm, ' ')
/** .orca/cockpit/utterances.jsonl の 1 行（hook が書く）。id の無い古い行は仕分けの検査に入れない。 */
export type Utterance = { id?: string; at: string; prompt?: string; relay?: boolean }

export type Cockpit = {
  version: 2
  workspace: { name: string; milestones?: Milestone[] }
  /** 窓口。run_id は窓口の orchestration の Run（カードの相談と窓からの質問の返しの宛先）。main の無かった帳簿に Run だけを書くと run_id だけになる。 */
  main?: { session?: string; agent?: string; terminal?: string; run_id?: string }
  phases?: string[]
  streams: Stream[]
  tasks: Task[]
  owners?: Owner[]
  routes?: Route[]
  cards: Card[]
  requests?: Request[]
  intake?: Intake
  notes_ref?: string
  applied_ops?: number[]
  asks?: AskRecord[]
  /** 待ちと済を事実から決める形（R204）に移した時刻。移し替え（migrate-facts）が書く。あれば書く道具が状況の文の古さと見直しを確かめる。 */
  facts_since?: string
}

/**
 * talk に text があれば、見ての「直してほしいことを書く」で書いた直しの指示（原文）。カードは話し中（直し待ち）になる。
 * 利用者の操作。decide は選択肢（option_id）か別の答え（option_id "other" と text）、accept は見ての「これでよい」、
 * sent は送った・済ませた、skip は送らない・返事は要らない・止める、delegate は「この案件では任せる」（許したうえで以後を任せる）、
 * talk は担当と話し始めた（カードは話し中になる）、ack は報告を読んだ、revert は報告の n 番目を戻して、undo は取り消し。
 */
/** repeat: 「記録の再読を依頼」。前に伝えたことをメインが落としたという合図で、item_id は空。メイン側の hook が押下を数え、新しいチャットへの引き継ぎに使う。 */
/**
 * dismiss: Orca から作った詰まり（item_id は「#agent:…」「#dispatch:…」「#ask:…」、item_rev は止まった時刻の ms）の「済ませた」。
 * 帳簿に無い行への返答で、窓口が反映するものは無い（未反映の操作に数えない）。同じ失敗のあいだだけその行を出さない。
 */
/**
 * ask_decide: 窓からの質問の「これで決める」。item_id は #ask:<質問 id>、item_rev は 0、answer はどの答えか、choice は選んだ案、text は書いて返した文。窓口はこの op だけでは何もせず、
 * op にこの op_id を持つ返しが届いたら反映し、同じ書き込みで applied_ops に足す（cockpit skill の ops.md）。
 */
/**
 * answer: 停止の行の「答える」「許可」で、窓から問いの主に答えを届けた記録。item_id は行の id（#ask:msg_…・#cowork:<仕事>・#agent:…）、item_rev は聞いた時刻の ms。
 * text は深田さんの言葉の原文（選んだら選択肢の文）、via は届け方、to は届け先、key は端末に送った番号。届けてから書く（届かなければ書かない）。
 * 窓口はこの op で何も届け直さず、判断の記録に残すものがあれば残して applied_ops に足す（cockpit skill の ops.md）。
 */
/**
 * tidy: 窓の全体の「整理・棚卸し」から窓口に出した指示（r132）。item_id は空、item_rev は 0、option_id は既定の指示の種類（自由に書いたときは無い）、
 * text は送った指示の文の全文。窓口は cockpit skill の references/tidy.md の手順で実行し、結果の報告のカードの tidy_ops にこの op_id を書く。
 */
export type OpType = 'decide' | 'accept' | 'sent' | 'skip' | 'delegate' | 'talk' | 'ack' | 'revert' | 'undo' | 'repeat' | 'dismiss' | 'ask_decide' | 'answer' | 'tidy'
export const OP_TYPES: OpType[] = ['decide', 'accept', 'sent', 'skip', 'delegate', 'talk', 'ack', 'revert', 'undo', 'repeat', 'dismiss', 'ask_decide', 'answer', 'tidy']
/** 整理・棚卸しの既定の指示の種類（tidy の option_id）。値は画面の語を変えても変えない（窓口の手順が種類で分かれるため）。 */
export type TidyKind = 'workers' | 'cockpit' | 'inventory'
export const TIDY_KINDS: TidyKind[] = ['workers', 'cockpit', 'inventory']
export const TIDY_LABEL: Record<TidyKind, string> = { workers: 'workerとworktreeの整理', cockpit: '操縦席の整理', inventory: '棚卸し' }
/** answer の届け方。reply は問いへの返事（と宛先への写し）、dispatch は端末の担当の今の Dispatch への知らせ、chat は担当のチャットへの発言、keys は端末へのキー。 */
export type AnswerVia = 'reply' | 'dispatch' | 'chat' | 'keys'
export const ANSWER_VIA: AnswerVia[] = ['reply', 'dispatch', 'chat', 'keys']
export const isAnswerItem = (id: string) => (id.startsWith('#ask:') && !isAskItem(id)) || id.startsWith('#agent:') || id.startsWith(COWORK_ID)
/** 一緒に作る仕事の行の id の頭（R145）。帳簿のカードではなく、担当のチャットの Orca の様子から作る（state.ts の coworkRows）。 */
export const COWORK_ID = '#cowork:'
/** Orca のチャットのエージェントの handle の頭（orca agent launch --surface chat・consult --card が返す。端末の handle は term_…）。 */
export const CHAT_HANDLE = 'orca_session_id:'
/** Orca から作った詰まりの行の id（帳簿に無い）。 */
export const isSynthetic = (id: string) => id.startsWith('#agent:') || id.startsWith('#dispatch:') || id.startsWith('#ask:')
/** 「済ませた」で隠せる詰まり。版（止まった時刻）が取れないもの（0）は、次の停止と見分けられないので隠させない。 */
export const dismissable = (c: Pick<Card, 'id' | 'rev'>) => isSynthetic(c.id) && c.rev > 0
export type Op = {
  op_id: number
  at: string
  item_id: string
  item_rev: number
  type: OpType
  option_id?: string
  undo_of?: number
  target?: number
  text?: string
  /** talk: 窓が立てた（前に出した）カードの相談のタブの端末の handle。タブが Orca から消えたら話し中の印を外す。 */
  terminal?: string
  answer?: AskAnswer
  /** ask_decide: 選んだ【選べる案】の記号（A など）。書いた文で返したときは text。どちらも無いのは古い「この答えを窓口に返す」。 */
  choice?: string
  /** answer: 届け方と届け先（msg_…・run:…・dispatch:…・term_…）、端末に送った番号。 */
  via?: AnswerVia
  to?: string[]
  key?: number
}
export type UserLog = { ops: Op[] }
export type Archive = { cards: Card[] }
/** .orca/cockpit/handoff.json。メイン側の hook が、メインを新しいチャットに引き継いだときに書く。 */
export type Handoff = { at: string; reason: string }
export function parseHandoff(text: string): Handoff | undefined {
  const v = JSON.parse(text) as Partial<Handoff>
  return typeof v?.at === 'string' && typeof v.reason === 'string' ? { at: v.at, reason: v.reason } : undefined
}

export const OTHER = 'other'
export const TEXT_MAX = 4000
export const UNDO_GRACE_MS = 10_000
/** 工程の段。どの仕事も同じ 5 段で並べる（R82）。名前は業務の漢語（R135）。帳簿の phase は自由な名前のまま、読むときに段へ寄せる。 */
export const STAGES = ['調査', '決定', '作成', '確認', '反映'] as const
export type Stage = (typeof STAGES)[number]
/** 読み替えの元。帳簿は前の和語の名前（調べる・決める・作る・確かめる・入れる）で書かれていることがあるので、書き換えなくても同じ段に寄せる。 */
const STAGE_NAMES: Record<Stage, string[]> = {
  調査: ['調査', '調べる'],
  決定: ['決定', '決める', '要件', '設計'],
  作成: ['作成', '作る', '実装', '2 周目（Neon）'],
  確認: ['確認', '確かめる', '確かめ', '実地確認', '見てもらう', '見直し'],
  反映: ['反映', '入れる', 'push', 'switch 待ち']
}
/** 帳簿の phase の段。対応に無い名前は undefined（推測でどこかの段に入れない）。 */
export const stageOf = (phase: string): Stage | undefined => STAGES.find((s) => STAGE_NAMES[s].includes(phase))

/** 利用者が書いた文の検証。切り詰めずに断る（末尾の条件が落ちた文を決定として扱わないため）。 */
export function textError(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  if (typeof text !== 'string') return '文の形が違います'
  if (text.length > TEXT_MAX) return `${TEXT_MAX} 字までです（今 ${text.length} 字）。分けて送ってください`
  return undefined
}


export const TASK_STATES: TaskState[] = ['stop', 'run', 'wait', 'idle', 'ok']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

type Shape = (v: unknown) => boolean
const str: Shape = (v) => typeof v === 'string'
const strs: Shape = (v) => Array.isArray(v) && v.every(str)
/** オブジェクトで、need の欄が文字列、opt の欄が無いか文字列。 */
const obj = (need: string[], opt: string[] = []): Shape => (v) =>
  isObj(v) && need.every((k) => str(v[k])) && opt.every((k) => v[k] === undefined || str(v[k]))
const list = (one: Shape): Shape => (v) => Array.isArray(v) && v.every(one)
const filled = (v: unknown) => typeof v === 'string' && !!v.trim()
export const DAY: Shape = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  // 月 13・日 00 は Invalid Date になり toISOString が投げる。2/30 は 3 月に繰り上がるので、戻した日付で比べる。
  const t = new Date(`${v}T00:00:00Z`)
  return Number.isFinite(t.getTime()) && t.toISOString().startsWith(v)
}
export const WATCH_SHAPE: Shape = (v) =>
  isObj(v) && Object.keys(v).every((k) => ['automation', 'targets', 'to'].includes(k)) && filled(v.automation) && Array.isArray(v.targets) && v.targets.length > 0 && v.targets.every(filled) && filled(v.to)
/** カードの相談の返しの id（<カード id>-<連番>）。連番の数字は返しを保存する consult_returns.py（python の \d）と同じく Unicode の十進数字を受ける。 */
export const RETURN_ID = /^[A-Za-z0-9_]+-\p{Nd}+$/u
export const returnId: Shape = (v) => str(v) && RETURN_ID.test(v as string)
const table: Shape = (v) => isObj(v) && strs(v.columns) && list(strs)(v.rows)
const manualText = ['where', 'command', 'check', 'why_human', 'time', 'hold']
export const OPTION_COLUMNS = ['what_happens', 'pros', 'risk_and_effort'] as const

/** 画面と状態の計算が読むカードの欄の形。種類・状態・id は parseCockpit が先に断る。 */
export const CARD_SHAPE: Record<string, Shape> = {
  write_seq: Number.isSafeInteger,
  ...Object.fromEntries(['by', 'at', 'created_at', 'after_card', 'due', 'stream', 'owner', 'purpose', 'asked', 'routed', 'why', 'fallback', 'figure', 'request', 'request_id', 'href', 'diff', 'target', 'effect', 'undo',
    'scope', 'reason', 'since', 'unblock', 'next', 'quote', 'issue', 'stance', 'resolved_at', 'resolved_option', 'resolved_text'].map((k) => [k, str])),
  reply: (v) => v === 'needed' || v === 'none',
  resolved_at_inferred: (v) => typeof v === 'boolean', closed_without_review: (v) => typeof v === 'boolean',
  resolved_by: (v) => v === 'user' || v === 'owner',
  answerable: (v) => typeof v === 'boolean',
  manual: (v) => isObj(v) && obj([], manualText)(v) && (v.steps === undefined || strs(v.steps)) && (v.targets === undefined || table(v.targets)),
  tasks: strs, look_for: strs, evidence: strs, known: strs, undecided: strs,
  // 返しの照合は python と同じく配列の値をそのまま使う（1 つの書き間違いで欄ごと落とさない）。書く道具は形を別に確かめる。
  from_returns: Array.isArray, held_returns: Array.isArray,
  from: obj(['who'], ['via', 'at', 'href']),
  draft: (v) => isObj(v) && (v.attachments === undefined || strs(v.attachments)) && obj(['to', 'text'], ['via', 'href'])(v) && ((v as Draft).format === undefined || DRAFT_FORMATS.includes((v as Draft).format!)),
  situation: obj([], ['prior', 'problem', 'ask']),
  context: obj([], CONTEXT_FIELDS.map(([k]) => k)),
  options: list((v) => obj(['id', 'label'], ['example', 'body', ...OPTION_COLUMNS])(v) && ((v as { recommended?: unknown }).recommended === undefined || typeof (v as { recommended?: unknown }).recommended === 'boolean')),
  compare: (v) => str(v) || table(v),
  background: obj(['text'], ['quote', 'date']),
  last: obj(['text'], ['at', 'by']),
  done: list(obj(['what'], ['why', 'undo', 'task'])),
  awaiting: obj(['who', 'what', 'since'], ['resumes', 'remind_at']),
  links: list(obj(['label', 'href'])),
  elements: list((v) => isObj(v) && Number.isInteger(v.n) && str(v.text)),
  element_map: list((v) => isObj(v) && Number.isInteger(v.n) && ['task', 'request', 'skip'].filter((k) => v[k] !== undefined).length === 1 && ['task', 'request', 'skip'].every((k) => v[k] === undefined || str(v[k]))),
  repo: (v) => str(v) || (isObj(v) && Object.values(v).every(str)),
  effects: (v) => isObj(v) && Object.values(v).every((x) => CARD_EFFECTS.includes(x as CardEffect)),
  tidy_ops: (v) => Array.isArray(v) && v.length > 0 && v.every((n) => Number.isInteger(n) && n > 0),
  tidy_op: (v) => Number.isInteger(v) && (v as number) > 0
}

/** 報告が答えた整理・棚卸しの指示の番号（前の形の tidy_op も含める）。形の違う値は数えない（形の誤りは badFields が名指しする）。 */
export const tidyOpsOf = (c: Card): number[] => [
  ...new Set([...(CARD_SHAPE.tidy_ops!(c.tidy_ops) ? c.tidy_ops! : []), ...(CARD_SHAPE.tidy_op!(c.tidy_op) ? [c.tidy_op!] : [])])
]

/** 同じ整理・棚卸しの指示か（種類と、前後の空白を除いた文が同じ）。文の中の改行や引用は比べる（窓口は文を範囲と注文として読むため）。 */
export const sameTidy = (o: Op, kind: string | undefined, text: string | undefined): boolean =>
  o.type === 'tidy' && (o.option_id ?? undefined) === (kind ?? undefined) && (o.text ?? '').trim() === (text ?? '').trim()

/** 形の違う欄の名前（書く道具は書く前に断り、読み込みは外して名指しする）。 */
export function badFields(c: Card): string[] {
  const rec = c as unknown as Record<string, unknown>
  return Object.keys(CARD_SHAPE).filter((k) => rec[k] !== undefined && rec[k] !== null && !CARD_SHAPE[k]!(rec[k]))
}

/**
 * 形の違う欄を外し、外したことを 1 行ずつ返す。カードは窓口（エージェント）が書くので、1 枚の欄の書き間違い（evidence を文字列で書くなど）で
 * 窓全体の描画を止めず、そのカードを名指しして欄を出さずに表示する（2026-11-21 に v88・v89 の evidence で見てのカードが押せなくなった）。
 */
export function dropBadFields(cards: Card[], where: string): string[] {
  const out: string[] = []
  for (const c of cards) {
    const rec = c as unknown as Record<string, unknown>
    const bad = badFields(c)
    for (const k of Object.keys(CARD_SHAPE)) if (rec[k] === null) delete rec[k]
    // 手作業の頼みは、形が違っても「済ませた」で返す票のままにする（消すと許す・任せるが押せてしまう）。正しい下の欄だけを残す。
    const m = rec.manual
    for (const k of bad) delete rec[k]
    if (bad.includes('manual'))
      rec.manual = isObj(m) ? Object.fromEntries(Object.entries(m).filter(([k, x]) => (k === 'steps' ? strs(x) : k === 'targets' ? table(x) : manualText.includes(k) && str(x)))) : {}
    if (bad.length) out.push(`${where}のカード ${c.id}「${c.title}」の ${bad.join('・')} の形が違うので、その欄を出さずに表示しています`)
  }
  return out
}

/** at の無いカードは作成時刻で補う。 */
export function upgradeCard(c: Card): Card {
  if (!c.at && c.created_at) c.at = c.created_at
  return c
}

/** 読み書きの両方で廃止を知らせる欄（R204）。 */
export const LEGACY_TASK_KEYS = ['status', 'waiting_on', 'waiting_since', 'check_on'] as const

/** タスクの省略できる欄の形（id・title・phase・state・worker は parseCockpit が先に断る）。 */
export const TASK_SHAPE: Record<string, Shape> = {
  stream: str, next: str, goal: str, sources: strs, reviewed_for: strs,
  done: list((d) => str(d) || obj(['text'], ['at'])(d)),
  repo: (v) => str(v) || (isObj(v) && Object.values(v).every(str)),
  wait: (v) => WAIT_SHAPE(v), after: strs
}
const WAIT_TEXT: Record<WaitKind, string[]> = { person: ['who', 'what'], event: ['what'], date: ['on', 'what'], slot: ['why'] }
/** 待ちの形。種類ごとに要る欄（person: who・what、event: what、date: on・what、slot: why）と、解いた事実 met の形。 */
export const WAIT_SHAPE: Shape = (v) =>
  isObj(v) && WAIT_KINDS.includes(v.kind as WaitKind) && WAIT_TEXT[v.kind as WaitKind].every((k) => filled(v[k]))
  && Object.keys(v).every((k) => ['kind', 'who', 'what', 'where', 'since', 'on', 'why', 'probe', 'need', 'met'].includes(k))
  && ['who', 'what', 'where', 'since', 'why', 'probe'].every((k) => v[k] === undefined || str(v[k]))
  && (v.on === undefined || DAY(v.on)) && (v.need === undefined || (Number.isInteger(v.need) && (v.need as number) >= 1))
  && (v.met === undefined || list((m) => obj(['by', 'at'], ['note'])(m) && filled((m as WaitMet).by))(v.met))
/** 時刻の文字列を比べられる数にする。操作の UTC（Z）と窓口が書いた +09:00 が混ざるので、文字列のまま比べない。読めなければ 0。 */
export const timeOf = (s: string | undefined): number => {
  const t = Date.parse(s ?? '')
  return Number.isNaN(t) ? 0 : t
}

/** orchestration の Run の id（run_ で始まる）。 */
export const RUN_ID = (v: unknown): v is string => typeof v === 'string' && /^run_\S+$/.test(v)
export const WORKER_SHAPE: Shape = (w) => isObj(w) && str(w.task_id) && filled(w.run_id) && (w.dispatch_id === undefined || str(w.dispatch_id))
const EVIDENCE_SHAPE: Shape = (e) => isObj(e) && Number.isInteger(e.when) && EVIDENCE_KINDS.includes(e.kind as EvidenceKind) && str(e.ref)
  && (e.card === undefined || str(e.card)) && (e.rev === undefined || Number.isInteger(e.rev))
/** 依頼の帳簿の欄の形。id は parseCockpit が先に断る。 */
export const REQUEST_SHAPE: Record<string, Shape> = {
  at: str, title: str, quote: str, state: (v) => v === 'open' || v === 'done', tasks: strs,
  utterances: list(obj(['id', 'quote'])), kind: (v) => REQUEST_KINDS.includes(v as RequestKind), done_when: strs, evidence: list(EVIDENCE_SHAPE),
  check: (v) => typeof v === 'boolean', legacy: (v) => typeof v === 'boolean',
  source: obj(['at', 'quote'], ['session']), ledger: strs, from_return: returnId
}
export const INTAKE_SHAPE: Shape = (v) => obj([], ['through', 'checked_through'])(v) && ((v as Intake).none === undefined || strs((v as Intake).none))

/** カード 1 枚の id・題・版・種類・状態が読めるか。読めなければ理由。画面で class 名や印に使うので、知らない値は断る。 */
export function cardHeadError(c: unknown): string | undefined {
  if (!isObj(c) || typeof c.id !== 'string' || typeof c.title !== 'string' || typeof c.rev !== 'number') return 'id・title・rev を読めない'
  if (c.id.startsWith('#')) return 'id が # で始まる（Orca から作る詰まりの行のために空けてある）'
  if (!KINDS.includes(c.kind as CardKind)) return `kind が不正: ${String(c.kind)}`
  if (c.kind === 'talk' && c.state !== 'done') return '開いた talk は使えません。相談は consult で書いてください'
  if (c.state !== 'open' && c.state !== 'waiting' && c.state !== 'done') return `state が不正: ${String(c.state)}`
  return undefined
}

/**
 * 壊れた JSON・形の違うファイル・古い版は例外にし、呼び出し側が前回の表示を保てるようにする。
 * 1 枚のカード・1 つのタスクの形の誤りは、その 1 件だけを外して problems に「形の誤り」として名指しし、残りを描く
 * （帳簿は書く道具を通すが、Bash からの書き換えは止め切れないため）。
 */
export function parseCockpit(text: string, problems: string[] = []): Cockpit {
  const v: unknown = JSON.parse(text)
  if (!isObj(v)) throw new Error('cockpit.json がオブジェクトではありません')
  if (v.version !== VERSION || 'items' in v)
    throw new Error(`cockpit.json が古い形（version ${String(v.version ?? 1)}）です。版 ${VERSION} の cards が必要です。items は読めません`)
  if (!isObj(v.workspace) || !Array.isArray(v.cards) || !Array.isArray(v.tasks) || !Array.isArray(v.streams))
    throw new Error('cockpit.json に workspace・streams・tasks・cards がありません')
  v.tasks = (v.tasks as Record<string, unknown>[]).filter((t) => {
    const retired = isObj(t) && LEGACY_TASK_KEYS.find((k) => k in t)
    const why = !isObj(t) || typeof t.id !== 'string' ? 'id を読めない'
      : typeof t.title !== 'string' || typeof t.phase !== 'string' ? 'title・phase を読めない'
      : !TASK_MARKS.includes(t.state as TaskMark) ? `state が不正: ${String(t.state)}（open か ok）`
      : retired ? `${retired} は廃止しました。待ちは wait、前提は after、状況は仕事の status に書いてください`
      : t.worker !== undefined && !WORKER_SHAPE(t.worker) ? 'worker の形が不正。{ run_id, task_id } で書く'
      : undefined
    if (why) problems.push(`形の誤り: cockpit.json のタスク ${String(t?.id)}（${why}）。このタスクは表示していません`)
    if (why) return false
    const bad = Object.keys(TASK_SHAPE).filter((k) => t[k] != null && !TASK_SHAPE[k]!(t[k]))
    for (const k of bad) delete t[k]
    if (bad.length) problems.push(`cockpit.json のタスク ${String(t.id)} の ${bad.join('・')} の形が違うので、その欄を出さずに表示しています`)
    return true
  })
  v.cards = (v.cards as unknown[]).filter((c) => {
    const why = cardHeadError(c)
    if (why) problems.push(`形の誤り: cockpit.json のカード ${String((c as { id?: unknown })?.id)}（${why}）。このカードは表示していません`)
    return !why
  })
  for (const st of v.streams as Record<string, unknown>[])
    if (isObj(st) && st.form !== undefined && !FORMS.includes(st.form as StreamForm)) {
      problems.push(`cockpit.json の仕事 ${String(st.id)} の form（${String(st.form)}）が不正なので、形が書かれていない仕事として出しています`)
      delete st.form
    }
  for (const st of v.streams as Record<string, unknown>[])
    for (const k of ['summary', 'status', 'status_basis'] as const)
      if (isObj(st) && st[k] != null && (k === 'status_basis' ? !strs(st[k]) : typeof st[k] !== 'string')) {
        problems.push(`cockpit.json の仕事 ${String(st.id)} の ${k} が文字列でないので、その欄を外して読んでいます`)
        delete st[k]
      }
  for (const st of v.streams as Record<string, unknown>[])
    if (isObj(st) && st.watch !== undefined && (st.form !== 'watch' || !WATCH_SHAPE(st.watch))) {
      problems.push(`cockpit.json の仕事 ${String(st.id)} の watch ${st.form !== 'watch' ? 'は見張る仕事（form: watch）だけが持つ' : 'の形が違う（{ automation, targets, to }）'}ので、その欄を外して読んでいます`)
      delete st.watch
    }
  for (const key of ['owners', 'routes', 'requests'] as const)
    if (v[key] !== undefined && (!Array.isArray(v[key]) || (v[key] as unknown[]).some((x) => !isObj(x) || typeof x.id !== 'string')))
      throw new Error(`cockpit.json の ${key} の形が不正です`)
  for (const o of (v.owners ?? []) as Record<string, unknown>[]) {
    if (typeof o.terminal === 'string' && o.terminal.startsWith(CHAT_HANDLE)) {
      problems.push(`cockpit.json の担当 ${o.id} の terminal はチャットの handle です。チャットは session に書いてください`)
      delete o.terminal
    }
    if (o.worker !== undefined && !WORKER_SHAPE(o.worker)) {
      problems.push(`cockpit.json の担当 ${o.id} の worker の形が不正です。{ run_id, task_id } で書いてください`)
      delete o.worker
    }
  }
  for (const r of (v.requests ?? []) as Record<string, unknown>[]) {
    const bad = Object.keys(REQUEST_SHAPE).filter((k) => r[k] !== undefined && !REQUEST_SHAPE[k]!(r[k]))
    for (const k of bad) delete r[k]
    if (bad.length) problems.push(`cockpit.json の依頼 ${String(r.id)} の ${bad.join('・')} の形が違うので、その欄を外して読んでいます`)
  }
  if (v.asks !== undefined) {
    if (!Array.isArray(v.asks)) problems.push('cockpit.json の asks が配列ではないので、質問の返しの札を出していません')
    v.asks = Array.isArray(v.asks) ? (v.asks as unknown[]).filter((x) => isObj(x) && typeof x.id === 'string') : undefined
  }
  if (isObj(v.main) && typeof v.main.terminal === 'string' && v.main.terminal.startsWith(CHAT_HANDLE)) {
    problems.push('cockpit.json の main.terminal はチャットの handle です。チャットの窓口は terminal を空にしてください')
    delete v.main.terminal
  }
  if (isObj(v.main) && v.main.run_id !== undefined && !RUN_ID(v.main.run_id)) {
    problems.push(`cockpit.json の main.run_id（${String(v.main.run_id)}）の形が違うので、その欄を外して読んでいます`)
    delete v.main.run_id
  }
  if (v.intake !== undefined && !INTAKE_SHAPE(v.intake)) {
    problems.push('cockpit.json の intake の形が違うので、発言の仕分けの検査を止めています')
    delete v.intake
  }
  problems.push(...dropBadFields(v.cards as Card[], 'cockpit.json '))
  for (const c of v.cards as Card[]) upgradeCard(c)
  return v as unknown as Cockpit
}

export function parseUserLog(text: string): UserLog {
  const v: unknown = JSON.parse(text)
  if (!isObj(v) || !Array.isArray(v.ops)) throw new Error('cockpit.user.json に ops がありません')
  return v as unknown as UserLog
}

export function parseArchive(text: string, problems: string[] = []): Archive {
  const v: unknown = JSON.parse(text)
  if (!isObj(v) || 'items' in v || !Array.isArray(v.cards)) throw new Error('cockpit.archive.json には cards が必要です。items は読めません')
  // 片付いたの列も同じ描画を通るので、id・題・種類が読めないカードは外し、欄の形も確かめる。
  const readable = (v.cards as Record<string, unknown>[]).filter((c) => isObj(c) && str(c.id) && str(c.title) && KINDS.includes(c.kind as CardKind))
  if (readable.length < v.cards.length) problems.push(`cockpit.archive.json の id・title・kind が読めないカード ${v.cards.length - readable.length} 枚を出していません`)
  const cards = readable.filter((c) => {
    if (c.kind !== 'talk' || c.state === 'done') return true
    problems.push(`cockpit.archive.json のカード ${c.id} は開いた talk なので表示できません`)
    return false
  })
  problems.push(...dropBadFields(cards as unknown as Card[], 'cockpit.archive.json '))
  return { cards: cards as unknown as Card[] }
}

export function nextOp(log: UserLog, op: Omit<Op, 'op_id'>): Op {
  const last = log.ops.reduce((n, o) => Math.max(n, o.op_id), 0)
  return { op_id: last + 1, ...op }
}

/**
 * カードの今。
 * - mine: 私の番（件数に数える種類なら数える）。「担当と話す」を押したカードも、同じ版のあいだは talking の印を付けて私の番に残す（R46）
 * - fixing: 見てで直しを頼んだ（本文つきの talk）。件数から外し、担当が直して rev が上がると mine に戻る
 * - waiting: 送ったあと顧客の返事を待っている
 * - closed: 済み。pending は担当がまだ受け取っていない（受け取り待ち）
 */
export type Status = 'mine' | 'fixing' | 'waiting' | 'closed'
export type CardView = {
  card: Card
  status: Status
  /** 利用者の操作を担当がまだ受け取っていない。 */
  pending: boolean
  /** 取り消せる操作（10 秒の間と、担当が受け取る前）。 */
  undoOp?: Op
  /** 済んだ理由（「決めた: …」）。 */
  how?: string
  when?: string
  chosen?: Option
  /** 見ての「直してほしいことを書く」で頼んだ直し（本文つきの talk の操作の text）。 */
  fix?: string
  /** 直しを頼んだあとの、書き直された版（前の版に頼んだ直しの文）。私の番に戻った行の印に使う。 */
  fixed?: string
  /** 「担当と話す」を押してから、担当・窓口がカードを書き直すまで（同じ版のあいだ）。since は押した時刻、terminal はカードの相談のタブ。 */
  talking?: { since: string; terminal?: string }
}

const CLOSING: OpType[] = ['decide', 'accept', 'sent', 'skip', 'delegate', 'ack']

function closedLabel(c: Card, type: OpType | undefined, option?: Option, text?: string): string {
  if (type === 'decide' && option?.id === OTHER) return `別の回答: ${text ?? ''}`
  if (type === 'decide' || (!type && option)) return `${c.kind === 'permit' ? '許可' : '決定'}: ${option?.label ?? text ?? '?'}`
  if (type === 'accept') return c.kind === 'permit' ? '許可' : '承認'
  if (type === 'sent') return c.kind === 'send' ? '送信済み' : '対応済み'
  if (type === 'skip') return c.kind === 'send' ? '送信しない' : c.kind === 'inbox' ? '返信不要' : c.kind === 'permit' ? '却下' : '見送り'
  if (type === 'delegate') return '許可・以後一任'
  if (type === 'ack') return '既読'
  return '担当が完了'
}

const SILENT: OpType[] = ['undo', 'repeat', 'dismiss']
/** 窓から出した指示の 1 件。applied は窓口（担当）が帳簿に反映したか。 */
export type Sent = { op: Op; card: Card; label: string; text?: string; applied: boolean }

/**
 * カードへ出した指示（操作の記録から作る。帳簿には書かない）。新しい順。取り消した操作と取り消しそのもの、
 * カードに結ばれない合図（repeat）、窓だけの記録の詰まりの「済ませた」は出さない。
 */
export function sentOps(cards: Card[], log: UserLog, appliedOps: number[] = []): Sent[] {
  const applied = new Set(appliedOps)
  const undone = new Set(log.ops.filter((o) => o.type === 'undo' && o.undo_of != null).map((o) => o.undo_of!))
  const byId = new Map(cards.map((c) => [c.id, c]))
  return log.ops
    .filter((o) => byId.has(o.item_id) && !SILENT.includes(o.type) && !undone.has(o.op_id))
    .map((o): Sent => {
      const c = byId.get(o.item_id)!
      // 選択肢の文言と戻す作業は、押した版が今のカードと同じときだけ今のカードから引く（版が変わると同じ id が別の中身を指す）。
      const same = o.item_rev === c.rev
      const old = same ? '' : `（版 ${o.item_rev}）`
      const [label, text] = o.type === 'decide' && o.option_id === OTHER ? ['別の回答', o.text]
        : o.type === 'decide' ? [`${closedLabel(c, 'decide', (same && c.options?.find((x) => x.id === o.option_id)) || { id: o.option_id ?? '', label: o.option_id ?? '?' })}${old}`, o.text]
        : o.type === 'talk' ? (o.text?.trim() ? ['修正を依頼', o.text] : ['協議を開始', undefined])
        : o.type === 'revert' ? [`戻すよう依頼${old}`, same ? c.done?.[o.target ?? -1]?.what : `${(o.target ?? 0) + 1} 件目`]
        : [`${closedLabel(c, o.type)}${old}`, o.text]
      return { op: o, card: c, label, text: text?.trim() || undefined, applied: applied.has(o.op_id) }
    })
    .sort((a, b) => timeOf(b.op.at) - timeOf(a.op.at) || b.op.op_id - a.op.op_id)
}

const USER_DONE: Record<CardKind, string> = {
  review: '承認', permit: '許可', decide: '決定', send: '送信済み', report: '既読', stuck: '回答', inbox: '返信不要', consult: '協議で決定', talk: '協議で決定'
}

/**
 * cockpit.json の状態に、操作ログのうち効いている操作を重ねる。live は Orca にある端末か（分からなければ渡さない）。
 * カードの相談のタブ（talk の op の terminal）が閉じたら、話し中の印を外す。
 */
export function overlay(c: Cockpit, log: UserLog, archive: Card[] = [], live?: (terminal: string) => boolean): CardView[] {
  const applied = new Set(c.applied_ops ?? [])
  const undone = new Set(log.ops.filter((o) => o.type === 'undo' && o.undo_of != null).map((o) => o.undo_of!))
  const byCard = new Map<string, Op[]>()
  for (const o of log.ops) byCard.set(o.item_id, [...(byCard.get(o.item_id) ?? []), o])
  const out: CardView[] = []
  for (const card of c.cards) {
    const ops = (byCard.get(card.id) ?? []).filter((o) => !undone.has(o.op_id) && o.type !== 'undo')
    const option = (id?: string) => (id === OTHER ? { id: OTHER, label: '別の答え' } : card.options?.find((x) => x.id === id))
    // 重ねるのは今の版に押した未反映の操作だけ。反映後と、担当が書き換えた後は cockpit.json を正にする。
    const act = ops.filter((o) => CLOSING.includes(o.type) && o.item_rev === card.rev && !applied.has(o.op_id)).at(-1)
    if (act && card.state === 'open') {
      const chosen = option(act.option_id)
      out.push({ card, status: 'closed', pending: true, undoOp: act, how: closedLabel(card, act.type, chosen, act.text), when: act.at, chosen })
      continue
    }
    if (card.state === 'done') {
      const chosen = option(card.resolved_option)
      // 深田さんの返答で閉じたのに選択肢の記録が無いもの（見て・許す・報告など）は、種類ごとの返答の名前にする（「担当が片付けた」と出さない）。
      const how = card.resolved_by === 'user' ? (chosen ? closedLabel(card, undefined, chosen, card.resolved_text) : card.resolved_text ? `${USER_DONE[card.kind]}: ${card.resolved_text}` : USER_DONE[card.kind]) : closedLabel(card, undefined)
      out.push({ card, status: 'closed', pending: false, how: card.resolved_option === OTHER ? `別の回答: ${card.resolved_text ?? ''}` : how, when: card.resolved_at, chosen })
      continue
    }
    if (card.state === 'waiting') {
      out.push({ card, status: 'waiting', pending: false, when: card.awaiting?.since })
      continue
    }
    const talks = ops.filter((o) => o.type === 'talk' && o.item_rev === card.rev)
    // 直しの受領は applied_ops に足すだけでカードの中身は変えない。直した版（rev が上がる）が出るまで件数から外す。
    const fix = talks.filter((o) => o.text?.trim()).at(-1)
    if (fix) {
      const pending = !applied.has(fix.op_id)
      out.push({ card, status: 'fixing', pending, undoOp: pending ? fix : undefined, when: fix.at, fix: fix.text })
      continue
    }
    // 最新の協議だけを見る（相談のタブを閉じたら、前に窓口へ回した協議の印を戻さない）。
    const last = talks.at(-1)
    const talk = last && (!last.terminal || !live || live(last.terminal)) ? last : undefined
    // 最後の操作が、担当の受け取った直しの依頼で、そのあとに版が上がったものだけに付ける。頼んだとおりに直ったかは分からないので、印の語は「依頼後に更新」にする。
    const past = ops.at(-1)
    const fixed = past?.type === 'talk' && past.item_rev < card.rev && applied.has(past.op_id) ? past.text?.trim() || undefined : undefined
    out.push({ card, status: 'mine', pending: false, ...(fixed && { fixed }), ...(talk && { talking: { since: talk.at, ...(talk.terminal && { terminal: talk.terminal }) }, when: talk.at, undoOp: applied.has(talk.op_id) ? undefined : talk }) })
  }
  for (const card of archive) {
    const chosen = card.options?.find((x) => x.id === card.resolved_option)
    out.push({ card, status: 'closed', pending: false, how: closedLabel(card, undefined, chosen, card.resolved_text), when: card.resolved_at, chosen })
  }
  return out
}

/**
 * 依頼の今の判定が読むカード（証拠の操作が指すカードと、request_id で依頼に結ばれたカード）。済・進行中の判定がこのカードの版と有無を見るので、
 * 表示の期間を過ぎても窓に送る（窓と CLI で依頼の今が食い違わないように）。
 */
export function requestCards(c: Cockpit, log: UserLog): Set<string> {
  const reqs = new Set((c.requests ?? []).map((r) => r.id))
  const ids = new Set(c.cards.filter((x) => x.request_id && reqs.has(x.request_id)).map((x) => x.id))
  for (const e of (c.requests ?? []).flatMap((r) => r.evidence ?? []))
    if (e.kind === 'op') {
      const o = log.ops.find((x) => String(x.op_id) === e.ref)
      for (const id of [e.card, o?.item_id]) if (id) ids.add(id)
    }
  return ids
}

/** メインにまだ反映されていない操作。 */
export function unappliedOps(c: Cockpit | undefined, log: UserLog): Op[] {
  const applied = new Set(c?.applied_ops ?? [])
  // 詰まりの「済ませた」とその取り消しは窓だけの記録で、窓口に反映させるものが無い。
  const dismiss = new Set(log.ops.filter((o) => o.type === 'dismiss').map((o) => o.op_id))
  return log.ops.filter((o) => !applied.has(o.op_id) && !dismiss.has(o.op_id) && !(o.type === 'undo' && dismiss.has(o.undo_of ?? -1)))
}

/** 窓口の反映を待っている整理・棚卸しの指示（applied_ops に無く、取り消されていない tidy の操作）。窓の一覧・重ねて送らない検査・Stop の差し戻しが同じ判定を使う。 */
export function openTidyOps(c: Cockpit | undefined, log: UserLog): Op[] {
  const applied = new Set(c?.applied_ops ?? [])
  const undone = new Set(log.ops.filter((o) => o.type === 'undo' && o.undo_of != null).map((o) => o.undo_of!))
  return log.ops.filter((o) => o.type === 'tidy' && !applied.has(o.op_id) && !undone.has(o.op_id))
}

const SEV: Record<TaskState, number> = { stop: 0, run: 1, wait: 2, idle: 3, ok: 4 }
export function worstState(states: TaskState[]): TaskState | undefined {
  return [...states].sort((a, b) => SEV[a] - SEV[b])[0]
}

export type ShownWhy = 'ok' | 'record' | 'working' | 'intake' | 'stopped' | 'missing'
export type TaskShown = { state: TaskState; why: ShownWhy; stop?: string }

/**
 * worker の記録があるタスクの、Orca の Dispatch から分かる様子（メインが書き忘れると「worker が作業中なのに動いていない」のような矛盾が出たため、2026-11-16）。
 * 済・深田さん待ち・外の待ちとの重ね方は state.ts の judgeTasks が決める。fact は undefined なら Orca を読んでいない（パネル・書く道具）、null なら Orca に無い。
 * worker の無い・Orca を読んでいないタスクは undefined。
 * - worker_done を返していれば、メインの取り込み待ち
 * - 起動できない・落ちた・端末が消えた・人の確認待ちなら、止まっている
 * - それ以外は進行中（担当が利用者と話している間や worker を待つ間も、Dispatch は開いたまま）
 */
export function shownTask(t: Task, fact: DispatchFact | null | undefined): TaskShown | undefined {
  if (t.state === 'ok') return { state: 'ok', why: 'ok' }
  if (!t.worker || fact === undefined) return undefined
  if (fact === null) return { state: 'stop', why: 'missing' }
  if (fact.state === 'succeeded') return { state: 'wait', why: 'intake' }
  if (fact.state === 'failed' || fact.liveness === 'exited') return { state: 'stop', why: 'stopped', stop: fact.liveness === 'exited' ? 'dead' : 'error' }
  if (fact.waiting) return { state: 'stop', why: 'stopped', stop: 'blocked' }
  return { state: 'run', why: 'working' }
}

/** worker の state のうち、終わったもの。2026-11-23 に Orca で見た state は succeeded・failed・stopped・ready の 4 つで、ほかは名前からの推測。 */
const SETTLED = new Set(['succeeded', 'failed', 'stopped', 'abandoned', 'cancelled', 'canceled'])
/**
 * 終わっていない Dispatch（worker-list の行でも worker-show から作った DispatchFact でもよい）。端末が消えた（exited）ものは報告が来ないので外す。
 */
export const busyDispatch = (w: { state: string; liveness?: string }) => !SETTLED.has(w.state) && w.liveness !== 'exited'

const has = (v: unknown): boolean =>
  Array.isArray(v) ? v.some(has) : isObj(v) ? Object.values(v).some(has) : typeof v === 'boolean' || typeof v === 'number' || !!String(v ?? '').trim()
type Need = [key: string, label: string, ok: (c: Card) => boolean]
/** 許可の影響と対象。版 2 の許可は判断の材料（context.gain・context.what）に書いたものがある。必須の判定と窓・パネルの表示で同じ選び方をする。 */
export const permitEffect = (c: Pick<Card, 'effect' | 'context'>) => (c.effect?.trim() ? c.effect : c.context?.gain)
export const permitTarget = (c: Pick<Card, 'target' | 'context'>) => (c.target?.trim() ? c.target : c.context?.what)

const purpose: Need = ['purpose', '何のため', (c) => has(c.purpose)]
const stream: Need = ['stream', 'どの仕事の話か', (c) => has(c.stream)]
const fallback: Need = ['fallback', '返事が無いとき', (c) => has(c.fallback)]
const source: Need = ['links|quote|request|href', '出典', (c) => has(c.links) || has(c.quote) || has(c.request) || has(c.href) || has(c.draft?.href) || has(c.from?.href) || has(c.background?.quote)]
const recommend: Need = ['options.recommended', 'おすすめ 1 つ', (c) => c.options?.filter((o) => o.recommended).length === 1]
const problem: Need = ['situation.problem', '起きた問題', (c) => has(c.situation?.problem)]
const unblock: Need = ['unblock', '何をすれば進むか', (c) => has(c.unblock)]
const undo: Need = ['undo', '戻し方', (c) => has(c.undo)]
const KIND_NEEDS: Partial<Record<CardKind, Need[]>> = {
  decide: [
    ...CONTEXT_FIELDS.map(([k, l]): Need => [`context.${k}`, l, (c) => has(c.context?.[k])]),
    ['options', '選択肢 2 つ以上と各案の具体例', (c) => (c.options?.length ?? 0) >= 2 && c.options!.every((o) => has(o.example))],
    recommend
  ],
  review: [
    ['href|draft.text', '成果物', (c) => has(c.href) || has(c.draft?.text)], ['look_for', '見てほしい点', (c) => has(c.look_for)],
    ['request', '依頼の原文', (c) => has(c.request)], ['evidence', '確認した結果', (c) => has(c.evidence)]
  ],
  permit: [
    ['effect|context.gain', '何が変わるか', (c) => has(permitEffect(c))],
    ['target|context.what', '対象', (c) => has(permitTarget(c))],
    undo
  ],
  send: [
    ['draft.to', '宛先', (c) => has(c.draft?.to)], ['draft.via', '経路', (c) => has(c.draft?.via)], ['draft.text', '本文', (c) => has(c.draft?.text)],
    // LINEはトークのリンクがなくても相手の発言などを出典にできる。共通の出典は必須。
    ['draft.href', '元のスレッド', (c) => c.draft?.format === 'line' || has(c.draft?.href)]
  ],
  consult: [['issue', '論点', (c) => has(c.issue)], ['stance', '担当の今の考え', (c) => has(c.stance)]],
  stuck: [['reason', '何で止まっているか', (c) => has(c.reason)], unblock]
}
/** 新旧の手作業で共通の必須欄。 */
const MANUAL_NEEDS: Need[] = [
  purpose,
  ['manual.where', 'どこで', (c) => has(c.manual?.where)],
  ['manual.command|steps', 'コマンドか手順', (c) => has(c.manual?.command) || has(c.manual?.steps)],
  ['manual.check', '済ませたあと窓口が確認すること', (c) => has(c.manual?.check)]
]

export function isNewCard(c: Card): boolean {
  return c.situation != null || !!c.options?.some((o) => o.what_happens != null) || c.manual?.why_human != null || c.manual?.time != null
}

function needsOf(c: Card): Need[] {
  if (!ASKING.includes(c.kind)) return []
  if (c.kind === 'permit' && c.manual) return isNewCard(c) ? [
    stream, ...MANUAL_NEEDS,
    ['manual.why_human', '人の手が要る理由', (x) => has(x.manual?.why_human)],
    ['manual.time', '所要時間', (x) => has(x.manual?.time)], fallback
  ] : MANUAL_NEEDS
  if (c.kind === 'stuck' && isNewCard(c)) return [stream, problem, unblock, fallback]
  if ((c.kind === 'decide' || c.kind === 'permit') && isNewCard(c)) {
    const needs: Need[] = [stream, problem, ['situation.ask', c.kind === 'permit' ? '許可が要る理由' : '決めること', (x) => has(x.situation?.ask)]]
    if (c.kind === 'permit') needs.push(['target', '実行すること', (x) => has(x.target)], ['effect', '影響範囲と増える権限', (x) => has(x.effect)], undo)
    else needs.push(['options', '選択肢 2 つ以上', (x) => (x.options?.length ?? 0) >= 2])
    if (c.kind === 'decide' || c.options) {
      const labels = { what_happens: '選ぶとどうなるか', pros: '良い点', risk_and_effort: 'リスクと手間' }
      c.options?.forEach((o, i) => {
        for (const key of OPTION_COLUMNS) needs.push([`options[${i}].${key}`, `案${i + 1}の${labels[key]}`, () => has(o[key])])
      })
      needs.push(recommend)
    }
    return [...needs, fallback, source]
  }
  const common: Need[] = [stream]
  if (c.kind === 'send') common.unshift(['purpose|quote', '送る目的か相手の発言', (x) => has(x.purpose) || has(x.quote)])
  else if (c.kind !== 'consult') common.unshift(purpose)
  // なぜ今は、状況の枠が無い前の形だけに求める。
  if (['decide', 'permit', 'stuck'].includes(c.kind)) common.push(['why|due', 'なぜ今・期限', (x) => has(x.why) || has(x.due)])
  if (c.kind !== 'consult') common.push(fallback)
  return [...common, source, ...(KIND_NEEDS[c.kind] ?? [])]
}

/**
 * 確認依頼の必須の欄のうち、欠けているもの（R46-4）。深田さんに頼む種類（ASKING）だけを見る。欠けたカードは窓の要対応に出さず、
 * state.ts の checks.incomplete_cards で窓口に名指しする。key は窓口が直す欄、label は画面に出す名前。
 */
export function missingFields(c: Card): { key: string; label: string }[] {
  return needsOf(c).filter(([, , ok]) => !ok(c)).map(([key, label]) => ({ key, label }))
}

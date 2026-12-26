// 書く道具（applyChange）が断るときの文を、欄の検査ごとに文言のまま固定する。窓口は理由の文を読んで書き直すので、言い回しも振る舞いの一部として扱う。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { CARD_SHAPE, REQUEST_SHAPE, STATUS_MAX, TASK_SHAPE, type Card, type Cockpit, type Request, type UserLog, type Utterance } from './model.ts'
import { applyChange } from './write.ts'

const NOW = Date.parse('2026-11-21T10:00:00+09:00')
const FORMS: Record<string, 'delegate' | 'cowork'> = { s1: 'delegate', s2: 'cowork', s3: 'delegate', s4: 'delegate' }
const aoba = (): Cockpit => {
  const c = structuredClone(sample(NOW)[0]!.cockpit)
  c.streams = c.streams.map((s) => ({ ...s, form: FORMS[s.id] ?? 'delegate' }))
  return c
}
const row = <K extends 'cards' | 'tasks' | 'streams' | 'owners'>(c: Cockpit, k: K, id: string) => structuredClone((c[k] ?? []).find((x) => x.id === id)!)
const utter: Utterance[] = [{ id: 'u1', at: '2026-11-21T09:00:00+09:00' }, { id: 'u2', at: '2026-11-21T09:10:00+09:00' }]
const q1: Request = { id: 'q1', title: '一覧を直す', at: '2026-11-21T09:00:00+09:00', kind: 'work', done_when: ['A', 'B'], utterances: [{ id: 'u1', quote: '直して' }] }
/** 要素を持つ確認のカードと、それが指す依頼を足した帳簿。 */
const withElements = (): Cockpit => {
  const c = aoba()
  c.requests = [structuredClone(q1)]
  const v9: Card = { ...structuredClone(c.cards.find((x) => x.id === 'r5')!), id: 'v9', elements: [{ n: 1, text: '一覧' }, { n: 2, text: '詳細' }], element_map: [{ n: 1, request: 'q1#1' }, { n: 2, request: 'q1#2' }] }
  c.cards.push(v9)
  return c
}
const op = (op_id: number, type: string, more: Record<string, unknown> = {}) => ({ op_id, at: '2026-11-21T01:00:00.000Z', item_id: '', item_rev: 0, type, ...more }) as UserLog['ops'][number]
const tidyLog: UserLog = { ops: [op(3, 'tidy', { text: '整理する' }), op(4, 'talk', { item_id: 'd21', item_rev: 1 })] }

type Input = { utterances?: Utterance[]; log?: UserLog; notices?: Utterance[] }
type Case = { name: string; c?: () => Cockpit; change: (c: Cockpit) => unknown; input?: Input; errors: string[]; warnings?: string[]; written?: boolean }
const run = (c: Cockpit, change: unknown, x: Input = {}) => applyChange(c, change, { ...x, now: NOW })

const CASES: Case[] = [
  // 形の検査
  { name: '変更がオブジェクトでない', change: () => 'x', errors: ['変更は JSON のオブジェクトで渡す'] },
  { name: '知らない欄・applied_ops・unaffected の形（並びも固定）', change: () => ({ version: 3, applied_ops: [0, 1.5], unaffected: 't1' }), errors: ['書けない欄: version（書けるのは cards・tasks・requests・streams・owners・intake・applied_ops・main・asks・workspace・unaffected）', 'applied_ops は op_id（正の整数）の配列で渡す', 'unaffected はタスクの id の配列で渡す'] },
  { name: '行の配列でない・id の無い行', change: () => ({ cards: { id: 'x' }, tasks: [{}], owners: [{ id: '' }], asks: 'x' }), errors: ['cards は id のある行の配列で渡す', 'tasks は id のある行の配列で渡す', 'owners は id のある行の配列で渡す', 'asks は id のある行の配列で渡す'] },
  { name: 'main の形', change: () => ({ main: { run_id: 'x', agent: 'gpt' } }), errors: ['main は { run_id・agent・terminal } のうち変える欄だけを渡す（run_id は run_ で始まる文字列、agent は claude・antigravity・codex、terminal は term_ で始まる handle かチャットなら空文字）'] },
  { name: 'workspace は name だけ', change: () => ({ workspace: { name: '青葉物流｜配車アプリ', milestones: [] } }), errors: ['workspace は { name } だけを渡す'] },
  { name: 'workspace の名前の形', change: () => ({ workspace: { name: '青葉物流' } }), errors: ['案件の名前「青葉物流」が「<顧客>｜<案件>」（社内は「社内｜<案件>」）の形になっていない。cockpit-write に { "workspace": { "name": "…" } } を渡して直す（R165）'] },
  { name: 'intake の形', change: () => ({ intake: { through: 1 } }), errors: ['intake は { through, none, checked_through, notices_through, no_wait } の形で渡す（none・no_wait は id の配列）'] },
  { name: 'status_basis は書く道具が書く', change: (c) => ({ streams: [{ ...row(c, 'streams', 's1'), status_basis: ['t1:open'] }] }), errors: ['仕事 s1: status_basis は書く道具が書く。帳簿の値から変えない'] },
  // 書けない欄
  {
    name: '種類ごとの書けない欄（入れ子も）',
    change: (c) => ({
      cards: [{ ...row(c, 'cards', 'd21'), rev: 2, foo: 1, options: [{ id: 'a', label: 'x', bar: 1 }] }],
      tasks: [{ ...row(c, 'tasks', 't1'), baz: 1 }],
      requests: [{ ...q1, zap: 1 }],
      streams: [{ ...row(c, 'streams', 's1'), qq: 1 }],
      owners: [{ ...row(c, 'owners', 'o1'), ww: 1 }]
    }),
    errors: ['カード d21: 書けない欄 foo・options[0].bar（cockpit skillの references/cards.md）', 'タスク t1: 書けない欄 baz', '依頼 q1: 書けない欄 zap', '仕事 s1: 書けない欄 qq', '担当 o1: 書けない欄 ww']
  },
  { name: '質問の行の形', change: () => ({ asks: [{ id: 'x1', card: '', from_returns: ['ask2-1'], notify: [{}], extra: 1 }] }), errors: ['質問 x1: id は ask<数>・card は文字列・from_returns は x1-<数> の配列・notify は { return_id: x1-<数>, task?, message_id? } の配列・書けない欄 extra'] },
  { name: 'intake の書けない欄', change: () => ({ intake: { through: 'u1', throug: 'x' } }), input: { utterances: utter }, errors: ['intake: 書けない欄 throug'] },
  // 仕事
  { name: '仕事: 題・型・form の値・watch の置き場所', change: () => ({ streams: [{ id: 's9', title: ' ', summary: 1, form: 'x', watch: {} }] }), errors: ['仕事 s9: title が無い', '仕事 s9: summary・status は文字列、sources は文字列の配列', '仕事 s9: form は cowork・delegate・watch のどれか', '仕事 s9: watch は見張る仕事（form: watch）だけに書く'] },
  { name: '仕事: status の長さと form の欠け', change: () => ({ streams: [{ id: 's9', title: '新しい仕事', status: 'あ'.repeat(STATUS_MAX + 1) }] }), errors: ['仕事 s9: status は 100 字まで（今 101 字）。窓では切らずに出すので、今どうなっていて次に何を待つかに絞って書き直す', '仕事 s9: form（delegate・cowork・watch）が無い。先に形を決めて書く（cockpit skill の「仕事の形」）'] },
  { name: '仕事: 見張る仕事の watch', change: () => ({ streams: [{ id: 's9', title: '新しい仕事', form: 'watch' }] }), errors: ['仕事 s9: 見張る仕事は watch を { automation（orca automations の id）, targets（見張る対象の名前の配列、1 件以上）, to（送り先） } で書く'] },
  { name: '仕事: status の語調', change: (c) => ({ streams: [{ ...row(c, 'streams', 's1'), status: '画面を直しておきました' }] }), errors: ['仕事 s1: 柔らかい言い回し status「ておきました」。業務文書の語調（体言止め・短い動詞）に直す（R84）'] },
  // 担当
  {
    name: '担当: 題・型・仕事・空の session・チャットの handle・受け取りの形',
    change: () => ({ owners: [{ id: 'o9', title: '', stream: 's9', agent: 1, session: '', terminal: 'orca_session_id:abc', worker: { task_id: 'k' } }] }),
    errors: ['担当 o9: title が無い', '担当 o9: stream・agent・session・terminal は文字列、state は open か done', '担当 o9: 仕事 s9 が無い', '担当 o9: session が空。分からなければ session の欄ごと書かない', '担当 o9: terminal の orca_session_id:abc はチャットの handle。terminal を書かず、session に abc を書く', '担当 o9: worker は { run_id, task_id }（orca-launch --lead の受け取り）']
  },
  { name: '担当: state の値と居場所の欠け', change: () => ({ owners: [{ id: 'o9', title: '担当', stream: 's1', state: 'x' }] }), errors: ['担当 o9: stream・agent・session・terminal は文字列、state は open か done', '担当 o9: session（チャットの担当）か terminal（端末の担当）が無い。orca-launch --lead が出した担当の行をそのまま書く'] },
  // タスク
  {
    name: 'タスク: 題と工程・仕事・前提・欄の形・受け取りの形',
    change: () => ({ tasks: [{ id: 't9', stream: 's9', state: 'open', title: '', after: ['x'], done: 1, worker: { task_id: 'k' } }] }),
    errors: ['タスク t9: title・phase が無い', 'タスク t9: 仕事 s9 が無い', 'タスク t9.after: タスク x が無い', 'タスク t9: done の形が違う（done は文字列か { text, at } の配列、reviewed_for・sources・after は文字列の配列、wait は { kind: person（who・what）・event（what）・date（on: YYYY-MM-DD・what）・slot（why）, since?, where?, probe?, need?, met?: [{ by, at, note? }] }、ほかは文字列）', 'タスク t9: worker は { run_id, task_id }']
  },
  { name: 'タスク: 語調と dispatch_id', change: (c) => ({ tasks: [{ ...row(c, 'tasks', 't2'), title: '直しておきました', worker: { task_id: 'task_new', dispatch_id: 'ctx_x' } }] }), errors: ['タスク t2: 柔らかい言い回し title「ておきました」。業務文書の語調（体言止め・短い動詞）に直す（R84）', 'タスク t2: worker は { run_id, task_id } で書く（dispatch_id は書かない。今の Dispatch は窓が引く）'] },
  // 依頼
  { name: '依頼: 題と日時・タスク・legacy', change: () => ({ requests: [{ id: 'q1', tasks: ['t9'], legacy: true }] }), input: { utterances: utter }, errors: ['依頼 q1: title・at が無い', '依頼 q1: タスク t9 が無い', '依頼 q1: legacy は移し替え（migrate-v3）だけが付ける'] },
  { name: '依頼: state・発言・済の条件・種類の欠け', change: () => ({ requests: [{ id: 'q1', title: 'x', at: 'y', state: 'open' }] }), input: { utterances: utter }, errors: ['依頼 q1: state は書かない（state.ts が証拠から決める）', '依頼 q1: utterances（発言の id と引用）か source（session・at・quote）が無い', '依頼 q1: done_when（済の条件 1〜3）が無い', '依頼 q1: kind（work・question・decide・send）が無い'] },
  {
    name: '依頼: 済の条件の数・発言・証拠の番号と操作',
    change: () => ({
      requests: [{ ...q1, done_when: ['a', 'b', 'c', 'd'], utterances: [{ id: 'u9', quote: 'x' }], evidence: [{ when: 5, kind: 'op', ref: '99' }, { when: 1, kind: 'op', ref: '7', card: 'd21', rev: 2 }] }]
    }),
    input: { utterances: utter, log: { ops: [op(7, 'decide', { item_id: 'd21', item_rev: 1 })] } },
    errors: ['依頼 q1: done_when は 3 つまで', '依頼 q1: 発言 u9 が発言の記録に無い', '依頼 q1: 証拠の when 5 に当たる済の条件が無い（番号は 1 から）', '依頼 q1: 証拠の操作 99 が cockpit.user.json に無い', '依頼 q1: 証拠の操作 7 はカード d21 の版 1 に押したもの']
  },
  { name: '依頼: 欄の形', change: () => ({ requests: [{ ...q1, kind: 3 }] }), input: { utterances: utter }, errors: ['依頼 q1: kind の形が違う'] },
  // 依頼の書き換えで外れるカードの行き先
  { name: '依頼の済の条件を変える・減らす', c: withElements, change: (c) => ({ requests: [{ ...c.requests![0]!, done_when: ['X'] }] }), input: { utterances: utter }, errors: ['カード v9: 要素 1 の行き先 q1#1 の済の条件が変わる（依頼の書き換えで外れる）。同じ変更でカードの element_map も書き直す', 'カード v9: 要素 2 の行き先 q1#2 の済の条件が無くなる（依頼の書き換えで外れる）。同じ変更でカードの element_map も書き直す'] },
  // カード
  { name: 'カード: 頭の形', change: () => ({ cards: [{ id: '#x', title: 'a', rev: 1, kind: 'decide', state: 'open' }] }), errors: ['カード #x: id が # で始まる（Orca から作る詰まりの行のために空けてある）'] },
  {
    name: 'カード: 語調・参照・前の形・整理の指示・要素の番号・行き先・初版',
    c: withElements,
    change: () => ({
      cards: [{
        id: 'z1', rev: 0, kind: 'report', state: 'open', title: '整理しておきました', stream: 's9', tasks: ['t9'], owner: 'o9', request_id: 'q9', tidy_op: 3, tidy_ops: [9],
        elements: [{ n: 0, text: 'a' }], element_map: [{ n: 5, task: 't8', request: 'q8' }, { n: 0, request: 'q1#4' }]
      }]
    }),
    input: { log: tidyLog },
    errors: ['カード z1: 柔らかい言い回し title「ておきました」。業務文書の語調（体言止め・短い動詞）に直す（R84）（cockpit skillの references/cards.md）', 'カード z1: element_map の形が違う（cockpit skillの references/cards.md）', 'カード z1: 仕事 s9 が無い', 'カード z1: タスク t9 が無い', 'カード z1: 担当 o9 が無い', 'カード z1: 依頼 q9 が無い', 'カード z1: tidy_op は前の形。tidy_ops: [3] で書く', 'カード z1: tidy_ops の 9 は cockpit.user.json の整理・棚卸しの指示（type が tidy の操作）に無い', 'カード z1: 要素の番号は 1 から（0）', 'カード z1: element_map の 5 に当たる要素が無い', 'カード z1: 要素 5 の行き先のタスク t8 が無い', 'カード z1: 要素 5 の行き先の依頼 q8 が無い', 'カード z1: 要素 0 の行き先 q1#4 に当たる済の条件が無い', 'カード z1: rev は 1 から']
  },
  { name: 'カード: 欄の形と、報告でないカードの tidy_ops', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd21'), rev: 2, tidy_ops: [3], evidence: 'x' }] }), input: { log: tidyLog }, errors: ['カード d21: evidence の形が違う（cockpit skillの references/cards.md）', 'カード d21: tidy_ops は結果の報告（kind: report）にだけ書く', 'applied_ops の 3 は整理・棚卸しの指示。結果の報告のカード（kind: report、tidy_ops に 3）を同じ書き込みで書く（何も無かったときも「見つけたもの 0 件」の報告。cockpit skill の references/tidy.md）'] },
  { name: 'カード: rev を下げる', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd22'), rev: 1 }] }), errors: ['カード d22: rev を下げない（今 2）'] },
  { name: 'カード: 中身を変えて片付ける', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd21'), state: 'done', title: '別の題' }] }), errors: ['カード d21: 片付けるときは rev を 1 のまま、中身を変えない（中身を直すなら、開いたまま rev を上げて書いてから片付ける）'] },
  { name: 'カード: rev を上げて片付ける', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd21'), state: 'done', rev: 2 }] }), errors: ['カード d21: 片付けるときは rev を 1 のまま、中身を変えない（上げると「これでよい」の版の照合から外れる）'] },
  { name: 'カード: 中身を変えて rev を上げない', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd21'), title: '別の題' }] }), errors: ['カード d21: 中身を変えたら rev を 2 にする（古い版に押された操作を効かせないため）'] },
  { name: 'カード: rev を 2 つ上げる', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd21'), rev: 3 }] }), errors: ['カード d21: rev は 1 ずつ上げる（今 1）'] },
  { name: 'カード: 顧客待ちのまま rev だけ上げる', change: (c) => ({ cards: [{ ...row(c, 'cards', 'w1'), rev: 3 }] }), errors: ['カード w1: 片付けるだけなら rev は 2 のまま（上げると「これでよい」の版の照合から外れる）'] },
  { name: 'カード: 必須の欄の欠けは書いて名指しする', change: () => ({ cards: [{ id: 'd40', rev: 1, kind: 'decide', state: 'open', title: '新しい判断', stream: 's1', situation: {} }] }), errors: [], warnings: ['カード d40: 必須の欄が欠けているので窓に出ない（situation.problem・situation.ask・options・options.recommended・fallback・links|quote|request|href）。30 分のうちに埋める（cockpit skillの references/cards.md）', '案件の名前「青葉物流 配車アプリ」が「<顧客>｜<案件>」（社内は「社内｜<案件>」）の形になっていない。cockpit-write に { "workspace": { "name": "…" } } を渡して直す（R165）'], written: true },
  // applied_ops と整理の指示
  {
    name: '反映済み: 無い操作と、行き先の無い要素への「これでよい」',
    c: () => {
      const c = withElements()
      c.cards.find((x) => x.id === 'v9')!.element_map = [{ n: 1, request: 'q1#1' }]
      return c
    },
    change: () => ({ applied_ops: [99, 50] }), input: { log: { ops: [op(50, 'accept', { item_id: 'v9', item_rev: 1 })] } }, errors: ['applied_ops の 99 は cockpit.user.json に無い操作', 'カード v9: 「これでよい」の op 50 を取り込む前に、要素 2 の行き先を element_map に書く（task・request・skip のどれか）'] },
  { name: '反映済み: 報告の無い整理の指示', change: () => ({ applied_ops: [3] }), input: { log: tidyLog }, errors: ['applied_ops の 3 は整理・棚卸しの指示。結果の報告のカード（kind: report、tidy_ops に 3）を同じ書き込みで書く（何も無かったときも「見つけたもの 0 件」の報告。cockpit skill の references/tidy.md）'] },
  {
    name: '反映済み: 整理の指示の報告を書き換えで無くす',
    c: () => {
      const c = aoba()
      c.applied_ops = [1, 3]
      c.cards.push({ id: 'x1', rev: 1, kind: 'report', state: 'open', at: '2026-11-21T02:00:00+09:00', stream: 's1', title: '整理した', tidy_ops: [3], done: [{ what: '削除', why: '済んだ', undo: '作り直す' }] })
      return c
    },
    change: (c) => ({ cards: [{ ...row(c, 'cards', 'x1'), rev: 2, title: '整理した結果', tidy_ops: undefined }] }),
    input: { log: tidyLog },
    errors: ['整理・棚卸しの指示 3 の報告がこの書き込みで無くなる。報告のカードの tidy_ops に 3 を残す']
  },
  // intake・unaffected
  { name: '仕分けの位置: 記録に無い発言', change: () => ({ intake: { through: 'u9' } }), input: { utterances: utter }, errors: ['intake.through u9 が発言の記録に無い'] },
  { name: '仕分けの位置: 結ばれていない発言をまたぐ', c: () => ({ ...aoba(), intake: { through: '', none: [] } }), change: () => ({ intake: { through: 'u2' } }), input: { utterances: utter }, errors: ['intake.through を進める前に、発言 u1・u2 を依頼か none に結ぶ'] },
  {
    name: '知らせの位置と unaffected の参照',
    c: () => ({ ...aoba(), intake: { through: '', none: [] } }),
    change: () => ({ intake: { through: 'u2', none: ['u1', 'u2'], notices_through: 'n9' }, unaffected: ['t9'] }),
    input: { utterances: utter, notices: [{ id: 'n1', at: '2026-11-21T09:00:00+09:00' }] },
    errors: ['unaffected: タスク t9 が無い', 'intake.notices_through n9 が知らせの記録に無い']
  },
  // 組み立て
  { name: '窓口の Run が無い', c: () => ({ ...aoba(), main: undefined }), change: (c) => ({ streams: [row(c, 'streams', 's1')] }), errors: ['main.run_id が無い。窓口の Run を { "main": { "run_id": "run_…" } } で一緒に書く（窓の合図は窓口の Run にだけ送る）'] },
  { name: '形の外れた名前: 移し替えに当たる書き込みは断る', change: () => ({ intake: { through: 'u1', none: ['u1'], no_wait: ['u1'] } }), input: { utterances: utter }, errors: ['案件の名前「青葉物流 配車アプリ」が「<顧客>｜<案件>」（社内は「社内｜<案件>」）の形になっていない。cockpit-write に { "workspace": { "name": "…" } } を渡して直す（R165）'] },
  { name: '形の外れた名前: ほかの書き込みは名指しして書く', change: (c) => ({ streams: [row(c, 'streams', 's1')] }), errors: [], warnings: ['案件の名前「青葉物流 配車アプリ」が「<顧客>｜<案件>」（社内は「社内｜<案件>」）の形になっていない。cockpit-write に { "workspace": { "name": "…" } } を渡して直す（R165）'], written: true },
  // 種類ごとの検査が中を読む欄の型が違えば、例外にせず、欄と期待する型を名指しして断る（ほかの検査は飛ばす）
  { name: '型: タスクの前提が文字列', change: () => ({ tasks: [{ id: 't9', stream: 's9', state: 'open', title: '', after: 'x', worker: { task_id: 'k' } }] }), errors: ['タスク t9: after は文字列の配列にする'] },
  { name: '型: 済のタスクの next が数', change: (c) => ({ tasks: [{ ...row(c, 'tasks', 't4'), next: 1 }] }), errors: ['タスク t4: next は文字列にする'] },
  { name: '型: タスクの前提が数', change: (c) => ({ tasks: [{ ...row(c, 'tasks', 't1'), after: 0 }] }), errors: ['タスク t1: after は文字列の配列にする'] },
  {
    name: '型: 待ちの相手・文・理由と解いた事実',
    change: (c) => ({ tasks: [{ ...row(c, 'tasks', 't3'), wait: { kind: 'person', who: 1, what: [], why: {}, met: [null] } }] }),
    errors: ['タスク t3: wait.who は文字列にする', 'タスク t3: wait.what は文字列にする', 'タスク t3: wait.why は文字列にする', 'タスク t3: wait.met は { by, at, note? } の配列にする']
  },
  { name: '型: 待ちの解いた事実がオブジェクト', change: (c) => ({ tasks: [{ ...row(c, 'tasks', 't3'), wait: { ...c.tasks.find((t) => t.id === 't3')!.wait!, met: {} } }] }), errors: ['タスク t3: wait.met は { by, at, note? } の配列にする'] },
  { name: '型: カードのタスク・案・要素・行き先', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd21'), rev: 2, tasks: 0, options: 'x', elements: {}, element_map: 5 }] }), errors: ['カード d21: tasks は文字列の配列にする', 'カード d21: options は { id, label } の配列にする', 'カード d21: elements は { n, text } の配列にする', 'カード d21: element_map は { n, task・request・skip のどれか（文字列） } の配列にする'] },
  { name: '型: カードの案と要素の行に null', change: (c) => ({ cards: [{ ...row(c, 'cards', 'd21'), rev: 2, options: [null], elements: [null], element_map: [null] }] }), errors: ['カード d21: options は { id, label } の配列にする', 'カード d21: elements は { n, text } の配列にする', 'カード d21: element_map は { n, task・request・skip のどれか（文字列） } の配列にする'] },
  { name: '型: 要素の行き先の依頼が数', c: withElements, change: (c) => ({ cards: [{ ...row(c, 'cards', 'v9'), rev: 2, element_map: [{ n: 1, request: 1 }] }] }), errors: ['カード v9: element_map は { n, task・request・skip のどれか（文字列） } の配列にする'] },
  { name: '型: 依頼のタスク・発言・証拠', change: () => ({ requests: [{ ...q1, tasks: 0, utterances: [null], evidence: [null] }] }), input: { utterances: utter }, errors: ['依頼 q1: tasks は文字列の配列にする', '依頼 q1: utterances は { id, quote } の配列にする', '依頼 q1: evidence は { when, kind, ref } の配列にする'] },
  { name: '型: 型の違う行があれば、ほかの行の検査も飛ばす', change: (c) => ({ tasks: [{ ...row(c, 'tasks', 't4'), next: 1 }], streams: [{ id: 's9', title: '' }] }), errors: ['タスク t4: next は文字列にする'] },
  { name: '型: intake の no_wait が配列でない', change: () => ({ intake: { through: 'u1', none: ['u1'], no_wait: 0 } }), input: { utterances: utter }, errors: ['intake は { through, none, checked_through, notices_through, no_wait } の形で渡す（none・no_wait は id の配列）'] }
]

for (const k of CASES)
  test(`断りの文言: ${k.name}`, () => {
    const c = (k.c ?? aoba)()
    const r = run(c, k.change(c), k.input)
    assert.deepEqual(r.errors, k.errors)
    assert.deepEqual(r.warnings, k.warnings ?? [])
    assert.equal(!!r.next, k.written ?? false)
  })

/** 変な値。欄の型の誤りは、どの欄でも例外にせずに理由を返す（前は欄の中を読む検査が TypeError で落ち、窓口には例外の文しか出なかった）。 */
const ODD: unknown[] = [null, 0, -1, 1, '', 'x', true, [], [null], [1], ['x'], {}, { x: 1 }, [{}]]
const ODD_FIELDS: Record<'cards' | 'tasks' | 'requests', { rows: (c: Cockpit) => Record<string, unknown>[]; paths: string[] }> = {
  cards: {
    rows: (c) => [row(c, 'cards', 'd21'), row(c, 'cards', 'c4'), { ...row(c, 'cards', 'r5'), id: 'v9', elements: [{ n: 1, text: '一覧' }], element_map: [{ n: 1, request: 'q1#1' }] }],
    paths: [...Object.keys(CARD_SHAPE), 'title', 'rev', 'kind', 'state', ...['n', 'task', 'request', 'skip'].map((k) => `element_map.0.${k}`), 'elements.0.n', 'elements.0.text', 'options.0.recommended', 'draft.text', 'draft.format']
  },
  tasks: {
    rows: (c) => [row(c, 'tasks', 't1'), row(c, 'tasks', 't3'), row(c, 'tasks', 't4')],
    paths: [...Object.keys(TASK_SHAPE), 'title', 'phase', 'state', 'worker', ...['kind', 'who', 'what', 'why', 'on', 'need', 'met'].map((k) => `wait.${k}`), 'wait.met.0.by']
  },
  requests: { rows: () => [structuredClone(q1)], paths: [...Object.keys(REQUEST_SHAPE), 'utterances.0.id', 'evidence.0.when'] }
}
/** 行の欄（入れ子は a.b、配列の要素は a.0.b）に値を置いた写し。途中の欄が無ければ作る。 */
const put = (r: Record<string, unknown>, path: string, v: unknown) => {
  const out = structuredClone(r)
  const keys = path.split('.')
  let at: Record<string, unknown> = out
  for (const k of keys.slice(0, -1)) {
    const next = at[k]
    at[k] = typeof next === 'object' && next !== null ? next : /^\d+$/.test(keys[keys.indexOf(k) + 1] ?? '') ? [{}] : {}
    at = at[k] as Record<string, unknown>
  }
  at[keys.at(-1)!] = v
  return out
}

test('欄の型の誤りは、どの欄・どの値でも例外にせずに理由を返す', () => {
  const thrown: string[] = []
  for (const [k, { rows, paths }] of Object.entries(ODD_FIELDS))
    for (const r of rows(withElements()))
      for (const path of paths)
        for (const v of ODD) {
          const c = withElements()
          try {
            run(c, { [k]: [put(r, path, v)] }, { utterances: utter, log: tidyLog })
          } catch (e) {
            thrown.push(`${k} ${String(r.id)} ${path}=${JSON.stringify(v)}: ${(e as Error).message}`)
          }
        }
  assert.deepEqual(thrown, [])
})

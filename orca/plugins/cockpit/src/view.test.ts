import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sample } from '../fixtures/sample.ts'
import { actionVerb, parseCockpit } from './model.ts'
import type { CockpitView } from './protocol.ts'
import { FIX_SENT, actsHtml, boardsOf, focusMessage, linkKind, newUi, openedMessage, ownerHtml, preface, render, rich, talkMessage, tighten, type Model, type Ui } from './view.ts'
import { CSS } from './style.ts'

const NOW = Date.parse('2026-11-21T10:00:00+09:00')
const svg = (s: string) => s
function views(): CockpitView[] {
  return sample(NOW).map((w): CockpitView => ({
    state: 'ok', root: `/ws/${w.dir}`, cockpit: parseCockpit(JSON.stringify(w.cockpit)), log: structuredClone(w.log), archive: [], figures: w.figure ? { '.orca/cockpit/figures/entry.svg': w.figure } : {},
    errors: [], workers: [], notifiedOp: 0
  }))
}
const model = (over: Partial<Model> = {}, vs = views()): Model => ({ boards: boardsOf(vs, NOW), unseen: [], errors: [], ...over })
const html = (m: Model = model(), ui: Ui = newUi()) => render(m, ui, NOW, svg)
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

test('上段の相談役にもエラー停止を表示する', () => {
  const v = views()[0]!
  const c = v.cockpit!
  c.streams.find((s) => s.id === 's2')!.form = 'cowork'
  c.tasks = c.tasks.filter((t) => t.stream !== 's2')
  v.workers = [{ terminalId: null, session: 'sess-aws', chat: true, title: '担当', agent: null, state: 'done', stop: 'error', since: NOW }]
  assert.match(html(model({}, [v])), /<b>AWS 構成案<\/b><strong>止まっている<\/strong>/)
})

test('上の帯: 私の番の合計だけを出し、種類ごとの件数の帯は出さない（種類は票の語、急ぎは期限の見出しで読む。R82・R91）', () => {
  const t = text(html())
  assert.match(t, /私の番 10/)
  assert.doesNotMatch(t, /許可 2 判断 3/)
  assert.doesNotMatch(html(), /class="kinds"/)
  // 狭い幅で合計を兼ねる「私の番 n」の切り替えは、上の帯の中に 1 段で置く。
  const top = html().slice(0, html().indexOf('</header>'))
  assert.match(top, /class="paneswitch"/)
})

test('1 列: 止まっている → 期限切れ → 今の線 → 今日 → 明日 → 今週 → 期限なし の順で、期限切れは今の線より上', () => {
  const h = html()
  const t = text(h.slice(h.indexOf('class="queue"')))
  const order = ['止まっている', '期限切れ', '今 10:00', '今日', '明日', '今週', '期限なし'].map((x) => t.indexOf(x))
  assert.deepEqual([...order].sort((a, b) => a - b), order)
  assert.ok(order.every((n) => n >= 0))
})

test('朱は期限切れの文字だけ。24 時間以内は濃い無彩色の文字で、塗りの札にしない（窓と同じ。初見 2 巡目 1）', () => {
  const h = html()
  assert.match(h, /<span class="due dover">期限切れ 08:00<\/span>/)
  assert.match(h, /<span class="due dnext soon">13:00 まで<\/span>/)
  assert.doesNotMatch(h, /due hot/)
  assert.ok(!/k-review hot/.test(h.match(/<article class="strip k-review[^"]*"[^>]*data-strip="\/ws\/harness#r8"/)?.[0] ?? ''))
})

test('案件で絞ると、その案件の票だけになり、右に案件の今（節目と仕事ごとの状態）が出る。案件名は票に出さない', () => {
  const ui = { ...newUi(), filter: '/ws/aoba' }
  const h = html(model(), ui)
  const t = text(h)
  assert.match(t, /青葉物流 配車アプリ .*私の番 3/)
  assert.ok(!h.includes('class="ws"'))
  assert.ok(!h.includes('data-strip="/ws/konan'))
  assert.match(t, /あと 2 日 定例/)
  assert.match(t, /私の番 配車画面の改修 要対応 1 件/)
  assert.match(t, /外部 API の繋ぎ込み 田中さんの返事待ち/)
})

test('案件の今は状態ごとに見出しを一度だけ出し、行には件数・返事・待つ対象を残す', () => {
  const m = model({ panel: true }, [views()[0]!])
  const b = m.boards[0]!
  b.d.jobs = [
    { id: 'a', title: '案', state: 'mine', label: '返事待ち（あなた）・私待ち 2 件', mine: 2, reply: true, since: '2026-11-18' },
    { id: 'b', title: '確認', state: 'stopped', label: '止まっている', mine: 0 },
    { id: 'c', title: '図', state: 'working', label: '作業中', mine: 0, owner: { title: '図', how: 'chat', state: 'working' } },
    { id: 'd', title: '表', state: 'working', label: '作業中', mine: 0 },
    { id: 'e', title: '見積', state: 'customer', label: '田中さんの返事待ち', mine: 0 },
    { id: 'f', title: '受付', state: 'outside', label: '相談が届くことを待つ', mine: 0 },
    { id: 'g', title: '手順', state: 'idle', label: '未着手', mine: 0 }
  ]
  const pane = () => html(m).split('aria-label="案件の今"')[1]!.split('</section>')[0]!
  const h = pane()
  assert.doesNotMatch(h, /class="js"|私待ち|止まっている/)
  assert.deepEqual([...h.matchAll(/<h3[^>]*>(.*?)<\/h3>/g)].map(x => x[1]), ['私の番', '停止中', '作業中', '顧客待ち', '出来事待ち', '未着手'])
  assert.match(text(h), /私の番 案 返事待ち（あなた）・要対応 2 件（.*18.*から） 停止中 確認 作業中 図 表 顧客待ち 見積 田中さんの返事待ち 出来事待ち 受付 相談が届くことを待つ 未着手 手順 $/)
  b.v.here = ['f']
  assert.match(text(pane()), /この作業場所の仕事 受付 出来事待ち・相談が届くことを待つ/)
  assert.doesNotMatch(pane(), /<h3[^>]*>出来事待ち/)
})

test('決める: 何のため → これは何か → なぜ今 → 選択肢 → 返事が無いとき → 決めるための情報の残り → 話す相手。おすすめを選んだ状態で開き「おすすめで決める」、選び直すと「この案で決める」', () => {
  const ui = { ...newUi(), sel: '/ws/aoba#d21' }
  const t = text(html(model(), ui))
  const order = ['何のため', 'これは何か', 'なぜ今決めるか', '図はこのまま', '返事が無いとき', '失うこと'].map((x) => t.indexOf(x))
  assert.deepEqual([...order].sort((a, b) => a - b), order)
  // 担当の名前は仕事の名前（AWS 構成案）と同じなので重ねない。
  assert.doesNotMatch(t, /担当 AWS 構成案/)
  assert.match(html(model(), ui), /data-act="decide"[^>]*\s>図はこのまま、本文で説明するで決める/)
  assert.match(html(model(), ui), /role="radio" aria-checked="true" data-pick="keep"/)
  ui.picked['/ws/aoba#d21'] = 'draw'
  assert.match(html(model(), ui), /data-act="decide"[^>]*>図に社内向けの入口を描き足すで決める/)
  assert.match(html(model(), ui), /role="radio" aria-checked="true" data-pick="draw"/)
  // 戻せない操作を含む詰まり・許すは、選ぶまで押せない（決めるはおすすめが必須の欄なので、おすすめを選んだ状態で開く）。
  assert.match(html(model(), { ...newUi(), sel: '/ws/konan#k9' }), /data-act="decide"[^>]*disabled>選択肢を選択/)
  // 別の答えを開いたら、文が空のうちはおすすめでも決められない。
  const other = { ...newUi(), sel: '/ws/aoba#d21', otherOpen: { '/ws/aoba#d21': true }, other: { '/ws/aoba#d21': '  ' } }
  assert.match(html(model(), other), /data-act="decide"[^>]*disabled>伝える/, '判断の「直しを伝える」も、本文が空のうちは伝えられない（R115）')
})

test('今日の見出しの日付は手元の時計で決める（日本時間の朝 9 時前でも前日にならない）', () => {
  const early = Date.parse('2026-11-21T07:00:00+09:00')
  assert.match(text(render(model(), newUi(), early, svg)), /今日 11\/21\(土\)/)
})

test('期限は、1 列の見出しと重なる日付を省く（今日は時刻だけ、明日は「明日 18:00」）', () => {
  const h = html()
  assert.match(h, /<span class="due dnext soon">13:00 まで<\/span>/)
  assert.match(h, /<span class="due dnext">明日 18:00 まで<\/span>/)
  assert.match(h, /<span class="due dnext">11\/24\(火\) 17:00 まで<\/span>/)
})

test('案件の列は、止まっている・期限切れ・今日・話し中の件数を出す（日時は出さない）', () => {
  const vs = views()
  vs[0]!.log.ops.push({ op_id: 2, at: new Date(NOW).toISOString(), item_id: 'd21', item_rev: 1, type: 'talk' })
  const h = html(model({}, vs))
  const aoba = text(h.slice(h.indexOf('data-filter="/ws/aoba"'), h.indexOf('</button>', h.indexOf('data-filter="/ws/aoba"'))))
  assert.match(aoba, /期限切れ 1 今日 1 話し中 1/)
  assert.ok(!aoba.includes('最短'))
})

test('担当と話すの知らせは、次に押す場所を利用者の語（担当の題とチャットの題）で言い、ワークスペースの内部の名前を出さない', () => {
  assert.equal(talkMessage({ opened: true, how: 'AWS 構成案の担当', tab: '一緒に｜AWS 構成案' }, true), 'AWS 構成案の担当の作業場所を Orca で開きました。チャットの「一緒に｜AWS 構成案」を開き、書き出しをコピーしたので、貼って話してください')
  assert.equal(talkMessage({ opened: true, how: '窓口', tab: '窓口（配車）' }, false), '窓口の作業場所を Orca で開きました。チャットの「窓口（配車）」を開き、話してください')
  assert.equal(talkMessage({ opened: true, how: '窓口の端末' }, false), '窓口の端末を開きました。話してください')
  assert.equal(talkMessage({ opened: true, how: '相談のタブ' }, false), '相談のタブを開きました。話してください')
  assert.equal(talkMessage({ opened: true, how: '窓口の端末', note: '相談のタブを開けませんでした（consult: 操縦席が見つからない）' }, false),
    '相談のタブを開けませんでした（consult: 操縦席が見つからない）。窓口に回します。窓口の端末を開きました。話してください')
  assert.equal(talkMessage({ opened: false, how: '窓口の端末' }, true), '窓口の端末を開けませんでした。Orca で開き、書き出しをコピーしたので、貼って話してください')
  // 開けなかった理由があれば、何も起きなかったように見せず、理由を出す。
  assert.equal(talkMessage({ opened: false, how: '窓の版 3のチャット', reason: '担当「窓の版 3」のチャットの居場所の worktree（gone）が Orca にありません。片付けられたようです' }, true),
    '開けませんでした: 担当「窓の版 3」のチャットの居場所の worktree（gone）が Orca にありません。片付けられたようです')
})

test('担当・worker の「チャットを開く」「端末を開く」の知らせは、誰のものかを題で言い、ワークスペースの内部の名前を出さない（利用者役の初見 S5）', () => {
  assert.equal(focusMessage({ focused: true, how: '作業場所' }, 'AWS 構成案の担当'), 'AWS 構成案の担当の作業場所を Orca で開きました。チャットはその作業場所のタブから開いてください')
  assert.equal(focusMessage({ focused: true, how: '端末' }, '一覧の改修の worker'), '一覧の改修の workerの端末を前に出しました')
  assert.equal(focusMessage({ focused: true, how: 'Bot の実行のチャット' }), 'Bot の実行のチャットを前に出しました')
  assert.equal(focusMessage({ focused: false }, 'AWS 構成案の担当'), '端末も worktree も Orca にありません')
  const h = ownerHtml({ how: 'chat', title: 'AWS 構成案', session: 'sess-aws' } as Parameters<typeof ownerHtml>[0], [{ session: 'sess-aws', kind: 'chat', state: 'working', worktree: '/ws/aoba-aws' }])
  assert.match(h, /data-wt="\/ws\/aoba-aws" data-who="AWS 構成案の担当">チャットを開く<\/button>/)
})

test('成果物・差分などを開いたら、窓は変わらないので何を開いたかを知らせる', () => {
  assert.equal(openedMessage('成果物を開く', 'https://github.com/o/r/pull/12'), '「成果物」をブラウザで開きました')
  assert.equal(openedMessage('差分を開く', 'docs/design.md'), '「差分」を Orca で開きました')
  assert.equal(openedMessage('相談のメモ', '.orca/cockpit/memo.md'), '「相談のメモ」を Orca で開きました')
  // ボタンの語が「開く」だけ・本文の「リンク」のときは、開く先の種類で言う。
  assert.equal(openedMessage('開く', 'https://docs.google.com/x'), '「Drive」をブラウザで開きました')
  assert.equal(openedMessage('リンク', 'https://example.com/'), '「ページ」をブラウザで開きました')
  // 手元の HTML のページは窓のサーバーが Chrome で開き、開いた先を返す。
  assert.equal(openedMessage('成果物を開く', '/Users/fukada/orca-pages/aoba/plan.html', 'Chrome'), '「成果物」を Chrome で開きました')
})

test('見て: 「直しを伝える」で書く欄を開き、本文が空のうちは伝えられない。欄では伝える・チャットで話す・やめるだけ。伝えたら直し待ちになり、伝えた文を出す（R115）', () => {
  const k = '/ws/aoba#r5'
  const acts = (ui: Ui, vs = views()) => {
    const h = html(model({}, vs), ui)
    return [...h.slice(h.indexOf('class="queue"')).matchAll(/data-act="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => `${m[1]}:${m[2]}`)
  }
  const open = { ...newUi(), sel: k, otherOpen: { [k]: true }, other: { [k]: ' ' } }
  assert.deepEqual(acts(open), ['decide:伝える', 'talk:チャットで話す', 'other:やめる'])
  assert.match(html(model(), open), /data-act="decide"[^>]*disabled>伝える/)
  assert.match(html(model(), open), /<label class="lb" for="other-[^"]+">担当に伝える内容<\/label>/)
  const vs = views()
  vs[0]!.log.ops.push({ op_id: 9, at: new Date(NOW).toISOString(), item_id: 'r5', item_rev: 1, type: 'talk', text: '凡例を上に寄せてほしい' })
  const m = model({}, vs)
  assert.ok(!m.boards[0]!.d.queue.some((r) => r.card.id === 'r5'), '件数から外れる')
  const h = html(m, { ...newUi(), sel: k })
  assert.match(h, /<span>修正依頼済み（受領待ち）<\/span>/)
  assert.match(text(h), /依頼した修正 凡例を上に寄せてほしい/)
})

test('カードの欄の形が違っても全体の描画を止めず、その欄を外してカードを名指しする', () => {
  const raw = JSON.parse(JSON.stringify(sample(NOW)[0]!.cockpit)) as { cards: Record<string, unknown>[]; tasks: Record<string, unknown>[] }
  // 2026-11-21 に窓口が v88・v89 の evidence を文字列で書き、見てのカードが押せなくなった。
  const wrong: Record<string, unknown> = { evidence: '確かめた', look_for: 'x', options: 'x', compare: 3, from: 'x', draft: 'x', context: 'x', background: 'x', last: 'x',
    done: 'x', awaiting: 'x', links: 'x', tasks: 'x', due: 5, purpose: 5, href: 5, answerable: 'x', reply: 'x', repo: 5, since: 5, manual: 'x' }
  for (const c of raw.cards) Object.assign(c, wrong)
  raw.tasks[0]!.next = 5
  raw.cards[1]!.manual = { command: 'sudo darwin-rebuild switch', steps: '実行後に確認' }
  const problems: string[] = []
  const cockpit = parseCockpit(JSON.stringify(raw), problems)
  assert.equal(cockpit.cards.length, raw.cards.length)
  assert.ok(problems.some((p) => /カード r5「[^」]+」の .*evidence/.test(p)), problems.join('\n'))
  assert.ok(problems.some((p) => /タスク t1 の next/.test(p)), problems.join('\n'))
  const vs = views()
  vs[0]!.cockpit = cockpit
  // 手作業の頼みは、形の違う下の欄だけを外し、「済ませた」で返す票のままにする。
  assert.deepEqual(cockpit.cards[1]!.manual, { command: 'sudo darwin-rebuild switch' })
  assert.deepEqual(cockpit.cards[0]!.manual, {})
  for (const c of cockpit.cards) assert.doesNotThrow(() => html(model({}, vs), { ...newUi(), sel: `/ws/aoba#${c.id}` }), c.id)
})

test('詰まりの題に仕事の名前があれば、上の行に同じ名前を出さない', () => {
  const h = html()
  const strip = h.slice(h.indexOf('data-strip="/ws/konan#k9"'))
  assert.ok(!strip.slice(0, strip.indexOf('</article>')).includes('class="jobname"'))
})

test('種類ごとの返答（R115）: 承認に当たるボタンと「直しを伝える」の 2 つに、種類に固有のもの（コピー・送信済み・一任・却下・送信しない）だけを足す', () => {
  const acts = (sel: string) => {
    const h = html(model(), { ...newUi(), sel })
    return [...h.slice(h.indexOf('class="queue"')).matchAll(/data-act="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => `${m[1]}:${m[2]}`)
  }
  assert.deepEqual(acts('/ws/aoba#d22'), ['copy:コピーしてスレッドを開く', 'sent:送信済みにする', 'other:直しを伝える', 'skip:送信しない', 'polish:Neonで言い回しを整える'])
  assert.deepEqual(acts('/ws/aoba#r5'), ['accept:承認', 'other:直しを伝える'])
  assert.deepEqual(acts('/ws/aoba#d21'), ['decide:図はこのまま、本文で説明するで決める', 'other:直しを伝える'])
  assert.deepEqual(acts('/ws/konan#p7'), ['accept:許可', 'delegate:この案件の 本番 は一任する', 'other:直しを伝える', 'skip:却下'])
  assert.deepEqual(acts('/ws/aoba#i3'), ['talk:担当と協議', 'skip:返信不要', 'url:元の連絡を開く'])
  // ほかの会話から届いた知らせの宛名は開く先ではない。ボタンにも材料のリンクにも出さない。
  const chat = views()
  chat[0]!.cockpit!.cards.find((c) => c.id === 'i3')!.from!.href = 'orca_session_id:00000000-0000-4000-8000-000000000000'
  assert.doesNotMatch(html(model({}, chat), { ...newUi(), sel: '/ws/aoba#i3' }), /元の連絡|orca_session_id/)
  // 手作業を頼む許す（manual）は、どこで・打つコマンド・手順を先に出し、「済ませた」を主にする（2026-11-21 に switch を頼むカードで、コマンドが無く、打ったあと押すボタンも無かった）。
  const vs = views()
  const p7 = vs[1]!.cockpit!.cards.find((c) => c.id === 'p7')!
  p7.manual = { where: 'ターミナル', command: 'sudo darwin-rebuild switch --flake ~/.config/nix-darwin', steps: ['パスワードを入れる', '終わったら「済ませた」を押す'], check: '窓口が launchctl list で確かめる' }
  const h = html(model({}, vs), { ...newUi(), sel: '/ws/konan#p7' })
  assert.deepEqual([...h.slice(h.indexOf('class="queue"')).matchAll(/data-act="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => `${m[1]}:${m[2]}`), ['copycmd:コピー', 'sent:対応済みにする', 'other:直しを伝える'])
  const t = text(h.slice(h.indexOf('data-strip="/ws/konan#p7"')))
  const order = ['どこで ターミナル', '打つコマンド sudo darwin-rebuild switch --flake ~/.config/nix-darwin', '手順 パスワードを入れる', '済ませたあと 窓口が launchctl list で確かめる'].map((x) => t.indexOf(x))
  assert.ok(order.every((n) => n >= 0) && [...order].sort((a, b) => a - b).join() === order.join(), t)
  assert.deepEqual(acts('/ws/konan#a4').filter((x) => x.startsWith('revert:')), ['revert:1件目を戻させる', 'revert:2件目を戻させる'])
})

test('送る前は宛先と改行を保った本文を出す。詰まりは理由と「答えれば進むか」', () => {
  const t = html(model(), { ...newUi(), sel: '/ws/aoba#d22' })
  assert.match(t, /<div class="msg">@田中 @佐藤\nお疲れさまです。/)
  const k = text(html(model(), { ...newUi(), sel: '/ws/konan#k9' }))
  assert.match(k, /私が答えれば進むか 進む。stg の DB の鍵を入れ直してよいかを答える/)
})

test('右の列: 直し待ち・顧客待ち（催促の日を過ぎたら朱）・報告・片付いた（受け取り待ち・受け取った）', () => {
  const vs = views()
  vs[0]!.log.ops.push({ op_id: 2, at: new Date(NOW).toISOString(), item_id: 'r5', item_rev: 1, type: 'accept' })
  vs[0]!.log.ops.push({ op_id: 3, at: new Date(NOW).toISOString(), item_id: 'd21', item_rev: 1, type: 'talk', text: '図を描き足して' })
  const h = html(model({}, vs))
  const t = text(h)
  assert.match(t, /修正待ち 1/)
  assert.match(t, /返事待ちの連絡 1/)
  assert.match(h, /class="r sp hot"><span class="pt">田中さん<\/span><span class="pt">.* から<\/span><span class="pt">催促の日を過ぎた<\/span>/)
  assert.ok(!/class="r[^"]*">[^<]*・/.test(h), '補足を「・」で繋がない')
  assert.match(t, /片付いた 2/)
  assert.match(t, /受け取り待ち 承認/)
})

test('何もしなくてよいのは見ていないものが無いときだけ。見ていない案件・読めていない経路があればそう出す', () => {
  const empty = views().map((v) => ({ ...v, cockpit: { ...v.cockpit!, cards: [], routes: [] } }))
  assert.match(text(html(model({}, empty))), /私の番 0 ありません/)
  const t = text(html(model({ unseen: [{ name: '試し置き場', path: '/x' }] }, empty)))
  assert.match(t, /私の番 0 ありません/)
  assert.match(t, /窓口が読めていない連絡・案件 1/)
  // 一覧は上の「読めていない連絡・案件 n」から開き、案件の列には重ねて出さない。
  assert.ok(!/Teams 病院の情報部: .* から読めていない/.test(text(html(model()))))
  assert.match(text(html(model(), { ...newUi(), open: { unseen: true } })), /Teams 病院の情報部: .* から読めていない/)
  // 案件で絞ったときは、ほかの案件の見ていないものでその案件を警告しない。
  const f = html(model({ unseen: [{ name: '試し置き場', path: '/x' }] }, empty), { ...newUi(), filter: '/ws/hokuto' })
  assert.match(text(f), /私の番 0 ありません/)
  assert.ok(!f.includes('calm warn'))
})

test('パネルは前面の案件 1 つ: 外観をメニューに置き、案件の今を出す', () => {
  const h = html(model({ panel: true }, [views()[1]!]))
  assert.ok(!h.includes('data-filter'))
  assert.match(h, /class="more-menu"[\s\S]+data-theme="dark"[\s\S]+前に伝えたことが抜けている[\s\S]+<\/details>/)
  assert.doesNotMatch(h, /記録の再読を依頼/)
  assert.match(text(h), /港南病院 予約（運用保守）/)
  assert.match(h, /aria-label="案件の今"/)
})

test('子では案件の見出しとこの場所の仕事が私の番より前。仕事の重複や、未対応で空になるタブを出さない', () => {
  const v = { ...views()[0]!, here: ['s2'] }
  const panel = model({ panel: true }, [v])
  const h = html(panel)
  assert.match(text(h), /青葉物流 配車アプリ .*前に伝えたことが抜けている .* AWS 構成案・私の番/)
  assert.ok(h.indexOf('AWS 構成案') < h.indexOf('class="queue"'))
  assert.ok(h.indexOf('AWS 構成案') < h.indexOf('配車画面の改修'))
  assert.equal(h.match(/class="t">AWS 構成案<\/span>/g)?.length, 1)
  const noMatch = html(model({ panel: true, allTotal: 17 }, []), { ...newUi(), pane: 'side' })
  assert.match(text(noMatch), /操縦席なし/)
  assert.doesNotMatch(noMatch, /下に出ます|一緒に進めている仕事|>私の番 0|>0<\/span>/)
  assert.ok(noMatch.includes('data-pane='))
})

test('ファイルの文字列は HTML として解釈しない。URL と #123 は押せる形にし、「- 」は箇条にする', () => {
  const vs = views()
  vs[2]!.cockpit!.cards[2]!.title = '<img src=x onerror=alert(1)>'
  assert.ok(!html(model({}, vs)).includes('<img src=x'))
  const r = rich('- 一つ目 https://example.com/a\n- #12 を直す', 'example/repo')
  assert.match(r, /<ul><li>一つ目 <button class="inl" type="button" data-url="https:\/\/example.com\/a">/)
  assert.match(r, /data-url="https:\/\/github.com\/example\/repo\/pull\/12">#12/)
  assert.equal(linkKind('https://github.com/a/b/pull/1'), 'PR')
  assert.equal(linkKind('https://docs.google.com/x'), 'Drive')
  assert.equal(linkKind('docs/設計.md:12'), 'ファイル')
})

test('通知（追加 33）: 積み上げず 1 つだけ。知らせがあれば知らせ、無ければ最後の操作の取り消し。「元に戻す」に数は付けず、届け先は担当か窓口。前の操作はカードから戻す', () => {
  const u = (opId: number, label: string, s: number, to = '担当') => ({ root: '/ws/aoba', opId, itemId: 'd21', rev: 1, label, title: `題${opId}`, to, until: NOW + s * 1000 })
  const withMsg = html(model(), { ...newUi(), toast: { text: '本文をコピーしました', until: NOW + 5000 }, undos: [u(2, '決めました', 4)] })
  assert.equal((withMsg.match(/class="toast[ "]/g) ?? []).length, 1)
  assert.match(text(withMsg), /本文をコピーしました/)
  const h = html(model(), { ...newUi(), undos: [u(2, '決めました', 4), u(3, '承認しました', 9, '窓口'), u(4, '古い', -1)] })
  assert.equal((h.match(/class="toast[ "]/g) ?? []).length, 1)
  assert.match(text(h), /承認しました 「題3 」。窓口に届けます 前の1件は各カードの「この操作を元に戻す」で戻せます 元に戻す/)
  assert.doesNotMatch(h, /元に戻す（/)
  assert.ok(!h.includes('題2') && !h.includes('古い'))
  assert.match(h, /data-act="undo" data-op="3" data-root="\/ws\/aoba"/)
  assert.match(CSS, /\.ck \.toasts \{[^}]*left:16px/)
  assert.match(CSS, /max-width:900px\) \{\n  \.ck\.win \.toasts, \.ck\.win\.side-open \.toasts \{ --tl:16px; --td:0px/)
  // 前の操作（通知に出ない opId 2）は、そのカードの操作の帯から戻せる。版が変わったカードには出さない。
  const r = boardsOf(views(), NOW)[0]!.d.queue.find((x) => x.card.id === 'd21')!
  const ui = { ...newUi(), undos: [{ ...u(2, '決めました', 4), root: r.root, rev: r.card.rev }, u(3, '承認しました', 9)] }
  assert.match(actsHtml(r, ui), /data-act="undo" data-op="2" data-root="[^"]+" title="決めました">この操作を元に戻す/)
  assert.doesNotMatch(actsHtml(r, { ...ui, undos: [{ ...ui.undos[0]!, rev: r.card.rev + 1 }] }), /data-act="undo"/)
})

test('担当に貼る書き出しは、カードの id・種類・題・何のため', () => {
  const b = boardsOf(views(), NOW)[0]!
  const r = b.d.queue.find((x) => x.card.id === 'd21')!
  assert.equal(preface(r), '【操縦席 d21・判断】構成案の本番の図に、社内向けの入口を描き足すか\n何のため: 構成案の図が決まり、送る版を作れる\nこの件で: ')
})

test('片付いた票を開いても片付ける操作は出さない。版 1 のままの案件は「見ていない」に理由つきで出す', () => {
  const vs = views()
  vs[0]!.log.ops.push({ op_id: 2, at: new Date(NOW).toISOString(), item_id: 'r5', item_rev: 1, type: 'accept' })
  const h = html(model({}, vs), { ...newUi(), sel: '/ws/aoba#r5' })
  const strip = h.slice(h.indexOf('data-strip="/ws/aoba#r5"'))
  assert.ok(!/data-act="accept"/.test(strip.slice(0, strip.indexOf('</article>'))))
  const t = text(html(model({ unseen: [{ name: 'old', path: '/ws/old', why: 'cockpit.json を読めません: 版 1 です' }] }, []), { ...newUi(), open: { unseen: true } }))
  assert.match(t, /old: cockpit.json を読めません: 版 1 です/)
})

test('コミット・ブランチ・識別子・ID は等幅にし、URL のボタンの中は触らない', () => {
  const r = rich('release/2026-11-21（a1b2c3d..e4f5a6b） fk_unresolved ADR-0002 `claude auth login` https://example.com/a_b/c1', 'example/repo')
  for (const x of ['release/2026-11-21', 'a1b2c3d..e4f5a6b', 'fk_unresolved', 'ADR-0002', 'claude auth login']) assert.ok(r.includes(`<span class="code">${x}</span>`), x)
  assert.match(r, /data-url="https:\/\/example.com\/a_b\/c1"/)
})

test('R85: 表示のときに日本語と英数字のあいだの半角の空白を文から除き、コマンド・コード・入力中の文・属性は残す', () => {
  const html = '<div title="窓 v3 の版">担当が worker A を立て直した（ctx_1 の後）。工程 <span class="num">2/5</span> 決める・停止中 1 件</div>'
    + '<pre class="msg code">git commit -m "版 3 を入れる"</pre><div class="cmd">cd ~/x の中</div><textarea>v91 を 見る</textarea><code>a の b</code>'
    + '<p>src/state.ts が 証拠 から 決める。<span class="code">v91</span> を見る</p><svg><path d="M1 1"/></svg><p>Neon で 2 巡</p>'
  const t = tighten(html)
  assert.match(t, /担当がworker Aを立て直した（ctx_1の後）。工程<span class="num">2\/5<\/span>決める・停止中1件/)
  assert.match(t, /title="窓 v3 の版"/)
  assert.match(t, /<pre class="msg code">git commit -m "版 3 を入れる"<\/pre>/)
  assert.match(t, /<div class="cmd">cd ~\/x の中<\/div>/)
  assert.match(t, /<textarea>v91 を 見る<\/textarea>/)
  assert.match(t, /<code>a の b<\/code>/)
  // 日本語どうしの空白は残す（英数字とのあいだだけを詰める）。
  assert.match(t, /src\/state.tsが 証拠 から 決める。<span class="code">v91<\/span>を見る/)
  assert.match(t, /<p>Neonで2巡<\/p>/)
})

test('パネルの詳細（判断材料・出典）は開閉を覚え、描き直しで閉じない。判断材料の残りはその中に畳む', () => {
  const k = '/ws/aoba#d21'
  const closed = html(model(), { ...newUi(), sel: k })
  assert.match(closed, /<details class="more" data-fold="more:\/ws\/aoba#d21"><summary>根拠・原文<\/summary><div><dl class="ctx">/)
  assert.match(html(model(), { ...newUi(), sel: k, open: { [`more:${k}`]: true } }), /data-fold="more:\/ws\/aoba#d21" open>/)
})

test('要対応の行の先頭は深田さんがすることの語（R115）。確認は直しも伝えられる「承認・直し」、一緒に作る仕事の問いも窓で答える（d209）。対応済みの行は種類の名前のまま', () => {
  const verb = (kind: string, extra: Record<string, unknown> = {}, ask?: 'question' | 'permit') => actionVerb({ kind, ...extra } as never, ask)
  assert.deepEqual(['decide', 'review', 'send', 'permit', 'inbox', 'consult', 'talk', 'report'].map((k) => verb(k)), ['決める', '承認・直し', '送る', '許可', '返信', '相談', '協議', '見る'])
  assert.equal(verb('permit', { manual: { check: 'x' } }), '対応')
  assert.deepEqual([verb('stuck', {}, 'question'), verb('stuck', {}, 'permit'), verb('stuck')], ['答える', '許可', '再開'])
  assert.deepEqual([verb('talk', { id: '#cowork:s2' }, 'question'), verb('talk', { id: '#cowork:s2' })], ['答える', '確認'])
  const h = html(model(), newUi())
  assert.match(h, /aria-label="確認: 配車画面の一覧（並べ替えと絞り込み）">\n      <span class="meta"><span class="kind">承認・直し<\/span>/)
  assert.match(h, /<span class="kind">送る<\/span>/)
})

test('要対応の行の ID（追加 40）: パネルの帯の頭の行に、動詞の次に ID を出す', () => {
  const h = html()
  assert.match(h, /data-sel="\/ws\/aoba#d21"[\s\S]*?<span class="meta"><span class="kind">[^<]+<\/span><span class="cid">番号<span class="cv">d21<\/span><\/span>/)
})

test('パネルはどの幅でも1列で、字の大きさは12px以上', () => {
  assert.match(CSS, /\.ck \.board \{ display:grid; grid-template-columns:minmax\(0,1fr\)/)
  assert.doesNotMatch(CSS, /\.board\.panel \{ grid-template-columns:|\.tally\b/)
  // 幅 300 で、長い材料の名前がカード全体を押し広げて本文の右端が切れ、期限が番号を隠した（12/27）。
  assert.match(CSS, /\.ck \.body \{[^}]*grid-template-columns:minmax\(0,1fr\)/)
  assert.doesNotMatch(CSS, /\.ck \.lk span \{[^}]*nowrap/)
  assert.match(CSS, /@container \(max-width:360px\) \{ \.ck \.strip \.due \{[^}]*grid-column:1 \/ -1/)
  const sizes = [...CSS.matchAll(/--fs-(\w+):(\d+)px/g)]
  assert.equal(new Set(sizes.map((m) => m[1])).size, sizes.length)
  assert.ok(sizes.every((m) => Number(m[2]) >= 12))
})

test('文中のパスとURLを開ける。コードや相対のソースファイルはそのまま', () => {
  const html = rich('図は「~/orca-pages/図.html」、表は /tmp/表.mdを参照。file:///a/b.ts:7 と docs/説明.md、./a.html を参照。\n' +
    '~/drafts/返信.md a.ts ./b.pdf ~/other/file.html https://example.org/x.md?x=1&b=2。`cat docs/説明.md`\n```sh\ncat /a/file.md\n```')
  assert.deepEqual([...html.matchAll(/data-file="([^"]+)"/g)].map((m) => m[1]), ['~/orca-pages/図.html', '/tmp/表.md', 'file:///a/b.ts:7', 'docs/説明.md', './a.html', '~/drafts/返信.md'])
  assert.match(html, /data-url="https:\/\/example.org\/x.md\?x=1&#38;b=2"/)
  // 置き場所の分からない名前は押しても開けないので、字のまま出す。
  assert.doesNotMatch(rich('合意は 青葉 版の手順書.md:26 と CLAUDE.md、「一覧.html」'), /data-file/)
  assert.match(html, /<pre>cat \/a\/file.md<\/pre>/)
})

test('t270 パネルの5状態で見出しと切り替えを保ち、ほかの案件を多い順に出す', () => {
  const v = views()[0]!
  const summaries = [0, 1, 2].map((total) => ({ root: '/w' + total, name: '仕事' + total, state: 'ok' as const, total, replies: 1, counts: {}, errors: [] }))
  for (const current of [v, { ...v, here: ['s2'] }, undefined, { ...v, cockpit: { ...v.cockpit!, cards: [] } }, { ...v, cockpit: undefined, errors: ['読めません'] }]) {
    const h = html(model({ panel: true, summaries, focused: v.root }, current ? [current] : []))
    assert.match(text(h), /外観 .*私の番( [1-9]\d*)? 案件の今・待ち( [1-9]\d*)? メモ .*ほかの案件の私の番 3 .*仕事2 .*仕事1 .*私の番なし 1/)
    assert.equal(h.match(/role="tab"/g)?.length, 3)
    assert.doesNotMatch(h, /一緒に進めている仕事 0|>0<\/span>/)
    if (!current?.cockpit) assert.doesNotMatch(h, /class="section-title">私の番/)
  }
})

test('c 古い要約より最後の問いを優先し、壊れたときは状況文、Orca 不明時だけ ball を使う', () => {
  const v = views()[0]!
  const stream = v.cockpit!.streams.find((s) => s.id === 's2')!
  stream.form = 'cowork'
  stream.status = '内容を確認中'
  const live = { decided: '<tag>', now: '予定の相談', at: new Date(NOW - 1000).toISOString(), ball: 'you' as const }
  v.live = { s2: live }
  v.owners = [{ session: 'sess-aws', kind: 'chat', state: 'done', updatedAt: NOW, turnStartedAt: NOW - 500, last: '### 次は ' + String.fromCharCode(96) + '何時' + String.fromCharCode(96) + '？' }]
  const draw = () => html(model({ panel: true }, [v])).split('class="cowork-list"')[1]!.split('</section>')[0]!
  assert.match(text(draw()), /返事待ち 1 .*決定済み &#60;tag&#62; 今の話 次は 何時 ？ .*の要約/)
  assert.doesNotMatch(draw(), /予定の相談|<tag>|###/)
  v.owners[0]!.state = 'working'
  assert.match(text(draw()), /作業中 .*予定の相談/)
  v.owners = undefined
  assert.match(text(draw()), /返事待ち 1 .*予定の相談/)
  v.live.s2 = null
  assert.match(text(draw()), /今の話 内容を確認中 .*要約を読めません/)
  delete v.live.s2
  assert.doesNotMatch(draw(), /決定済み|読めません/)
})

test('5 直近ターンの要約は終了より前でも新しい', () => {
  const v = views()[0]!
  v.cockpit!.streams.find(s => s.id === 's2')!.form = 'cowork'
  v.live = { s2: { decided: '合意', now: '最新の要約', at: new Date(NOW-1000).toISOString(), ball: 'you' } }
  v.owners = [{ session: 'sess-aws', kind: 'chat', state: 'done', updatedAt: NOW, turnStartedAt: NOW-2000, last: '何時？' }]
  assert.match(text(html(model({ panel: true }, [v]))), /今の話 最新の要約/)
  delete v.owners[0]!.turnStartedAt
  assert.match(text(html(model({ panel: true }, [v]))), /今の話 最新の要約/)
})

test('11 読み込み中と失敗は案件の件数を出さない', () => {
  for (const reading of ['読み込み中', '読み込み失敗'] as const) {
    const h = text(html(model({ panel: true, reading, focused: '/w' }, []))).split('ほかの案件の私の番')[0]!
    assert.match(h, new RegExp(reading))
    assert.doesNotMatch(h, /操縦席なし|私の番 0|今・待ち 0|一緒に進めている仕事 0/)
  }
})

test('12 一覧の失敗時は前の問いを残し、初回は状況不明', () => {
  const v = views()[0]!
  v.cockpit!.streams.find(s => s.id === 's2')!.form = 'cowork'
  v.ownersStale = true
  v.owners = [{ session: 'sess-aws', kind: 'chat', state: 'done', updatedAt: NOW, last: '何時にしますか？' }]
  const draw = () => text(html(model({ panel: true }, [v])).split('class="cowork-list"')[1]!.split('</section>')[0]!)
  assert.match(draw(), /返事待ち 1 .*何時にしますか？/)
  v.owners = []
  assert.match(draw(), /状況不明/)
})

test('14 壊れた他案件は0件に入れず理由を出す', () => {
  const summaries = [{ root: '/bad', name: '資料', state: 'ok' as const, errors: ['JSONの破損'], total: 0, counts: {}, replies: 0, unreadable: true }]
  const h = text(html(model({ panel: true, summaries })))
  assert.match(h, /資料 .*読めません.*JSONの破損/)
  assert.match(h, /私の番なし 0/)
})

test('15 仕事を特定できない場所は作業場所名を出す', () => {
  const v = { ...views()[0]!, here: [], worktreeName: '調査用' }
  const h = text(html(model({ panel: true }, [v])))
  assert.match(h, /調査用/)
  assert.doesNotMatch(h, /窓口の作業場所/)
})

test('再14 ほかの案件の長い理由は幅70%以内で折り返す', () => {
  const rule = CSS.match(/\.ck \.project-link span \+ span \{([^}]*)\}/)?.[1] ?? ''
  assert.match(rule, /max-width:70%/)
  assert.match(rule, /overflow-wrap:anywhere/)
  assert.match(rule, /white-space:normal/)
})

test('直しを頼むと、戻る先を知らせに書き、書き直されて戻った行に「依頼後に更新」と頼んだ文を出す', () => {
  const u = { root: '/ws/aoba', opId: 9, itemId: 'd22', rev: 2, label: FIX_SENT, title: '議事録', to: '窓口', until: NOW + 5000 }
  assert.match(text(html(model(), { ...newUi(), undos: [u] })), /直しを伝えました ?。直ると私の番に戻るので、待たずに次の件へ進めます/)
  const vs = views()
  const card = vs[0]!.cockpit!.cards.find((x) => x.id === 'd22')!
  vs[0]!.log.ops.push({ op_id: 9, at: new Date(NOW).toISOString(), item_id: 'd22', item_rev: card.rev, type: 'talk', text: '日時を入れて' })
  vs[0]!.cockpit!.applied_ops = [...(vs[0]!.cockpit!.applied_ops ?? []), 9]
  card.rev++
  const m = model({}, vs)
  assert.match(html(m), /<b class="fixed">依頼後に更新<\/b>/)
  assert.match(text(html(m, { ...newUi(), sel: '/ws/aoba#d22' })), /依頼した修正 日時を入れて/)
})

test('操作のあとに自動で開いた票には、次の件を開いたと出す。送る票には、送ったあとに押すボタンを書く', () => {
  const k = '/ws/aoba#d22'
  assert.match(text(html(model(), { ...newUi(), sel: k, auto: k })), /次の件を開きました/)
  assert.doesNotMatch(text(html(model(), { ...newUi(), sel: k, auto: '/ws/aoba#r5' })), /次の件を開きました/)
  assert.match(text(html(model(), { ...newUi(), sel: k })), /コピーして送ったあとに「送信済みにする」を押します/)
})

test('他案件の件数と返信はあるときだけ表示し、顧客と案件名を分けて同数なら名前順にする', () => {
  const summaries = ['社内｜B', '社内｜A', '社内｜C'].map((name, i) => ({
    name, root: '/' + i, total: i === 2 ? 0 : 1, replies: i === 1 ? 2 : 0, state: 'ok' as const, counts: {}, errors: []
  }))
  const h = html(model({ panel: true, summaries })).split('ほかの案件の私の番')[1]!.split('</section>')[0]!
  assert.match(h, /<small>社内｜<\/small>A.*返事 2<b class="count">1<\/b>.*<small>社内｜<\/small>B/)
  assert.match(h, /class="zero-fold" data-fold="zero"><summary>私の番なし 1<\/summary>.*<\/small>C<\/span><\/button>/)
  assert.doesNotMatch(h, /返事 0|返事待ち|案件を押すと/)
  assert.equal(newUi().theme, 'auto')
  assert.match(CSS, /\.ck\.pnl \{[^}]*--fs-l:var\(--fs-m\)/)
  assert.match(CSS, /\.ck\.pnl \.section-title \{ font-size:var\(--fs-xs\)/)
})

test('東京の午前0時に繰り上げ、今日・3日以内・すべてで前面の追加欄と案件別の件数を保つ', () => {
  const now = Date.parse('2026-12-31T15:00Z')
  const summaries = ['甲', '乙', '丙'].map((name, i) => ({
    name, root: '/' + i, total: i, dueDays: i ? ['2027-01-01'] : [], replies: 0, state: 'ok' as const, counts: {}, errors: []
  }))
  const memos = ['2026-12-31', '2027-01-01', '2027-01-04', '2027-01-05', undefined].map((due, i) => ({
    id: String(i), text: '<本文' + i + '>', project: i ? '甲' : '未分類', due
  }))
  const m = model({ panel: true, summaries, focused: '/1', memos }, [])
  const draw = (memoFilter: Ui['memoFilter'], t = now) => render(m, { ...newUi(), pane: 'memo', memoFilter }, t, svg)
  const h = draw('today')
  assert.match(h, /data-pane="memo" aria-selected="true">メモ <span class="count">2/)
  assert.match(h, /今日 <span>2.*3日以内 <span>3.*すべて <span>5/)
  assert.match(h, /今日期限2件（全体3件）/)
  assert.match(h, /data-project="乙"[\s\S]*私の番 1[\s\S]*data-add="乙"[\s\S]*data-project="甲"[\s\S]*data-fold="memoMore"[\s\S]*data-add="丙"/)
  assert.match(h, /data-fold="memoMore"><summary>ほかの案件/)
  assert.match(h, /memo-date overdue/)
  assert.equal(h.match(/窓口へ/g)?.length, 1)
  assert.doesNotMatch(h, /<本文|本文2/)
  assert.equal(draw('today', now - 1).match(/data-row=/g)?.length, 1)
  assert.equal(draw('3d').match(/data-row=/g)?.length, 3)
  assert.equal(draw('all').match(/data-row=/g)?.length, 5)
  assert.doesNotMatch(draw('all'), /memoMore/)
})

test('Orca の倍率は等倍以外のパネルに限り、操縦席がないときは他案件から始める', () => {
  const m = model({ panel: true, orcaZoom: 0.8333, summaries: [
    { root: '/other', name: '北風商事 ｜ 在庫管理', state: 'ok', total: 2, replies: 1, counts: {}, errors: [] }
  ] }, [])
  const h = html(m)
  assert.match(h, /class="ck pnl"[^>]*style="--orca-zoom:0.8333"/)
  assert.match(h, /class="queue"[^>]*>\s*<section><h2 class="section-title">ほかの案件の私の番 2/)
  assert.match(h, /<small>北風商事｜<\/small>在庫管理/)
  assert.doesNotMatch(html({ ...m, panel: false }), /--orca-zoom/)
  assert.doesNotMatch(html({ ...m, orcaZoom: 1 }), /--orca-zoom/)
})

test('通常の票だけのパネルでは今の線と空の共同作業欄を省く', () => {
  const m = model({ panel: true })
  for (const b of m.boards) {
    b.d.cowork = []
    b.d.queue = b.d.queue.filter(r => r.card.kind !== 'stuck' && !r.card.due)
  }
  const h = html(m)
  assert.match(h, /class="lane none"/)
  assert.doesNotMatch(h, /now-line|cowork-list/)
})

test('止まっている票だけなら末尾に今の線を出さず、期限なしの票が続けば間に出す', () => {
  const m = model({ panel: true })
  const queues = m.boards.map(b => b.d.queue)
  for (const b of m.boards) b.d.queue = b.d.queue.filter(r => r.card.kind === 'stuck')
  const urgent = html(m)
  assert.match(urgent, /class="lane stuck"/)
  assert.doesNotMatch(urgent, /now-line/)
  m.boards.forEach((b, i) => b.d.queue.push(...queues[i]!.filter(r => r.card.kind !== 'stuck' && !r.card.due)))
  assert.match(html(m), /class="lane stuck"[\s\S]*class="now-line"[\s\S]*class="lane none"/)
})

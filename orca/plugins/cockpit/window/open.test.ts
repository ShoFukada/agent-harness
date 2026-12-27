import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sampleBrowser } from '../fixtures/demo.ts'
import type { Card } from '../src/model.ts'
import { emptyFiles } from '../src/store.ts'
import { openTarget } from './open.ts'
import { orcaCli, type Orca } from './orca-cli.ts'

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'open-test-')))
const child = path.join(root, 'child')
const web = { root, url: 'https://github.com/example/a/pull/42', cardId: 'r1' }
const local = { root, path: '手元.html', cardId: 'r1' }
writeFileSync(path.join(root, local.path), '<p>light</p>')
writeFileSync(path.join(root, 'a.md'), '# 見出し\n\n|a|b|\n|-|-|\n|1|2|\n<script>x</script> [資料](https://example.org/)')

function setup(tabs: string[] = []) {
  const files = emptyFiles()
  const card: Card = { id: 'r1', rev: 1, state: 'done', title: '確認', kind: 'review' }
  files.archive.push(card)
  const calls: string[][] = []
  const rows = [
    { worktreeId: 'a', path: root, repoId: 'parent', parentWorktreeId: null, agents: [] },
    { worktreeId: 'b', path: child, repoId: 'docs', parentWorktreeId: 'a', agents: [] }
  ]
  const profiles = [{ id: 'check-id', label: '確認専用' }, { id: 'pin', label: '案件' }]
  const orca: Pick<Orca, 'repos' | 'browser' | 'chrome'> = {
    ...sampleBrowser(rows, calls),
    repos: async () => [
      { id: 'parent', path: '/other-worktree', browserProfileId: 'pin' },
      { id: 'docs', path: child, browserProfileId: 'docs-profile' }
    ],
    browser: async (args: string[]) => {
      calls.push(args)
      if (args[1] === 'profile') return { profiles }
      if (args[1] === 'list') return { tabs: tabs.map((browserPageId) => ({ browserPageId })) }
      if (args[1] === 'create') {
        const browserPageId = `new-${tabs.length}`
        tabs.push(browserPageId)
        return { browserPageId }
      }
      return {}
    }
  }
  return {
    c: { orca, active: root, dir: root, rows, ws: { root, files }, roots: async () => [root], editor: async () => assert.fail('editor') },
    card, calls, profiles
  }
}

for (const [name, tabs, active] of [
  ['チャットだけ', [], root],
  ['チャットの右がエディタだけ', [], root],
  ['チャットを選び、右にブラウザ', ['right'], root],
  ['右のブラウザを選択中', ['selected'], root],
  ['ブラウザが左や下に複数', ['left', 'below'], root],
  ['別リポジトリの子が前面で親だけにブラウザ', [], child]
] as const) test(`${name}。前面に作り、案件に固定したプロファイルを渡す`, async () => {
  const { c, calls } = setup([...tabs])
  const scope = ['--worktree', `path:${active}`]
  const x = await openTarget({ ...c, active }, web)
  assert.equal(x.opened, true)
  assert.match(x.note!, /ログインせず窓口/)
  assert.deepEqual(calls, [
    ['tab', 'profile', 'list'], ['tab', 'list', ...scope],
    ['tab', 'create', '--url', web.url, '--profile', 'pin', ...(tabs.length ? [] : ['--split', 'right', '--focus']), ...scope],
    ...(tabs.length ? [['tab', 'switch', '--page', `new-${tabs.length}`, '--focus', ...scope]] : [])
  ])
})

test('同じ場所で連打しても最初の1回だけ分割し、作った順に新しいタブを前に出す', async () => {
  const { c, calls } = setup()
  await Promise.all([web, local, web].map((x) => openTarget(c, x)))
  assert.deepEqual(calls.filter((a) => a[1] !== 'profile').map((a) => a[1]), ['list', 'create', 'list', 'create', 'media', '--page', 'switch', 'list', 'create', 'switch'])
  assert.equal(calls.filter((a) => a.includes('--split')).length, 1)
  assert.deepEqual(calls.filter((a) => a[1] === 'switch').map((a) => a[3]), ['new-1', 'new-2'])
})

test('未固定は --profile を省き、ログインを促された場合の案内を出す。Shift だけ Chrome', async () => {
  const { c, calls } = setup()
  c.orca.repos = async () => [{ id: 'parent', path: root }]
  for (const external of [false, true]) {
    const x = await openTarget(c, { ...web, external })
    assert.match(x.note!, /そこで.*ログインせず窓口/)
    assert.equal(x.how, external ? 'Chrome' : 'Orca')
  }
  assert.ok(!calls.flat().includes('--profile'))
  assert.deepEqual(calls.filter((a) => a[0] === 'chrome'), [['chrome', web.url]])
})

test('手元のHTMLと組版したmdは確認専用。新しいページだけを明るくする', async () => {
  const { c, calls } = setup(['old'])
  c.orca.repos = async () => assert.fail('手元のファイルに案件のログインは不要')
  for (const file of [local.path, 'a.md']) assert.equal((await openTarget(c, { ...local, path: file })).opened, true)
  const create = calls.filter((a) => a[1] === 'create')
  const opened = calls.filter((a) => a[0] === 'goto')
  assert.equal(opened[0]![4], pathToFileURL(path.join(root, local.path)).href)
  for (const a of create) assert.equal(a[3], 'about:blank')
  assert.deepEqual(calls.filter((a) => a.includes('new-1')).map((a) => a[0] === 'tab' ? a[1] : a[0]), ['set', 'goto', 'switch'], '明るくしてから開き、最後に前へ出す')
  for (const a of create) assert.deepEqual(a.slice(4, 6), ['--profile', 'check-id'])
  const html = readFileSync(fileURLToPath(opened[1]![4]!), 'utf8')
  for (const re of [/color-scheme:only light/, /<table>/, /<h4/, /&#60;script&#62;/, /<a href="https:\/\/example.org\/"/]) assert.match(html, re)
  assert.doesNotMatch(html, /<script|data-url/)
  assert.deepEqual(calls.filter((a) => a[1] === 'media'), ['new-1', 'new-2'].map((id) => ['set', 'media', '--page', id, '--color-scheme', 'light', '--worktree', `path:${root}`]))
})

test('確認専用がない、案件の固定が読めない、固定先不明なら他のログインに流さない', async () => {
  const { c, calls, profiles } = setup()
  profiles.length = 0
  assert.equal((await openTarget(c, local)).reason, '確認専用のプロファイルが見つかりません。窓口に知らせてください')
  assert.match((await openTarget(c, web)).reason!, /ログイン設定/)
  c.orca.repos = async () => { throw Error() }
  assert.match((await openTarget(c, web)).reason!, /ログイン設定/)
  c.orca.repos = async () => []
  assert.match((await openTarget(c, web)).reason!, /ログイン設定/)
  assert.ok(calls.every((a) => a[1] === 'profile'))
})

test('既定ブラウザ指定でも正規化後の管理者用 URL と案件の管理者プロファイルを拒否する', async () => {
  const { c, calls, profiles } = setup()
  const url = 'https://example.slack.com/archives/C1'
  const input = { ...web, url, defaultBrowser: true }
  assert.match((await openTarget(c, { ...input, url: ' ' + url + '?user=admin%40example.org' })).reason!, /管理者用/)
  profiles[1]!.label = 'Company Admin'
  assert.match((await openTarget(c, input)).reason!, /管理者用/)
  assert.deepEqual(calls, [['tab', 'profile', 'list']])
})

test('既定ブラウザ指定でも GitHub と Google Docs は Orca のタブに開く', async () => {
  const { c, calls } = setup()
  const urls = [web.url, 'https://docs.google.com/document/d/x/edit']
  for (const url of urls)
    assert.equal((await openTarget(c, { ...web, url, defaultBrowser: true })).how, 'Orca')
  assert.deepEqual(calls.filter((a) => a[1] === 'create').map((a) => a[3]), urls)
})

test('URL・リンク名・カードの題・手作業の場所・固定先の名前から管理者用と分かればどちらにも開かない。本文で触れるだけなら開く', async () => {
  const { c, calls, card, profiles } = setup()
  for (const external of [false, true]) {
    for (const query of ['authuser=admin@example.org', 'login_hint=ADMIN%40example.org', 'id=admin%40example.org', 'bad=%&authuser=admin%40example.org']) {
      assert.match((await openTarget(c, { ...web, external, url: web.url + '?' + query })).reason!, /管理者用/)
    }
    card.links = [{ label: '管理者用', href: web.url }]
    assert.match((await openTarget(c, { ...web, external })).reason!, /管理者用/)
    delete card.links
    const title = card.title
    card.title = 'admin@example.org で署名の画面を開く'
    assert.match((await openTarget(c, { ...web, external })).reason!, /管理者用/)
    card.title = title
    card.manual = { where: '管理者用の Chrome（admin@example.org）' }
    assert.match((await openTarget(c, { ...web, external })).reason!, /管理者用/)
    card.manual = { where: '普段の Chrome（admin@example.org は使わない）' }
    card.purpose = '請求書を admin@example.com に送る'
    profiles[1]!.label = 'Company Admin'
    assert.match((await openTarget(c, { ...web, external })).reason!, /管理者用/)
  }
  assert.ok(calls.every((a) => a[1] === 'profile'))
  profiles[1]!.label = '案件'
  assert.equal((await openTarget(c, web)).opened, true)
  card.title = '管理者用の画面の案を選ぶ'
  assert.equal((await openTarget(c, local)).opened, true, '手元の資料はログインの無い確認専用で開くので止めない')
})

for (const [step, reason] of [['list', '確認できません'], ['create', 'タブを作れません'], ['switch', '作りましたが、前に出せません'], ['media', '明るくできません'], ['goto', 'ページを開けません']] as const)
  test(`${step} の失敗を区別し、Chrome には切り替えない`, async () => {
    const { c, calls } = setup(['old'])
    const run = c.orca.browser
    c.orca.browser = async (args) => {
      if ((step === 'goto' ? args[0] : args[0] + ' ' + args[1]) === (step === 'goto' ? 'goto' : step === 'media' ? 'set media' : 'tab ' + step)) throw Error()
      return run(args)
    }
    const x = await openTarget(c, local)
    assert.equal(x.opened, step === 'media')
    assert.match((x.reason ?? x.note)!, new RegExp(reason))
    if (step === 'media') assert.equal(calls.at(-1)![1], 'switch')
    assert.equal(calls.some((a) => a[0] === 'chrome'), false)
  })

test('orcaCli は JSON を要求し、窓を起動した端末のタブを分割の起点にしない', async () => {
  const { c } = setup()
  const bin = path.join(root, 'orca')
  writeFileSync(bin, `#!/bin/sh
case "$*" in
  'repo list --json') echo '{"ok":true,"result":{"repos":[{"id":"parent","path":"/other","browserProfileId":"pin"}]}}' ;;
  'browser tab profile list --json') echo '{"ok":true,"result":{"profiles":[{"id":"pin","label":"案件"}]}}' ;;
  'browser tab list --worktree path:${root} --json') echo '{"ok":true,"result":{"tabs":[]}}' ;;
  'browser tab create --url ${web.url} --profile pin --split right --focus --worktree path:${root} --json')
    test -z "$ORCA_TAB_ID" || exit 1
    echo '{"ok":true,"result":{"browserPageId":"new"}}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  const old = process.env.ORCA_TAB_ID
  try {
    process.env.ORCA_TAB_ID = 'launcher'
    const x = await openTarget({ ...c, orca: orcaCli(bin) }, web)
    assert.equal(x.opened, true, x.reason)
  } finally {
    if (old === undefined) delete process.env.ORCA_TAB_ID
    else process.env.ORCA_TAB_ID = old
  }
})

test('自動配置中は操縦席しかなくても分割せず、作ったページを常駐側に渡す', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'open-arrange-'))
  writeFileSync(path.join(dir, 'arrange.json'), '{"enabled":true}')
  const { c, calls } = setup(['seat'])
  const result = await openTarget({ ...c, dir }, local)
  assert.equal(result.opened, true)
  assert.ok(!calls.flat().includes('--split'))
  assert.equal(calls.at(-1)?.[1], 'switch')
  const page = JSON.parse(readFileSync(path.join(dir, 'open-page.json'), 'utf8'))
  assert.deepEqual([page.root, page.id], [root, 'new-1'])
})

test('パネルから dir なしで呼んでも COCKPIT_DIR の自動配置を使う', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'open-panel-'))
  writeFileSync(path.join(dir, 'arrange.json'), '{"enabled":true}')
  const prev = process.env.COCKPIT_DIR
  try {
    process.env.COCKPIT_DIR = dir
    const { c, calls } = setup()
    assert.equal((await openTarget({ ...c, dir: undefined }, web)).opened, true)
    assert.ok(!calls.flat().includes('--split'))
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'open-page.json'), 'utf8')).root, root)
  } finally {
    if (prev === undefined) delete process.env.COCKPIT_DIR
    else process.env.COCKPIT_DIR = prev
  }
})

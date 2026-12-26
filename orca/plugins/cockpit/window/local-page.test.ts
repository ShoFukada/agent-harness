import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { localPage, PAGE_FOLDERS } from './local-page.ts'

function pages(name: string) {
  const home = mkdtempSync(path.join(tmpdir(), 'cockpit-home-'))
  const dir = path.join(home, name)
  mkdirSync(path.join(dir, 'aoba', 'sub.html'), { recursive: true })
  writeFileSync(path.join(dir, 'aoba', 'plan.html'), '<h1>plan</h1>')
  writeFileSync(path.join(dir, 'aoba', 'PLAN2.HTML'), '<h1>plan</h1>')
  writeFileSync(path.join(dir, 'aoba', 'note.md'), 'x')
  writeFileSync(path.join(home, 'secret.html'), 'secret')
  symlinkSync(path.join(home, 'secret.html'), path.join(dir, 'aoba', 'leak.html'))
  return { home, dir, real: realpathSync(dir) }
}

for (const name of PAGE_FOLDERS) {
  test(`~/${name} の下の .html は実体のパスを返す（絶対パス・file:// のどちらでも）`, async () => {
    const { home, dir, real } = pages(name)
    const file = path.join(dir, 'aoba', 'plan.html')
    assert.deepEqual(await localPage(file, home), { file: path.join(real, 'aoba', 'plan.html') })
    assert.deepEqual(await localPage(pathToFileURL(file).href, home), { file: path.join(real, 'aoba', 'plan.html') })
    assert.deepEqual(await localPage(path.join(dir, 'aoba', 'PLAN2.HTML'), home), { file: path.join(real, 'aoba', 'PLAN2.HTML') })
  })

  test(`~/${name} の外は扱わず（ワークスペースの中のファイルとして今までどおり開く）、URL と相対パスも扱わない`, async () => {
    const { home, dir } = pages(name)
    assert.equal(await localPage(path.join(home, 'secret.html'), home), undefined)
    assert.equal(await localPage(`${dir}-evil/x.html`, home), undefined, `名前が前方一致するだけのフォルダは ~/${name} ではない`)
    assert.equal(await localPage('https://example.com/x.html', home), undefined)
    assert.equal(await localPage('docs/x.html', home), undefined)
  })

  test(`~/${name} を指していても、.html と .md 以外・.. を含む・シンボリックリンクで外を指す・フォルダ・無いファイルは断る`, async () => {
    const { home, dir } = pages(name)
    const reason = async (p: string) => ((await localPage(p, home)) as { reason: string }).reason
    assert.ok('file' in (await localPage(`~/${name}/aoba/note.md`, home))!)
    assert.match(await reason(path.join(dir, 'aoba', 'note.txt')), /\.html と .md だけ/)
    assert.match(await reason(`${dir}/aoba/../../secret.html`), /\.\. を含む/)
    // file:// の .. は URL を読む時に畳まれる。畳んだ先が外なら、置き場所のファイルとして扱わない。
    for (const up of ['..', '%2e%2e']) assert.equal(await localPage(`file://${dir}/${up}/secret.html`, home), undefined)
    assert.match(await reason(path.join(dir, 'aoba', 'leak.html')), /外を指す/)
    assert.match(await reason(path.join(dir, 'aoba', 'sub.html')), /ファイルではありません/)
    assert.match(await reason(path.join(dir, 'aoba', 'none.html')), /見つかりません/)
  })

  test(`~/${name} そのものがシンボリックリンクなら、リンク先の中のファイルでも断る`, async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'cockpit-home-'))
    mkdirSync(path.join(home, 'elsewhere', 'aoba'), { recursive: true })
    writeFileSync(path.join(home, 'elsewhere', 'aoba', 'plan.html'), '<h1>outside</h1>')
    const dir = path.join(home, name)
    symlinkSync(path.join(home, 'elsewhere'), dir)
    assert.match(((await localPage(path.join(dir, 'aoba', 'plan.html'), home)) as { reason: string }).reason, /シンボリックリンク/)
  })
}

test('開けるのは 2 つの置き場所だけで、片方からもう片方や、ほかのフォルダを指すリンクは断る', async () => {
  assert.deepEqual(PAGE_FOLDERS, ['orca-pages', 'drafts'])
  const { home } = pages('drafts')
  mkdirSync(path.join(home, 'orca-pages'))
  symlinkSync(path.join(home, 'drafts', 'aoba', 'note.md'), path.join(home, 'orca-pages', 'to-drafts.md'))
  assert.match(((await localPage('~/orca-pages/to-drafts.md', home)) as { reason: string }).reason, /外を指す/)
  mkdirSync(path.join(home, 'Documents'))
  writeFileSync(path.join(home, 'Documents', 'x.md'), 'x')
  assert.equal(await localPage('~/Documents/x.md', home), undefined)
  // 既定は自分のホーム。無いファイルの理由で、~/ を読めていることだけを見る。
  assert.match(((await localPage('~/drafts/__cockpit_test_none__/x.md')) as { reason: string }).reason, /見つかりません/)
})

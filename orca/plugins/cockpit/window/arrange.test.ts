import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { arranger } from './arrange.ts'

function setup(left = false, right = false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'arrange-'))
  const save = (file: string, value: unknown) => writeFileSync(path.join(dir, file), JSON.stringify(value))
  const focus = (active = '/a') => { state.root = active }
  save('arrange.json', { enabled: true })
  const writes: string[] = [], logs: string[] = []
  const groups = new Map([['mid', ['term', 'chat']]])
  const types: Record<string, string> = { term: 'terminal', chat: 'agent-session', seat: 'browser', md: 'markdown', web: 'browser', diff: 'file', file: 'file', copy: 'file' }
  const state = { front: true, root: '/a', hostId: 'local', activeGroup: 'mid', failMove: '', afterMove: '', recent: ['term', 'chat'], url: '', ratio: .5, direction: 'horizontal', active: 'chat', fail: false, wrong: false, switch: false, profile: 'low', activeDocs: 'md' }
  if (left) groups.set('left', ['seat'])
  if (right) groups.set('docs', ['md'])
  const leaf = (groupId: string) => ({ type: 'leaf', groupId })
  const split = (first: unknown, second: unknown) => ({ type: 'split', direction: state.direction, first, second, ratio: state.ratio })
  function list(worktree: string) {
    if (state.fail) throw Error('authToken=private')
    if (state.switch) focus('/b')
    const body = groups.has('docs') ? split(leaf('mid'), leaf('docs')) : leaf('mid')
    const layout = groups.has('between') ? split(leaf('mid'), split(leaf('between'), leaf('docs'))) : body
    return { worktree: 'id', activeGroupId: state.activeGroup, tabGroupLayout: groups.has('left') ? split(leaf('left'), layout) : layout,
      tabGroups: [...groups].map(([id, tabOrder]) => ({ id, recentTabIds: id === 'mid' ? state.recent : [], tabOrder: [...tabOrder], activeTabId: id === 'mid' ? state.active : id === 'docs' ? state.activeDocs : tabOrder[0] })),
      tabs: state.wrong ? null : [...groups.values()].flat().map(id => ({ id: id === 'term' ? 'pane' : id, parentTabId: id === 'term' ? id : undefined, type: types[id],
        filePath: ['file', 'copy'].includes(id) ? '/same' : undefined, browserPageId: 'page-' + id, mode: id === 'diff' ? 'diff' : undefined, url: id === 'seat' ? state.url || 'http://127.0.0.1:47231/?at=' + encodeURIComponent(worktree) : 'https://example.org' })) }
  }
  const make = () => arranger({ dir, port: () => 47231, warn: message => logs.push(message),
    browser: async args => {
      if (args[1] === 'profile') return { profiles: [{ label: '確認専用', id: state.profile }] }
      assert.ok(args.includes('low') && args.includes('left'))
      writes.push('seat')
      state.url = args[args.indexOf('--url') + 1]!
      if (groups.get('docs')?.includes('web')) groups.get('docs')!.push('seat')
      else groups.set(groups.has('docs') ? 'between' : 'left', ['seat'])
      return { browserPageId: 'page-seat' }
    },
    rpc: async (method, p) => {
      if (method === 'window.list') {
        assert.deepEqual(p, {})
        return { windows: [{ focused: state.front, view: { activeWorkspace: { hostId: state.hostId, workspaceKey: 'repo::' + state.root } } }] }
      }
      if (method === 'session.tabs.list') return list(String(p.worktree))
      if (method === 'layout.apply') {
        const cmd = p.command as { type: string; ratios: { ratio: number }[] }
        writes.push(cmd.type)
        if (cmd.type === 'openEditorTab') groups.set('docs', ['md'])
        else state.ratio = cmd.ratios[0]!.ratio
      } else {
        const id = String(p.tabId)
        if (method === 'session.tabs.move') {
          writes.push(id)
          if (state.failMove === id) throw Error('denied')
          if (id === 'file' && groups.get('docs')?.includes('copy')) throw Error('tab_exists')
          for (const group of groups.values()) if (group.includes(id)) group.splice(group.indexOf(id), 1)
          if (id === 'seat') {
            assert.deepEqual([p.kind, p.targetGroupId, p.splitDirection], ['split', 'mid', 'left'])
            groups.delete('between')
            groups.set('left', [id])
            state.activeGroup = 'left'
          } else {
            assert.equal(p.targetGroupId, 'docs')
            groups.get('docs')!.push(id)
          }
          if (state.afterMove) focus(state.afterMove)
          if (state.active === id) state.active = 'term'
        } else {
          assert.equal(method, 'session.tabs.activate')
          writes.push('activate ' + id)
          focus(String(p.worktree))
          state.activeGroup = groups.get('docs')?.includes(id) ? 'docs' : 'mid'
          if (state.activeGroup === 'docs') state.activeDocs = id
          else state.active = id
        }
      }
      return {}
    } })
  return { dir, save, focus, state, groups, writes, logs, make, a: make() }
}

for (const left of [false, true]) for (const right of [false, true]) test(`枠の作成 操縦席=${left} 資料=${right}、幅は作ったときだけ`, async () => {
  const { a, state, writes } = setup(left, right)
  await a.tick()
  a.width('/a', 975)
  await a.tick()
  assert.deepEqual(writes, [...(left ? [] : right ? ['seat', 'seat', 'activate chat'] : ['seat']), ...(right ? [] : ['openEditorTab']), ...(left && right ? [] : ['setGroupRatios'])])
  if (!left || !right) assert.equal(state.ratio, .2)
  state.ratio = .3
  a.width('/a', 500)
  await a.tick()
  assert.equal(state.ratio, .3)
})

test('初回、手で戻したタブ、裏で開いたタブ、再起動、閉じたタブ', async () => {
  const { groups, state, writes, focus, a, make } = setup(true, true)
  const mid = groups.get('mid')!, docs = groups.get('docs')!
  mid.push('file')
  await a.tick()
  mid.push(docs.pop()!)
  await a.tick()
  focus('/b')
  // /b には別の端末とチャットがある。/a のファイルは前面にはない。
  mid.pop()
  await a.tick()
  mid.push('file')
  focus()
  mid.push('web', 'diff')
  state.active = 'web'
  const b = make()
  await b.tick()
  await b.tick()
  assert.deepEqual(writes.filter(x => !x.startsWith('activate')), ['file', 'web', 'diff'])
  assert.equal(state.activeDocs, 'web')
  assert.equal(state.active, 'chat')
  docs.splice(docs.indexOf('diff'), 1)
  await b.tick()
  mid.push('diff')
  await b.tick()
  assert.equal(writes.at(-1), 'diff')
})

test('壊れた一覧は今の並びから再開する', async () => {
  const { a, groups, dir, make, writes } = setup(true, true)
  await a.tick()
  const folder = path.join(dir, 'seen')
  const file = path.join(folder, readdirSync(folder)[0]!)
  for (const broken of ['{', '[]']) {
    writeFileSync(file, broken)
    groups.get('mid')!.push(broken === '{' ? 'file' : 'web')
    await make().tick()
    assert.ok(readFileSync(file, 'utf8').includes('file'))
  }
  assert.deepEqual(writes, [])
})

test('閉じた資料は戻ったときに作る', async () => {
  const { a, groups, state, writes } = setup(true, true)
  await a.tick()
  groups.delete('docs')
  await a.tick()
  assert.deepEqual(writes, [])
  state.front = false
  await a.tick()
  state.front = true
  await a.tick()
  assert.deepEqual(writes, ['openEditorTab'])
})

test('停止、背面、リモート、切替中、未知の形、上下分割、接続失敗では変更しない', async () => {
  const { dir, save, focus, groups, a, state, writes, logs } = setup(false, true)
  groups.get('mid')!.push('web')
  rmSync(path.join(dir, 'arrange.json'))
  await a.tick()
  save('arrange.json', { enabled: false })
  await a.tick()
  save('arrange.json', { enabled: true })
  state.front = false
  await a.tick()
  state.front = true
  state.hostId = 'remote'
  await a.tick()
  state.hostId = 'local'
  focus()
  for (const key of ['switch', 'wrong', 'fail'] as const) {
    state[key] = true
    if (key !== 'switch') await a.tick()
    await a.tick()
    state[key] = false
    focus()
  }
  state.direction = 'vertical'
  await a.tick()
  await a.tick()
  state.direction = 'horizontal'
  state.profile = 'default'
  await a.tick()
  assert.deepEqual(writes, [])
  assert.ok(logs.length >= 3)
  assert.equal(new Set(logs.filter(Boolean)).size, logs.filter(Boolean).length)
  assert.doesNotMatch(logs.join(), /authToken|private/)
})

test('資料を閉じてから開いたページは明示的な要求が届いたときに枠を作って移す', async () => {
  const { a, groups, writes, save, state } = setup(true, true)
  await a.tick()
  groups.delete('docs')
  groups.get('mid')!.push('web')
  await a.tick()
  assert.deepEqual(writes, [])
  save('open-page.json', { root: '/a', id: 'page-web', at: Date.now() })
  await a.tick()
  assert.deepEqual(writes, ['openEditorTab', 'web', 'activate web'])
  assert.equal(state.activeDocs, 'web')
})

test('操縦席に入った新しい資料も移し、手で戻したものは残す。消えた作業場所の控えを消す', async () => {
  const { a, groups, writes, dir } = setup(true, true)
  await a.tick()
  groups.get('left')!.push('file')
  await a.tick()
  groups.get('left')!.push(groups.get('docs')!.pop()!)
  await a.tick()
  assert.deepEqual(writes, ['file'])
  await a.prune(['/b'])
  assert.deepEqual(readdirSync(path.join(dir, 'seen')), [])
})

test('Unix ソケットのエラーと不正な JSON に含まれる認証情報は出さない。巡回も重ねない', async t => {
  const { dir, save, logs } = setup()
  const endpoint = path.join(dir, 'sock')
  const authToken = 'private-key-for-test'
  let count = 0
  const fake = net.createServer(socket => {
    socket.once('data', data => {
      const m = JSON.parse(data.toString())
      assert.equal(m.method, 'window.list')
      assert.equal(m.authToken, authToken)
      socket.end(++count === 1 ? JSON.stringify({ id: m.id, ok: false, error: authToken }) + '\n' : authToken + '\n')
    })
  })
  await new Promise<void>(resolve => fake.listen(endpoint, resolve))
  t.after(() => fake.close())
  save('runtime.json', { authToken, transports: [{ kind: 'unix', endpoint }] })
  const a = arranger({ dir, port: () => 47231, warn: msg => logs.push(msg),
    browser: async () => assert.fail(), runtimeFile: path.join(dir, 'runtime.json') })
  await Promise.all([a.tick(), a.tick()])
  assert.equal(count, 1)
  await a.tick()
  assert.equal(count, 2)
  assert.equal(logs.length, 1)
  assert.doesNotMatch(logs.join(), /authToken|private-key-for-test/)
})

test('1・8 window.list だけで前面を決め、作業場所別の名前で開く', async () => {
  const { a, state, save } = setup()
  save('focus.json', { active: '/other', at: 'old' })
  await a.tick()
  assert.equal(state.url, 'http://w' + createHash('sha256').update('/a').digest('hex').slice(0, 8) + '.localhost:47231/?at=%2Fa')
})

test('2 move の直後に切り替えたら activate で引き戻さない', async () => {
  const { a, state, groups, writes } = setup(true, true)
  groups.get('mid')!.push('file')
  state.active = 'file'
  state.afterMove = '/b'
  await a.tick()
  assert.deepEqual(writes, ['file'])
  assert.equal(state.root, '/b')
})

test('3 Web と同居した操縦席を左へ出し、資料の選択と幅を戻す', async () => {
  const { a, state, groups, writes } = setup(false, true)
  groups.get('docs')!.push('web')
  state.activeGroup = 'docs'
  await a.tick()
  a.width('/a', 975)
  await a.tick()
  assert.deepEqual(writes, ['seat', 'seat', 'activate md', 'setGroupRatios'])
  assert.deepEqual(groups.get('left'), ['seat'])
})

test('3 未記録の中央の操縦席だけ直し、手で戻した操縦席は黙って残す', async () => {
  const { a, make, groups, logs, writes } = setup(false, true)
  groups.set('between', ['seat'])
  await a.tick()
  assert.deepEqual(groups.get('left'), ['seat'])
  groups.delete('left')
  groups.set('between', ['seat'])
  await make().tick()
  assert.deepEqual(writes, ['seat', 'activate chat'])
  assert.deepEqual(logs, [])
})

test('4 重複は移さず記録し、資料の同じファイルを選ぶ', async () => {
  const { a, state, groups, writes, make } = setup(true, true)
  groups.get('mid')!.push('file')
  groups.get('docs')!.push('copy')
  state.active = 'file'
  await a.tick()
  groups.get('docs')!.pop()
  state.activeDocs = 'md'
  await make().tick()
  assert.deepEqual(writes, ['activate chat', 'activate copy'])
})

test('5 失敗しても次を移し、並びの変更か再入場まで書かない', async () => {
  const { a, state, groups, writes } = setup(true, true)
  groups.get('mid')!.push('file', 'web')
  state.failMove = 'file'
  await a.tick()
  await a.tick()
  assert.deepEqual(writes, ['file', 'web'])
  groups.get('mid')!.push('diff')
  await a.tick()
  await a.tick()
  state.front = false
  await a.tick()
  state.front = true
  state.failMove = ''
  await a.tick()
  assert.deepEqual(writes, ['file', 'web', 'file', 'diff', 'file'])
})

test('6 recentTabIds の末尾から会話を復元する', async () => {
  const { a, state, groups } = setup(true, true)
  groups.get('mid')!.push('file')
  state.recent.push('file')
  state.active = 'file'
  await a.tick()
  assert.equal(state.active, 'chat')
})

test('7 会話も端末もないなら黙って残す', async () => {
  const { a, groups, state, logs, writes } = setup()
  groups.set('mid', ['file'])
  state.active = 'file'
  await a.tick()
  assert.deepEqual([...logs, ...writes], [])
})

test('3 手で操縦席を資料へ移し左にファイルが残っても黙って残す', async () => {
  const { a, groups, logs, writes } = setup(true, true)
  await a.tick()
  groups.set('left', ['file'])
  groups.get('docs')!.push('seat')
  await a.tick()
  assert.deepEqual([...logs, ...writes], [])
})

test('5 左分割に失敗したら同じ並びでは再送しない', async () => {
  const { a, state, writes } = setup(false, true)
  state.failMove = 'seat'
  await a.tick()
  await a.tick()
  assert.deepEqual(writes, ['seat', 'seat'])
  state.front = false
  await a.tick()
  state.front = true
  state.failMove = ''
  await a.tick()
  assert.deepEqual(writes, ['seat', 'seat', 'seat', 'activate chat'])
})

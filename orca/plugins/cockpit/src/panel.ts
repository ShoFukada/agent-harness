// 画面は従来どおり前面の 1 案件。隠れてページが閉じられても、次に開いたときに一覧から取り直す。
import { mount } from './controller.ts'
import { subscribe } from './feed.ts'

const ctl = mount(
  {
    op: async (input) => {
      const result = await orca.plugin.request('cockpit.op', input)
      feed.recorded(result.view)
      return result
    },
    talk: (root, item_id, item_rev) => orca.plugin.request('cockpit.talk', { root, item_id, item_rev }),
    notify: () => orca.plugin.request('cockpit.notify'),
    open: (root, path, options) => orca.plugin.request('cockpit.open', { root, path, ...options }, { timeoutMs: 120_000 }),
    openUrl: (url, root, options) => /^mailto:/i.test(url) && orca.shell
      ? orca.shell.openExternal(url)
      : orca.plugin.request('cockpit.open', { root, url, ...options }, { timeoutMs: 120_000 }),
    focusAgent: (terminalId, worktree) => orca.plugin.request('cockpit.focus', { ...(terminalId && { terminalId }), ...(worktree && { worktree }) }),
    copy: async (text) => {
      const r = await orca.plugin.request('cockpit.copy', { text })
      if (!r.copied) throw new Error(r.reason)
    },
    async polish(text, key, format) {
      let result = await orca.plugin.request('cockpit.polish', { key, text, format })
      while ('job' in result) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        result = await orca.plugin.request('cockpit.polish', result)
      }
      return result
    },
    answer: (input) => orca.plugin.request('cockpit.answer', input, { timeoutMs: 120_000 }),
    clip: (text, format) => orca.plugin.request('cockpit.clip', { text, format })
  },
  { panel: true }
)

const feed = subscribe((root) => orca.plugin.request('cockpit.get', { root }), (v, errors, allTotal, summaries, focused, reading) => {
  ctl.receive({ reading, summaries, focused, allTotal, views: v ? [v] : [], errors: v && !v.cockpit && v.state !== 'missing' ? [...errors, ...v.errors] : errors })
  ctl.draw()
})
let version = 0
orca.plugin.on('cockpit.changed', (change) => {
  void feed.changed(change)
  const current = ++version
  void orca.plugin.request('cockpit.summary').then((s) => {
    if (version === current) feed.summaries(s)
  }, (e: Error) => feed.report([e.message]))
})

// CLI の読み直しはページが生きている間だけ。閉じたら request の signal が worker に届く。
async function refresh() {
  if (document.hidden) return
  try {
    const { errors } = await orca.plugin.request('cockpit.refresh', undefined, { timeoutMs: 120_000 })
    feed.report(errors)
  } catch (e) {
    feed.report([`Orca を読めません: ${(e as Error).message}`])
  }
}

void orca.plugin.request('cockpit.summary').then((s) => feed.initial(s))
  .then(refresh, (e: Error) => feed.report([`案件の一覧を読めません: ${e.message}`]))
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
setInterval(() => {
  ctl.draw()
  void refresh()
}, 60_000)

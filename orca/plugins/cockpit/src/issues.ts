type Issue = { provider: 'backlog' | 'github'; key: string; url: string }

/** bin/cockpit_ledger.py の issue_links と同じ入力表で照合する。 */
export function issues(sources?: string[]): Issue[] {
  const links = new Map<string, Issue>()
  if (!Array.isArray(sources)) return []
  for (const source of sources) {
    if (typeof source !== 'string') continue
    const url = source.trim().split(/[?#]/, 1)[0]!.replace(/\/$/, '')
    const parts = /^https?:\/\/([a-z0-9.-]+)(\/.*)$/i.exec(url)
    if (!parts) continue
    const host = parts[1]!.toLowerCase()
    const path = parts[2]!
    if (/^[a-z0-9-]+\.backlog\.(?:jp|com)$/.test(host)) {
      const backlog = /^\/view\/([A-Z0-9_]+-[1-9]\d*)$/.exec(path)
      if (backlog) links.set(url, { provider: 'backlog', key: backlog[1]!, url })
    }
    const github = host === 'github.com' && /^\/([a-z0-9-]+\/[a-z0-9_.-]+)\/issues\/([1-9]\d*)$/i.exec(path)
    if (github) links.set(url, { provider: 'github', key: `${github[1]}#${github[2]}`, url })
  }
  return [...links.values()]
}

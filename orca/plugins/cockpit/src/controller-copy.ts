// 送る文面のコピー（送る前の「コピーしてスレッドを開く」と、見ての見本の書式ごとのコピー）。
import { draftFormat, FORMAT_LABEL, type Draft, type DraftCheck, type DraftFormat } from './model.ts'
import type { ClipResult, OpenResult } from './protocol.ts'
import type { Ctx, Transport } from './controller-ctx.ts'
import { showActs } from './controller-nav.ts'
import { adminLink, selectedCheck, selectedDraft, keyOf, SENT_LABEL, type VRow } from './view.ts'

/**
 * 本文をコピーしたあとの知らせ。宛先の書式で入れたときはその書式とメールの件名を添える。スレッドを開けたら、今あるボタンの名前で次の操作を案内する。
 * clip は宛先の書式で入れた結果（書式が決まらない宛先は無し）。
 */
export function copyMessage(res?: OpenResult, clip?: ClipResult & { format: DraftFormat }, plain = false): string {
  const copied = clip ? `本文を${FORMAT_LABEL[clip.format]}の書式でコピー` : plain ? '本文を素の文字列でコピー' : '本文をコピー'
  const head = !res ? `${copied}しました` : res.opened ? `${copied}し、スレッドを開きました。送ったら「${SENT_LABEL}」を押してください`
    : `${copied}しましたが、スレッドを開けませんでした${res.reason ? `: ${res.reason}` : ''}`
  const message = clip?.subject !== undefined ? `${head}。件名は「${clip.subject}」です（本文からは外しました）` : head
  const status = res?.note ? `${message}。${res.note}` : message
  const { leading, inline } = clip?.mentions ?? { leading: [], inline: [] }
  if (!leading.length && !inline.length) return status
  return [status + '。メンション対象あり（貼付後に@で選択）',
    leading.length && '先頭に追加 ' + leading.join('、'),
    inline.length && '文中で置換 ' + inline.join('、')].filter(Boolean).join('　')
}

type Retry = { text: string; notice: string }

// 失敗時は JSON がない。clip-draft が先頭と判定した名前だけを原文と照合し、
// 境界が確かめられない場合は、宛名付きの本文を素コピーしない。
function plainBody(text: string, notice?: string): string | undefined {
  const names = notice?.match(/　先頭に追加 (.+?)(?:　文中で置換 |$)/)?.[1]
  if (!names) return !notice?.includes('　文中で置換 ') && /^\s*<?[@＠]/.test(text) ? undefined : text
  let body = text
  for (const name of names.split('、')) {
    body = body.trimStart()
    if (!body.startsWith(name) || !/^(?:[\s・,、，:：。.!！?？]|$)/.test(body.slice(name.length))) return undefined
    body = body.slice(name.length).replace(/^[ \t　]+(?:さん|さま|くん|様)(?=[\s・,、，:：。.!！?？]|$)/, '')
      .replace(/^[ \t　]*[・,、，:：]?[ \t　]*/, '').replace(/^\r?\n(?:[ \t　]*\r?\n)*/, '')
  }
  return body.trim() ? body : undefined
}

/** 素コピーと mailto はクリック中に始める。Slack・Teams は書き込み成功後だけスレッドを開く。 */
export async function copyDraft(d: Draft | undefined, t: Pick<Transport, 'clip'> & { openUrl(url: string): Promise<OpenResult> }, write: (text: string) => Promise<void>, say: Ctx['toast'], retry?: Retry): Promise<Retry | undefined> {
  const format = d && draftFormat(d)
  const chat = format === 'slack' || format === 'teams'
  const openThread = () => d?.href ? t.openUrl(d.href).catch((e: Error): OpenResult => ({ opened: false, reason: e.message })) : undefined
  const plain = format === 'line' || (chat && !retry) ? undefined : write(retry?.text ?? d?.text ?? '').then(() => undefined, (e: Error) => e)
  if (retry && plain) {
    const e = await plain
    const status = e ? `本文をコピーできませんでした: ${e.message}。もう一度押してください` : copyMessage(chat ? await openThread() : undefined, undefined, true)
    say(status + retry.notice, !!retry.notice)
    return e ? retry : undefined
  }
  const opening = chat ? undefined : openThread()
  const plainError = await plain
  if (!d || !format) {
    say(plainError ? `本文をコピーできませんでした: ${plainError.message}。もう一度押してください` : copyMessage(await opening))
    return undefined
  }
  if (format !== 'line') say(`本文を${FORMAT_LABEL[format]}の書式に変換しています`)
  const clip = await t.clip(d.text, format).catch((e: Error): ClipResult => ({ copied: false, reason: e.message }))
  if (!clip.copied) {
    if (format === 'line') {
      say(`LINE用の本文をコピーできませんでした${clip.reason ? `: ${clip.reason}` : ''}`)
      return undefined
    }
    const failure = `本文を${FORMAT_LABEL[format]}の書式に変換できませんでした${clip.reason ? `: ${clip.reason}` : ''}`
    const notice = clip.mentionNotice ? '。' + clip.mentionNotice
      : chat && /(?:^|[^A-Za-z0-9_.+%-])[@＠][^\s@＠]/.test(d.text) ? '。メンションは貼付後に@で手動選択してください' : ''
    const text = chat ? plainBody(d.text, clip.mentionNotice) : d.text
    if (text === undefined) {
      say(failure + '。宛名を除いた本文を確認できないため素コピーできません。クリップボードの中身は不明です。貼り付けず、原因を直してからもう一度コピーしてください' + notice, !!notice)
      return undefined
    }
    say(failure + '。クリップボードの中身を確認できないので、もう一度押して素の文字列でコピーしてください' + notice, !!notice)
    return { text, notice }
  }
  say(copyMessage(chat ? await openThread() : await opening, { ...clip, format }), !!(clip.mentions?.leading.length || clip.mentions?.inline.length))
  return undefined
}

/**
 * コピーしない理由。カードの文面を、カードの書式（見てのボタンもボタンの書式ではなくカードの書式）で検査した結果が無い・検査できない・違反がある
 * ときは、素の本文も入れない（押し直しても入れない）。書式の決まらない宛先（GitHub の Issue など）は検査しない。
 */
export function copyBlock(d: Draft | undefined, check: DraftCheck | undefined): string | undefined {
  const f = d && draftFormat(d)
  if (!f) return undefined
  if (!check || check.format !== f) return '書式の確認が済んでいないので、コピーしていません。少し待ってからもう一度押してください'
  if ('error' in check) return `書式を確認できないので、コピーしていません: ${check.error}`
  if (check.violations.length) return `${FORMAT_LABEL[f]}の書式に合わない行が ${check.violations.length} 件あるので、コピーしていません。カードの「書式の確認」を担当に伝えて修正を依頼してください`
  return undefined
}

/** コピーする文面。見ての見本（追加 25）は押した宛先の書式で入れ、スレッドは開かない。送る前のコピーは draft のまま。 */
export const copyTarget = (d: Draft | undefined, format?: DraftFormat): Draft | undefined => (format && d ? { ...d, href: undefined, format } : d)

/** 票の文面をコピーする操作。画面ごとに 1 つ作る（書式つきに直している間と、素の文字列で入れ直すカードを覚える）。 */
export function copier(c: Ctx): (r: VRow, format?: DraftFormat, external?: boolean) => Promise<void> {
  /** clip-draft で書式つきに直している間は次のコピーを受けない（遅れて終わった前のカードの本文が、あとのカードの本文を上書きするため）。 */
  let copying = false
  /** clip-draft が失敗したカード。次に押されたら素の文字列だけを入れ直す。 */
  const plainNext = new Map<string, { original: string; format?: DraftFormat; retry: Retry }>()
  return async (r, format, external = false) => {
    if (copying) return c.toast('前のコピーが終わるまで待ってから押してください')
    const blocked = copyBlock(selectedDraft(r, c.ui), selectedCheck(r, c.ui))
    if (blocked) return c.toast(blocked)
    copying = true
    const k = format ? `${keyOf(r)}:${format}` : keyOf(r)
    try {
      const draft = copyTarget(selectedDraft(r, c.ui), format)
      const destination = draft && draftFormat(draft)
      const defaultBrowser = !external && (destination === 'slack' || destination === 'teams')
      const openUrl = async (url: string) => adminLink(url, r.card)
        ? { opened: false, reason: '管理者用のリンクは開きません' }
        : c.t.openUrl(url, r.root, { cardId: r.card.id, external, ...(defaultBrowser && { defaultBrowser }) })
      const prev = plainNext.get(k)
      const current = draft && prev && prev.original === draft.text && prev.format === destination
      const retry = await copyDraft(draft, { openUrl, clip: c.t.clip }, c.t.copy, c.toast, current ? prev.retry : undefined)
      if (retry && draft) plainNext.set(k, { original: draft.text, format: destination, retry })
      else plainNext.delete(k)
      // 知らせの帯が、次に押す「送信済みにする」に掛からないようにする。
      showActs(c, keyOf(r))
    } finally {
      copying = false
    }
  }
}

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
export function copyMessage(res?: OpenResult, clip?: ClipResult & { format: DraftFormat }): string {
  const copied = clip ? `本文を${FORMAT_LABEL[clip.format]}の書式でコピー` : '本文をコピー'
  const head = !res ? `${copied}しました` : res.opened ? `${copied}し、スレッドを開きました。送ったら「${SENT_LABEL}」を押してください`
    : `${copied}しましたが、スレッドを開けませんでした${res.reason ? `: ${res.reason}` : ''}`
  const message = clip?.subject !== undefined ? `${head}。件名は「${clip.subject}」です（本文からは外しました）` : head
  return res?.note ? `${message}。${res.note}` : message
}

/**
 * 送る文面をコピーし、元のスレッドを開く。素の文字列とスレッドは呼んだその場で始める（ブラウザは操作の外のクリップボードへの書き込みを、
 * パネルは操作の外で外部のブラウザを開くのを断る）。書式の決まる宛先は、そのあと clip-draft が書式つきで上書きする。
 * LINEはclip-draftの検査後にだけ書く。ほかの宛先では、失敗時に中身が残っているか分からないので true を返し、
 * 次に押されたら plainOnly で素の文字列だけを（押した操作の中で）入れ直す。
 */
export async function copyDraft(d: Draft | undefined, t: Pick<Transport, 'clip'> & { openUrl(url: string): Promise<OpenResult> }, write: (text: string) => Promise<void>, say: (text: string) => void, plainOnly = false): Promise<boolean> {
  const format = d && draftFormat(d)
  // 見本では別の書式の本文もLINEに指定できる。LINEの検査を通る前にMarkdownを写さない。
  const plain = format === 'line' ? undefined : write(d?.text ?? '').then(() => undefined, (e: Error) => e)
  if (plainOnly && plain) {
    const e = await plain
    say(e ? `本文をコピーできませんでした: ${e.message}。もう一度押してください` : '本文を素の文字列でコピーしました')
    return !!e
  }
  const opening = d?.href ? t.openUrl(d.href).catch((e: Error): OpenResult => ({ opened: false, reason: e.message })) : undefined
  const plainError = await plain
  if (!d || !format) {
    say(plainError ? `本文をコピーできませんでした: ${plainError.message}。もう一度押してください` : copyMessage(await opening))
    return false
  }
  if (format !== 'line') say(`本文を${FORMAT_LABEL[format]}の書式に変換しています`)
  const clip = await t.clip(d.text, format).catch((e: Error): ClipResult => ({ copied: false, reason: e.message }))
  if (!clip.copied) {
    if (format === 'line') {
      say(`LINE用の本文をコピーできませんでした${clip.reason ? `: ${clip.reason}` : ''}`)
      return false
    }
    say(`本文を${FORMAT_LABEL[format]}の書式に変換できませんでした${clip.reason ? `: ${clip.reason}` : ''}。クリップボードの中身を確認できないので、もう一度押して素の文字列でコピーしてください`)
    return true
  }
  say(copyMessage(await opening, { ...clip, format }))
  return false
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
  const plainNext = new Set<string>()
  return async (r, format, external = false) => {
    if (copying) return c.toast('前のコピーが終わるまで待ってから押してください')
    const blocked = copyBlock(selectedDraft(r, c.ui), selectedCheck(r, c.ui))
    if (blocked) return c.toast(blocked)
    copying = true
    const k = format ? `${keyOf(r)}:${format}` : keyOf(r)
    try {
      const openUrl = async (url: string) => adminLink(url, r.card)
        ? { opened: false, reason: '管理者用のリンクは開きません' }
        : c.t.openUrl(url, r.root, { cardId: r.card.id, external })
      const retry = await copyDraft(copyTarget(selectedDraft(r, c.ui), format), { openUrl, clip: c.t.clip }, c.t.copy, c.toast, plainNext.has(k))
      if (retry) plainNext.add(k)
      else plainNext.delete(k)
      // 知らせの帯が、次に押す「送信済みにする」に掛からないようにする。
      showActs(c, keyOf(r))
    } finally {
      copying = false
    }
  }
}

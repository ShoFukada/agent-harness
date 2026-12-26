# カードの場面ごとの決まり

references/cards.mdの場面別の細部をまとめる。成果物を見せる、送る文面を作る、複数の要素から成る提案を出す、相談する、手作業のコマンドを書く、pushの許可を扱うときにその節だけを読む。

## 成果物の出し方
- 深田に見せるHTMLのページはartifactで公開してURLを書く。手元のパスだけで渡さない。担当やworkerが作ったページはHTMLのパスを報告で受け取り、窓口が公開する。一緒に作る仕事の担当は自分で公開して最初のURLだけを送るので、窓口はそのURLを書き、直しのたびに出し直さない
- Gemini（agy）の窓口・担当は、ページを`~/orca-pages/<ワークスペース名>/<ファイル名>.html`に置き、`~`で略さない絶対パスを`href`・`links`とチャットに書く（R252）
- カードのリンクはOrcaの中で開く。手元のHTMLとMarkdownはログインの無い「確認専用」で、URLはカードの案件に固定したプロファイルで開く（未固定ならOrcaの選択に任せる）。Shift＋クリックでChromeで開ける。admin@で開くページは開かないので、手作業のカードにして`manual.where`に管理者用と書く
- 一時フォルダ（`/tmp`・`/private/tmp`・scratchpad）を`href`にしない（`checks.local_deliverables`で名指しされる）。成果物がDriveにあればDriveのURL、リポジトリのファイルならそのパスを書く
- 確認用のページはja-writing skillの章立てにし、最後に「深田に確かめてほしいこと」を2〜4個置く。同じ点を`look_for`に書く
- 確認の`request`は依頼の原文、`request_id`は依頼の帳簿のid、`evidence`は確かめた結果の文字列の配列。差分のある成果物には`diff`（PRのFilesやcompareのURL）を付ける
- 成果物を改訂したら`href`・`evidence`を新しい版に書き換えて`rev`を上げる。古い版への承認は新しい版の承認にならない

## 送る文面（draft）
```json
"draft": { "to": "先方の担当者", "via": "Slack・共有チャンネル", "format": "slack", "text": "<本文そのまま。改行も保つ>", "href": "<元のスレッド>", "attachments": ["構成案_v2.pdf"] }
```
- 先方に送る文面は、チャットで出し直すときも`draft`で出す
- `format`（必須）は`slack`・`teams`・`mail`・`line`。`via`・`href`の宛先と合わせる。書式の決まらない経路（チャットワークなど）は`mail`
- 本文の長さと敬語はreply-draft skill、書式はdev-standardsの`rules/docs/message-formats.md`に従う。cockpit-writeが照合し、合わなければ書かずに理由を返す
- LINEはトークのリンクが無ければ`href`を省き、相手の発言を`quote`に書くなどして出典を示す
- 受信にも、届いた原文の抜粋を`quote`に書く

## 承認の前に要素を固める
提案・設計・計画のように複数の要素から成るものは、承認後にどの要素をどのタスク・依頼に結んだかを取り違えないよう、出す時点で`elements[]`を書く。

```json
"elements": [
  { "n": 1, "text": "要対応の右の詳細を常に開く" },
  { "n": 2, "text": "担当と話したカードは要対応に残し、協議中の印を付ける" }
]
```

- ページの「要素の一覧」はこの欄から作り、番号をそろえる。要素を変えたら`rev`を上げる
- 「承認」（`accept`）を取り込むときは、全番号の`element_map[]`を同じ書き込みで足す。行き先は`{ "n": 1, "task": "t80" }`・`{ "n": 2, "request": "r30#2" }`・`{ "n": 3, "skip": "<結ばない理由>" }`のどれか。欠けると書く道具が断り、残ったものは`checks.unmapped_elements`に出る

## 相談（consult）
```json
{ "id": "q3", "rev": 1, "kind": "consult", "title": "窓の凡例の減らし方を相談する", "state": "open",
  "at": "2026-11-22T10:00:00+09:00", "stream": "s7", "owner": "o2",
  "issue": "要対応のタブに凡例を何個まで出すか。使う場面が仕事ごとに違い、案に絞れていない",
  "stance": "種類6つと手作業だけにし、数は出さない案が良いと考えている",
  "known": ["今は10枚のラベルが常に上に並ぶ"], "undecided": ["工程の凡例を全体のタブだけに置くか"],
  "links": [{ "label": "画面の案", "href": "https://claude.ai/code/artifact/..." }] }
```
深田が「担当と協議」を押すと「協議中」の印が付く。話がまとまったら判断・確認・送信前に書き換えて`rev`を上げるか、片付ける。

## 深田の手作業を頼む
```json
"manual": {
  "why_human": "sudoにMacの管理者パスワードが要り、窓口では代われない",
  "time": "数分",
  "where": "ターミナル（どのフォルダでもよい）",
  "command": "sudo darwin-rebuild switch --flake ~/.config/nix-darwin",
  "steps": ["パスワードを聞かれたらMacのログインのパスワードを入れる", "エラーが出ずに終わったら「対応済みにする」を押す"],
  "check": "窓口がlaunchctl listでorg.nixos.stallwatchが入ったかを確かめ、このカードを閉じる"
}
```
- `command`はそのまま貼れば動く1行（複数なら改行で区切る）。確かめたものだけを書く
- `steps`には、聞かれることと完了の見分け方を1〜3個書く
- 紛らわしい対象は文で見分けさせず、`targets`の表にする。例: `{ "columns": ["タブの題", "プロファイル名", "使うアカウント"], "rows": [["Sign in to GitHub", "aoba-haisha（Defaultは触らない）", "青葉物流のIssueを見ている個人のGitHub"]] }`
- 続きの手作業は別のカードにして`after_card`でつなぐ。「連絡があってから打つ」とは書かない
- 「対応済みにする」が押されたら、`check`で確かめてから閉じる。後のカードは、閉じたときに要対応へ出る

## 一任とpushの許可
- 一任と見なすのは、深田が「この案件では一任する」を押して窓口が記録した`permission`（references/ops.mdの`delegate`）か、原文で今後の分まで任されたと読める`permission`が、`compaction-keep.py rulings <root>`に同じ`scope`で有効なときだけ。「今回だけpushして」は一任に数えない
- 繰り返す許可には`scope`を書く。pushが一任されていれば、窓口が深田の変更も含め中身を確かめてcommit・pushし、報告に書く
- 一任されていなければ、ワークスペースのrootのpushは`scope: "push"`の許可のカードにし、`options`を今夜の分だけ・深田の変更も含める・今はpushしない（`later`）にする。進行中のタスクが無く未pushの変更が残っていると、hookが発言ごとにこのカードを出させる（カードが開いている間と、`later`選択後の12時間は出さない）

## 図と、並びのある文
- 流れ・配置のように表で書けないものだけを図にする。SVGを`.orca/cockpit/figures/<name>.svg`に置いて`figure`から指す。色は`currentColor`、`viewBox`の幅は480以下、字は14以上。scriptと外部の参照は画面が取り除く
- 手順や理由の列挙は1段落に詰めず、改行と箇条書き（`- `・`1. `）で書く。改行・箇条書き・URL・`#123`（`repo`があればPR）は画面で整形される
- いきさつは`background`に2〜3行（`{ "text", "quote", "date" }`）。畳まれるので、判断に要ることはここだけに書かない
- 窓口が自分で片付けたもの（workerの結果の取り込みなど）は、`state: "done"`・`resolved_by: "owner"`で記録だけ残す

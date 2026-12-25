# sct-cloud-render（自前クラウド変数サーバー試作）

Scratch Splatoon X/T 向けの避難先として、TurboWarpクラウド互換の
クラウド変数サーバーを自前で立てるための試作。依存なしNode
（`server.js` 1ファイル）で、Render無料枠にそのままデプロイできる形にしてある。

- `server.js` — WebSocketクラウドサーバー＋プレイヤー配信
  （`/player.js`・`/bookmarklet.txt` はCORS許可付きで配信）
- `player.js` — ブックマークレット本体。現在のページをTurboWarp風
  プレイヤーUIに置き換える（見た目はTurboWarpプレイヤーページを参照して
  自前コードで再現。コード・画像・ロゴは不使用、ロゴは文字代替）。
  エンジンはTurboWarp scaffolding 0.4.0をCDN（unpkg→jsDelivr）から読む
- `bookmarklet.txt` — 短いローダー。ミラーを順に試して `player.js` を読む
- `player.html` / `index.html` — 直接開いた場合も同じ `player.js` を読む入口
- `render.yaml` — Render Blueprint設定
- `package.json` — startスクリプトとNodeバージョン
- `test.js` — ローカル検証（`node test.js`）

## ブックマークレット版（本命の使い方）

クラウド接続先は既定で **TurboWarp公式**
（`wss://clouddata.turbowarp.org`）なので、通常はTurboWarpの部屋に
そのまま入れる。自前サーバー（このRender）やカスタムURLにも
Settings から切り替えられる（避難先用。その場合は別部屋になる）。

### 登録手順（コピペ全手順）

1. `bookmarklet.txt` の中身を全部コピーする
   （https://sct-cloud-render.onrender.com/bookmarklet.txt でも取得できる）
2. ブラウザで適当なページを `Ctrl+D` でブックマークする
3. そのブックマークを右クリック→「編集」
4. URL欄を、コピーした内容（`javascript:` から始まる1行）に置き換えて保存
5. 適当なWebページ（緩いサイト）を開いた状態で、そのブックマークをクリック
6. ページがプレイヤー画面に置き換わる。「▶ 開始」でプロジェクト
   （既定 `925098639` = Xマッチ）が読み込まれる
7. 設定変更は上部メニューの Settings（FPS・補間・ターボ・高画質ペン・
   プロジェクトID・ユーザー名・クラウド接続先）
8. 戻るときはページを再読み込みする

### ミラー構成

ローダーは次の順に `player.js` の読み込みを試し、失敗・タイムアウト
（12秒）で次へ進む。全滅したら理由をalertで表示する。

1. `https://sct-cloud-render.onrender.com/player.js`（Render）
2. `https://cdn.jsdelivr.net/gh/nek0azi3311/sct-cloud-render@main/player.js`
   （jsDelivr経由でGitHubリポジトリを配信。反映に遅延する場合がある）
3. `https://cdn.statically.io/gh/nek0azi3311/sct-cloud-render@main/player.js`
   （Statically経由。反映に遅延する場合がある）
4. `https://raw.githack.com/nek0azi3311/sct-cloud-render/main/player.js`
   （GitHack経由。反映に遅延する場合がある）
5. `https://nek0azi3311.github.io/sct-cloud-render/player.js`
   （GitHub Pages。有効化されている場合のみ。GitHubはフィルタで
   開けない人が多いので優先度は最後）

本体を外部読み込みにしているので、更新はサーバー側を直すだけで
全員に反映され、ブックマークの貼り直しは不要。

### ブックマークレット版の制限

- CSPの厳しいサイト（銀行・Google系など）では外部読み込みが止まり、
  起動できない。その場合は別のページで押すこと。画面にもその旨が出る。
- 新規タブ画面や `about:blank` ではブックマークレットは動かない。
  何か1ページ開いてから押すこと。
- 設定（localStorage）は起動したサイトごとに分かれる。別のサイトで
  起動すると設定は引き継がれない。
- エンジン（scaffolding）は unpkg → jsDelivr の順に読む。プロジェクト
  取得は Scratch API → TurboWarp trampoline、アセットは
  assets.scratch.mit.edu、クラウドは接続先次第。このどれかがフィルタで
  塞がれていると止まる。
- ユーザー名は自己申告で認証は無い。

## Renderへのデプロイ手順

前提: GitHubアカウントとRenderアカウント（どちらも無料、カード不要のはず。
未確認の場合は登録画面で確認すること）。

### 1. このフォルダをGitHubリポジトリにする

```bash
cd sct-cloud-render
git init
git add .
git commit -m "sct-cloud prototype"
# GitHubで空のリポジトリ（例: sct-cloud）を作ってから
git remote add origin https://github.com/<自分のユーザー名>/sct-cloud.git
git branch -M main
git push -u origin main
```

### 2. RenderでWeb Serviceを作る

方法A（Blueprint、`render.yaml` を使う）:

1. Renderダッシュボードで「New +」→「Blueprint」
2. 上のリポジトリを選ぶ
3. `render.yaml` の内容（freeプラン、`node server.js` 起動、
   ヘルスチェック `/health`）を確認して「Apply」

方法B（手動）:

1. Renderダッシュボードで「New +」→「Web Service」
2. 上のリポジトリを選ぶ
3. 設定を次のとおりにする
   - Runtime: Node
   - Build Command: （空欄）
   - Start Command: `node server.js`
   - Instance Type: Free
   - Health Check Path: `/health`（設定項目がある場合）
4. 「Create Web Service」

### 3. 動作確認

デプロイが終わると `https://<サービス名>.onrender.com` のようなURLが出る。

- `https://<サービス名>.onrender.com/health` → `ok` と出れば起動している
- `https://<サービス名>.onrender.com/` → プレイヤーページ。
  ユーザー名を入れて「接続して開始」で部屋に入れる
- `https://<サービス名>.onrender.com/stats` → 接続数などの集計JSON

参加者にはトップページのURLを配ればよい。

## 無料枠の注意

- Render無料枠は **15分無アクセスでスリープ**し、次のアクセスで
  **起動に約1分**かかる。最初の1人が開いたときに待たされる。
  試合中は通信があるので寝ない。
- スリープ・再起動で部屋の値は全部消える（Records含む）。
  状態はメモリ上のみで、永続化していない。
- 無料枠の月間時間・帯域の上限はRenderの料金ページで要確認（未確認）。

## 方針と制限値（server.js の定数）

**TurboWarp互換を原則とし、挙動は変えない。** 制限値はTurboWarpクラウドに
合わせ、対策は仮想プレイヤー量産と他人なりすましを止めるID所有管理の
2点のみ。

| 項目 | 値 |
| --- | --- |
| 変数 | ホワイトリストなし。部屋あたり128個まで（超過時は最古を追い出す） |
| 値の形式 | 文字列可、最大100,000文字 |
| 送信レート | 制限なし |
| 部屋あたり接続上限 | 256 |
| 部屋数上限 | 16,384（無人部屋は30分で破棄） |
| フレームサイズ上限 | 1MB |
| handshake待ち | 10秒 |
| 配信 | 100msごとに変数ごとの最新値のみ、送信者には送り返さない |
| project_id / username | 制御文字なしのみ（usernameは自己申告） |

ID所有管理（唯一の対策）:

- `☁1`〜`☁8` への書き込みのうち、100桁以上の数字列（ゲームパケットらしい
  値）だけを対象に、先頭4桁をプレイヤーIDとして扱う。
  短い値・`☁ Records`・`☁ LatestVersion`・その他の変数は判定なしで通る。
- 1接続で同時に名乗れるIDは1つだけ（仮想プレイヤー量産防止）。
- 別の接続が所有中のIDのパケットは破棄する（他人なりすまし防止）。
  破棄のみで切断はしない。
- 未所有のIDへの書き込みは所有を切り替えて許可する
  （旗押し直しでIDが変わる正規ケースを通すため）。
- 接続が切れたら所有は解放される。

ただし接続を増やせばIDも増やせるので、完全な防止ではない。

## ログ方針

- ログは起動時と接続数の増減のみ。
- **IPアドレス、ユーザー名、部屋ID、パケット内容は記録しない。**
- `/stats` も集計値（接続数、部屋数、受付・破棄カウンタ）のみで、
  ユーザー名やIPは出さない。

運営者が参加者を監視できないことを、コードとこの文書で示す意図。
公開する場合はこの方針を参加者にも先に伝えること。

## ローカル実行とテスト

```bash
node server.js          # PORT環境変数、既定10000。http://127.0.0.1:10000/
node test.js            # 検証（Node 22+ の global WebSocket を使用）
```

## 未確認事項

- Renderへはデプロイ済み（https://sct-cloud-render.onrender.com 、
  無料枠・シンガポール）。帯域はHobby 5GB/月が主な制限で、自前サーバー
  接続で40人部屋だと約2.8GB/時間の見積もり。ブックマークレット版は
  既定でTurboWarp公式クラウドに繋ぐため、Render帯域は本体配信分だけ。
- ブックマークレット版の実ブラウザ動作（任意サイトでの起動、CSPの
  通り具合、実試合での送受信）は未確認。
- 旗押し直しでゲーム側プレイヤーIDが変わる場合は、未所有IDへの切替として
  許可される想定だが、実機未確認。
- `☁ Records` / `☁ LatestVersion` はゲーム仕様上、接続した誰でも
  書けてしまう（TurboWarp互換のため対策なし）。
- ユーザー名は自己申告で認証は無い。同名のなりすましは防げない。
- Recordsは再起動・スリープ・無人30分で消える。永続化は未実装。
- 40人規模の実負荷（Render無料枠のCPU・帯域で足りるか）は未測定。

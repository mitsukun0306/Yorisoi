# Yorisoi のつなぎ方（Windows）

キーやトークンは **.env にだけ** 書き、チャットやメールには貼らないでください。

> **PowerShell で `npm` が「スクリプトの実行が無効」と止められるときは**、`npm` の代わりに
> `npm.cmd` と打ってください（例: `npm.cmd start`、`npm.cmd run auth:gmail`）。セキュリティ設定は変えずに済みます。

## 0. PCの準備

1. Node.js 22（LTS）以上と Git を入れる（PowerShell で）
   ```powershell
   winget install OpenJS.NodeJS.LTS
   winget install Git.Git
   ```
2. Yorisoi を取ってきて準備する
   ```powershell
   cd $HOME\Documents
   git clone https://github.com/mitsukun0306/Yorisoi.git
   cd Yorisoi
   npm install
   copy .env.example .env
   ```
3. 試しに起動する: `npm start` → ブラウザで http://localhost:3000

## 1. Gmail

1. https://console.cloud.google.com/ で新しいプロジェクト「Yorisoi」を作る
2. 「APIとサービス」→「ライブラリ」で **Gmail API** を検索して「有効にする」
3. 「Google Auth Platform」（OAuth 同意画面）を設定する
   - アプリ名: Yorisoi / ユーザーの種類: **外部** / 連絡先: 自分のメール
   - 「対象」で自分のGmailをテストユーザーに追加
   - 「対象」の公開ステータスを **本番環境に公開** にする
     （テストのままだと7日ごとに接続が切れます。自分しか使わないので審査は不要です）
4. 「クライアント」→「クライアントを作成」→ 種類 **デスクトップアプリ** → 作成
5. 表示されたクライアントIDとシークレットを .env に入れる
   ```
   GMAIL_CLIENT_ID=（クライアントID）
   GMAIL_CLIENT_SECRET=（クライアントシークレット）
   ```
6. `npm run auth:gmail` を実行 → ブラウザで自分のアカウントを選んで許可
   - 「Google はこのアプリを確認していません」と出たら「詳細」→「Yorisoi（安全ではないページ）に移動」
   - 終わると .env の `GMAIL_REFRESH_TOKEN` が自動で埋まります

### 「本番環境」にするためのブランディング画面の入力

「本番環境に公開」にするには、Google Auth Platform の「ブランディング」で次の欄を埋めます。
URL はクラウド（Render）に置いた Yorisoi の公開ページです（`yorisoi-xxxx` は自分のURLに読み替え）。

| 欄 | 入れる値 |
| --- | --- |
| アプリ名 | Yorisoi |
| ユーザーサポートメール | 自分のメールアドレス（選択肢から選ぶ） |
| アプリのロゴ | **空のままを推奨**（下の注意を参照）。入れる場合は `public/logo-120.png` |
| アプリケーションのホームページ | `https://yorisoi-xxxx.onrender.com/about` |
| プライバシーポリシー | `https://yorisoi-xxxx.onrender.com/privacy` |
| 利用規約 | `https://yorisoi-xxxx.onrender.com/terms` |
| 承認済みドメイン | `yorisoi-xxxx.onrender.com` |
| デベロッパーの連絡先情報 | 自分のメールアドレス |

注意:
- **ロゴを入れると Google の審査（ブランドの確認）の対象になります。** 自分しか使わないアプリなら、
  ロゴは空のままにして審査を避けるのがおすすめです。
- **「確認（審査）を申請」は押さないでください。** Gmail を読む権限は審査が特に重く（外部の
  セキュリティ診断が必要）、個人用アプリでは現実的ではありません。審査を受けなくても
  「本番環境」にはでき、7日ごとに接続が切れる問題は解消します。その代わり、許可の画面で
  「Google はこのアプリを確認していません」という警告が出続けます（「詳細」から進めます）。
- 「本番環境」にしたあと、`npm.cmd run auth:gmail` で鍵を取り直してください（テスト中に取った鍵は7日で切れるため）。

### Gmail のアカウントを追加する（2つ目以降）

Gmail は複数のアカウントをつなげます。受信箱には全部まとめて並び、どのアドレス宛てかが表示されます。
返信は、そのメールが届いたアカウントから送られます。

1. 上の手順3の「対象」で、追加したい Gmail アドレスを **テストユーザーに追加** する
   （公開ステータスを「本番環境」にしてあれば不要です）
2. `npm.cmd run auth:gmail -- 2` を実行 → ブラウザで **追加したいほうのアカウント** を選んで許可
   - 終わると .env に `GMAIL_REFRESH_TOKEN_2` が入ります。3つ目は `-- 3`（`GMAIL_REFRESH_TOKEN_3`）です
3. Yorisoi を起動し直す
   - クラウド（Render）で動かしている場合は、.env の `GMAIL_REFRESH_TOKEN_2` の値を
     Render の Environment に同じ名前で追加して保存します（[CLOUD.md](CLOUD.md)）

クライアントIDとシークレットは1つ目のものを使い回します。Slack の通知メールの取り込み
（`SLACK_VIA_GMAIL=1`）は、つないだ全アカウントが対象になります。

## 2. Slack

1. https://api.slack.com/apps →「Create New App」→「From a manifest」→ ワークスペースを選ぶ
2. このリポジトリの `setup/slack-app-manifest.json` の中身を貼り付けて作成
3. 「Install to Workspace」→ 許可（会社のワークスペースでは管理者の承認が必要な場合があります）
4. 「OAuth & Permissions」の **User OAuth Token**（`xoxp-` で始まる）を .env に入れる
   ```
   SLACK_USER_TOKEN=xoxp-...
   ```

### Slackアプリを追加できない場合（専用ブラウザでログインして使う・返信もできる）

ワークスペースの管理者の了承を得たうえで使ってください。Yorisoi 専用のブラウザをパソコンの中で動かし、
あなたがログインした Slack の画面から集約・返信を行います（Slack から見ると、ふだんブラウザで使うのと同じアクセスです）。
これは Slack の公式な連携方法ではないため、Slack の仕様変更で動かなくなることがあります。長く安定して使うなら、
管理者にアプリ（上の「2. Slack」）を承認してもらう方が確実です。

1. Yorisoi のフォルダで次を実行する
   ```powershell
   npm.cmd install
   npm.cmd run auth:slack
   ```
2. Yorisoi 専用のブラウザ（Edge）が開くので、いつもどおり Slack のワークスペースにログインする
   （2段階認証やSSOもそのまま使えます。**パスワードやトークンは .env に保存されません**）
3. ログインが済むとブラウザが自動で閉じ、.env に `SLACK_BROWSER=1` が入る
   - ワークスペースが複数あると言われたら、.env に `SLACK_TEAM=ワークスペース名` を書いてもう一度実行
4. Yorisoi を起動し直す（PowerShell で Ctrl+C → `npm.cmd start`）

ログインは専用ブラウザのプロフィール `data\slack-browser` に残り、以降は Yorisoi がそのブラウザを
画面を出さずに動かして集約・返信します。Slack の「すべてのデバイスからサインアウト」やパスワード変更などで
ログインが切れたときは、受信箱に「npm.cmd run auth:slack でログインし直してください」と出るので、手順1〜3をもう一度行ってください。

`data\slack-browser` にはログイン状態が入っています。パスワードと同じくらい大事なので、このフォルダは人に渡さないでください。

### Slackアプリを追加できない場合（メール通知で取り込む・返信はSlackで）

ワークスペースの設定でアプリを追加できないときは、Slack の **メール通知** を Gmail 経由で取り込めます。
管理者の許可は要りませんが、次の制限があります。

- Yorisoi から返信はできません。受信箱の「Slackで開く」から Slack で返信し、「返信した」を押します。
- Slack は、パソコンやスマホで Slack を開いていないときにだけメール通知を送ります（少し遅れて届きます）。
  Slack を見ている間のメンションは Yorisoi には来ません。

手順:
1. Slack の「環境設定」→「通知」→ 下の方の「メール通知」で、
   「デスクトップでアクティブでないときに、メンションとDMのメール通知を送信する」をオンにし、間隔を「15分ごと」にする
   （Slack に登録しているメールアドレスが、Yorisoi につないだ Gmail であることを確認）
2. .env に次の1行を書く
   ```
   SLACK_VIA_GMAIL=1
   ```
3. Yorisoi を起動し直す（PowerShell で Ctrl+C → `npm.cmd start`）

## 3. Instagram

1. Instagram アプリで、アカウントを **プロアカウント**（クリエイター or ビジネス）に切り替える
   （設定 → アカウントの種類とツール → プロアカウントに切り替える。無料）
2. https://developers.facebook.com/apps →「アプリを作成」
   - ユースケースは「Instagramでメッセージとコンテンツを管理」
3. 「Instagramログインを使ったAPI設定」→「アクセストークンを生成」→ 自分のInstagramでログインして許可
4. 表示されたトークンを .env に入れる
   ```
   INSTAGRAM_ACCESS_TOKEN=...
   ```
   - このトークンは約60日で切れます（更新の仕組みは今後 Yorisoi に追加します）
   - DM も集めたい場合は `INSTAGRAM_INCLUDE_DMS=1`。開発中のアプリでは、DMの取得に制限がかかる場合があります

## 4. 起動

```powershell
npm start
```

http://localhost:3000 を開き、「新着を確認」で各サービスから集まれば完了です。
つながらないサービスがあると、画面下にサービス名が表示されます。

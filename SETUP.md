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

## 2. Slack

1. https://api.slack.com/apps →「Create New App」→「From a manifest」→ ワークスペースを選ぶ
2. このリポジトリの `setup/slack-app-manifest.json` の中身を貼り付けて作成
3. 「Install to Workspace」→ 許可（会社のワークスペースでは管理者の承認が必要な場合があります）
4. 「OAuth & Permissions」の **User OAuth Token**（`xoxp-` で始まる）を .env に入れる
   ```
   SLACK_USER_TOKEN=xoxp-...
   ```

### Slackアプリを追加できない場合（Yorisoiが自動でログインする・返信もできる）

ワークスペースの管理者の了承を得たうえで使ってください。Slack の公式な連携方法ではないため、
Slack の仕様変更で動かなくなることがあります。

1. Yorisoi のフォルダで次を実行する
   ```powershell
   npm.cmd install
   npm.cmd run auth:slack
   ```
2. Yorisoi 専用のブラウザ（Edge）が開くので、いつもどおり Slack のワークスペースにログインする
   （2段階認証やSSOもそのまま使えます。パスワードは Yorisoi には保存されません）
3. ログインが済むとブラウザが自動で閉じ、.env にログイン情報が保存される
   - ワークスペースが複数あると言われたら、.env に `SLACK_TEAM=ワークスペース名` を書いてもう一度実行
4. Yorisoi を起動し直す（PowerShell で Ctrl+C → `npm.cmd start`）

その後ログイン情報が切れても、Yorisoi が専用ブラウザのログインを使って **画面を出さずに自動で取り直します**。
専用ブラウザ側のログインまで切れたとき（Slack の「すべてのデバイスからサインアウト」やパスワード変更など）だけ、
受信箱に「npm.cmd run auth:slack でログインし直してください」と出るので、手順1〜3をもう一度行ってください。

専用ブラウザの情報は `data\slack-browser` に保存されます。パスワードと同じくらい大事なので、このフォルダと .env は人に渡さないでください。

#### 手で値をコピーする場合（自動ログインがうまくいかないとき）

1. Chrome か Edge で https://app.slack.com を開き、ワークスペースにログインする
2. **トークン（xoxc-）を取る**: F12 →「Console（コンソール）」タブで次を貼り付けて Enter
   （貼り付けが止められたら、先に `allow pasting` と入力して Enter）
   ```js
   Object.values(JSON.parse(localStorage.localConfig_v2).teams).map(t => `${t.name}: ${t.token}`).join('\n')
   ```
   表示された中から、使うワークスペースの `xoxc-` で始まる値をコピーして .env に入れる
   ```
   SLACK_USER_TOKEN=xoxc-...
   ```
3. **Cookie（d）を取る**: 同じ F12 の画面で「Application（アプリケーション）」→「Cookies」→ `https://app.slack.com` →
   名前が `d` の行の「Value」（`xoxd-` で始まる）をコピーして .env に入れる
   ```
   SLACK_SESSION_COOKIE=xoxd-...
   ```
4. Yorisoi を起動し直す（PowerShell で Ctrl+C → `npm.cmd start`）

ブラウザで Slack から**ログアウトすると使えなくなります**。受信箱に「ログイン情報が切れています」と出たら、手順2〜3で取り直してください。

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

# クラウドで常時動かす（Render）

PCを消していても Yorisoi が動き続け、スマホのホーム画面のアプリに通知が届くようにする手順です。

## 先に知っておくこと

- **費用がかかります。** 本体が月7ドル、保存用ディスク(1GB)が月0.25ドルで、合計およそ月7.25ドルです（2026年12月時点。無料プランは15分使わないと止まり、データも消えるので使えません）。
- **鍵をクラウドに預けることになります。** Gmail などの鍵は Render の「環境変数」に保存します。Render のアカウントは二段階認証を必ずオンにしてください。
- **アプリはインターネットに公開されます。** 守っているのは合言葉（`YORISOI_ACCESS_TOKEN`）だけです。Render が自動で作る長い文字列をそのまま使い、人に見せないでください。
- **Slack の「専用ブラウザ」方式（`SLACK_BROWSER=1`）はクラウドでは使えません。** ログイン済みのブラウザが必要なためです。クラウドでは、公式の Slack アプリ（`SLACK_USER_TOKEN`）か、メール通知の取り込み（`SLACK_VIA_GMAIL=1`、読むだけ）を使います。
- **Gmail の鍵が7日で切れる問題があります。** Google のアプリが「テスト中」のままだと `GMAIL_REFRESH_TOKEN` は7日で無効になり、そのたびに取り直しが必要です。常時動かすなら、Google Cloud の「OAuth 同意画面」でアプリを「本番環境」に切り替えてください。

## 手順

1. https://render.com でアカウントを作り、支払い方法（クレジットカード）を登録する。
2. Dashboard で **New → Blueprint** を選び、GitHub の `Yorisoi` リポジトリをつなぐ。`render.yaml` が読み込まれる。
3. 入力欄が出るので、PCの `.env` と同じ値を入れる（使わないものは空のまま）。
   - `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` / `GMAIL_REFRESH_TOKEN`
   - `SLACK_VIA_GMAIL` … Slack のメール通知を取り込むなら `1`
   - `SLACK_USER_TOKEN` / `INSTAGRAM_ACCESS_TOKEN` … 使う場合だけ
4. **Apply** を押す。数分で `https://yorisoi-xxxx.onrender.com` のようなURLができる。
5. Dashboard の **yorisoi → Environment** で `YORISOI_ACCESS_TOKEN` の値（合言葉）を確認する。

## スマホに入れる

1. スマホのブラウザで上のURLを開き、合言葉を入れる（貼り付けが楽です）。
2. ホーム画面に追加する。
   - **iPhone**: Safari の共有ボタン →「ホーム画面に追加」。iOS 16.4 以上が必要です。
   - **Android**: Chrome のメニュー →「ホーム画面に追加」または「アプリをインストール」。
3. **ホーム画面の Yorisoi アイコンから開き直し**、もう一度合言葉を入れて、「通知をオン」を押して許可する（iPhone は、ホーム画面から開いたときしか通知を使えません）。
4. テストの通知が届けば完了です。以後、アプリを閉じていても新着が通知されます。

## 運用のメモ

- Render の記録（Logs）には新着の件数だけが残り、差出人や本文は残しません。
- Gmail のアカウントを追加するときは、PCで `npm.cmd run auth:gmail -- 2` を実行し、.env にできた `GMAIL_REFRESH_TOKEN_2` の値を Render の **Environment** に同じ名前で追加します（[SETUP.md](SETUP.md) 参照）。
- メッセージは約2か月（62日）分を集めて残し、それより古いものは自動で消えます（`YORISOI_KEEP_DAYS` で変更可）。
- 新着の確認は5分おきです。通知は最大5分ほど遅れます。
- `main` ブランチを更新すると、自動で新しい版に入れ替わります。
- PCの受信箱データ（`data/mentions.json`）は引き継がれません。クラウド側は最初の確認で改めて集め直します。
- 自動返信を使う場合は、Render の **Shell** から `/var/data/auto-reply.json` を置きます。
- PC とクラウドの両方で同時に動かすと、自動返信や通知が二重になります。クラウドに移したら PC 側は止めてください。

## ITOUCentral に「開発部に回せるお金」を渡す（任意）

ITOUCentral の料金提案が、開発部の予算の元として使う金額です。渡すのは **金額と期間だけ** で、収入・支出の内訳や明細は渡しません。

- 入口: `GET https://＜YorisoiのURL＞/api/funds`（`Authorization: Bearer ＜YORISOI_FUNDS_TOKEN＞`）
- 返すもの: `{"amount": 50000, "from": "2026-11-25", "to": "2026-12-24"}`。直前に終わった期間（給料日から次の給料日の前日まで。給料日が未設定なら暦の月）の、収入 − 固定費 − 生活費。赤字ならマイナス。お金タブの「開発部に回せるお金」と同じ数字で、内訳はそこで確かめられます。
- 賞与、収入に数えないもの、合計に数えない出金（どちらもルールで外したもの）、自分の口座への振替は入れません。
- 記録が足りないとき（その期間の収入や支出の記録が無い、明細が期間の終わりまで入っていない）は、数字を作らず `amount: null` と決まった文の理由を返します。
- 合言葉 `YORISOI_FUNDS_TOKEN` は、アプリの合言葉（`YORISOI_ACCESS_TOKEN`）とは別で、これではアプリの画面やほかのデータは開けません。消せば入口は閉じます。
- ITOUCentral 側には、`YORISOI_FUNDS_URL`（上のURL）と `YORISOI_FUNDS_TOKEN`（同じ値）を設定します。

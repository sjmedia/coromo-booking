# マンジャロ処方 予約システム（Netlify 版）— 公開手順

Netlify だけで動く予約システムです。データは Netlify 内蔵の保存領域（Netlify Blobs）に入るので、サーバーやデータベースの契約は不要です。

- **予約ページ（韓国語・スマホ向け）**: `https://あなたのサイト.netlify.app/`
  日付 → 時間 → 容量ごとの本数（混ぜて4本以上）→ オプション → 氏名。合計金額は画面下に常に表示され、10本以上で自動的に10%割引されます。
- **管理ページ（日本語）**: `https://あなたのサイト.netlify.app/admin.html`
- 予約された枠は自動で予約ページから消えます。同時に複数人が同じ枠を押しても、予約できるのは1人だけです。

> ⚠️ Netlify の「フォルダをドラッグ＆ドロップするだけ」の公開では、サーバー処理（Functions）が動きません。
> 下の **GitHub 経由** で公開してください（ブラウザだけでできます）。

## 1. GitHub にファイルを置く（約5分）

1. https://github.com にログイン →右上「＋」→「New repository」
2. 名前（例: `kororo-booking`）を入れ、**Private** を選んで「Create repository」
3. 「uploading an existing file」をクリック
4. この zip を解凍したフォルダの **中身すべて**（`netlify`・`public` フォルダ、`netlify.toml`、`package.json` など）をドラッグ＆ドロップ →「Commit changes」

## 2. Netlify で公開（約5分）

1. https://app.netlify.com にログイン →「Add new site」→「Import an existing project」→「GitHub」
2. さきほどのリポジトリを選択。設定画面は **何も変えずに** 「Deploy」
3. 公開後、「Site configuration」→「Environment variables」→「Add a variable」
   - Key: `ADMIN_PASSWORD`
   - Value: 管理ページのパスワード（**8文字以上**。長めがおすすめ）
4. 「Deploys」→「Trigger deploy」→「Deploy site」で再公開（パスワードを反映させるため）
5. `https://○○.netlify.app/admin.html` を開いてログイン → 空き枠を登録

独自ドメイン（例: `booking.kororo-clinic.jp`）は「Domain management」から設定できます。

## 3. 日々の運用

- **空き枠の登録**: 管理ページで開始日・終了日を選んで「空き枠を登録」。初期値は 10:00〜18:00・1枠15分・月火休診。
  例: 開始日＝今日、終了日＝4週間後 → 水〜日の 10:00〜17:45 の枠が一括で作られます。
- **予約の確認**: 管理ページの予約一覧。右上「CSV」でExcel用の一覧をダウンロード。
- **キャンセル**: 「この予約をキャンセル」→ 枠が空きに戻ります。
- **空き枠の削除**: 枠一覧の × ボタン（予約済みの枠は削除できません）。

## 4. 設定の変更

クリニック名・住所・容量と価格・最低本数（4本）・割引（10本以上で10%）・オプション（英文処方箋 ¥3,000／保冷バッグ＋保冷剤 ¥500）・受付時間・休診日は `netlify/lib/config.mjs` で変更します。
12.5mg・15.0mg を追加する場合も、このファイルの該当行の `//` を消すだけです。
GitHub 上でファイルを開き、鉛筆アイコンで編集 →「Commit changes」すると、Netlify が自動で再公開します。

パスワードの変更は Netlify の環境変数 `ADMIN_PASSWORD` を書き換えて再デプロイ（変更するとログイン中の端末は全てログアウトされます）。

## ファイル構成

```
public/index.html            予約ページ（韓国語）
public/admin.html            管理ページ（日本語）
netlify/functions/api.mjs    サーバー処理（予約・管理）
netlify/lib/config.mjs       設定
netlify.toml                 Netlify の設定
package.json                 使用ライブラリ（@netlify/blobs）
```

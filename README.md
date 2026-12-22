# 消えないタブ TabKeep

- Chromeウェブストア（無料公開中）: https://chromewebstore.google.com/detail/fdodgjiaadhmgaickabgflhhifcmdefa
- ご要望・不具合報告: https://www.azally.jp/feedback.html

開いているウィンドウとタブの構成をスナップショットとして保存し、ブラウザを閉じた後でもそのまま復元できる Chrome 拡張機能です。

## 機能
- 現在の全ウィンドウ・全タブ (URL、タイトル、ピン留め状態、ウィンドウ構成) を名前付きスナップショットとして保存
- 自動バックアップ: 5分間隔と、タブの大きな変更があったときに自動保存 (最新3件まで保持)。最終自動バックアップ時刻をポップアップに表示
- スナップショット一覧、タイトル/URL/名前での検索
- 復元: 開く前にウィンドウ数・タブ数・開けないタブ数を確認し、ウィンドウ構成とピン留めを再現して開く。個別タブだけを開くことも可能
- スナップショットの削除、名前変更
- chrome:// などの内部ページは復元対象外として、理由付きで一覧に区別表示

## プライバシー
- データは chrome.storage.local にのみ保存され、外部送信は一切しません
- 権限は tabs / storage / alarms のみ。ホスト権限は要求しません

## 制限事項
- 内部ページ (chrome://、拡張機能ページ、devtools、view-source など) はブラウザの仕様で開き直せません
- file:// のページは、拡張機能のファイルアクセス許可がないと開けません
- タブのグループ分けやスクロール位置は復元しません

## 開発
- 純粋ロジックは `lib.js` (ブラウザでは `window.TabKeep`、Node では `module.exports`)
- 単体テスト: `node tests/lib.test.mjs` / `node tests/edge-lib.test.mjs`
- E2E (実 Chromium): `node tests/e2e.mjs` / `node tests/edge-e2e.mjs`
- スクリーンショット生成: `node tests/screenshot.mjs`
- 提出用 zip: `./package.sh`
- アイコン再生成: `python3 icons/generate_icons.py`

## ご要望・不具合報告

- フォーム: https://www.azally.jp/feedback.html
- または、このリポジトリの Issue でも受け付けています。

# 消えないタブ TabKeep

- Chromeウェブストア（無料公開中）: https://chromewebstore.google.com/detail/fdodgjiaadhmgaickabgflhhifcmdefa
- ご要望・不具合報告: https://www.azally.jp/feedback.html

開いているウィンドウとタブの構成をスナップショットとして保存し、ブラウザを閉じた後でも後からそのまま復元できる Chrome 拡張機能です。

## 機能
- 現在の全ウィンドウ・全タブ (URL、タイトル、ピン留め状態、アクティブタブ、ウィンドウ構成) を名前付きスナップショットとして保存
- 自動バックアップ: 5分間隔と、タブの変更が落ち着いた後 (30秒デバウンス) に自動保存 (最新3件保持)。新しいタブと空白ページだけの構成は保存しません。さらに、ブラウザの終了前または全ウィンドウを閉じる前の「前回のセッション」を別枠で直近3回分保持し、最終確認時刻や失敗理由をポップアップに表示
- 読み込み中のタブは `pendingUrl` から行き先 URL を取得して保存
- スナップショット一覧、タイトル/URL/名前での検索
- 復元: 開く前にウィンドウ数・タブ数・開けないタブ数を確認し、ウィンドウ構成・ピン留め・アクティブタブを再現して開く。1件開けなくても同じウィンドウの他のタブは失わず続行。個別タブだけを開くことも可能
- スナップショットの削除、名前変更 (自動バックアップを改名すると手動保存として保護)
- シークレットウィンドウ/タブは保存対象外 (`incognito: "not_allowed"`)
- `javascript:` / `data:` / `devtools://` などの非対応ページは復元対象外として、理由付きで一覧に区別表示

## プライバシー
- データは chrome.storage.local にのみ保存され、外部送信は一切しません
- 権限は tabs / storage / alarms のみ。ホスト権限は要求しません
- シークレットモードでの実行は許可していません

## 制限事項
- 安全上・仕様上、`javascript:`、`data:`、`blob:`、`devtools://`、拡張機能ページ (`chrome-extension://`)、および一部の非対応 `chrome://` ページの復元には対応していません (一覧で理由を表示します)
- `file://` のページは、拡張機能の詳細設定で「ファイルの URL へのアクセスを許可する」を有効にしている場合に開けます (未許可の場合は復元時に失敗理由として案内を表示します)
- ウィンドウの位置・大きさ・最大化の状態は保存しません
- タブのグループ分けやスクロール位置は復元しません

## 開発
- 純粋ロジックは `lib.js` (ブラウザでは `window.TabKeep`、Node では `module.exports`)
- 単体テスト: `node tests/lib.test.mjs` / `node tests/edge-lib.test.mjs` / `node tests/update-0.1.1.test.mjs`
- E2E (実 Chromium): `node tests/e2e.mjs` / `node tests/edge-e2e.mjs` / `node tests/restart-e2e.mjs`
- スクリーンショット生成: `node tests/screenshot.mjs`
- 提出用 zip: `./package.sh`
- アイコン再生成: `python3 icons/generate_icons.py`

## ご要望・不具合報告

- フォーム: https://www.azally.jp/feedback.html
- または、このリポジトリの Issue でも受け付けています。

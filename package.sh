#!/bin/sh
# TabKeep ストア提出用 zip を作成する (tests と開発用ファイルを除く)
set -e
cd "$(dirname "$0")"
OUT="tabkeep.zip"
rm -f "$OUT"
zip -r "$OUT" \
  manifest.json background.js lib.js \
  popup.html popup.css popup.js icons/icon16.png icons/icon32.png icons/icon48.png icons/icon128.png \
  -x '*.DS_Store*'
echo "作成しました: $OUT"
unzip -l "$OUT"

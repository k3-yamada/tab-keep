#!/bin/sh
# TabKeep ストア提出用 zip を作成する (tests と開発用ファイルを除く)
set -e
cd "$(dirname "$0")"
OUT="tabkeep.zip"
FILES="manifest.json background.js lib.js popup.html popup.css popup.js icons/icon16.png icons/icon32.png icons/icon48.png icons/icon128.png"
MISSING=0
for f in $FILES; do
  if [ ! -f "$f" ] || [ ! -s "$f" ]; then
    echo "エラー: 必要なファイルが見つからないか空です: $f" >&2
    MISSING=1
  fi
done
if [ "$MISSING" -ne 0 ]; then
  exit 1
fi
rm -f "$OUT"
zip -r "$OUT" $FILES -x '*.DS_Store*'
echo "作成しました: $OUT"
unzip -l "$OUT"

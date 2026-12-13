/**
 * TabKeep 0.1.1 新規機能の単体テスト
 * - lastBackupLabel / lastAutoBackupAt 契約
 * - restoreSummary
 * - 復元確認メッセージ用の件数
 * 既存テストは変更せず、本ファイルを追加する。
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const TabKeep = require('../lib.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('ok -', name);
  else { failed++; console.log('NG -', name, extra == null ? '' : extra); }
}

/* lastBackupLabel */
for (const v of [undefined, null, 0, NaN, 'x', -5]) {
  const l = TabKeep.lastBackupLabel(v);
  check('lastBackupLabel(' + String(v) + ') は記録なし・数字なし',
    typeof l === 'string' && l.includes('記録なし') && !/\d/.test(l), l);
}
const ts = 1797000000000;
const good = TabKeep.lastBackupLabel(ts);
check('正常時刻は formatDateTime を含む', good.includes(TabKeep.formatDateTime(ts)), good);

/* restoreSummary */
const wins = [
  { tabs: [
    { url: 'https://example.com/a', title: 'A' },
    { url: 'https://example.com/b', title: 'B' },
    { url: 'chrome://settings/', title: '設定' },
  ] },
  { tabs: [{ url: 'chrome://extensions/', title: '拡張' }] },
  { tabs: [{ url: 'https://example.org/', title: 'C' }] },
];
const snap = TabKeep.makeSnapshot(wins, { createdAt: ts, id: 'u1', name: 'update' });
const plan = TabKeep.buildRestorePlan(snap.session);
const summary = TabKeep.restoreSummary(snap);
check('restoreSummary.windows == plan.windows.length', summary.windows === plan.windows.length, JSON.stringify(summary));
check('restoreSummary.tabs == plan.openCount', summary.tabs === plan.openCount, JSON.stringify(summary));
check('restoreSummary.unrestorable == plan.skipCount', summary.unrestorable === plan.skipCount, JSON.stringify(summary));
check('open+skip == 5', summary.tabs + summary.unrestorable === 5, JSON.stringify(summary));
const bad = TabKeep.restoreSummary({ id: 'x', name: 'x', createdAt: 1, session: null });
check('壊れた snapshot は tabs 0', bad && bad.tabs === 0, JSON.stringify(bad));

/* background が lastAutoBackupAt を書く */
const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
check('background.js に lastAutoBackupAt', bg.includes('lastAutoBackupAt'));

/* UI */
const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
check('last-backup testid', html.includes('data-testid="last-backup"'));
check('feedback-link', html.includes('data-testid="feedback-link"') && html.includes('https://www.azally.jp/feedback.html'));
check('feedback 属性', /target="_blank"/.test(html) && /rel="[^"]*noopener/.test(html));

/* コントラスト改善: footer が薄い #889 のままになっていないこと（静的チェック） */
const css = fs.readFileSync(path.join(root, 'popup.css'), 'utf8');
check('footer が #889 のままではない', !/footer p\s*\{[^}]*color:\s*#889/.test(css));

/* フィクスチャ追加の確認（既存 e2e が参照） */
check('page-a.html がある', fs.existsSync(path.join(here, 'page-a.html')));
check('page-b.html がある', fs.existsSync(path.join(here, 'page-b.html')));

/* popup.js が復元前に confirm / restoreSummary を使う */
const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
check('popup が restoreSummary を呼ぶ', popup.includes('restoreSummary'));
check('popup が confirm する', popup.includes('confirm(') || popup.includes('window.confirm'));

if (failed > 0) {
  console.log('\nupdate-0.1.1: ' + failed + ' failed');
  process.exit(1);
}
console.log('\nupdate-0.1.1: all checks passed.');

/**
 * TabKeep ストア用スクリーンショット生成 (1280x800)
 * 実 Chromium に拡張を読み込み、サンプルのスナップショットを入れた
 * ポップアップ画面 (タブ表示) を撮影して store-assets/screenshot-1.png に保存する。
 * サンプルのタイトル・URLはすべて架空のものです。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectNew, findChrome, findTabKeepExtension, sleep, waitJson } from './e2e-helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const PORT = 9345;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tabkeep-shot-'));
const chrome = spawn(findChrome(), [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  '--window-size=1280,800',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  `--disable-extensions-except=${root}`,
  `--load-extension=${root}`,
  'about:blank',
], { stdio: 'ignore' });

try {
  await waitJson(`http://127.0.0.1:${PORT}/json/version`);
  const { extId } = await findTabKeepExtension(PORT, manifest.name);
  if (!extId) throw new Error('拡張を読み込めませんでした');

  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const { cdp, ws } = await connectNew(PORT, popupUrl, { enablePage: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  /* ポップアップの初期化完了を待つ */
  for (let i = 0; i < 40; i++) {
    const ok = await cdp.evaluate(`typeof TabKeep !== 'undefined' && document.getElementById('currentSummary').textContent.includes('タブ')`).catch(() => false);
    if (ok) break;
    await sleep(200);
  }

  await cdp.evaluate(`{
    const style = document.createElement('style');
    style.textContent = 'html{scrollbar-width:none} html::-webkit-scrollbar{display:none}';
    document.head.appendChild(style);
  }`);

  /* サンプルデータを入れる (架空のタイトルとURL) */
  await cdp.evaluate(`{
    const mk = (tabs) => [{ tabs: tabs.map((t, i) => ({ url: t[0], title: t[1], pinned: !!t[2], index: i })) }];
    const now = Date.now();
    const s1 = TabKeep.makeSnapshot(mk([
      ['https://example.com/report', '月次レポートの集計 - スプレッドシート', true],
      ['https://example.com/mail', '受信トレイ (3) - メール', true],
      ['devtools://devtools/bundled/inspector.html', 'DevTools'],
    ]), { name: '仕事の続き', createdAt: now - 3600 * 1000, id: 'shot1' });
    const s2 = TabKeep.makeSnapshot(mk([
      ['https://example.com/travel/hotel', '富山のホテル一覧 - 旅行予約'],
      ['https://example.com/travel/train', '新幹線の時刻表と料金'],
      ['https://example.com/recipe/nabe', '冬の鍋レシピ 10選'],
    ]), { name: '旅行とレシピ調べ', createdAt: now - 26 * 3600 * 1000, id: 'shot2' });
    const s3 = TabKeep.makeSnapshot(mk([
      ['https://example.com/docs/spec', '新機能の仕様書 - ドキュメント'],
      ['https://example.com/news/tech', '技術ニュース - 業界動向まとめ'],
    ]), { name: '自動バックアップ', createdAt: now - 600 * 1000, id: 'shot3', auto: true });
    chrome.storage.local.set({ snapshots: [s1, s2, s3], lastAutoBackupAt: now - 600 * 1000, lastAutoCheckAt: now - 60 * 1000 }).then(() => true);
  }`);
  await cdp.evaluate(`location.reload()`);
  for (let i = 0; i < 40; i++) {
    const n = await cdp.evaluate(`document.querySelectorAll('#list .card').length`).catch(() => 0);
    if (n === 3) break;
    await sleep(200);
  }
  /* 「仕事の続き」のタブ一覧を展開し、復元不可表示も見せる */
  await cdp.evaluate(`{
    const card = [...document.querySelectorAll('#list .card')]
      .find(c => c.querySelector('.name').textContent === '仕事の続き');
    [...card.querySelectorAll('button')].find(b => b.textContent === 'タブ一覧').click();
  }`);
  await sleep(600);
  const state = await cdp.evaluate(`({
    lastBackup: document.getElementById('lastBackup').textContent,
    scrollHeight: document.documentElement.scrollHeight,
    footerBottom: document.querySelector('footer').getBoundingClientRect().bottom,
    feedbackVisible: (() => { const r = document.querySelector('[data-testid="feedback-link"]').getBoundingClientRect(); return r.top >= 0 && r.bottom <= 800; })()
  })`);
  console.log('screenshot state:', JSON.stringify(state));
  if (!state.feedbackVisible) {
    throw new Error('feedback link is not visible within 800px height: ' + JSON.stringify(state));
  }

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const out = path.join(root, 'store-assets', 'screenshot-1.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('wrote', out);
  ws.close();
} finally {
  chrome.kill('SIGKILL');
  fs.rmSync(profile, { recursive: true, force: true });
}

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

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = 9345;

function findChrome() {
  const candidates = [process.env.CHROME_BIN].filter(Boolean);
  const pwRoot = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwRoot)) {
    for (const d of fs.readdirSync(pwRoot).sort().reverse()) {
      if (/^chromium-\d+$/.test(d)) candidates.push(path.join(pwRoot, d, 'chrome-linux', 'chrome'));
    }
  }
  candidates.push('/opt/meta-chromium/chrome', 'google-chrome', 'chromium');
  for (const c of candidates) if (c.includes('/') && fs.existsSync(c)) return c;
  return 'chromium';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJson(url, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch { /* 起動待ち */ }
    await sleep(200);
  }
  throw new Error('接続できません: ' + url);
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('評価エラー: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  }
}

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
  let extId = null;
  for (let i = 0; i < 25 && !extId; i++) {
    const targets = await waitJson(`http://127.0.0.1:${PORT}/json/list`);
    const sw = targets.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    if (sw) extId = sw.url.split('/')[2];
    else await sleep(200);
  }
  if (!extId) throw new Error('拡張を読み込めませんでした');

  const popupUrl = `chrome-extension://${extId}/popup.html`;
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(popupUrl)}`, { method: 'PUT' }).then((r) => r.json());
  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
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
      ['chrome://settings/', '設定'],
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
    chrome.storage.local.set({ snapshots: [s1, s2, s3], lastAutoBackupAt: now - 600 * 1000 }).then(() => true);
  }`);
  await cdp.evaluate(`location.reload()`);
  for (let i = 0; i < 40; i++) {
    const n = await cdp.evaluate(`document.querySelectorAll('#list .card').length`).catch(() => 0);
    if (n === 3) break;
    await sleep(200);
  }
  /* 「仕事の続き」のタブ一覧を展開し、内部ページの復元不可表示も見せる */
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

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const out = path.join(root, 'store-assets', 'screenshot-1.png');
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('wrote', out);
  ws.close();
} finally {
  chrome.kill('SIGKILL');
  fs.rmSync(profile, { recursive: true, force: true });
}

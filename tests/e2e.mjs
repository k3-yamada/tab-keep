/**
 * TabKeep E2E: Chromium (headless) に拡張を読み込み、ポップアップ画面を
 * タブとして開いて、保存→検索→名前変更→一覧→削除の基本操作と、
 * 復元計画 (開くべきURLとピン留め) を実際に検証する。
 * 前提: Playwright のフル Chromium など、拡張を読み込める Chromium。
 * パスは環境変数 CHROME_BIN、無ければ ms-playwright キャッシュ等から探す。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = 9341;

function findChrome() {
  const candidates = [process.env.CHROME_BIN].filter(Boolean);
  const pwRoot = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwRoot)) {
    for (const d of fs.readdirSync(pwRoot).sort().reverse()) {
      if (/^chromium-\d+$/.test(d)) candidates.push(path.join(pwRoot, d, 'chrome-linux', 'chrome'));
    }
  }
  candidates.push('/opt/meta-chromium/chrome', 'google-chrome', 'chromium');
  for (const c of candidates) {
    if (c.includes('/') && fs.existsSync(c)) return c;
  }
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
  throw new Error('DevTools エンドポイントに接続できません: ' + url);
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
    if (r.exceptionDetails) {
      throw new Error('ページ内評価エラー: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
    }
    return r.result.value;
  }
}

async function connect(url) {
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json());
  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return { cdp, ws };
}

async function waitFor(cdp, expr, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await cdp.evaluate(expr)) return true;
    } catch { /* DOM 遷移中などは未成立として待つ */ }
    await sleep(200);
  }
  return false;
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tabkeep-e2e-'));
const chrome = spawn(findChrome(), [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  `--disable-extensions-except=${root}`,
  `--load-extension=${root}`,
  'about:blank',
], { stdio: 'ignore' });

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log('ok -', name);
  else { failures++; console.log('NG -', name, extra); }
}

try {
  await waitJson(`http://127.0.0.1:${PORT}/json/version`);

  /* 1. 拡張の service worker から ID を得る */
  let extId = null;
  for (let i = 0; i < 25 && !extId; i++) {
    const targets = await waitJson(`http://127.0.0.1:${PORT}/json/list`);
    const sw = targets.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    if (sw) extId = sw.url.split('/')[2];
    else await sleep(200);
  }
  check('拡張機能が読み込まれ service worker が起動した', !!extId);

  /* 2. テストページを2枚開く */
  const pageA = 'file://' + path.join(here, 'page-a.html');
  const pageB = 'file://' + path.join(here, 'page-b.html');
  const a = await connect(pageA);
  const b = await connect(pageB);
  await waitFor(a.cdp, `document.title === 'テストページA りんご'`);
  await waitFor(b.cdp, `document.title === 'テストページB ばなな'`);
  check('テストページを2枚開いた', true);

  /* 3. ポップアップ画面をタブで開く */
  const pop = await connect(`chrome-extension://${extId}/popup.html`);
  const ready = await waitFor(pop.cdp, `document.getElementById('currentSummary').textContent.includes('タブ')`);
  check('ポップアップが初期化され現在のタブ数が表示された', ready,
    await pop.cdp.evaluate(`document.getElementById('currentSummary').textContent`));

  /* 4. 名前を付けて保存する */
  await pop.cdp.evaluate(`{
    document.getElementById('nameInput').value = 'E2E保存テスト';
    document.getElementById('saveBtn').click();
  }`);
  const saved = await waitFor(pop.cdp, `document.querySelectorAll('#list .card').length === 1`);
  check('保存すると一覧にカードが1件出る', saved);
  const cardText = await pop.cdp.evaluate(`document.querySelector('#list .card').textContent`);
  check('カードに名前と内部ページ件数が出る', cardText.includes('E2E保存テスト') && cardText.includes('内部ページ'),
    cardText.slice(0, 200));

  /* 5. 保存データと復元計画を検証する */
  const stored = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => r.snapshots)`);
  check('storage にスナップショットが1件ある', Array.isArray(stored) && stored.length === 1);
  const snap = stored[0];
  const urls = snap.session.windows.flatMap((w) => w.tabs.map((t) => t.url));
  check('テストページA/B の URL が保存された', urls.includes(pageA) && urls.includes(pageB), urls.join(','));
  check('file:// は復元不可として理由が付いている',
    snap.session.windows.flatMap((w) => w.tabs).filter((t) => t.url.startsWith('file:')).every((t) => t.internal && t.reason));
  const plan = await pop.cdp.evaluate(`TabKeep.buildRestorePlan(${JSON.stringify(snap.session)})`);
  check('復元計画: 開けるのは about:blank のみ、他は理由付きで skipped',
    plan.openCount === 1 && plan.skipped.length === snap.session.tabCount - 1 &&
    plan.skipped.every((s) => s.reason && s.reason.length > 0),
    JSON.stringify(plan).slice(0, 300));

  /* 6. 検索 */
  await pop.cdp.evaluate(`{
    const input = document.getElementById('searchInput');
    input.value = 'りんご';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }`);
  const searchText = await pop.cdp.evaluate(`document.getElementById('searchResults').textContent`);
  check('検索でタイトル「りんご」が一致する', searchText.includes('りんご') && searchText.includes('E2E保存テスト'), searchText.slice(0, 200));

  /* 7. タブ一覧の展開 (内部ページの区別表示) */
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === 'タブ一覧').click()`);
  const listText = await pop.cdp.evaluate(`document.querySelector('#list .card').textContent`);
  check('タブ一覧に復元不可バッジと理由が出る', listText.includes('復元不可') && listText.includes('開けません'), listText.slice(0, 300));

  /* 8. 名前変更 */
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === '名前変更').click()`);
  await pop.cdp.evaluate(`{
    const input = document.querySelector('#list .rename-input');
    input.value = '改名後の名前';
    [...document.querySelectorAll('#list .card button')].find(b => b.textContent === '保存').click();
  }`);
  const renamed = await waitFor(pop.cdp, `document.querySelector('#list .card .name').textContent === '改名後の名前'`);
  check('名前変更が反映される', renamed);

  /* 9. 削除 (2段階) */
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === '削除').click()`);
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === '本当に削除する').click()`);
  const deleted = await waitFor(pop.cdp, `document.querySelectorAll('#list .card').length === 0`);
  check('削除するとカードが消える', deleted);
  const after = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => r.snapshots)`);
  check('削除が storage にも反映される', Array.isArray(after) && after.length === 0);

  a.ws.close(); b.ws.close(); pop.ws.close();
} finally {
  chrome.kill('SIGKILL');
  fs.rmSync(profile, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\nE2E: ${failures} 件失敗`);
  process.exit(1);
}
console.log('\nE2E: all checks passed.');

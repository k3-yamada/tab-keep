/**
 * TabKeep エッジ E2E (改善ループ用)
 * 狙う端:
 * - service worker が自動保存アラームを登録しているか
 * - 復元を実際に実行し、ウィンドウ・タブ・ピン留めが再現されるか
 * - ポップアップ表示中に背景側 (自動バックアップ) が保存しても、
 *   ポップアップからの保存で消えないか (競合)
 * - 名前変更で空にすると既定名に戻るか
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = 9353;
const WEB = 8793;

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

async function connectWs(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  return { cdp, ws };
}

async function connectNew(url) {
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json());
  return connectWs(created.webSocketDebuggerUrl);
}

async function waitFor(cdp, expr, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try { if (await cdp.evaluate(expr)) return true; } catch { /* 遷移中 */ }
    await sleep(200);
  }
  return false;
}

/* テスト用 Web ページ (http なら復元可能) */
const server = http.createServer((req, res) => {
  const name = req.url === '/x' ? 'Xページ' : 'Yページ';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>${name}</title></head><body>${name}</body></html>`);
});
await new Promise((r) => server.listen(WEB, '127.0.0.1', r));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tabkeep-edge-'));
const chrome = spawn(findChrome(), [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  `--disable-extensions-except=${root}`,
  `--load-extension=${root}`,
  'about:blank',
], { stdio: 'ignore' });

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('ok -', name); }
  else { failed++; console.log('NG -', name, extra); }
}

try {
  await waitJson(`http://127.0.0.1:${PORT}/json/version`);

  let extId = null;
  let swTarget = null;
  for (let i = 0; i < 25 && !extId; i++) {
    const targets = await waitJson(`http://127.0.0.1:${PORT}/json/list`);
    swTarget = targets.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    if (swTarget) extId = swTarget.url.split('/')[2];
    else await sleep(200);
  }
  check('service worker が起動した', !!extId);

  /* 1. 自動保存アラームが登録されているか (SW の文脈で確認) */
  const sw = await connectWs(swTarget.webSocketDebuggerUrl);
  const alarms = await sw.cdp.evaluate(`chrome.alarms.getAll().then(list => list.map(a => a.name))`);
  check('自動保存アラーム tabkeep-auto-save が登録されている', Array.isArray(alarms) && alarms.includes('tabkeep-auto-save'), JSON.stringify(alarms));
  sw.ws.close();

  /* 2. 復元用スナップショットを storage に種まきし、ポップアップを開く */
  const pop = await connectNew(`chrome-extension://${extId}/popup.html`);
  await waitFor(pop.cdp, `document.getElementById('currentSummary').textContent.includes('タブ')`);
  const seed = await pop.cdp.evaluate(`{
    const session = TabKeep.serializeSession([{ tabs: [
      { url: 'http://127.0.0.1:${WEB}/x', title: 'Xページ', pinned: true, index: 0 },
      { url: 'http://127.0.0.1:${WEB}/y', title: 'Yページ', pinned: false, index: 1 },
      { url: 'chrome://settings/', title: '設定', pinned: false, index: 2 },
    ] }]);
    const snap = { id: 'seed1', name: '復元テスト', createdAt: Date.now(), auto: false, session };
    chrome.storage.local.set({ snapshots: [snap], lastAutoBackupAt: 1797000000000 }).then(() => true);
  }`);
  check('復元用スナップショットを保存できた', seed === true);
  await pop.cdp.evaluate(`location.reload()`);
  await waitFor(pop.cdp, `document.querySelectorAll('#list .card').length === 1`);

  const lb = await pop.cdp.evaluate(`document.getElementById('lastBackup').textContent`);
  check('最終自動バックアップ表示', lb.startsWith('最終自動バックアップ: ') && /\d/.test(lb), lb);
  await pop.cdp.evaluate(`window.__confirmMsg=null; window.confirm=(m)=>{window.__confirmMsg=m; return true;}; true`);
  /* 3. 復元を実際に実行する */
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === '復元').click()`);
  const restored = await waitFor(pop.cdp, `chrome.tabs.query({}).then(tabs =>
    tabs.some(t => t.url.includes(':${WEB}/x')) && tabs.some(t => t.url.includes(':${WEB}/y')))`, 60);
  check('復元で X/Y ページが実際に開いた', restored);
  const cm = await pop.cdp.evaluate(`window.__confirmMsg`);
  check('復元確認に件数表示', !!cm && cm.includes('ウィンドウ: 1') && cm.includes('タブ: 2') && cm.includes('開けないタブ: 1'), String(cm));
  const pinState = await pop.cdp.evaluate(`chrome.tabs.query({}).then(tabs => {
    const x = tabs.find(t => t.url.includes(':${WEB}/x'));
    const y = tabs.find(t => t.url.includes(':${WEB}/y'));
    return { xPinned: x && x.pinned, yPinned: y && y.pinned, sameWindow: x && y && x.windowId === y.windowId };
  })`);
  check('ピン留めが再現された (X=ピンあり, Y=ピンなし, 同一ウィンドウ)',
    pinState.xPinned === true && pinState.yPinned === false && pinState.sameWindow === true,
    JSON.stringify(pinState));
  const msg = await pop.cdp.evaluate(`document.getElementById('message').textContent`);
  check('復元結果に開けた件数と開けない件数 (内部ページ) が理由付きで出る',
    msg.includes('2 件のタブを開きました') && msg.includes('1 件は開けませんでした'), msg);

  /* 4. 競合: ポップアップ表示中に背景側が自動保存しても、ポップアップの保存で消えない */
  await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => {
    const list = r.snapshots || [];
    const auto = TabKeep.makeSnapshot([{ tabs: [{ url: 'https://auto.example/', title: 'auto', index: 0 }] }],
      { auto: true, name: '自動バックアップ', createdAt: Date.now() + 1000, id: 'auto-bg-1' });
    return chrome.storage.local.set({ snapshots: [...list, auto] });
  }).then(() => true)`);
  await pop.cdp.evaluate(`{
    document.getElementById('nameInput').value = '競合テスト手動保存';
    document.getElementById('saveBtn').click();
  }`);
  await waitFor(pop.cdp, `document.getElementById('message').textContent.includes('保存しました')`);
  const afterRace = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => (r.snapshots || []).map(s => s.id))`);
  check('背景の自動バックアップがポップアップの保存で消えない', afterRace.includes('auto-bg-1'), JSON.stringify(afterRace));
  check('手動保存も含まれている', afterRace.length >= 3, JSON.stringify(afterRace));

  /* 5. 名前変更で空にすると既定名になる */
  await pop.cdp.evaluate(`location.reload()`);
  await waitFor(pop.cdp, `[...document.querySelectorAll('#list .card .name')].some(n => n.textContent === '復元テスト')`);
  await pop.cdp.evaluate(`{
    const cards = [...document.querySelectorAll('#list .card')];
    const card = cards.find(c => c.querySelector('.name').textContent === '復元テスト');
    [...card.querySelectorAll('button')].find(b => b.textContent === '名前変更').click();
  }`);
  await pop.cdp.evaluate(`{
    const input = document.querySelector('#list .rename-input');
    input.value = '';
    [...document.querySelectorAll('#list .card button')].find(b => b.textContent === '保存').click();
  }`);
  const defaulted = await waitFor(pop.cdp, `[...document.querySelectorAll('#list .card .name')].some(n => n.textContent.startsWith('セッション '))`);
  check('名前を空にして保存すると既定名 (セッション 日時) になる', defaulted);

  pop.ws.close();
} finally {
  chrome.kill('SIGKILL');
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(`\nedge-e2e: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

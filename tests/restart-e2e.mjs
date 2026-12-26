/**
 * TabKeep 再起動 E2E (#1)
 * 同じプロファイルで Chromium を実際に終了・再起動し、閉じる前の自動バックアップが
 * 「前回のセッション」として残ることを検証する。
 * 終了中に期限を過ぎたアラームを残し、起動直後の自動保存と印付けの順序も確かめる。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectNew, connectWs, findTabKeepExtension, launchChrome, printLoadDiagnostics, removeDir, sleep, stopChrome, waitJson } from './e2e-helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const PORT = 9346;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tabkeep-restart-'));

let failed = 0;
function check(name, cond, extra = '') {
  if (cond) console.log('ok -', name);
  else { failed++; console.log('NG -', name, extra); }
}

let chrome = null;
async function start() {
  chrome = launchChrome({ port: PORT, profile, extension: root });
  await waitJson(`http://127.0.0.1:${PORT}/json/version`);
  const { extId, swTarget } = await findTabKeepExtension(PORT, manifest.name);
  if (!extId) {
    await printLoadDiagnostics(PORT, chrome);
    throw new Error('TabKeep 拡張を読み込めませんでした');
  }
  return connectWs(swTarget.webSocketDebuggerUrl);
}

/** 保存データを書き出させるため、強制終了ではなく通常の手順で閉じる */
async function quit() {
  const { webSocketDebuggerUrl } = await waitJson(`http://127.0.0.1:${PORT}/json/version`);
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  const exited = new Promise((r) => chrome.once('exit', r));
  ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  await Promise.race([exited, sleep(10000)]);
  await stopChrome(chrome);
}

// SW 内で使う共通処理: 指定 URL の構成で autoSave() を行う
const SAVE = `async (urls) => {
  const orig = chrome.windows.getAll;
  chrome.windows.getAll = async () => [{ tabs: urls.map((url, index) => ({ url, title: url, index })) }];
  try { await autoSave(); } finally { chrome.windows.getAll = orig; }
  await new Promise((r) => setTimeout(r, 5));
}`;
const LIST = `chrome.storage.local.get('snapshots').then((r) => (r.snapshots || []).map((s) => ({ id: s.id, prev: !!s.previousSession, url: s.session.windows[0].tabs[0].url })))`;

try {
  let sw = await start();
  await sw.cdp.evaluate(`(async () => {
    const old = TabKeep.makeSnapshot([{ tabs: Array.from({ length: 40 }, (_, i) => ({ url: 'https://old.example/' + i, title: 'O' + i, index: i })) }],
      { id: 'old40', auto: true, name: '自動バックアップ', createdAt: Date.now() - 60000 });
    await chrome.storage.local.set({ snapshots: [old] });
    await chrome.alarms.create('tabkeep-change-save', { when: Date.now() + 1500 });
  })()`);
  await quit();
  await sleep(2000);

  sw = await start();
  // 起動イベントを待たずに、すぐ自動保存する
  await sw.cdp.evaluate(`(async () => {
    const save = ${SAVE};
    for (let i = 1; i <= 5; i++) await save(['https://new.example/' + i]);
  })()`);
  const afterRestart = await sw.cdp.evaluate(LIST);
  check('実際の再起動後に自動保存を5回行っても、閉じる前の40タブが前回のセッションとして残る',
    afterRestart.some((s) => s.id === 'old40' && s.prev) &&
    afterRestart.filter((s) => !s.prev).length === 3 && afterRestart.length === 4,
    JSON.stringify(afterRestart));

  // 新しいタブだけの構成は枠を使わない
  await sw.cdp.evaluate(`(async () => { const save = ${SAVE}; await save(['chrome://newtab/']); await save(['chrome://newtab/', 'about:blank']); })()`);
  const afterNewtab = await sw.cdp.evaluate(LIST);
  check('新しいタブと空白ページだけの構成は自動保存しない',
    JSON.stringify(afterNewtab) === JSON.stringify(afterRestart), JSON.stringify(afterNewtab));

  // ブラウザを終了せずに最後の通常ウィンドウを閉じた場合。
  // Linux では最後のウィンドウを閉じると終了するため、ウィンドウ一覧だけを差し替えてイベントを発火する
  await sw.cdp.evaluate(`(async () => {
    const save = ${SAVE};
    const orig = chrome.windows.getAll;
    chrome.windows.getAll = async () => [];
    chrome.windows.onRemoved.dispatch(1);
    await pendingWindowCloseMark;
    chrome.windows.getAll = orig;
    for (let i = 1; i <= 5; i++) await save(['https://reopened.example/' + i]);
  })()`);
  const afterClose = await sw.cdp.evaluate(LIST);
  check('全ウィンドウを閉じた後に自動保存を5回行っても、閉じる前の構成が残る',
    afterClose.some((s) => s.url === 'https://new.example/5' && s.prev) && afterClose.some((s) => s.id === 'old40'),
    JSON.stringify(afterClose));

  // ウィンドウが残っている間は印を付けない
  const beforeKeep = afterClose.filter((s) => s.prev).length;
  await sw.cdp.evaluate(`(async () => { chrome.windows.onRemoved.dispatch(1); await pendingWindowCloseMark; })()`);
  const afterKeep = (await sw.cdp.evaluate(LIST)).filter((s) => s.prev).length;
  check('ほかのウィンドウが残っている間は印を付けない', afterKeep === beforeKeep, `${beforeKeep} -> ${afterKeep}`);
  sw.ws.close();
} catch (err) {
  failed++;
  console.log('NG - 予期しないエラー', err && err.message ? err.message : err);
} finally {
  if (chrome) await stopChrome(chrome);
  await removeDir(profile);
}

console.log(`\nrestart-e2e: ${failed} failed.`);
if (failed > 0) process.exit(1);

/**
 * TabKeep E2E: Chromium (headless) に拡張を読み込み、ポップアップ画面を
 * タブとして開いて、保存→検索→名前変更→一覧→削除の基本操作と、
 * 復元計画 (開くべきURLとピン留め) を実際に検証する。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectNew, findChrome, findTabKeepExtension, waitFor, waitJson } from './e2e-helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const PORT = 9341;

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

  /* 1. manifest の名前を照合して TabKeep の service worker を特定する */
  const { extId } = await findTabKeepExtension(PORT, manifest.name);
  check('TabKeep 拡張機能が読み込まれ service worker が起動した', !!extId, `expected manifest.name=${manifest.name}`);
  if (!extId) {
    throw new Error('TabKeep 拡張を読み込めませんでした');
  }

  /* 2. テストページを2枚開く */
  const pageA = 'file://' + path.join(here, 'page-a.html');
  const pageB = 'file://' + path.join(here, 'page-b.html');
  const a = await connectNew(PORT, pageA, { enablePage: true });
  const b = await connectNew(PORT, pageB, { enablePage: true });
  await waitFor(a.cdp, `document.title === 'テストページA りんご'`);
  await waitFor(b.cdp, `document.title === 'テストページB ばなな'`);
  check('テストページを2枚開いた', true);

  /* 3. ポップアップ画面をタブで開く */
  const pop = await connectNew(PORT, `chrome-extension://${extId}/popup.html`, { enablePage: true });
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
  check('カードに名前と復元対象外件数が出る', cardText.includes('E2E保存テスト') && cardText.includes('復元対象外'),
    cardText.slice(0, 200));

  /* 5. 保存データと復元計画を検証する */
  const stored = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => r.snapshots)`);
  check('storage にスナップショットが1件ある', Array.isArray(stored) && stored.length === 1);
  const snap = stored[0];
  const tabs = snap.session.windows.flatMap((w) => w.tabs);
  const urls = tabs.map((t) => t.url);
  check('テストページA/B の URL が保存された', urls.includes(pageA) && urls.includes(pageB), urls.join(','));
  check('file:// は復元対象として分類されている',
    tabs.filter((t) => t.url.startsWith('file:')).every((t) => !t.internal && t.reason === null),
    JSON.stringify(tabs.filter((t) => t.url.startsWith('file:'))));
  const plan = await pop.cdp.evaluate(`TabKeep.buildRestorePlan(${JSON.stringify(snap.session)})`);
  const expectedOpen = tabs.filter((t) => t.url === 'about:blank' || t.url.startsWith('file:')).length;
  check('復元計画: about:blank と file:// は開き、chrome-extension:// 等は理由付きで skipped',
    plan.openCount === expectedOpen &&
    plan.skipped.length === snap.session.tabCount - expectedOpen &&
    plan.skipped.length >= 1 &&
    plan.skipped.every((s) => s.reason && s.reason.length > 0),
    JSON.stringify(plan).slice(0, 300));

  /* 6. 検索 (結果から開けること・入力欄 label の存在) */
  const labelsOk = await pop.cdp.evaluate(`
    [...document.querySelectorAll('input')].every(el =>
      el.id && !!document.querySelector('label[for="' + el.id + '"]'))
  `);
  check('初期画面の全入力欄に対応する label がある', labelsOk);
  await pop.cdp.evaluate(`{
    const input = document.getElementById('searchInput');
    input.value = 'りんご';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }`);
  const searchInfo = await pop.cdp.evaluate(`({
    text: document.getElementById('searchResults').textContent,
    hasOpenBtn: [...document.querySelectorAll('#searchResults button')].some(b => b.textContent === '開く' && !b.disabled)
  })`);
  check('検索でタイトル「りんご」が一致し、開くボタンが有効である',
    searchInfo.text.includes('りんご') && searchInfo.text.includes('E2E保存テスト') && searchInfo.hasOpenBtn,
    JSON.stringify(searchInfo).slice(0, 200));
  const beforeSearchTabs = await pop.cdp.evaluate(`chrome.tabs.query({}).then(ts => ts.length)`);
  await pop.cdp.evaluate(`[...document.querySelectorAll('#searchResults .hit-row button')].find(b => b.textContent === '開く').click()`);
  const openedFromSearch = await waitFor(pop.cdp, `chrome.tabs.query({}).then(ts => ts.length > ${beforeSearchTabs})`);
  check('検索結果の「開く」ボタンからタブを直接開ける', openedFromSearch);

  /* 7. タブ一覧の展開 (非対応ページの区別表示) */
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === 'タブ一覧').click()`);
  const listText = await pop.cdp.evaluate(`document.querySelector('#list .card').textContent`);
  check('タブ一覧に復元不可バッジと理由が出る', listText.includes('復元不可') && listText.includes('対応していません'), listText.slice(0, 300));

  /* 8. 名前変更 (label の存在と Enter キー確定) */
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === '名前変更').click()`);
  const renameLabelOk = await pop.cdp.evaluate(`(() => {
    const input = document.querySelector('#list .rename-input');
    return !!(input && input.id && document.querySelector('label[for="' + input.id + '"]'));
  })()`);
  check('名前変更の入力欄にも label がある', renameLabelOk);
  await pop.cdp.evaluate(`{
    const input = document.querySelector('#list .rename-input');
    input.value = '改名後の名前';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  }`);
  const renamed = await waitFor(pop.cdp, `document.querySelector('#list .card .name').textContent === '改名後の名前'`);
  check('名前変更を Enter キーで確定できる', renamed);

  /* 9. 削除 (2段階) と検索結果の自動更新 */
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === '削除').click()`);
  await pop.cdp.evaluate(`[...document.querySelectorAll('#list .card button')].find(b => b.textContent === '本当に削除する').click()`);
  const deleted = await waitFor(pop.cdp, `document.querySelectorAll('#list .card').length === 0`);
  check('削除するとカードが消える', deleted);
  const searchAfterDelete = await pop.cdp.evaluate(`document.getElementById('searchResults').textContent`);
  check('削除後に検索結果が自動更新される', searchAfterDelete.includes('一致するタブはありませんでした'), searchAfterDelete);
  const after = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => r.snapshots)`);
  check('削除が storage にも反映される', Array.isArray(after) && after.length === 0);

  a.ws.close(); b.ws.close(); pop.ws.close();
} catch (err) {
  if (failures === 0) {
    failures++;
    console.log('NG - 予期しないエラー', err && err.message ? err.message : err);
  }
} finally {
  chrome.kill('SIGKILL');
  fs.rmSync(profile, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\nE2E: ${failures} 件失敗`);
  process.exit(1);
}
console.log('\nE2E: all checks passed.');

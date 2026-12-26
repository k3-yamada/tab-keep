/**
 * TabKeep エッジ E2E
 * 狙う端:
 * - service worker が自動保存アラームを登録しているか
 * - 最終自動バックアップ時刻がポップアップに表示されるか (verify-week1.mjs から統合)
 * - 復元を実際に実行し、ウィンドウ・タブ・ピン留めが再現されるか
 * - ポップアップ表示中に背景側 (自動バックアップ) が保存しても、
 *   ポップアップからの保存で消えないか (競合)
 * - 名前変更で空にすると既定名に戻るか
 * - アイコンが欠けた壊れた拡張では内蔵拡張を誤選択せず読み込み失敗を検知できるか
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectNew, connectWs, findTabKeepExtension, launchChrome, printLoadDiagnostics, removeDir, stopChrome, waitFor, waitJson } from './e2e-helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const PORT = 9343;
const PORT_BROKEN = 9344;
const WEB = 8791;

/* テスト用 Web ページ (http なら復元可能、/slow は読み込み中タブ pendingUrl 検証用に応答を保留する) */
const slowResponses = [];
const server = http.createServer((req, res) => {
  if (req.url === '/slow') {
    slowResponses.push(res);
    return;
  }
  const name = req.url === '/x' ? 'Xページ' : 'Yページ';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>${name}</title></head><body>${name}</body></html>`);
});
await new Promise((r) => server.listen(WEB, '127.0.0.1', r));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tabkeep-edge-'));
const chrome = launchChrome({ port: PORT, profile, extension: root });

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('ok -', name); }
  else { failed++; console.log('NG -', name, extra); }
}

try {
  await waitJson(`http://127.0.0.1:${PORT}/json/version`);

  const { extId, swTarget } = await findTabKeepExtension(PORT, manifest.name);
  check('TabKeep の service worker が起動した', !!extId, `expected manifest.name=${manifest.name}`);
  if (!extId) {
    await printLoadDiagnostics(PORT, chrome);
    throw new Error('TabKeep 拡張を読み込めませんでした');
  }

  /* 1. 自動保存アラームが登録されているか (SW の文脈で確認) */
  const sw = await connectWs(swTarget.webSocketDebuggerUrl);
  const alarms = await sw.cdp.evaluate(`chrome.alarms.getAll().then(list => list.map(a => a.name))`);
  check('自動保存アラーム tabkeep-auto-save が登録されている', Array.isArray(alarms) && alarms.includes('tabkeep-auto-save'), JSON.stringify(alarms));
  sw.ws.close();

  /* 2. 復元用スナップショットと lastAutoBackupAt を storage に種まきし、ポップアップを開く */
  const pop = await connectNew(PORT, `chrome-extension://${extId}/popup.html`);
  await waitFor(pop.cdp, `document.getElementById('currentSummary').textContent.includes('タブ')`);
  const seed = await pop.cdp.evaluate(`{
    const session = TabKeep.serializeSession([{ tabs: [
      { url: 'http://127.0.0.1:${WEB}/x', title: 'Xページ', pinned: true, active: false, index: 0 },
      { url: 'http://127.0.0.1:${WEB}/y', title: 'Yページ', pinned: false, active: true, index: 1 },
      { url: 'chrome://settings/', title: '設定', pinned: false, active: false, index: 2 },
      { url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools', pinned: false, active: false, index: 3 },
    ] }]);
    const snap = { id: 'seed1', name: '復元テスト', createdAt: Date.now(), auto: false, session };
    chrome.storage.local.set({ snapshots: [snap], lastAutoBackupAt: 1797000000000 }).then(() => true);
  }`);
  check('復元用スナップショットを保存できた', seed === true);
  await pop.cdp.evaluate(`location.reload()`);
  await waitFor(pop.cdp, `document.querySelectorAll('#list .card').length === 1`);

  const lb = await pop.cdp.evaluate(`document.getElementById('lastBackup').textContent`);
  check('最終自動バックアップ表示', lb.startsWith('最終自動バックアップ: ') && /\d/.test(lb), lb);

  /* 3. 復元を実際に実行する (確認ダイアログは内容を記録して承認する) */
  await pop.cdp.evaluate(`{
    window.__restoreConfirmMessage = '';
    window.confirm = (message) => {
      window.__restoreConfirmMessage = String(message);
      return true;
    };
    [...document.querySelectorAll('#list .card button')].find(b => b.textContent === '復元').click();
  }`);
  const confirmMessage = await pop.cdp.evaluate(`window.__restoreConfirmMessage`);
  check('復元前にウィンドウ数・タブ数・開けないタブ数を確認する',
    confirmMessage.includes('ウィンドウ: 1') &&
    confirmMessage.includes('タブ: 3') &&
    confirmMessage.includes('開けないタブ: 1'),
    confirmMessage);
  const restored = await waitFor(pop.cdp, `chrome.tabs.query({}).then(tabs =>
    tabs.some(t => t.url.includes(':${WEB}/x')) &&
    tabs.some(t => t.url.includes(':${WEB}/y')) &&
    tabs.some(t => t.url.startsWith('chrome://settings/')))`, 60);
  check('復元で X/Y と chrome://settings/ が実際に開いた', restored);
  const pinState = await pop.cdp.evaluate(`chrome.tabs.query({}).then(tabs => {
    const x = tabs.find(t => t.url.includes(':${WEB}/x'));
    const y = tabs.find(t => t.url.includes(':${WEB}/y'));
    const s = tabs.find(t => t.url.startsWith('chrome://settings/'));
    return {
      xPinned: x && x.pinned,
      yPinned: y && y.pinned,
      yActive: y && y.active,
      sameWindow: x && y && s && x.windowId === y.windowId && y.windowId === s.windowId
    };
  })`);
  check('ピン留めとアクティブタブが再現された (X=ピンあり, Y=ピンなし/active, 同一ウィンドウ)',
    pinState.xPinned === true && pinState.yPinned === false && pinState.yActive === true && pinState.sameWindow === true,
    JSON.stringify(pinState));
  const msg = await pop.cdp.evaluate(`document.getElementById('message').textContent`);
  check('復元結果に開けた件数と開けない件数が理由付きで出る',
    msg.includes('3 件のタブを開きました') && msg.includes('1 件は開けませんでした'), msg);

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

  /* 5. 名前変更で空にすると既定名になり、自動バックアップも手動化される (#5) */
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

  /* 6. 読み取れないデータ (null, 壊れたデータ, 未知 schemaVersion) の保持と専用削除 (#6, #7, #12) */
  await pop.cdp.evaluate(`chrome.storage.local.set({
    snapshots: [null, { broken: true }, { schemaVersion: 99, id: 'future1', name: '未来形式', createdAt: Date.now(), session: { windows: [] } }]
  }).then(() => true)`);
  await pop.cdp.evaluate(`location.reload()`);
  await waitFor(pop.cdp, `!!document.querySelector('[data-testid="clear-broken-btn"]')`);
  const emptyHiddenWhenBroken = await pop.cdp.evaluate(`document.getElementById('emptyNote').hidden === true`);
  check('読み取れないデータのみの場合「まだ保存がありません」は表示しない', emptyHiddenWhenBroken);
  await pop.cdp.evaluate(`{
    document.getElementById('nameInput').value = '破損共存テスト';
    document.getElementById('saveBtn').click();
  }`);
  await waitFor(pop.cdp, `document.getElementById('message').textContent.includes('破損共存テスト')`);
  const afterSaveWithBroken = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => ({
    total: r.snapshots.length,
    nullCount: r.snapshots.filter(x => x === null).length,
    future: r.snapshots.some(x => x && x.id === 'future1'),
    note: document.querySelector('.broken-box p').textContent
  }))`);
  check('手動保存後も null・壊れたデータ・未知形式が残る',
    afterSaveWithBroken.total === 4 && afterSaveWithBroken.nullCount === 1 && afterSaveWithBroken.future &&
    afterSaveWithBroken.note.includes('3 件'),
    JSON.stringify(afterSaveWithBroken));
  // 専用削除ボタンの2段階確認で初めて消える
  await pop.cdp.evaluate(`document.querySelector('[data-testid="clear-broken-btn"]').click()`);
  await pop.cdp.evaluate(`document.querySelector('[data-testid="clear-broken-btn"]').click()`);
  await waitFor(pop.cdp, `!document.querySelector('[data-testid="clear-broken-btn"]')`);
  const afterClearBroken = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => r.snapshots.length)`);
  check('専用削除ボタンで読み取れないデータのみ削除され正常データは残る', afterClearBroken === 1, String(afterClearBroken));

  /* 7. Web Locks 並行競合テスト: 手動保存と SW の自動保存を20回同時実行 (#3) */
  const swRace = await connectWs(swTarget.webSocketDebuggerUrl);
  const raceResult = await (async () => {
    await pop.cdp.evaluate(`chrome.storage.local.set({ snapshots: [] }).then(() => true)`);
    const iterations = 20;
    const manualNames = [];
    for (let i = 0; i < iterations; i++) {
      const name = '並行手動_' + i;
      manualNames.push(name);
      await Promise.all([
        pop.cdp.evaluate(`(async () => {
          const snap = TabKeep.makeSnapshot([{ tabs: [{ url: 'http://127.0.0.1:${WEB}/m${i}', title: 'M${i}', index: 0 }] }],
            { name: '${name}', auto: false });
          await mutate((list) => { list.unshift(snap); return TabKeep.pruneSnapshots(list, 3, 3); });
        })()`),
        swRace.cdp.evaluate(`(async () => {
          const orig = chrome.windows.getAll;
          chrome.windows.getAll = async () => [{ tabs: [{ url: 'http://127.0.0.1:${WEB}/a${i}', title: 'A${i}', index: 0 }] }];
          try { await autoSave(); } finally { chrome.windows.getAll = orig; }
        })()`),
      ]);
    }
    const finalList = await pop.cdp.evaluate(`chrome.storage.local.get('snapshots').then(r => r.snapshots || [])`);
    const missingManual = manualNames.filter((n) => !finalList.some((s) => s && s.name === n));
    const autoCount = finalList.filter((s) => s && s.auto).length;
    return { missingManual, autoCount, total: finalList.length };
  })();
  check('手動保存と自動保存を20回並行実行しても全手動保存と最新自動保存が残る',
    raceResult.missingManual.length === 0 && raceResult.autoCount === 3,
    JSON.stringify(raceResult));

  /* 8. 再起動時の前回セッション保護 & restorableCount === 0 抑止 (#1) */
  const startupResult = await swRace.cdp.evaluate(`(async () => {
    const oldAuto = TabKeep.makeSnapshot(
      [{ tabs: [{ url: 'http://127.0.0.1:${WEB}/old-40', title: 'Old40', index: 0 }] }],
      { id: 'prev-target', auto: true, name: '自動バックアップ', createdAt: Date.now() - 10000 }
    );
    await chrome.storage.local.set({ snapshots: [oldAuto] });
    await markPreviousSession();
    const orig = chrome.windows.getAll;
    try {
      // 復元不可のみの構成は保存されない
      chrome.windows.getAll = async () => [{ tabs: [{ url: 'javascript:void(0)', title: 'JS', index: 0 }] }];
      await autoSave();
      // 新しい構成を4回自動保存しても prev-target が残る
      for (let i = 1; i <= 4; i++) {
        chrome.windows.getAll = async () => [{ tabs: [{ url: 'http://127.0.0.1:${WEB}/restart-' + i, title: 'R' + i, index: 0 }] }];
        await autoSave();
        await new Promise((r) => setTimeout(r, 15));
      }
    } finally {
      chrome.windows.getAll = orig;
    }
    const snaps = (await chrome.storage.local.get('snapshots')).snapshots || [];
    return {
      hasPrev: snaps.some((s) => s.id === 'prev-target' && s.previousSession === true),
      hasEmptyAuto: snaps.some((s) => s.session.restorableCount === 0),
      regularAutoCount: snaps.filter((s) => s.auto && !s.previousSession).length,
    };
  })()`);
  check('再起動後に自動保存を4回実行しても前回セッションが残り、復元不可のみは保存しない',
    startupResult.hasPrev === true && startupResult.hasEmptyAuto === false && startupResult.regularAutoCount === 3,
    JSON.stringify(startupResult));
  /* 9. 復元時の部分失敗フォールバックと chrome://history/・view-source: 復元 (#9) */
  const partialRestore = await pop.cdp.evaluate(`(async () => {
    const snap = TabKeep.makeSnapshot([{ tabs: [
      { url: 'http://127.0.0.1:${WEB}/x', title: 'X-ok', index: 0 },
      { url: 'https://', title: '壊れたURL', index: 1 },
      { url: 'chrome://history/', title: '履歴', index: 2 },
      { url: 'view-source:http://127.0.0.1:${WEB}/y', title: 'ソース', index: 3 },
    ] }], { id: 'partial1', name: '部分失敗テスト', auto: false });
    window.confirm = () => true;
    await restoreSnapshot(snap);
    const msg = document.getElementById('message').textContent;
    const tabs = await chrome.tabs.query({});
    const getUrl = (t) => (t.url || t.pendingUrl || '');
    return {
      msg,
      urls: tabs.map(getUrl),
      hasX: tabs.some((t) => getUrl(t).includes(':${WEB}/x')),
      hasHistory: tabs.some((t) => getUrl(t).startsWith('chrome://history/')),
      hasViewSource: tabs.some((t) => getUrl(t).startsWith('view-source:http://127.0.0.1:${WEB}/y')),
    };
  })()`);
  check('1件開けないURLが混ざっても同一ウィンドウの他タブ (X, history, view-source) が復元される',
    partialRestore.hasX && partialRestore.hasHistory && partialRestore.hasViewSource &&
    partialRestore.msg.includes('3 件のタブを開きました') && partialRestore.msg.includes('1 件は開けませんでした'),
    JSON.stringify(partialRestore));

  /* 10. 読み込み中タブ (pendingUrl) の保存 (#8) */
  const slowUrl = `http://127.0.0.1:${WEB}/slow`;
  const slowRes = await pop.cdp.evaluate(`(async () => {
    const created = await chrome.tabs.create({ url: '${slowUrl}', active: false });
    await new Promise((r) => setTimeout(r, 300));
    const current = await chrome.tabs.get(created.id);
    const s = TabKeep.serializeSession([{ tabs: [current] }]);
    await chrome.tabs.remove(created.id);
    return { rawUrl: current.url, rawPending: current.pendingUrl, savedTab: s.windows[0] && s.windows[0].tabs[0] };
  })()`);
  check('読み込み中タブが pendingUrl から復元可能 URL として保存される',
    slowRes.savedTab && slowRes.savedTab.url === slowUrl && slowRes.savedTab.internal === false,
    JSON.stringify(slowRes));

  /* 11. 自動保存の最終確認時刻と失敗理由の可視化 (#10) */
  const statusRes = await (async () => {
    // 変化なしの autoSave() でも lastAutoCheckAt が更新される
    await pop.cdp.evaluate(`chrome.storage.local.set({ lastAutoBackupAt: 1797000000000, lastAutoCheckAt: 0, lastAutoError: null }).then(() => true)`);
    await swRace.cdp.evaluate(`(async () => {
      const orig = chrome.windows.getAll;
      const snaps = (await chrome.storage.local.get('snapshots')).snapshots || [];
      const latestAuto = snaps.find((s) => s && s.auto && !s.previousSession);
      if (latestAuto) {
        chrome.windows.getAll = async () => latestAuto.session.windows.map((w) => ({ tabs: w.tabs }));
      }
      try { await autoSave(); } finally { chrome.windows.getAll = orig; }
    })()`);
    await waitFor(pop.cdp, `document.getElementById('lastBackup').textContent.includes('最終確認:')`);
    const labelWithCheck = await pop.cdp.evaluate(`document.getElementById('lastBackup').textContent`);

    // 失敗時に #autoSaveError に理由が表示される
    await swRace.cdp.evaluate(`(async () => {
      const orig = chrome.windows.getAll;
      chrome.windows.getAll = async () => { throw new Error('simulated QUOTA_BYTES quota exceeded'); };
      try { await autoSave(); } finally { chrome.windows.getAll = orig; }
    })()`);
    await waitFor(pop.cdp, `!document.getElementById('autoSaveError').hidden`);
    const errText = await pop.cdp.evaluate(`document.getElementById('autoSaveError').textContent`);

    // 次の正常 autoSave() でエラー表示が消える
    await swRace.cdp.evaluate(`(async () => {
      const orig = chrome.windows.getAll;
      chrome.windows.getAll = async () => [{ tabs: [{ url: 'http://127.0.0.1:${WEB}/recovered', title: 'Recovered', index: 0 }] }];
      try { await autoSave(); } finally { chrome.windows.getAll = orig; }
    })()`);
    const cleared = await waitFor(pop.cdp, `document.getElementById('autoSaveError').hidden === true`);
    return { labelWithCheck, errText, cleared };
  })();
  check('変化なしでも最終確認時刻が更新され、失敗時にエラー理由と回復後のクリアが機能する',
    statusRes.labelWithCheck.includes('最終確認:') &&
    statusRes.errText.includes('自動保存に失敗しました') &&
    statusRes.errText.includes('保存容量') &&
    statusRes.cleared === true,
    JSON.stringify(statusRes));

  /* 12. 10タブ超の段階的復元が service worker 経由で完了する (#12) */
  const stagedRes = await pop.cdp.evaluate(`(async () => {
    const tabs = Array.from({ length: 15 }, (_, i) => ({
      url: 'http://127.0.0.1:${WEB}/batch-' + i,
      title: 'Batch ' + i,
      pinned: i === 0,
      active: i === 12,
      index: i
    }));
    const snap = TabKeep.makeSnapshot([{ tabs }], { id: 'staged1', name: '段階復元テスト', auto: false });
    window.confirm = () => true;
    await restoreSnapshot(snap);
    const msg = document.getElementById('message').textContent;
    const allTabs = await chrome.tabs.query({});
    const batchTabs = allTabs.filter((t) => (t.url || t.pendingUrl || '').includes('/batch-'));
    const activeTab = batchTabs.find((t) => (t.url || t.pendingUrl || '').endsWith('/batch-12'));
    return {
      msg,
      count: batchTabs.length,
      activeRestored: !!(activeTab && activeTab.active),
      sameWindow: batchTabs.length === 15 && new Set(batchTabs.map((t) => t.windowId)).size === 1
    };
  })()`);
  check('15タブの段階的復元が service worker 経由で同一ウィンドウに完了し active タブも再現される',
    stagedRes.count === 15 && stagedRes.sameWindow && stagedRes.activeRestored &&
    stagedRes.msg.includes('15 件のタブを開きました'),
    JSON.stringify(stagedRes));

  /* 13. 分割復元の先頭で1件失敗しても、途中で別ウィンドウが開いた場合に残りのタブが混ざらない */
  const fallbackRes = await swRace.cdp.evaluate(`(async () => {
    const tabs = Array.from({ length: 12 }, (_, i) => ({
      url: i === 2 ? 'https://' : 'http://127.0.0.1:${WEB}/fallback-' + i, title: 'F' + i
    }));
    const origGetAll = chrome.windows.getAll;
    const origSleep = sleep;
    // 先頭バッチの後に利用者が別ウィンドウを開いた状況を作る
    let extra = null;
    sleep = async (ms) => {
      if (!extra) extra = await chrome.windows.create({ url: 'about:blank' });
      return origSleep(ms);
    };
    const origSeq = openWindowSequentially;
    openWindowSequentially = async (...a) => {
      const r = await origSeq(...a);
      if (!extra) extra = await chrome.windows.create({ url: 'about:blank' });
      return r;
    };
    try {
      const res = await executeRestorePlan({ windows: [{ tabs }] });
      const opened = (await chrome.tabs.query({})).filter((t) => (t.url || t.pendingUrl || '').includes('/fallback-'));
      return { opened: res.opened, failed: res.failed.length, tabs: opened.length, windows: new Set(opened.map((t) => t.windowId)).size };
    } finally {
      sleep = origSleep;
      openWindowSequentially = origSeq;
      chrome.windows.getAll = origGetAll;
    }
  })()`);
  check('分割復元の先頭で1件失敗し、途中で別ウィンドウが開いても、残り11タブが同じウィンドウに開く',
    fallbackRes.opened === 11 && fallbackRes.failed === 1 && fallbackRes.tabs === 11 && fallbackRes.windows === 1,
    JSON.stringify(fallbackRes));

  /* 14. 0.1.1 で保存したデータも現在の判定で表示し、検索の打ち切り件数を示す (#9, #12) */
  const legacyRes = await pop.cdp.evaluate(`(async () => {
    const legacy = TabKeep.makeSnapshot([{ tabs: [
      { url: 'https://a.example/', title: 'A', index: 0 },
      { url: 'chrome://settings/', title: '設定', index: 1 },
    ] }], { id: 'legacy011', name: '旧版データ', createdAt: 1000 });
    const old = legacy.session.windows[0].tabs[1];
    old.internal = true;
    old.reason = '旧版の理由';
    legacy.session.internalCount = 1;
    legacy.session.restorableCount = 1;
    const many = TabKeep.makeSnapshot([{ tabs: Array.from({ length: 25 }, (_, i) => ({
      url: 'https://many.example/' + i, title: '大量' + i, index: i })) }], { id: 'many25', name: '25件', createdAt: 2000 });
    await chrome.storage.local.set({ snapshots: [many, legacy] });
    await loadSnapshots();
    expandedId = 'legacy011';
    document.getElementById('searchInput').value = '大量';
    render();
    const card = document.querySelector('[data-snapshot-id="legacy011"]');
    const more = document.getElementById('searchResults').textContent;
    const res = {
      meta: card.querySelector('.meta').textContent,
      disabled: [...card.querySelectorAll('.tab-list button')].map((b) => b.disabled),
      rows: document.querySelectorAll('#searchResults .hit-row').length,
      more: more.includes('ほか 5 件'),
    };
    document.getElementById('searchInput').value = '';
    renderSearchResults();
    return res;
  })()`);
  check('0.1.1 の保存データでも chrome://settings/ を開くボタンが有効で、復元対象外に数えない',
    !legacyRes.meta.includes('復元対象外') && legacyRes.disabled.length === 2 && legacyRes.disabled.every((d) => d === false),
    JSON.stringify(legacyRes));
  check('検索結果が20件を超えると残りの件数を表示する', legacyRes.rows === 20 && legacyRes.more, JSON.stringify(legacyRes));

  swRace.ws.close();

  pop.ws.close();
} catch (err) {
  if (failed === 0) {
    failed++;
    console.log('NG - 予期しないエラー', err && err.message ? err.message : err);
  }
} finally {
  for (const r of slowResponses) {
    try { r.destroy(); } catch {}
  }
  await stopChrome(chrome);
  server.close();
  await removeDir(profile);
}

/* 6. アイコン欠落で読み込めない複製に対して、内蔵拡張を誤選択せず null を返す */
const brokenExt = fs.mkdtempSync(path.join(os.tmpdir(), 'tabkeep-broken-ext-'));
const brokenProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'tabkeep-broken-prof-'));
fs.cpSync(root, brokenExt, { recursive: true, filter: (src) => !src.includes(`${path.sep}.git`) });
fs.rmSync(path.join(brokenExt, 'icons', 'icon16.png'), { force: true });
const brokenChrome = launchChrome({ port: PORT_BROKEN, profile: brokenProfile, extension: brokenExt });
try {
  await waitJson(`http://127.0.0.1:${PORT_BROKEN}/json/version`);
  const res = await findTabKeepExtension(PORT_BROKEN, manifest.name, 8);
  check('TabKeep を読み込めない場合は内蔵拡張を誤選択せず extId=null を返す', res.extId === null, JSON.stringify(res));
} finally {
  await stopChrome(brokenChrome);
  await removeDir(brokenExt);
  await removeDir(brokenProfile);
}

console.log(`\nedge-e2e: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

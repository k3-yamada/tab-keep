/**
 * TabKeep - 自動バックアップ (service worker)
 * - 5分間隔の定期保存
 * - タブの作成/削除/更新、ウィンドウの削除が落ち着いた後の保存 (30秒デバウンス)
 * - 起動時に直前の最新自動バックアップへ「前回のセッション」の印を付け、別枠で直近3回分を保持する
 * 内容が前回の自動バックアップと同一 (署名一致) なら保存しない。
 * 復元可能なタブが1件もない構成は自動保存しない。
 * popup / service worker 間の競合は Web Locks API (TabKeep.withSnapshotLock) で防ぐ。
 */
importScripts('lib.js');

var STORAGE_KEY = 'snapshots';
var AUTO_ALARM = 'tabkeep-auto-save';
var DEBOUNCE_ALARM = 'tabkeep-change-save';
var AUTO_KEEP = 3;
var PREV_KEEP = 3;

var pendingStartupMark = null;

function ensureAlarms() {
  chrome.alarms.get(AUTO_ALARM, function (a) {
    if (!a) chrome.alarms.create(AUTO_ALARM, { periodInMinutes: 5 });
  });
}

function markPreviousSession() {
  return TabKeep.withSnapshotLock(async function () {
    var stored = await chrome.storage.local.get(STORAGE_KEY);
    var list = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
    var res = TabKeep.markLatestAutoAsPreviousSession(list, AUTO_KEEP, PREV_KEEP);
    if (res.changed) {
      await chrome.storage.local.set({ snapshots: res.snapshots });
    }
  }).catch(function (e) {
    console.warn('TabKeep markPreviousSession failed:', e && e.message ? e.message : e);
  });
}

chrome.runtime.onInstalled.addListener(ensureAlarms);
chrome.runtime.onStartup.addListener(function () {
  ensureAlarms();
  pendingStartupMark = markPreviousSession();
});
ensureAlarms();

function scheduleDebounce() {
  chrome.alarms.create(DEBOUNCE_ALARM, { delayInMinutes: 0.5 });
}

chrome.tabs.onCreated.addListener(scheduleDebounce);
chrome.tabs.onRemoved.addListener(scheduleDebounce);
chrome.windows.onRemoved.addListener(scheduleDebounce);
if (chrome.tabs.onUpdated && chrome.tabs.onUpdated.addListener) {
  chrome.tabs.onUpdated.addListener(function (_tabId, changeInfo) {
    if (changeInfo && (changeInfo.url || changeInfo.pinned !== undefined)) {
      scheduleDebounce();
    }
  });
}

chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm.name === AUTO_ALARM || alarm.name === DEBOUNCE_ALARM) {
    autoSave();
  }
});

async function autoSave() {
  try {
    if (pendingStartupMark) await pendingStartupMark;
    var windows = await chrome.windows.getAll({ populate: true });
    var snap = TabKeep.makeSnapshot(windows, { auto: true, name: '自動バックアップ' });
    if (snap.session.restorableCount === 0) return;
    if (pendingStartupMark) await pendingStartupMark;

    await TabKeep.withSnapshotLock(async function () {
      var stored = await chrome.storage.local.get(STORAGE_KEY);
      var list = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
      var lastAuto = list.filter(function (s) {
        return TabKeep.isValidSnapshot(s) && s.auto && !s.previousSession;
      }).sort(function (a, b) { return b.createdAt - a.createdAt; })[0];
      if (!lastAuto) {
        lastAuto = list.filter(function (s) {
          return TabKeep.isValidSnapshot(s) && s.auto;
        }).sort(function (a, b) { return b.createdAt - a.createdAt; })[0];
      }
      if (lastAuto && TabKeep.sessionSignature(lastAuto.session) === TabKeep.sessionSignature(snap.session)) {
        return; // 変化なし
      }
      list.push(snap);
      var pruned = TabKeep.pruneSnapshots(list, AUTO_KEEP, PREV_KEEP);
      // 自動バックアップが成功したときだけ最終成功時刻を記録（既存データにキーが無くても捏造しない）
      await chrome.storage.local.set({
        snapshots: pruned,
        lastAutoBackupAt: snap.createdAt
      });
    });
  } catch (e) {
    // 自動保存の失敗は無言にせず、次回アラームで再試行される (容量超過時はポップアップ側の手動保存でも通知される)
    console.warn('TabKeep autoSave failed:', e && e.message ? e.message : e);
  }
}

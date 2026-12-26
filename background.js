/**
 * TabKeep - 自動バックアップ (service worker)
 * - 5分間隔の定期保存
 * - タブの作成/削除/更新、ウィンドウの削除が落ち着いた後の保存 (30秒デバウンス)
 * - 起動時に直前の最新自動バックアップへ「前回のセッション」の印を付け、別枠で直近3回分を保持する
 * 内容が前回の自動バックアップと同一 (署名一致) なら保存しない。
 * 復元可能なタブが1件もない構成は自動保存しない。
 * popup / service worker 間の競合は Web Locks API (TabKeep.withSnapshotLock) で防ぐ。
 * 変化なしでも lastAutoCheckAt を記録し、失敗時は lastAutoError とメモリ変数に残す。
 */
importScripts('lib.js');

var STORAGE_KEY = 'snapshots';
var AUTO_ALARM = 'tabkeep-auto-save';
var DEBOUNCE_ALARM = 'tabkeep-change-save';
var AUTO_KEEP = 3;
var PREV_KEEP = 3;

var pendingStartupMark = null;
var lastAutoErrorMem = null;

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

if (chrome.runtime.onMessage && chrome.runtime.onMessage.addListener) {
  chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'getAutoSaveStatus') {
      chrome.storage.local.get(['lastAutoBackupAt', 'lastAutoCheckAt', 'lastAutoError'])
        .then(function (stored) {
          sendResponse({
            lastAutoBackupAt: stored.lastAutoBackupAt,
            lastAutoCheckAt: stored.lastAutoCheckAt,
            lastAutoError: lastAutoErrorMem || stored.lastAutoError || null
          });
        })
        .catch(function () {
          sendResponse({ lastAutoError: lastAutoErrorMem });
        });
      return true;
    }
    return false;
  });
}

async function autoSave() {
  try {
    if (pendingStartupMark) await pendingStartupMark;
    var windows = await chrome.windows.getAll({ populate: true });
    var snap = TabKeep.makeSnapshot(windows, { auto: true, name: '自動バックアップ' });
    var checkedAt = Date.now();
    if (snap.session.restorableCount === 0) {
      await chrome.storage.local.set({ lastAutoCheckAt: checkedAt, lastAutoError: null });
      lastAutoErrorMem = null;
      return;
    }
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
        await chrome.storage.local.set({ lastAutoCheckAt: checkedAt, lastAutoError: null });
        lastAutoErrorMem = null;
        return; // 変化なし
      }
      list.push(snap);
      var pruned = TabKeep.pruneSnapshots(list, AUTO_KEEP, PREV_KEEP);
      await chrome.storage.local.set({
        snapshots: pruned,
        lastAutoBackupAt: snap.createdAt,
        lastAutoCheckAt: checkedAt,
        lastAutoError: null
      });
      lastAutoErrorMem = null;
    });
  } catch (e) {
    var msg = e && e.message ? String(e.message) : String(e);
    var errObj = { at: Date.now(), message: msg };
    lastAutoErrorMem = errObj;
    console.warn('TabKeep autoSave failed:', msg);
    try {
      await chrome.storage.local.set({ lastAutoError: errObj });
    } catch (_) {
      // storage 容量超過等でエラー自体も書けない場合はメモリ保持分を getAutoSaveStatus で返す
    }
  }
}

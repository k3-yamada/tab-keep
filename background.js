/**
 * TabKeep - 自動バックアップ (service worker)
 * - 5分間隔の定期保存
 * - タブの作成/削除/更新、ウィンドウの削除が落ち着いた後の保存 (30秒デバウンス)
 * - ブラウザの起動後と、最後の通常ウィンドウを閉じた時に、直前の最新自動バックアップへ
 *   「前回のセッション」の印を付け、別枠で直近3回分を保持する
 * 内容が前回の自動バックアップと同一 (署名一致) なら保存しない。
 * 復元可能なタブが1件もない構成と、新しいタブ・空白ページだけの構成は自動保存しない。
 * popup / service worker 間の競合は Web Locks API (TabKeep.withSnapshotLock) で防ぐ。
 * 変化なしでも lastAutoCheckAt を記録し、失敗時は lastAutoError とメモリ変数に残す。
 */
importScripts('lib.js');

var STORAGE_KEY = 'snapshots';
var AUTO_ALARM = 'tabkeep-auto-save';
var DEBOUNCE_ALARM = 'tabkeep-change-save';
var AUTO_KEEP = 3;
var PREV_KEEP = 3;

var SESSION_MARK_KEY = 'previousSessionMarked';

var pendingWindowCloseMark = null;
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
  });
}

/**
 * ブラウザの起動ごとに1回だけ markPreviousSession を行う。
 * storage.session はブラウザを終了すると消えるため、onStartup より先に
 * アラームが届いた場合でも、自動保存の前に必ず印を付けられる。
 */
var sessionMarkPromise = null;
function ensurePreviousSessionMarked() {
  if (!sessionMarkPromise) {
    sessionMarkPromise = (async function () {
      var stored = await chrome.storage.session.get(SESSION_MARK_KEY);
      if (stored[SESSION_MARK_KEY]) return;
      await markPreviousSession();
      var done = {};
      done[SESSION_MARK_KEY] = true;
      await chrome.storage.session.set(done);
    })();
    // 失敗時は次の自動保存でやり直す
    sessionMarkPromise.catch(function () { sessionMarkPromise = null; });
  }
  return sessionMarkPromise;
}

function warnMarkFailure(e) {
  console.warn('TabKeep markPreviousSession failed:', e && e.message ? e.message : e);
}

/** ブラウザを終了せずに全ウィンドウを閉じた場合 (macOS など) も、前回のセッションとして保護する */
async function markIfLastWindowClosed() {
  var rest = await chrome.windows.getAll({ windowTypes: ['normal'] });
  if (rest.length === 0) await markPreviousSession();
}

chrome.runtime.onInstalled.addListener(ensureAlarms);
chrome.runtime.onStartup.addListener(function () {
  ensureAlarms();
  ensurePreviousSessionMarked().catch(warnMarkFailure);
});
ensureAlarms();

function scheduleDebounce() {
  chrome.alarms.create(DEBOUNCE_ALARM, { delayInMinutes: 0.5 });
}

chrome.tabs.onCreated.addListener(scheduleDebounce);
chrome.tabs.onRemoved.addListener(scheduleDebounce);
chrome.windows.onRemoved.addListener(function () {
  scheduleDebounce();
  pendingWindowCloseMark = markIfLastWindowClosed().catch(warnMarkFailure);
});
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

var RESTORE_BATCH_THRESHOLD = 10;
var RESTORE_BATCH_SIZE = 8;
var RESTORE_BATCH_DELAY_MS = 40;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function formatTabOpenFailure(tab, err) {
  var msg = err && err.message ? err.message : String(err);
  if (String(tab.url || '').toLowerCase().indexOf('file:') === 0) {
    return 'ローカルファイルを開けませんでした (拡張機能の設定で「ファイルの URL へのアクセスを許可する」を有効にしてください): ' + msg;
  }
  return 'タブを開けませんでした: ' + msg;
}

async function openWindowSequentially(pw, activeIndex) {
  var opened = 0;
  var failed = [];
  var windowId = null;
  for (var k = 0; k < pw.tabs.length; k++) {
    var tab = pw.tabs[k];
    var shouldActivate = k === activeIndex;
    try {
      if (windowId === null) {
        var createdWin = await chrome.windows.create({ url: tab.url, focused: false });
        windowId = createdWin.id;
        var firstTabs = await chrome.tabs.query({ windowId: windowId });
        if (firstTabs[0]) {
          var firstProps = {};
          if (tab.pinned) firstProps.pinned = true;
          if (shouldActivate) firstProps.active = true;
          if (Object.keys(firstProps).length > 0) {
            try { await chrome.tabs.update(firstTabs[0].id, firstProps); } catch (_) {}
          }
        }
      } else {
        await chrome.tabs.create({
          windowId: windowId,
          url: tab.url,
          pinned: !!tab.pinned,
          active: shouldActivate
        });
      }
      opened++;
    } catch (err) {
      failed.push({ title: tab.title, url: tab.url, reason: formatTabOpenFailure(tab, err) });
    }
  }
  return { opened: opened, failed: failed, windowId: windowId };
}

async function openWindowWithFallback(pw) {
  var tabsList = Array.isArray(pw && pw.tabs) ? pw.tabs : [];
  if (tabsList.length === 0) return { opened: 0, failed: [] };
  var activeIndex = tabsList.findIndex(function (t) { return !!t.active; });

  if (tabsList.length <= RESTORE_BATCH_THRESHOLD) {
    try {
      var urls = tabsList.map(function (t) { return t.url; });
      var win = await chrome.windows.create({ url: urls, focused: false });
      var createdTabs = await chrome.tabs.query({ windowId: win.id });
      createdTabs.sort(function (a, b) { return a.index - b.index; });
      for (var j = 0; j < tabsList.length; j++) {
        if (!createdTabs[j]) continue;
        var props = {};
        if (tabsList[j].pinned) props.pinned = true;
        if (j === activeIndex) props.active = true;
        if (Object.keys(props).length > 0) {
          try { await chrome.tabs.update(createdTabs[j].id, props); } catch (_) {}
        }
      }
      return { opened: tabsList.length, failed: [] };
    } catch (_) {
      return openWindowSequentially(pw, activeIndex);
    }
  }

  // タブ数が多いウィンドウは先頭バッチでウィンドウ作成し、残りを小バッチに分けて段階的に開く
  var opened = 0;
  var failed = [];
  var windowId = null;
  var firstBatch = tabsList.slice(0, RESTORE_BATCH_SIZE);
  try {
    var batchWin = await chrome.windows.create({
      url: firstBatch.map(function (t) { return t.url; }),
      focused: false
    });
    windowId = batchWin.id;
    var firstCreated = await chrome.tabs.query({ windowId: windowId });
    firstCreated.sort(function (a, b) { return a.index - b.index; });
    for (var fi = 0; fi < firstBatch.length; fi++) {
      if (!firstCreated[fi]) continue;
      var fProps = {};
      if (firstBatch[fi].pinned) fProps.pinned = true;
      if (fi === activeIndex) fProps.active = true;
      if (Object.keys(fProps).length > 0) {
        try { await chrome.tabs.update(firstCreated[fi].id, fProps); } catch (_) {}
      }
    }
    opened += firstBatch.length;
  } catch (_) {
    var firstRes = await openWindowSequentially({ tabs: firstBatch }, activeIndex < firstBatch.length ? activeIndex : -1);
    opened += firstRes.opened;
    failed = failed.concat(firstRes.failed);
    windowId = firstRes.windowId;
  }

  for (var start = RESTORE_BATCH_SIZE; start < tabsList.length; start += RESTORE_BATCH_SIZE) {
    await sleep(RESTORE_BATCH_DELAY_MS);
    var end = Math.min(start + RESTORE_BATCH_SIZE, tabsList.length);
    for (var idx = start; idx < end; idx++) {
      var tab = tabsList[idx];
      var isAct = idx === activeIndex;
      try {
        if (windowId === null) {
          var w = await chrome.windows.create({ url: tab.url, focused: false });
          windowId = w.id;
          var wt = await chrome.tabs.query({ windowId: windowId });
          if (wt[0]) {
            var wp = {};
            if (tab.pinned) wp.pinned = true;
            if (isAct) wp.active = true;
            if (Object.keys(wp).length > 0) {
              try { await chrome.tabs.update(wt[0].id, wp); } catch (_) {}
            }
          }
        } else {
          await chrome.tabs.create({
            windowId: windowId,
            url: tab.url,
            pinned: !!tab.pinned,
            active: isAct
          });
        }
        opened++;
      } catch (err) {
        failed.push({ title: tab.title, url: tab.url, reason: formatTabOpenFailure(tab, err) });
      }
    }
  }
  return { opened: opened, failed: failed };
}

async function executeRestorePlan(plan) {
  var windows = plan && Array.isArray(plan.windows) ? plan.windows : [];
  var opened = 0;
  var failed = [];
  for (var i = 0; i < windows.length; i++) {
    var res = await openWindowWithFallback(windows[i]);
    opened += res.opened;
    failed = failed.concat(res.failed);
  }
  return { opened: opened, failed: failed };
}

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
    if (msg.type === 'restorePlan') {
      executeRestorePlan(msg.plan)
        .then(function (result) { sendResponse(result); })
        .catch(function (err) {
          sendResponse({ opened: 0, failed: [{ title: '(復元処理)', url: '', reason: err && err.message ? err.message : String(err) }] });
        });
      return true;
    }
    return false;
  });
}

async function autoSave() {
  try {
    await ensurePreviousSessionMarked();
    var windows = await chrome.windows.getAll({ populate: true });
    var snap = TabKeep.makeSnapshot(windows, { auto: true, name: '自動バックアップ' });
    var checkedAt = Date.now();
    if (!TabKeep.hasTabWorthAutoSaving(snap.session)) {
      await chrome.storage.local.set({ lastAutoCheckAt: checkedAt, lastAutoError: null });
      lastAutoErrorMem = null;
      return;
    }
    if (pendingWindowCloseMark) await pendingWindowCloseMark;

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

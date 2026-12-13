/**
 * TabKeep - 自動バックアップ (service worker)
 * - 5分間隔の定期保存
 * - タブの作成/削除、ウィンドウの削除が続いた後の保存 (30秒デバウンス)
 * 内容が前回の自動バックアップと同一 (署名一致) なら保存しない。
 * 自動バックアップは最新3件だけ保持する (lib.js の pruneSnapshots)。
 */
importScripts('lib.js');

var STORAGE_KEY = 'snapshots';
var AUTO_ALARM = 'tabkeep-auto-save';
var DEBOUNCE_ALARM = 'tabkeep-change-save';
var AUTO_KEEP = 3;

function ensureAlarms() {
  chrome.alarms.get(AUTO_ALARM, function (a) {
    if (!a) chrome.alarms.create(AUTO_ALARM, { periodInMinutes: 5 });
  });
}

chrome.runtime.onInstalled.addListener(ensureAlarms);
chrome.runtime.onStartup.addListener(ensureAlarms);
ensureAlarms();

function scheduleDebounce() {
  chrome.alarms.get(DEBOUNCE_ALARM, function (a) {
    if (!a) chrome.alarms.create(DEBOUNCE_ALARM, { delayInMinutes: 0.5 });
  });
}

chrome.tabs.onCreated.addListener(scheduleDebounce);
chrome.tabs.onRemoved.addListener(scheduleDebounce);
chrome.windows.onRemoved.addListener(scheduleDebounce);

chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm.name === AUTO_ALARM || alarm.name === DEBOUNCE_ALARM) {
    autoSave();
  }
});

var saving = false;

async function autoSave() {
  if (saving) return; // 定期保存と変更時保存が重なっても二重に保存しない
  saving = true;
  try {
    var windows = await chrome.windows.getAll({ populate: true });
    var snap = TabKeep.makeSnapshot(windows, { auto: true, name: '自動バックアップ' });
    if (snap.session.tabCount === 0) return;
    var stored = await chrome.storage.local.get(STORAGE_KEY);
    var list = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
    var lastAuto = list.filter(function (s) { return s && s.auto; })
      .sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); })[0];
    if (lastAuto && TabKeep.sessionSignature(lastAuto.session) === TabKeep.sessionSignature(snap.session)) {
      return; // 変化なし
    }
    list.push(snap);
    var pruned = TabKeep.pruneSnapshots(list, AUTO_KEEP);
    // 自動バックアップが成功したときだけ最終成功時刻を記録（既存データにキーが無くても捏造しない）
    await chrome.storage.local.set({
      snapshots: pruned,
      lastAutoBackupAt: snap.createdAt
    });
  } catch (e) {
    // 自動保存の失敗は無言にせず、次回アラームで再試行される (容量超過時はポップアップ側の手動保存でも通知される)
    console.warn('TabKeep autoSave failed:', e && e.message ? e.message : e);
  } finally {
    saving = false;
  }
}

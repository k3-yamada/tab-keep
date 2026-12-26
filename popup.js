/**
 * TabKeep - ポップアップ UI
 * 保存・一覧・検索・復元・削除・名前変更。データは chrome.storage.local のみ。
 */
'use strict';

var STORAGE_KEY = 'snapshots';
var snapshots = [];       // 正常に読めたスナップショット
var brokenCount = 0;      // 壊れていて読めなかった件数 (未対応形式を含む)
var expandedId = null;    // タブ一覧を開いているスナップショット
var confirmDeleteId = null;
var confirmClearBroken = false;

var $ = function (id) { return document.getElementById(id); };

function setMessage(text, isError) {
  var el = $('message');
  el.textContent = text || '';
  el.className = 'message' + (isError ? ' error' : '');
}

async function loadSnapshots() {
  var stored = await chrome.storage.local.get(STORAGE_KEY);
  var raw = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
  snapshots = [];
  brokenCount = 0;
  raw.forEach(function (s) {
    if (TabKeep.isValidSnapshot(s)) snapshots.push(s);
    else brokenCount++;
  });
  snapshots.sort(function (a, b) { return b.createdAt - a.createdAt; });
}

/**
 * 保存系の操作は、必ずロック内で最新の storage を読み直してから行う。
 * ポップアップ表示中に背景の自動バックアップが保存されても、
 * 古いメモリ上の一覧で上書きして消してしまわないため。
 * 読み取れないデータ (壊れたデータや未知の版番号) もそのまま残して書き戻す。
 */
async function mutate(fn) {
  return TabKeep.withSnapshotLock(async function () {
    var stored = await chrome.storage.local.get(STORAGE_KEY);
    var raw = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
    var valid = [];
    var unreadable = [];
    raw.forEach(function (s) {
      if (TabKeep.isValidSnapshot(s)) valid.push(s);
      else unreadable.push(s);
    });
    var nextValid = fn(valid);
    var nextAll = nextValid.concat(unreadable);
    await chrome.storage.local.set({ snapshots: nextAll });
    brokenCount = unreadable.length;
    snapshots = nextValid.slice().sort(function (a, b) { return b.createdAt - a.createdAt; });
  });
}

async function clearBrokenSnapshots() {
  return TabKeep.withSnapshotLock(async function () {
    var stored = await chrome.storage.local.get(STORAGE_KEY);
    var raw = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
    var valid = raw.filter(function (s) { return TabKeep.isValidSnapshot(s); });
    var removed = raw.length - valid.length;
    await chrome.storage.local.set({ snapshots: valid });
    brokenCount = 0;
    snapshots = valid.slice().sort(function (a, b) { return b.createdAt - a.createdAt; });
    return removed;
  });
}

async function refreshCurrentSummary() {
  var windows = await chrome.windows.getAll({ populate: true });
  var s = TabKeep.serializeSession(windows);
  $('currentSummary').textContent =
    '現在: ' + s.windowCount + ' ウィンドウ / ' + s.tabCount + ' タブ' +
    (s.internalCount > 0 ? ' (うち復元対象外 ' + s.internalCount + ' 件)' : '');
}

async function refreshLastBackupLabel() {
  var status = null;
  if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
    try {
      status = await chrome.runtime.sendMessage({ type: 'getAutoSaveStatus' });
    } catch (_) {
      status = null;
    }
  }
  if (!status || typeof status !== 'object') {
    status = await chrome.storage.local.get(['lastAutoBackupAt', 'lastAutoCheckAt', 'lastAutoError']);
  }
  var formatted = TabKeep.formatAutoBackupStatus(status);
  var el = $('lastBackup');
  if (el) el.textContent = formatted.label;
  var errEl = $('autoSaveError');
  if (errEl) {
    errEl.textContent = formatted.errorText;
    errEl.hidden = !formatted.errorText;
  }
}

/* ============ 保存 ============ */

$('saveBtn').addEventListener('click', async function () {
  setMessage('');
  try {
    var windows = await chrome.windows.getAll({ populate: true });
    var snap = TabKeep.makeSnapshot(windows, { name: $('nameInput').value, auto: false });
    if (snap.session.tabCount === 0) {
      setMessage('保存できるタブがありませんでした。', true);
      return;
    }
    await mutate(function (list) {
      list.unshift(snap);
      return TabKeep.pruneSnapshots(list, 3, 3);
    });
    $('nameInput').value = '';
    render();
    setMessage('保存しました: ' + snap.name + ' (' + snap.session.tabCount + ' タブ)');
  } catch (e) {
    setMessage('保存に失敗しました: ' + (e && e.message ? e.message : e) +
      '。保存容量が不足している場合は、古いスナップショットを削除してください。', true);
  }
});

/* ============ 復元 ============ */

function formatTabOpenFailure(tab, err) {
  var msg = err && err.message ? err.message : String(err);
  if (String(tab.url || '').toLowerCase().indexOf('file:') === 0) {
    return 'ローカルファイルを開けませんでした (拡張機能の設定で「ファイルの URL へのアクセスを許可する」を有効にしてください): ' + msg;
  }
  return 'タブを開けませんでした: ' + msg;
}

async function openWindowWithFallback(pw) {
  var opened = 0;
  var failed = [];
  var urls = pw.tabs.map(function (t) { return t.url; });
  var activeIndex = pw.tabs.findIndex(function (t) { return !!t.active; });
  try {
    var win = await chrome.windows.create({ url: urls, focused: false });
    var tabs = await chrome.tabs.query({ windowId: win.id });
    tabs.sort(function (a, b) { return a.index - b.index; });
    for (var j = 0; j < pw.tabs.length; j++) {
      if (!tabs[j]) continue;
      var props = {};
      if (pw.tabs[j].pinned) props.pinned = true;
      if (j === activeIndex) props.active = true;
      if (Object.keys(props).length > 0) {
        try { await chrome.tabs.update(tabs[j].id, props); } catch (_) {}
      }
    }
    return { opened: pw.tabs.length, failed: failed };
  } catch (_) {
    // 1件でも開けない URL が混ざっていると windows.create が全体失敗するため、1件ずつ試行する
  }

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
  return { opened: opened, failed: failed };
}

async function restoreSnapshot(snap) {
  var plan = TabKeep.buildRestorePlan(snap.session);
  if (plan.openCount === 0) {
    setMessage('開けるタブがありません。' + plan.skipped.map(function (s) { return s.reason; }).join(' / '), true);
    return;
  }
  var summary = TabKeep.restoreSummary(snap);
  var confirmMsg =
    '次の内容で復元します。\n' +
    'ウィンドウ: ' + summary.windows + ' / タブ: ' + summary.tabs +
    ' / 開けないタブ: ' + summary.unrestorable + '\nよろしいですか？';
  if (!window.confirm(confirmMsg)) {
    setMessage('復元をキャンセルしました。');
    return;
  }
  var opened = 0;
  var failed = [];
  for (var i = 0; i < plan.windows.length; i++) {
    var res = await openWindowWithFallback(plan.windows[i]);
    opened += res.opened;
    failed = failed.concat(res.failed);
  }
  var notes = [];
  if (opened > 0) notes.push(opened + ' 件のタブを開きました');
  var skipAll = plan.skipped.concat(failed);
  if (skipAll.length > 0) {
    notes.push(skipAll.length + ' 件は開けませんでした (' +
      skipAll.slice(0, 3).map(function (s) { return s.title + ': ' + s.reason; }).join(' / ') +
      (skipAll.length > 3 ? ' ほか' : '') + ')');
  }
  setMessage(notes.join('。'), failed.length > 0);
}

async function openSingleTab(tab) {
  var cls = TabKeep.classifyUrl(tab.url);
  if (!cls.restorable) {
    setMessage('このタブは開けません: ' + (tab.reason || cls.reason), true);
    return;
  }
  try {
    await chrome.tabs.create({ url: tab.url, pinned: !!tab.pinned });
    setMessage('開きました: ' + tab.title);
  } catch (e) {
    setMessage('開けませんでした: ' + (e && e.message ? e.message : e), true);
  }
}

/* ============ 検索 ============ */

$('searchInput').addEventListener('input', function () {
  var q = $('searchInput').value;
  var box = $('searchResults');
  box.textContent = '';
  var results = TabKeep.searchInSnapshots(snapshots, q);
  if (!results) return;
  if (results.length === 0) {
    var none = document.createElement('div');
    none.className = 'hit';
    none.textContent = '一致するタブはありませんでした。';
    box.appendChild(none);
    return;
  }
  results.forEach(function (r) {
    var head = document.createElement('div');
    head.className = 'hit';
    head.textContent = '■ ' + r.name + ' (' + r.hits.length + ' 件一致)';
    box.appendChild(head);
    r.hits.slice(0, 20).forEach(function (h) {
      var row = document.createElement('div');
      row.className = 'hit';
      row.textContent = '　' + h.title + ' — ' + h.url + (h.internal ? ' (復元不可: ' + h.reason + ')' : '');
      box.appendChild(row);
    });
  });
});

/* ============ 一覧描画 ============ */

function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function render() {
  var list = $('list');
  list.textContent = '';
  $('emptyNote').hidden = snapshots.length > 0 || brokenCount > 0;
  snapshots.forEach(function (snap) { list.appendChild(renderCard(snap)); });
  if (brokenCount > 0) {
    var box = el('div', 'broken-box');
    box.appendChild(el('p', '', '読み取れない保存データが ' + brokenCount + ' 件あります (壊れているか未対応の形式のため表示できません。通常の保存・削除では消えません)。'));
    var clearBtn = el('button', 'danger', confirmClearBroken ? '本当に削除する' : '読み取れないデータを削除');
    clearBtn.setAttribute('data-testid', 'clear-broken-btn');
    clearBtn.addEventListener('click', async function () {
      if (!confirmClearBroken) {
        confirmClearBroken = true;
        render();
        return;
      }
      confirmClearBroken = false;
      try {
        var removed = await clearBrokenSnapshots();
        setMessage('読み取れないデータを ' + removed + ' 件削除しました。');
      } catch (e) {
        setMessage('削除の保存に失敗しました: ' + (e && e.message ? e.message : e), true);
      }
      render();
    });
    box.appendChild(clearBtn);
    list.appendChild(box);
  }
}

function renderCard(snap) {
  var card = el('div', 'card');
  var s = snap.session;
  var row = el('div', 'title-row');
  row.appendChild(el('span', 'name', snap.name));
  if (snap.auto && snap.previousSession) {
    row.appendChild(el('span', 'badge prev', '前回のセッション'));
  } else if (snap.auto) {
    row.appendChild(el('span', 'badge auto', '自動'));
  }
  card.appendChild(row);

  var meta = el('p', 'meta',
    TabKeep.formatDateTime(snap.createdAt) + ' / ' + s.windowCount + ' ウィンドウ / ' + s.tabCount + ' タブ' +
    (s.internalCount > 0 ? ' / 復元対象外 ' + s.internalCount + ' 件' : ''));
  card.appendChild(meta);

  var actions = el('div', 'actions');
  var restoreBtn = el('button', '', '復元');
  restoreBtn.addEventListener('click', function () { restoreSnapshot(snap); });
  actions.appendChild(restoreBtn);

  var toggleBtn = el('button', 'sub', expandedId === snap.id ? 'タブ一覧を閉じる' : 'タブ一覧');
  toggleBtn.addEventListener('click', function () {
    expandedId = expandedId === snap.id ? null : snap.id;
    render();
  });
  actions.appendChild(toggleBtn);

  var renameBtn = el('button', 'sub', '名前変更');
  renameBtn.addEventListener('click', function () { startRename(card, snap); });
  actions.appendChild(renameBtn);

  var delBtn = el('button', 'danger', confirmDeleteId === snap.id ? '本当に削除する' : '削除');
  delBtn.addEventListener('click', async function () {
    if (confirmDeleteId !== snap.id) {
      confirmDeleteId = snap.id;
      render();
      return;
    }
    confirmDeleteId = null;
    try {
      await mutate(function (list) {
        return list.filter(function (x) { return x.id !== snap.id; });
      });
      setMessage('削除しました: ' + snap.name);
    } catch (e) {
      setMessage('削除の保存に失敗しました: ' + (e && e.message ? e.message : e), true);
    }
    render();
  });
  actions.appendChild(delBtn);
  card.appendChild(actions);

  if (expandedId === snap.id) card.appendChild(renderTabList(snap));
  return card;
}

function renderTabList(snap) {
  var wrap = el('div', 'tab-list');
  snap.session.windows.forEach(function (w, wi) {
    wrap.appendChild(el('p', 'win-label', 'ウィンドウ ' + (wi + 1)));
    w.tabs.forEach(function (t) {
      var row = el('div', 'tab-row');
      var texts = el('div', 't');
      texts.appendChild(el('span', 'tt', t.title));
      texts.appendChild(el('span', 'tu', t.url || '(URLなし)'));
      row.appendChild(texts);
      if (t.pinned) row.appendChild(el('span', 'badge', 'ピン'));
      if (t.internal) {
        row.appendChild(el('span', 'badge internal', '復元不可'));
        var openBtn = el('button', 'sub', '開く');
        openBtn.disabled = true;
        openBtn.title = t.reason || '';
        row.appendChild(openBtn);
        var reason = el('div', 'reason', t.reason || '');
        var holder = el('div', '');
        holder.appendChild(row);
        holder.appendChild(reason);
        wrap.appendChild(holder);
        return;
      }
      var openBtn2 = el('button', 'sub', '開く');
      openBtn2.addEventListener('click', function () { openSingleTab(t); });
      row.appendChild(openBtn2);
      wrap.appendChild(row);
    });
  });
  return wrap;
}

function startRename(card, snap) {
  var row = card.querySelector('.title-row');
  row.textContent = '';
  var input = el('input', 'rename-input');
  input.value = snap.name;
  input.maxLength = 100;
  var ok = el('button', '', '保存');
  var cancel = el('button', 'sub', '取消');
  ok.addEventListener('click', async function () {
    var newName = TabKeep.sanitizeName(input.value, snap.createdAt);
    try {
      await mutate(function (list) {
        var target = list.find(function (x) { return x.id === snap.id; });
        if (target) TabKeep.renameSnapshot(target, newName);
        return list;
      });
      TabKeep.renameSnapshot(snap, newName);
      setMessage('名前を変更しました: ' + newName);
    } catch (e) {
      setMessage('名前変更の保存に失敗しました: ' + (e && e.message ? e.message : e), true);
    }
    render();
  });
  cancel.addEventListener('click', render);
  row.appendChild(input);
  row.appendChild(ok);
  row.appendChild(cancel);
  input.focus();
}

/* ============ 初期化 ============ */

(async function init() {
  try {
    await loadSnapshots();
    await refreshCurrentSummary();
    await refreshLastBackupLabel();
    render();
    if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local') return;
        if (changes.lastAutoBackupAt || changes.lastAutoCheckAt || changes.lastAutoError) {
          refreshLastBackupLabel();
        }
      });
    }
  } catch (e) {
    setMessage('読み込みに失敗しました: ' + (e && e.message ? e.message : e), true);
  }
})();

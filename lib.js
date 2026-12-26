/**
 * TabKeep - 純粋ロジック (DOM/chrome API に依存しない)
 * ブラウザでは window.TabKeep、Node では module.exports として読み込める。
 */
(function (global) {
'use strict';

var SCHEMA_VERSION = 1;

/* ============ URL 分類 ============ */

/** 復元に対応していないスキームと、その理由 */
var INTERNAL_REASONS = {
  'chrome-extension:': '拡張機能ページ (chrome-extension://) の復元には対応していません',
  'chrome-search:': 'この内部ページの復元には対応していません',
  'chrome-untrusted:': 'この内部ページの復元には対応していません',
  'devtools:': '開発者ツール (devtools://) の復元には対応していません',
  'about:': 'about: ページの復元には対応していません',
  'edge:': 'このブラウザ固有ページの復元には対応していません',
  'brave:': 'このブラウザ固有ページの復元には対応していません',
  'opera:': 'このブラウザ固有ページの復元には対応していません',
  'vivaldi:': 'このブラウザ固有ページの復元には対応していません',
  'data:': '安全のため data: URL の復元には対応していません',
  'javascript:': '安全のため javascript: URL の復元には対応していません',
  'blob:': '一時的な blob: URL は保存後に無効になるため対応していません'
};

/** chrome.windows.create / tabs.create で復元できる主要な chrome:// ホスト */
var RESTORABLE_CHROME_HOSTS = {
  settings: true,
  extensions: true,
  history: true,
  bookmarks: true,
  downloads: true,
  newtab: true,
  flags: true,
  version: true,
  'password-manager': true,
  'whats-new': true,
  inspect: true,
  policy: true,
  system: true,
  components: true,
  crashes: true,
  'net-internals': true,
  gpu: true,
  'chrome-urls': true,
  about: true,
  credits: true,
  terms: true,
  help: true,
  apps: true,
  management: true,
  dino: true,
  accessibility: true,
  'media-internals': true,
  'serviceworker-internals': true,
  'sync-internals': true,
  'webrtc-internals': true
};

/**
 * URL を分類する。
 * 戻り値: { restorable: boolean, kind: 'web'|'internal'|'missing', reason: string|null }
 * http/https、about:blank、file://、主要 chrome://、view-source:http(s) を復元対象とし、
 * 安全上除外するスキームや非対応スキームは理由付きで除外する。
 */
function classifyUrl(url) {
  if (url == null || String(url).trim() === '') {
    return {
      restorable: false,
      kind: 'missing',
      reason: 'URLを取得できませんでした (内部ページ、または権限の都合で非公開のタブです)'
    };
  }
  var u = String(url).trim();
  if (u === 'about:blank') {
    return { restorable: true, kind: 'web', reason: null };
  }
  var m = u.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)/);
  if (!m) {
    return { restorable: false, kind: 'internal', reason: 'URLの形式が不正なため対応していません' };
  }
  var scheme = m[1].toLowerCase();
  if (scheme === 'http:' || scheme === 'https:' || scheme === 'file:') {
    return { restorable: true, kind: 'web', reason: null };
  }
  if (scheme === 'chrome:') {
    var cm = u.match(/^chrome:\/\/([^/?#]+)/i);
    var host = cm ? cm[1].toLowerCase() : '';
    if (Object.prototype.hasOwnProperty.call(RESTORABLE_CHROME_HOSTS, host)) {
      return { restorable: true, kind: 'web', reason: null };
    }
    return { restorable: false, kind: 'internal', reason: 'この内部ページ (chrome://) の復元には対応していません' };
  }
  if (scheme === 'view-source:') {
    var inner = u.slice('view-source:'.length).trim();
    if (/^https?:\/\//i.test(inner)) {
      return { restorable: true, kind: 'web', reason: null };
    }
    return { restorable: false, kind: 'internal', reason: 'この view-source: ページの復元には対応していません' };
  }
  if (Object.prototype.hasOwnProperty.call(INTERNAL_REASONS, scheme)) {
    return { restorable: false, kind: 'internal', reason: INTERNAL_REASONS[scheme] };
  }
  return { restorable: false, kind: 'internal', reason: '対応していない形式 (' + scheme + ') のページです' };
}

/* ============ セッションのシリアライズ ============ */

function normalizeTab(raw) {
  raw = raw || {};
  var rawUrl = raw.url == null ? '' : String(raw.url).trim();
  var pendingUrl = raw.pendingUrl == null ? '' : String(raw.pendingUrl).trim();
  var url = rawUrl;
  if ((!url || url === 'about:blank') && pendingUrl) {
    url = pendingUrl;
  }
  var cls = classifyUrl(url);
  var title = raw.title == null ? '' : String(raw.title).trim();
  if (!title) title = cls.kind === 'missing' ? '(タイトルなし)' : (url || '(タイトルなし)');
  return {
    url: url,
    title: title,
    pinned: !!raw.pinned,
    active: !!raw.active,
    internal: !cls.restorable,
    reason: cls.reason
  };
}

/**
 * chrome.windows.getAll({populate:true}) の結果を保存用セッションに変換する。
 * タブが1つもないウィンドウは落とす。タブは index 順に並べる。
 */
function serializeSession(windows) {
  var outWindows = [];
  var tabCount = 0, restorableCount = 0, internalCount = 0;
  (Array.isArray(windows) ? windows : []).forEach(function (w) {
    if (!w || w.incognito || !Array.isArray(w.tabs)) return;
    var tabs = w.tabs.filter(function (t) { return !(t && t.incognito); }).sort(function (a, b) {
      var ai = typeof (a && a.index) === 'number' ? a.index : 0;
      var bi = typeof (b && b.index) === 'number' ? b.index : 0;
      return ai - bi;
    }).map(normalizeTab);
    if (tabs.length === 0) return;
    tabs.forEach(function (t) {
      tabCount++;
      if (t.internal) internalCount++; else restorableCount++;
    });
    outWindows.push({ tabs: tabs });
  });
  return {
    windows: outWindows,
    windowCount: outWindows.length,
    tabCount: tabCount,
    restorableCount: restorableCount,
    internalCount: internalCount
  };
}

/* ============ 復元計画 ============ */

/**
 * セッションから「実際に開くべきもの」の計画を作る。
 * 戻り値: {
 *   windows: [{ tabs: [{url, pinned, title}] }],   // 開けるタブだけを含む
 *   skipped: [{ title, url, reason }],              // 理由付きで開けないタブ
 *   openCount, skipCount
 * }
 * 壊れたデータ (null や想定外の形) が混ざっていても例外を投げず、理由付きで skipped に入れる。
 */
function buildRestorePlan(session) {
  var plan = { windows: [], skipped: [], openCount: 0, skipCount: 0 };
  if (!session || !Array.isArray(session.windows)) {
    plan.skipped.push({ title: '(読み取れないデータ)', url: '', reason: 'スナップショットのデータが壊れています' });
    plan.skipCount = 1;
    return plan;
  }
  session.windows.forEach(function (w) {
    if (!w || !Array.isArray(w.tabs)) return;
    var openTabs = [];
    w.tabs.forEach(function (t) {
      if (!t || typeof t !== 'object') {
        plan.skipped.push({ title: '(読み取れないタブ)', url: '', reason: 'タブのデータが壊れています' });
        return;
      }
      var cls = classifyUrl(t.url);
      if (cls.restorable) {
        openTabs.push({
          url: String(t.url),
          pinned: !!t.pinned,
          active: !!t.active,
          title: t.title ? String(t.title) : String(t.url)
        });
      } else {
        plan.skipped.push({
          title: t.title ? String(t.title) : '(タイトルなし)',
          url: t.url ? String(t.url) : '',
          reason: t.reason || cls.reason
        });
      }
    });
    if (openTabs.length > 0) plan.windows.push({ tabs: openTabs });
  });
  plan.openCount = plan.windows.reduce(function (n, w) { return n + w.tabs.length; }, 0);
  plan.skipCount = plan.skipped.length;
  return plan;
}

/* ============ 署名・自動保存 ============ */

/**
 * セッションの署名。URL・ピン留め・ウィンドウ構成だけから作る。
 * タイトルの変化 (読み込み完了など) では署名は変わらない。
 */
function sessionSignature(session) {
  if (!session || !Array.isArray(session.windows)) return '';
  return session.windows.map(function (w) {
    return (w.tabs || []).map(function (t) {
      return (t.pinned ? 'P' : '-') + '|' + (t.url || '');
    }).join('\n');
  }).join('\n==\n');
}

/**
 * 自動保存する価値のあるタブが1件でもあるか。
 * 新しいタブと空白ページは復元できるが、それだけの構成を保存すると
 * 自動バックアップの枠を使い、閉じる前のセッションを押し出すため数えない。
 */
function hasTabWorthAutoSaving(session) {
  if (!session || !Array.isArray(session.windows)) return false;
  return session.windows.some(function (w) {
    return !!w && Array.isArray(w.tabs) && w.tabs.some(function (t) {
      if (!t || !classifyUrl(t.url).restorable) return false;
      return !/^(about:blank|chrome:\/\/newtab)(?:[\/?#]|$)/i.test(String(t.url).trim());
    });
  });
}

function createdAtOf(s) {
  return s && typeof s === 'object' && typeof s.createdAt === 'number' && isFinite(s.createdAt)
    ? s.createdAt
    : -Infinity;
}

function isUnknownSchemaSnapshot(s) {
  return !!s && typeof s === 'object' &&
    s.schemaVersion !== undefined && s.schemaVersion !== SCHEMA_VERSION;
}

/**
 * 自動バックアップを最新 maxAuto 件、前回セッションの印付き自動バックアップを別枠で最新 maxPrev 件に保つ。
 * 手動保存・壊れたデータ・未知の schemaVersion データは削除せずそのまま残す。新しい順に並べ替えて返す。
 */
function pruneSnapshots(snapshots, maxAuto, maxPrev) {
  var keep = typeof maxAuto === 'number' ? maxAuto : 3;
  var keepPrev = typeof maxPrev === 'number' ? maxPrev : 3;
  var list = (Array.isArray(snapshots) ? snapshots : []).slice();
  list.sort(function (a, b) {
    var ac = createdAtOf(a);
    var bc = createdAtOf(b);
    if (ac === bc) return 0;
    return bc - ac;
  });
  var autoSeen = 0;
  var prevSeen = 0;
  return list.filter(function (s) {
    if (!isValidSnapshot(s)) return true; // 読み取れないデータは件数に数えず、消さない
    if (s.auto && s.previousSession) {
      prevSeen++;
      return prevSeen <= keepPrev;
    }
    if (s.auto) {
      autoSeen++;
      return autoSeen <= keep;
    }
    return true;
  });
}

/**
 * 最新の有効な自動バックアップに previousSession: true の印を付け、別枠の上限を適用する。
 */
function markLatestAutoAsPreviousSession(snapshots, maxAuto, maxPrev) {
  var list = Array.isArray(snapshots) ? snapshots : [];
  var bestIndex = -1;
  var bestCreatedAt = -Infinity;
  for (var i = 0; i < list.length; i++) {
    var s = list[i];
    if (!isValidSnapshot(s) || !s.auto) continue;
    if (s.createdAt > bestCreatedAt) {
      bestCreatedAt = s.createdAt;
      bestIndex = i;
    }
  }
  if (bestIndex < 0 || list[bestIndex].previousSession) {
    return { changed: false, snapshots: list.slice() };
  }
  var updated = list.slice();
  updated[bestIndex] = Object.assign({}, list[bestIndex], { previousSession: true });
  return {
    changed: true,
    snapshots: pruneSnapshots(updated, maxAuto, maxPrev)
  };
}

var fallbackLockChain = Promise.resolve();

/**
 * スナップショット読み書きの排他制御。
 * ブラウザ環境では Web Locks API で popup / service worker 間を直列化する。
 */
function withSnapshotLock(fn) {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request('tabkeep-snapshots', fn);
  }
  var run = fallbackLockChain.then(fn, fn);
  fallbackLockChain = run.then(function () {}, function () {});
  return run;
}

/* ============ 検索 ============ */

function normalizeText(s) {
  return String(s == null ? '' : s).normalize('NFKC').toLowerCase().trim();
}

/** 1セッション内でクエリに一致するタブを返す。空クエリは null (検索していない)。 */
function searchTabs(session, query) {
  var q = normalizeText(query);
  if (!q || !session || !Array.isArray(session.windows)) return null;
  var hits = [];
  session.windows.forEach(function (w, wi) {
    (w.tabs || []).forEach(function (t) {
      if (normalizeText(t.title).indexOf(q) >= 0 || normalizeText(t.url).indexOf(q) >= 0) {
        var cls = classifyUrl(t.url);
        hits.push({
          windowIndex: wi,
          title: t.title,
          url: t.url,
          pinned: !!t.pinned,
          internal: !cls.restorable,
          reason: cls.restorable ? null : (t.reason || cls.reason)
        });
      }
    });
  });
  return hits;
}

/** 全スナップショットを横断検索する。空クエリは null。 */
function searchInSnapshots(snapshots, query) {
  var q = normalizeText(query);
  if (!q) return null;
  var results = [];
  (Array.isArray(snapshots) ? snapshots : []).forEach(function (s) {
    if (!s) return;
    var hits = searchTabs(s.session, query) || [];
    if (normalizeText(s.name).indexOf(q) >= 0 || hits.length > 0) {
      results.push({ id: s.id, name: s.name, hits: hits });
    }
  });
  return results;
}

/* ============ スナップショット ============ */

function formatDateTime(ts) {
  var d = new Date(ts);
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 名前を整える。空なら日時から既定名を作る。100文字で切る。 */
function sanitizeName(name, createdAt) {
  var n = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!n) n = 'セッション ' + formatDateTime(createdAt);
  if (n.length > 100) n = n.slice(0, 100);
  return n;
}

function makeId(createdAt, suffix) {
  return 'tk' + Number(createdAt).toString(36) + '_' + String(suffix == null ? '' : suffix).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
}

/**
 * スナップショットを作る。
 * opts: { id, createdAt, auto, name, previousSession }
 */
function makeSnapshot(windows, opts) {
  opts = opts || {};
  var createdAt = typeof opts.createdAt === 'number' ? opts.createdAt : Date.now();
  var session = serializeSession(windows);
  var snap = {
    schemaVersion: SCHEMA_VERSION,
    id: opts.id || makeId(createdAt, Math.random().toString(36).slice(2)),
    name: sanitizeName(opts.name, createdAt),
    createdAt: createdAt,
    auto: !!opts.auto,
    session: session
  };
  if (opts.previousSession) snap.previousSession = true;
  return snap;
}

/**
 * スナップショット名を変更し、手動保存として扱う (自動バックアップのローテーション対象から外す)。
 */
function renameSnapshot(snap, rawName) {
  if (!snap || typeof snap !== 'object') return snap;
  snap.name = sanitizeName(rawName, snap.createdAt);
  snap.auto = false;
  delete snap.previousSession;
  return snap;
}

/** 保存データがスナップショットとして最低限の形をしているか */
function isValidSnapshot(s) {
  return !!s && typeof s === 'object' &&
    !isUnknownSchemaSnapshot(s) &&
    typeof s.id === 'string' && s.id !== '' &&
    typeof s.createdAt === 'number' && isFinite(s.createdAt) &&
    !!s.session && Array.isArray(s.session.windows);
}

/** UTF-8 バイト数の概算 (容量見積もり用) */
function utf8ByteLength(str) {
  var s = String(str == null ? '' : str);
  var bytes = 0;
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xD800 && c <= 0xDBFF) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

function snapshotBytes(snapshot) {
  try { return utf8ByteLength(JSON.stringify(snapshot)); } catch (e) { return 0; }
}

/**
 * 復元前に見せる件数。buildRestorePlan の windows.length / openCount / skipCount と一致させる。
 * 壊れたデータは tabs 0。
 */
function restoreSummary(snapshot) {
  var session = snapshot && snapshot.session;
  var plan = buildRestorePlan(session);
  return {
    windows: plan.windows.length,
    tabs: plan.openCount,
    unrestorable: plan.skipCount
  };
}

function isValidTimestamp(ts) {
  return typeof ts === 'number' && isFinite(ts) && ts > 0;
}

/**
 * 最終自動バックアップ時刻の表示文言。
 * 不正値は「記録なし」を含み数字なし。正常値は formatDateTime(ts) を含む。
 */
function lastBackupLabel(ts) {
  if (ts == null || ts === 0 || typeof ts !== 'number' || !isFinite(ts) || ts < 0) {
    return '最終自動バックアップ: 記録なし';
  }
  return '最終自動バックアップ: ' + formatDateTime(ts);
}

/**
 * 自動バックアップの最終成功時刻・最終確認時刻・直近エラーを表示用文字列にまとめる。
 */
function formatAutoBackupStatus(status) {
  status = status || {};
  var backupAt = status.lastAutoBackupAt;
  var checkAt = status.lastAutoCheckAt;
  var err = status.lastAutoError;

  var label = lastBackupLabel(backupAt);
  if (isValidTimestamp(checkAt)) {
    label += ' (最終確認: ' + formatDateTime(checkAt) + ')';
  }

  var errorText = '';
  if (err && typeof err === 'object' && err.message) {
    var msg = String(err.message);
    var hint = /quota|exceeded|full/i.test(msg)
      ? ' (保存容量が不足しています。不要なスナップショットを削除してください)'
      : '';
    var prefix = isValidTimestamp(err.at)
      ? '自動保存に失敗しました (' + formatDateTime(err.at) + '): '
      : '自動保存に失敗しました: ';
    errorText = prefix + msg + hint;
  }

  return { label: label, errorText: errorText };
}

var api = {
  SCHEMA_VERSION: SCHEMA_VERSION,
  classifyUrl: classifyUrl,
  serializeSession: serializeSession,
  buildRestorePlan: buildRestorePlan,
  sessionSignature: sessionSignature,
  hasTabWorthAutoSaving: hasTabWorthAutoSaving,
  pruneSnapshots: pruneSnapshots,
  markLatestAutoAsPreviousSession: markLatestAutoAsPreviousSession,
  withSnapshotLock: withSnapshotLock,
  normalizeText: normalizeText,
  searchTabs: searchTabs,
  searchInSnapshots: searchInSnapshots,
  formatDateTime: formatDateTime,
  sanitizeName: sanitizeName,
  makeId: makeId,
  makeSnapshot: makeSnapshot,
  renameSnapshot: renameSnapshot,
  isValidSnapshot: isValidSnapshot,
  utf8ByteLength: utf8ByteLength,
  snapshotBytes: snapshotBytes,
  restoreSummary: restoreSummary,
  lastBackupLabel: lastBackupLabel,
  formatAutoBackupStatus: formatAutoBackupStatus
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
global.TabKeep = api;

})(typeof self !== 'undefined' ? self : this);

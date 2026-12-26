/**
 * TabKeep 0.1.1 機能の単体テスト (動作検証版)
 * - lastBackupLabel / lastAutoBackupAt 契約
 * - restoreSummary
 * - background.js を vm で実行し、自動保存時に lastAutoBackupAt が保存されること
 * - popup.js を vm + 最小 DOM で実行し、復元確認の内容とキャンセル抑止を検証
 * - popup.html の必須属性・popup.css の footer コントラスト比 (WCAG AA 4.5以上)
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const TabKeep = require('../lib.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('ok -', name);
  else { failed++; console.log('NG -', name, extra == null ? '' : extra); }
}

/* lastBackupLabel */
for (const v of [undefined, null, 0, NaN, 'x', -5]) {
  const l = TabKeep.lastBackupLabel(v);
  check('lastBackupLabel(' + String(v) + ') は記録なし・数字なし',
    typeof l === 'string' && l.includes('記録なし') && !/\d/.test(l), l);
}
const ts = 1797000000000;
const good = TabKeep.lastBackupLabel(ts);
check('正常時刻は formatDateTime を含む', good.includes(TabKeep.formatDateTime(ts)), good);

/* restoreSummary */
const wins = [
  { tabs: [
    { url: 'https://example.com/a', title: 'A' },
    { url: 'https://example.com/b', title: 'B' },
    { url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' },
  ] },
  { tabs: [{ url: 'javascript:void(0)', title: 'JS' }] },
  { tabs: [{ url: 'https://example.org/', title: 'C' }] },
];
const snap = TabKeep.makeSnapshot(wins, { createdAt: ts, id: 'u1', name: 'update' });
const plan = TabKeep.buildRestorePlan(snap.session);
const summary = TabKeep.restoreSummary(snap);
check('restoreSummary.windows == plan.windows.length', summary.windows === plan.windows.length, JSON.stringify(summary));
check('restoreSummary.tabs == plan.openCount', summary.tabs === plan.openCount, JSON.stringify(summary));
check('restoreSummary.unrestorable == plan.skipCount', summary.unrestorable === plan.skipCount, JSON.stringify(summary));
check('open+skip == 5', summary.tabs + summary.unrestorable === 5, JSON.stringify(summary));
const bad = TabKeep.restoreSummary({ id: 'x', name: 'x', createdAt: 1, session: null });
check('壊れた snapshot は tabs 0', bad && bad.tabs === 0, JSON.stringify(bad));

/* background.js 動作検証: アラーム発火による自動保存で lastAutoBackupAt が記録される */
{
  const storageData = {};
  const alarmListeners = [];
  const noopEvent = () => ({ addListener() {} });
  const mockChrome = {
    alarms: {
      get(_name, cb) { if (cb) cb(null); return Promise.resolve(null); },
      create() {},
      onAlarm: { addListener(fn) { alarmListeners.push(fn); } },
    },
    runtime: {
      onInstalled: noopEvent(),
      onStartup: noopEvent(),
      onMessage: noopEvent(),
    },
    tabs: {
      onCreated: noopEvent(),
      onRemoved: noopEvent(),
      onUpdated: noopEvent(),
    },
    windows: {
      onRemoved: noopEvent(),
      getAll: async () => [{ tabs: [{ url: 'https://example.com/', title: 'Example', index: 0 }] }],
    },
    storage: {
      local: {
        get: async (keys) => {
          if (typeof keys === 'string') return { [keys]: storageData[keys] };
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) out[k] = storageData[k];
            return out;
          }
          return { ...storageData };
        },
        set: async (obj) => { Object.assign(storageData, obj); },
      },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: noopEvent(),
    },
  };
  const ctx = {
    chrome: mockChrome,
    console: { warn() {}, log() {}, error() {} },
    Date, Math, Array, Object, String, Number, Boolean, RegExp, JSON, Promise, isFinite,
    setTimeout, clearTimeout,
    importScripts(file) {
      const code = fs.readFileSync(path.join(root, file), 'utf8');
      vm.runInContext(code, ctx, { filename: file });
    },
  };
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
  await ctx.autoSave();
  check('background.js 自動保存で lastAutoBackupAt (数値) が保存される',
    typeof storageData.lastAutoBackupAt === 'number' && storageData.lastAutoBackupAt > 0 &&
    Array.isArray(storageData.snapshots) && storageData.snapshots.length === 1,
    JSON.stringify(storageData));
}

/* popup.js 動作検証: 復元確認メッセージの内容とキャンセル時の抑止 */
{
  function makeEl(tag = 'div') {
    const listeners = {};
    return {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      title: '',
      children: [],
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      appendChild(child) { this.children.push(child); return child; },
      querySelector() { return null; },
      focus() {},
      listeners,
    };
  }
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const createdWindows = [];
  let confirmText = '';
  let confirmResult = false;
  const mockDocument = {
    getElementById: getEl,
    createElement: makeEl,
  };
  const mockWindow = {
    confirm(msg) { confirmText = String(msg); return confirmResult; },
  };
  const ctx = {
    window: mockWindow,
    document: mockDocument,
    TabKeep,
    chrome: {
      storage: {
        local: {
          get: async () => ({ snapshots: [snap], lastAutoBackupAt: ts }),
          set: async () => {},
        },
        onChanged: { addListener() {} },
      },
      windows: {
        getAll: async () => [],
        create: async (opts) => { createdWindows.push(opts); return { id: 1 }; },
      },
      tabs: {
        query: async () => [],
        create: async () => ({}),
        update: async () => ({}),
      },
      runtime: {
        sendMessage: async (msg) => {
          if (msg && msg.type === 'getAutoSaveStatus') {
            return { lastAutoBackupAt: ts, lastAutoCheckAt: ts, lastAutoError: null };
          }
          createdWindows.push(msg);
          return { opened: 0, failed: [] };
        },
      },
    },
    console: { warn() {}, log() {}, error() {} },
    Date, Math, Array, Object, String, Number, Boolean, RegExp, JSON, Promise, isFinite, Event: class {},
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'popup.js'), 'utf8'), ctx, { filename: 'popup.js' });
  // 初期化 promise が落ち着くまで待機
  await new Promise((r) => setTimeout(r, 20));
  await ctx.restoreSnapshot(snap);
  const expected = TabKeep.restoreSummary(snap);
  check('popup.js 復元確認メッセージに restoreSummary の件数が含まれる',
    confirmText.includes('ウィンドウ: ' + expected.windows) &&
    confirmText.includes('タブ: ' + expected.tabs) &&
    confirmText.includes('開けないタブ: ' + expected.unrestorable),
    confirmText);
  check('popup.js 復元キャンセル時はウィンドウ作成を呼ばない', createdWindows.length === 0, JSON.stringify(createdWindows));
}

/* UI: popup.html の必須属性 */
const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
check('last-backup testid', html.includes('data-testid="last-backup"'));
check('feedback-link', html.includes('data-testid="feedback-link"') && html.includes('https://www.azally.jp/feedback.html'));
check('feedback 属性', /target="_blank"/.test(html) && /rel="[^"]*noopener/.test(html));

/* コントラスト比計算: footer p の文字色と body 背景色のコントラストが WCAG AA (4.5) 以上 */
function parseHexColor(hex) {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
}
function luminance(rgb) {
  const s = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
}
function contrastRatio(hex1, hex2) {
  const l1 = luminance(parseHexColor(hex1));
  const l2 = luminance(parseHexColor(hex2));
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}
const css = fs.readFileSync(path.join(root, 'popup.css'), 'utf8');
const bodyBgMatch = css.match(/body\s*\{[^}]*background:\s*(#[0-9a-fA-F]{3,6})/);
const footerColorMatch = css.match(/footer p\s*\{[^}]*color:\s*(#[0-9a-fA-F]{3,6})/);
const ratio = bodyBgMatch && footerColorMatch ? contrastRatio(footerColorMatch[1], bodyBgMatch[1]) : 0;
check('footer p のコントラスト比が 4.5 以上', ratio >= 4.5, `ratio=${ratio.toFixed(2)}`);

/* フィクスチャ追加の確認（既存 e2e が参照） */
check('page-a.html がある', fs.existsSync(path.join(here, 'page-a.html')));
check('page-b.html がある', fs.existsSync(path.join(here, 'page-b.html')));

if (failed > 0) {
  console.log('\nupdate-0.1.1: ' + failed + ' failed');
  process.exit(1);
}
console.log('\nupdate-0.1.1: all checks passed.');

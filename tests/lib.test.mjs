import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TabKeep = require('../lib.js');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok -', name);
}

const win = (tabs, id = 1) => ({ id, tabs });

/* URL 分類 */
test('classify: https は復元可能', () => {
  const c = TabKeep.classifyUrl('https://example.com/a');
  assert.equal(c.restorable, true);
  assert.equal(c.kind, 'web');
  assert.equal(c.reason, null);
});

test('classify: 主要 chrome:// と file:// と view-source:http(s) は復元可能', () => {
  for (const u of [
    'chrome://settings/',
    'chrome://history/',
    'chrome://extensions/',
    'chrome://newtab/',
    'file:///home/user/a.html',
    'view-source:https://example.com/',
  ]) {
    const c = TabKeep.classifyUrl(u);
    assert.equal(c.restorable, true, u);
    assert.equal(c.kind, 'web', u);
  }
});

test('classify: 非対応 chrome:// や安全除外スキームは理由付きで不可', () => {
  assert.equal(TabKeep.classifyUrl('chrome://quit/').restorable, false);
  assert.ok(TabKeep.classifyUrl('chrome://quit/').reason.includes('対応していません'));
  assert.ok(TabKeep.classifyUrl('devtools://devtools/bundled/inspector.html').reason.includes('対応していません'));
  assert.ok(TabKeep.classifyUrl('javascript:void(0)').reason.includes('対応していません'));
  assert.ok(TabKeep.classifyUrl('data:text/html,hi').reason.includes('対応していません'));
  assert.ok(TabKeep.classifyUrl('view-source:javascript:alert(1)').reason.includes('対応していません'));
});

test('classify: 空URLは missing で理由付き', () => {
  for (const u of ['', '   ', null, undefined]) {
    const c = TabKeep.classifyUrl(u);
    assert.equal(c.restorable, false);
    assert.equal(c.kind, 'missing');
    assert.ok(c.reason.length > 0);
  }
});

test('classify: about:blank は復元可能、それ以外の about: は非対応', () => {
  assert.equal(TabKeep.classifyUrl('about:blank').restorable, true);
  assert.equal(TabKeep.classifyUrl('about:config').restorable, false);
});

test('classify: 未知のスキームは理由付きで不可', () => {
  const c = TabKeep.classifyUrl('webcal://example.com');
  assert.equal(c.restorable, false);
  assert.ok(c.reason.includes('webcal:'));
});

/* シリアライズ */
test('serialize: ウィンドウとタブの構成を保持する', () => {
  const s = TabKeep.serializeSession([
    win([{ url: 'https://a.example/', title: 'A', pinned: true, active: false, index: 0 },
         { url: 'https://b.example/', title: 'B', active: true, index: 1 }], 1),
    win([{ url: 'https://c.example/', title: 'C', index: 0 }], 2),
  ]);
  assert.equal(s.windowCount, 2);
  assert.equal(s.tabCount, 3);
  assert.equal(s.restorableCount, 3);
  assert.equal(s.internalCount, 0);
  assert.equal(s.windows[0].tabs[0].pinned, true);
  assert.equal(s.windows[0].tabs[1].active, true);
});

test('serialize: 読み込み中タブは pendingUrl を使う', () => {
  const s = TabKeep.serializeSession([win([
    { url: '', pendingUrl: 'https://slow.example/page', title: '読み込み中', index: 0 },
    { url: 'about:blank', pendingUrl: 'https://next.example/', title: '', index: 1 },
  ])]);
  assert.equal(s.windows[0].tabs[0].url, 'https://slow.example/page');
  assert.equal(s.windows[0].tabs[0].internal, false);
  assert.equal(s.windows[0].tabs[1].url, 'https://next.example/');
});

test('serialize: index 順に並べ替える', () => {
  const s = TabKeep.serializeSession([win([
    { url: 'https://b.example/', title: 'B', index: 5 },
    { url: 'https://a.example/', title: 'A', index: 2 },
  ])]);
  assert.equal(s.windows[0].tabs[0].url, 'https://a.example/');
});

test('serialize: 非対応ページは internal フラグと理由を持つ', () => {
  const s = TabKeep.serializeSession([win([
    { url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools', index: 0 },
    { url: 'https://a.example/', title: 'A', index: 1 },
  ])]);
  assert.equal(s.internalCount, 1);
  assert.equal(s.windows[0].tabs[0].internal, true);
  assert.ok(s.windows[0].tabs[0].reason.length > 0);
  assert.equal(s.windows[0].tabs[1].internal, false);
});

test('serialize: 空タイトルは URL で補う', () => {
  const s = TabKeep.serializeSession([win([{ url: 'https://a.example/', title: '', index: 0 }])]);
  assert.equal(s.windows[0].tabs[0].title, 'https://a.example/');
});

test('serialize: タブのないウィンドウと不正な入力を落とす', () => {
  const s = TabKeep.serializeSession([win([], 1), null, { id: 3 }, win([{ url: 'https://a.example/', index: 0 }], 2)]);
  assert.equal(s.windowCount, 1);
  assert.equal(TabKeep.serializeSession(null).tabCount, 0);
  assert.equal(TabKeep.serializeSession(undefined).windowCount, 0);
});

/* 復元計画 */
test('plan: 復元可能なタブだけを開く計画にし、非対応は理由付きで skipped (active 保持)', () => {
  const s = TabKeep.serializeSession([
    win([{ url: 'https://a.example/', title: 'A', pinned: true, active: false, index: 0 },
         { url: 'chrome://settings/', title: '設定', active: true, index: 1 },
         { url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools', index: 2 }]),
    win([{ url: 'javascript:void(0)', title: 'JS', index: 0 }]),
  ]);
  const p = TabKeep.buildRestorePlan(s);
  assert.equal(p.windows.length, 1); // 全部非対応のウィンドウは作らない
  assert.equal(p.openCount, 2);
  assert.equal(p.windows[0].tabs[0].pinned, true);
  assert.equal(p.windows[0].tabs[1].active, true);
  assert.equal(p.skipCount, 2);
  assert.ok(p.skipped.every((x) => x.reason && x.reason.length > 0));
});

test('plan: 重複URLはそのまま両方残る', () => {
  const s = TabKeep.serializeSession([win([
    { url: 'https://a.example/', title: 'A1', index: 0 },
    { url: 'https://a.example/', title: 'A2', index: 1 },
  ])]);
  const p = TabKeep.buildRestorePlan(s);
  assert.equal(p.openCount, 2);
});

test('plan: 壊れたセッションでも例外を投げず理由を返す', () => {
  const p = TabKeep.buildRestorePlan(null);
  assert.equal(p.openCount, 0);
  assert.equal(p.skipCount, 1);
  assert.ok(p.skipped[0].reason.includes('壊れて'));
  const p2 = TabKeep.buildRestorePlan({ windows: [null, { tabs: [null, { url: 'https://a.example/' }] }] });
  assert.equal(p2.openCount, 1);
  assert.equal(p2.skipCount, 1);
});

/* 署名 */
test('signature: 同じ構成は同じ署名、URLやピンが変わると変わる', () => {
  const mk = (tabs) => TabKeep.serializeSession([win(tabs)]);
  const a = mk([{ url: 'https://a.example/', title: 'A', pinned: false, index: 0 }]);
  const b = mk([{ url: 'https://a.example/', title: 'タイトルだけ変化', pinned: false, index: 0 }]);
  const c = mk([{ url: 'https://a.example/', title: 'A', pinned: true, index: 0 }]);
  const d = mk([{ url: 'https://b.example/', title: 'A', pinned: false, index: 0 }]);
  assert.equal(TabKeep.sessionSignature(a), TabKeep.sessionSignature(b)); // タイトル変化は無視
  assert.notEqual(TabKeep.sessionSignature(a), TabKeep.sessionSignature(c));
  assert.notEqual(TabKeep.sessionSignature(a), TabKeep.sessionSignature(d));
});

/* ローテーション */
test('prune: 自動バックアップは最新3件、手動は残る', () => {
  const mk = (id, createdAt, auto) => ({ id, createdAt, auto, session: { windows: [] } });
  const list = [mk('m1', 100, false), mk('a1', 10, true), mk('a2', 20, true), mk('a3', 30, true), mk('a4', 40, true), mk('m2', 90, false)];
  const out = TabKeep.pruneSnapshots(list, 3);
  const autos = out.filter((s) => s.auto).map((s) => s.id);
  assert.deepEqual(autos, ['a4', 'a3', 'a2']);
  assert.ok(out.some((s) => s.id === 'm1') && out.some((s) => s.id === 'm2'));
  assert.equal(out[0].createdAt, 100); // 新しい順
});

test('prune: 自動が3件以下なら何も落とさない', () => {
  const mk = (id, createdAt, auto) => ({ id, createdAt, auto, session: { windows: [] } });
  const out = TabKeep.pruneSnapshots([mk('a1', 1, true), mk('a2', 2, true)], 3);
  assert.equal(out.length, 2);
});

/* 検索 */
test('search: タイトルとURLに部分一致 (大文字小文字を区別しない)', () => {
  const s = TabKeep.serializeSession([win([
    { url: 'https://Example.com/Docs', title: '仕様書', index: 0 },
    { url: 'https://other.example/', title: 'Example Page', index: 1 },
  ])]);
  assert.equal(TabKeep.searchTabs(s, 'example').length, 2);
  assert.equal(TabKeep.searchTabs(s, '仕様').length, 1);
  assert.equal(TabKeep.searchTabs(s, 'ない').length, 0);
  assert.equal(TabKeep.searchTabs(s, '  '), null); // 空クエリ
});

test('search: 全角クエリを NFKC で寄せて一致させる', () => {
  const s = TabKeep.serializeSession([win([{ url: 'https://a.example/', title: 'ABC テスト', index: 0 }])]);
  assert.equal(TabKeep.searchTabs(s, 'ＡＢＣ').length, 1);
});

test('searchInSnapshots: 名前一致とタブ一致を横断する', () => {
  const snap1 = TabKeep.makeSnapshot([win([{ url: 'https://a.example/', title: 'A', index: 0 }])], { name: '仕事用', createdAt: 1000, id: 's1' });
  const snap2 = TabKeep.makeSnapshot([win([{ url: 'https://b.example/', title: 'B', index: 0 }])], { name: '趣味', createdAt: 2000, id: 's2' });
  const r = TabKeep.searchInSnapshots([snap1, snap2], '仕事');
  assert.equal(r.length, 1);
  assert.equal(r[0].id, 's1');
  const r2 = TabKeep.searchInSnapshots([snap1, snap2], 'b.example');
  assert.equal(r2.length, 1);
  assert.equal(r2[0].hits.length, 1);
});

/* 名前・検証 */
test('sanitizeName: 空は日時名、空白を畳み、100文字で切る', () => {
  assert.ok(TabKeep.sanitizeName('', 1700000000000).startsWith('セッション '));
  assert.equal(TabKeep.sanitizeName('  a   b  ', 0), 'a b');
  assert.equal(TabKeep.sanitizeName('x'.repeat(150), 0).length, 100);
});

test('makeSnapshot: 形と auto フラグ', () => {
  const snap = TabKeep.makeSnapshot([win([{ url: 'https://a.example/', index: 0 }])], { createdAt: 123, auto: true, name: '' });
  assert.equal(snap.auto, true);
  assert.equal(snap.createdAt, 123);
  assert.ok(snap.id.length > 0);
  assert.equal(TabKeep.isValidSnapshot(snap), true);
  assert.equal(TabKeep.isValidSnapshot({ id: 'x' }), false);
  assert.equal(TabKeep.isValidSnapshot(null), false);
});

test('utf8ByteLength: ASCII と日本語と絵文字', () => {
  assert.equal(TabKeep.utf8ByteLength('abc'), 3);
  assert.equal(TabKeep.utf8ByteLength('あ'), 3);
  assert.equal(TabKeep.utf8ByteLength('😀'), 4);
});

/* シークレット除外 (#4) */
test('serialize: incognito ウィンドウとタブを除外する', () => {
  const s = TabKeep.serializeSession([
    { id: 1, incognito: true, tabs: [{ url: 'https://secret.example/', title: 'Secret', index: 0 }] },
    { id: 2, incognito: false, tabs: [
      { url: 'https://public.example/', title: 'Public', index: 0 },
      { url: 'https://secret-tab.example/', title: 'SecretTab', incognito: true, index: 1 },
    ] },
  ]);
  assert.equal(s.windowCount, 1);
  assert.equal(s.tabCount, 1);
  assert.equal(s.windows[0].tabs[0].url, 'https://public.example/');
});

/* null / 未知スキーマ版番号 (#6, #7) */
test('prune: null や未知の schemaVersion が混ざっても例外を投げず保持する', () => {
  const future = { schemaVersion: 99, id: 'f1', createdAt: 500, auto: true, session: { windows: [] } };
  const mk = (id, createdAt, auto) => ({ schemaVersion: 1, id, createdAt, auto, session: { windows: [] } });
  const list = [null, undefined, future, mk('a1', 10, true), mk('a2', 20, true), mk('a3', 30, true), mk('a4', 40, true)];
  const out = TabKeep.pruneSnapshots(list, 3);
  assert.ok(out.includes(null));
  assert.ok(out.includes(undefined));
  assert.ok(out.some((s) => s && s.id === 'f1'));
  assert.deepEqual(out.filter((s) => s && s.schemaVersion === 1).map((s) => s.id), ['a4', 'a3', 'a2']);
  assert.equal(TabKeep.isValidSnapshot(future), false);
  // schemaVersion 未定義の既存データは有効のまま
  assert.equal(TabKeep.isValidSnapshot(mk('legacy', 10, false)), true);
  assert.equal(TabKeep.isValidSnapshot({ id: 'legacy', createdAt: 10, session: { windows: [] } }), true);
});

/* 前回セッション保護 (#1) */
test('markLatestAutoAsPreviousSession + prune: 再起動後の自動保存4回でも前回セッションが残る', () => {
  const mk = (id, createdAt, auto, prev = false) => ({
    schemaVersion: 1, id, createdAt, auto, ...(prev ? { previousSession: true } : {}), session: { windows: [] },
  });
  let list = [mk('old-auto', 100, true)];
  const marked = TabKeep.markLatestAutoAsPreviousSession(list, 3, 3);
  assert.equal(marked.changed, true);
  list = marked.snapshots;
  for (let i = 1; i <= 4; i++) {
    list.push(mk('new-' + i, 200 + i * 10, true));
    list = TabKeep.pruneSnapshots(list, 3, 3);
  }
  assert.ok(list.some((s) => s.id === 'old-auto' && s.previousSession === true));
  assert.deepEqual(list.filter((s) => s.auto && !s.previousSession).map((s) => s.id), ['new-4', 'new-3', 'new-2']);
});

test('prune: previousSession も最大3回分を保持し、4回目で最古の前回セッションを落とす', () => {
  const mk = (id, createdAt, prev) => ({ schemaVersion: 1, id, createdAt, auto: true, previousSession: prev, session: { windows: [] } });
  const out = TabKeep.pruneSnapshots([mk('p1', 1, true), mk('p2', 2, true), mk('p3', 3, true), mk('p4', 4, true)], 3, 3);
  assert.deepEqual(out.map((s) => s.id), ['p4', 'p3', 'p2']);
});

/* 改名した自動バックアップの保護 (#5) */
test('renameSnapshot: 改名した自動バックアップは auto=false となり自動削除されない', () => {
  const mk = (id, createdAt, auto) => ({ schemaVersion: 1, id, name: '自動バックアップ', createdAt, auto, session: { windows: [] } });
  const target = mk('a1', 10, true);
  TabKeep.renameSnapshot(target, '重要');
  assert.equal(target.name, '重要');
  assert.equal(target.auto, false);
  const out = TabKeep.pruneSnapshots([target, mk('a2', 20, true), mk('a3', 30, true), mk('a4', 40, true), mk('a5', 50, true)], 3);
  assert.ok(out.some((s) => s.id === 'a1' && s.name === '重要'));
});

test('formatAutoBackupStatus: 最終確認時刻とエラー表示 (Quota ヒント含む)', () => {
  const bAt = 1797000000000;
  const cAt = 1797000600000;
  const st = TabKeep.formatAutoBackupStatus({
    lastAutoBackupAt: bAt,
    lastAutoCheckAt: cAt,
    lastAutoError: { at: cAt, message: 'QUOTA_BYTES quota exceeded' },
  });
  assert.ok(st.label.includes(TabKeep.formatDateTime(bAt)));
  assert.ok(st.label.includes('最終確認: ' + TabKeep.formatDateTime(cAt)));
  assert.ok(st.errorText.includes('自動保存に失敗しました'));
  assert.ok(st.errorText.includes('保存容量'));

  const okSt = TabKeep.formatAutoBackupStatus({ lastAutoBackupAt: bAt, lastAutoCheckAt: bAt, lastAutoError: null });
  assert.equal(okSt.errorText, '');
  assert.ok(okSt.label.includes('最終確認: ' + TabKeep.formatDateTime(bAt)));
  const noCheck = TabKeep.formatAutoBackupStatus({ lastAutoBackupAt: bAt, lastAutoError: null });
  assert.ok(!noCheck.label.includes('最終確認'));
});

test('prune: 自動保存の印が付いた壊れたデータも、件数に数えず残す (#6)', () => {
  const mk = (id, createdAt) => ({ schemaVersion: 1, id, createdAt, auto: true, session: { windows: [] } });
  const broken = { id: 'b1', auto: true, createdAt: 1, session: null };
  const out = TabKeep.pruneSnapshots([broken, mk('a1', 10), mk('a2', 20), mk('a3', 30), mk('a4', 40)], 3, 3);
  assert.ok(out.includes(broken));
  assert.deepEqual(out.filter((s) => s !== broken).map((s) => s.id), ['a4', 'a3', 'a2']);
});

test('hasTabWorthAutoSaving: 新しいタブ・空白・復元不可だけなら false (#1)', () => {
  const has = (...urls) => TabKeep.hasTabWorthAutoSaving(
    TabKeep.serializeSession([{ tabs: urls.map((url, index) => ({ url, index })) }]));
  assert.equal(has('chrome://newtab/'), false);
  assert.equal(has('chrome://newtab', 'about:blank', 'devtools://x'), false);
  assert.equal(has('chrome://newtab/', 'https://a.example/'), true);
  assert.equal(has('chrome://settings/'), true);
  assert.equal(TabKeep.hasTabWorthAutoSaving(null), false);
  assert.equal(TabKeep.hasTabWorthAutoSaving({ windows: [null, { tabs: [null] }] }), false);
});

/* ロック直列化 (#3) */
await (async () => {
  const order = [];
  await Promise.all([
    TabKeep.withSnapshotLock(async () => {
      order.push('start1');
      await new Promise((r) => setTimeout(r, 30));
      order.push('end1');
    }),
    TabKeep.withSnapshotLock(async () => {
      order.push('start2');
      order.push('end2');
    }),
  ]);
  assert.deepEqual(order, ['start1', 'end1', 'start2', 'end2']);
  passed++;
  console.log('ok - withSnapshotLock: 並行呼び出しを直列化する');
})();

console.log(`\nAll ${passed} tests passed.`);

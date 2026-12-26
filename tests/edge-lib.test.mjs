/**
 * TabKeep エッジ検証セット (改善ループ用)
 * 仕様の端を狙う: 大量タブ、重複URL、特殊文字、内部ページ混在、
 * 容量見積もり、ローテーション境界、壊れたデータ。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TabKeep = require('../lib.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok -', name);
  } catch (e) {
    failed++;
    console.log('NG -', name, '|', e.message);
  }
}

const win = (tabs, id = 1) => ({ id, tabs });
const tab = (url, extra = {}) => ({ url, title: extra.title ?? 't', pinned: !!extra.pinned, index: extra.index ?? 0 });

/* 大量タブ */
test('edge: 150タブ/10ウィンドウでも件数が一致する', () => {
  const windows = [];
  for (let w = 0; w < 10; w++) {
    const tabs = [];
    for (let i = 0; i < 15; i++) tabs.push(tab(`https://w${w}.example/p${i}`, { index: i }));
    windows.push(win(tabs, w + 1));
  }
  const s = TabKeep.serializeSession(windows);
  assert.equal(s.tabCount, 150);
  assert.equal(s.windowCount, 10);
  const p = TabKeep.buildRestorePlan(s);
  assert.equal(p.openCount, 150);
  assert.equal(p.windows.length, 10);
});

test('edge: 重複URLが5つあっても全て保持される', () => {
  const s = TabKeep.serializeSession([win([0, 1, 2, 3, 4].map((i) => tab('https://dup.example/', { index: i })))]);
  assert.equal(s.tabCount, 5);
  assert.equal(TabKeep.buildRestorePlan(s).openCount, 5);
});

test('edge: ウィンドウが1つだけ / 30ウィンドウ', () => {
  const one = TabKeep.serializeSession([win([tab('https://a.example/')])]);
  assert.equal(one.windowCount, 1);
  const many = TabKeep.serializeSession(Array.from({ length: 30 }, (_, i) => win([tab(`https://w${i}.example/`)], i + 1)));
  assert.equal(many.windowCount, 30);
  assert.equal(TabKeep.buildRestorePlan(many).windows.length, 30);
});

/* 特殊なタブ */
test('edge: URLもタイトルも無いタブは missing として理由が付く', () => {
  const s = TabKeep.serializeSession([win([{ index: 0 }])]);
  const t = s.windows[0].tabs[0];
  assert.equal(t.internal, true);
  assert.ok(t.reason.includes('取得できませんでした'));
  assert.equal(t.title, '(タイトルなし)');
});

test('edge: 特殊文字タイトル (絵文字・引用符・タグ・改行) をそのまま保持する', () => {
  const title = '😀 "引用" <script>alert(1)</script>\n改行あり';
  const s = TabKeep.serializeSession([win([tab('https://a.example/', { title })])]);
  assert.equal(s.windows[0].tabs[0].title, title);
});

test('edge: 非対応ページが全スキーム混在しても全て理由付きで skipped', () => {
  const urls = ['chrome://quit/', 'chrome-extension://abc/popup.html', 'devtools://x', 'view-source:javascript:alert(1)',
    'about:config', 'data:text/html,hi', 'javascript:void(0)', 'blob:https://example.com/123', 'edge://settings/'];
  const s = TabKeep.serializeSession([win(urls.map((u, i) => tab(u, { index: i })))]);
  assert.equal(s.internalCount, urls.length);
  const p = TabKeep.buildRestorePlan(s);
  assert.equal(p.openCount, 0);
  assert.equal(p.skipCount, urls.length);
  assert.ok(p.skipped.every((x) => x.reason && x.reason.length > 0));
  // 理由はスキームごとに具体性がある (全て同じ文ではない)
  assert.ok(new Set(p.skipped.map((x) => x.reason)).size >= 4);
});

test('edge: about:blank と https は混在しても開く側に入る', () => {
  const s = TabKeep.serializeSession([win([tab('about:blank', { index: 0 }), tab('https://a.example/', { index: 1 })])]);
  const p = TabKeep.buildRestorePlan(s);
  assert.equal(p.openCount, 2);
});

/* 容量 */
test('edge: 長大タイトル (10000文字) でもバイト数が Buffer と一致する', () => {
  const title = 'あ'.repeat(10000) + '😀'.repeat(100);
  const snap = TabKeep.makeSnapshot([win([tab('https://a.example/', { title })])], { createdAt: 1, id: 'big' });
  const expected = Buffer.byteLength(JSON.stringify(snap), 'utf8');
  assert.equal(TabKeep.snapshotBytes(snap), expected);
  assert.ok(expected > 30000);
});

test('edge: 150タブのスナップショット容量が見積もれる', () => {
  const tabs = Array.from({ length: 150 }, (_, i) => tab(`https://example.com/articles/${i}`, { title: `記事 ${i}`, index: i }));
  const snap = TabKeep.makeSnapshot([win(tabs)], { createdAt: 1, id: 'many' });
  const bytes = TabKeep.snapshotBytes(snap);
  assert.equal(bytes, Buffer.byteLength(JSON.stringify(snap), 'utf8'));
});

/* ローテーション境界 */
const mk = (id, createdAt, auto) => ({ id, createdAt, auto, session: { windows: [] } });

test('edge: 自動がちょうど3件なら落ちない、4件目で最古が落ちる', () => {
  const three = TabKeep.pruneSnapshots([mk('a1', 1, true), mk('a2', 2, true), mk('a3', 3, true)], 3);
  assert.equal(three.length, 3);
  const four = TabKeep.pruneSnapshots([mk('a1', 1, true), mk('a2', 2, true), mk('a3', 3, true), mk('a4', 4, true)], 3);
  assert.deepEqual(four.map((s) => s.id), ['a4', 'a3', 'a2']);
});

test('edge: 手動が自動より新しくても手動は落ちず、自動だけが3件に絞られる', () => {
  const list = [mk('a1', 10, true), mk('a2', 20, true), mk('a3', 30, true), mk('a4', 40, true), mk('m1', 999, false)];
  const out = TabKeep.pruneSnapshots(list, 3);
  assert.ok(out.some((s) => s.id === 'm1'));
  assert.equal(out.filter((s) => s.auto).length, 3);
});

test('edge: maxAuto=0 で自動は全て落ちる / 同時刻の自動が4件でも3件になる', () => {
  assert.equal(TabKeep.pruneSnapshots([mk('a1', 1, true), mk('m1', 2, false)], 0).length, 1);
  const ties = TabKeep.pruneSnapshots([mk('a1', 5, true), mk('a2', 5, true), mk('a3', 5, true), mk('a4', 5, true)], 3);
  assert.equal(ties.length, 3);
});

test('edge: prune は入力配列を変更しない', () => {
  const list = [mk('a1', 1, true), mk('a2', 2, true), mk('a3', 3, true), mk('a4', 4, true)];
  TabKeep.pruneSnapshots(list, 3);
  assert.equal(list.length, 4);
  assert.equal(list[0].id, 'a1');
});

/* 署名 */
test('edge: 同じタブ集合でもウィンドウの分け方が違えば署名が変わる', () => {
  const a = TabKeep.serializeSession([win([tab('https://a.example/', { index: 0 }), tab('https://b.example/', { index: 1 })])]);
  const b = TabKeep.serializeSession([win([tab('https://a.example/')], 1), win([tab('https://b.example/')], 2)]);
  assert.notEqual(TabKeep.sessionSignature(a), TabKeep.sessionSignature(b));
});

test('edge: タブの並び替えで署名が変わる', () => {
  const a = TabKeep.serializeSession([win([tab('https://a.example/', { index: 0 }), tab('https://b.example/', { index: 1 })])]);
  const b = TabKeep.serializeSession([win([tab('https://b.example/', { index: 0 }), tab('https://a.example/', { index: 1 })])]);
  assert.notEqual(TabKeep.sessionSignature(a), TabKeep.sessionSignature(b));
});

/* 検索の端 */
test('edge: 正規表現の特殊文字を含むクエリでも例外なく検索できる', () => {
  const s = TabKeep.serializeSession([win([tab('https://a.example/?q=a+b', { title: 'C++ (入門)' })])]);
  assert.equal(TabKeep.searchTabs(s, 'a+b').length, 1);
  assert.equal(TabKeep.searchTabs(s, 'C++ (入門)').length, 1);
  assert.equal(TabKeep.searchTabs(s, '[').length, 0);
});

test('edge: 壊れたスナップショットが混ざっても横断検索が例外を投げない', () => {
  const good = TabKeep.makeSnapshot([win([tab('https://a.example/', { title: 'A' })])], { createdAt: 1, id: 'g' });
  const results = TabKeep.searchInSnapshots([null, { id: 'bad', name: '壊', session: null }, good], 'a.example');
  assert.equal(results.length, 1);
  assert.equal(results[0].id, 'g');
});

/* 名前の端 */
test('edge: 名前が空白と改行だけなら既定名になる / ちょうど100文字は切られない', () => {
  assert.ok(TabKeep.sanitizeName(' \n\t ', 1700000000000).startsWith('セッション '));
  const n = 'あ'.repeat(100);
  assert.equal(TabKeep.sanitizeName(n, 0), n);
});

/* 壊れたデータ */
test('edge: 復元計画: タブの url が数値や欠落でも例外を投げない', () => {
  const p = TabKeep.buildRestorePlan({ windows: [{ tabs: [{ url: 12345 }, { title: 'x' }, { url: 'https://ok.example/' }] }] });
  assert.equal(p.openCount, 1);
  assert.equal(p.skipCount, 2);
  assert.ok(p.skipped.every((x) => x.reason));
});

test('edge: serialize: tabs 配列に null が混ざっても落ちず missing として数える', () => {
  const s = TabKeep.serializeSession([win([null, tab('https://a.example/', { index: 1 })])]);
  assert.equal(s.tabCount, 2);
  assert.equal(s.internalCount, 1);
});

test('edge: タブ0件のスナップショットは tabCount 0 で作れる', () => {
  const snap = TabKeep.makeSnapshot([], { createdAt: 1, id: 'empty' });
  assert.equal(snap.session.tabCount, 0);
  assert.equal(TabKeep.isValidSnapshot(snap), true);
  const p = TabKeep.buildRestorePlan(snap.session);
  assert.equal(p.openCount, 0);
  assert.equal(p.skipCount, 0);
});

console.log(`\nedge-lib: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

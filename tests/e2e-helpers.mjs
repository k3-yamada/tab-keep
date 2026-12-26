/**
 * TabKeep E2E 共通ヘルパー
 * - Chromium バイナリ探索 (PLAYWRIGHT_BROWSERS_PATH / ~/.cache/ms-playwright / /opt/ms-playwright)
 * - CDP 接続・待機ヘルパー
 * - manifest.json の name を照合して TabKeep 本体の service worker を特定する
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChrome() {
  const candidates = [process.env.CHROME_BIN].filter(Boolean);
  const pwRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/opt/ms-playwright',
  ].filter(Boolean);
  for (const pwRoot of pwRoots) {
    if (!fs.existsSync(pwRoot)) continue;
    for (const d of fs.readdirSync(pwRoot).sort().reverse()) {
      if (/^chromium-\d+$/.test(d)) {
        candidates.push(path.join(pwRoot, d, 'chrome-linux64', 'chrome'));
        candidates.push(path.join(pwRoot, d, 'chrome-linux', 'chrome'));
      }
    }
  }
  candidates.push('/opt/meta-chromium/chrome', 'chromium', 'google-chrome');
  for (const c of candidates) {
    if (c.includes('/') && fs.existsSync(c)) return c;
  }
  return 'chromium';
}

/** 拡張を読み込んだ headless Chromium を起動する。標準エラーは失敗時の診断用に末尾だけ保持する */
export function launchChrome({ port, profile, extension, args = [] }) {
  const proc = spawn(findChrome(), [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
    ...args,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderrTail = '';
  proc.stderr.on('data', (d) => { proc.stderrTail = (proc.stderrTail + d).slice(-4000); });
  proc.on('error', (e) => { proc.stderrTail += String(e); });
  return proc;
}

/** Chromium の終了を待つ。待たずにプロファイルを消すと ENOTEMPTY になることがある */
export async function stopChrome(proc) {
  if (proc.exitCode === null && proc.signalCode === null) {
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      if (!proc.kill('SIGKILL')) resolve();
    });
  }
}

/**
 * 一時フォルダを消す。本体の終了後も子プロセスが少しの間書き込むことがあるため、間を空けて再試行する。
 * 消せなくても検査結果には影響しないので、警告だけを出す。
 */
export async function removeDir(dir) {
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch { await sleep(200); }
  }
  console.warn('一時フォルダを削除できませんでした: ' + dir);
}

/** 拡張を検出できなかったときの診断情報を出力する */
export async function printLoadDiagnostics(port, proc) {
  const read = (p) => fetch(`http://127.0.0.1:${port}/json/${p}`).then((r) => r.json()).catch((e) => String(e));
  const version = await read('version');
  const targets = await read('list');
  console.log('診断: 実行ファイル =', proc.spawnfile);
  console.log('診断: browser =', version && version.Browser);
  console.log('診断: targets =', JSON.stringify(Array.isArray(targets) ? targets.map((t) => [t.type, t.url]) : targets));
  console.log('診断: exitCode =', proc.exitCode, 'signal =', proc.signalCode);
  console.log('診断: stderr 末尾 =\n' + proc.stderrTail);
}

export async function waitJson(url, tries = 150) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch { /* 起動待ち */ }
    await sleep(200);
  }
  throw new Error('DevTools エンドポイントに接続できません: ' + url);
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error('ページ内評価エラー: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
    }
    return r.result.value;
  }
}

export async function connectWs(wsUrl, { enablePage = false } = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  if (enablePage) await cdp.send('Page.enable');
  return { cdp, ws };
}

export async function connectNew(port, url, options) {
  const created = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json());
  return connectWs(created.webSocketDebuggerUrl, options);
}

export async function waitFor(cdp, expr, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await cdp.evaluate(expr)) return true;
    } catch { /* DOM 遷移中などは未成立として待つ */ }
    await sleep(200);
  }
  return false;
}

/**
 * 起動中の拡張 service worker のうち、manifest.name が expectedName に一致するものを返す。
 * 見つからない場合は { extId: null, swTarget: null } を返す。
 */
export async function findTabKeepExtension(port, expectedName, tries = 150) {
  const nonMatching = new Set();
  for (let i = 0; i < tries; i++) {
    const targets = await waitJson(`http://127.0.0.1:${port}/json/list`);
    const workers = targets.filter((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    for (const swTarget of workers) {
      if (nonMatching.has(swTarget.url)) continue;
      let conn = null;
      try {
        conn = await connectWs(swTarget.webSocketDebuggerUrl);
        const name = await conn.cdp.evaluate('chrome.runtime.getManifest().name');
        if (name === expectedName) {
          return { extId: swTarget.url.split('/')[2], swTarget };
        }
        nonMatching.add(swTarget.url);
      } catch {
        // service worker 起動直後の一時失敗は次のリトライで再確認する
      } finally {
        if (conn) conn.ws.close();
      }
    }
    await sleep(200);
  }
  return { extId: null, swTarget: null };
}

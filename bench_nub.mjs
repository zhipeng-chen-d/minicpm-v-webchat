// n_ubatch 悬崖复现：同一句 912 字提示词，测首字。
// 每次只跑一档，全新 Chrome 上下文 + 全新页面 + 重新加载模型，避免 prefix cache 和 GPU 锁干扰。
// 用法: node bench_nub.mjs 512

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9333);
const APP = process.env.APP || 'http://localhost:8792';
const PROFILE = `C:/Users/74581/AppData/Local/Temp/nubbench-${PORT}`;

const nub = Number(process.argv[2]);
if (!Number.isFinite(nub)) throw new Error('用法: node bench_nub.mjs <n_ubatch> [字数]');
const CHARS = Number(process.argv[3]) || 912;

const UNIT = '夏天傍晚的风穿过走廊，把窗帘吹得鼓起来。我坐在桌前，把今天读过的材料重新摊开，想找出那组数字对不上的原因。';
const PROMPT = UNIT.repeat(Math.ceil(CHARS / UNIT.length)).slice(0, CHARS);

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
log(`prompt 长度 ${PROMPT.length}（单元 ${UNIT.length}）`);

async function httpJson(path) {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`);
  return r.json();
}

let chrome;

class Session {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async attach(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const s = new Session(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && s.pending.has(m.id)) {
        const { res, rej } = s.pending.get(m.id);
        s.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
    return s;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { } }
}

async function waitFor(page, expr, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await page.eval(expr)) return true; } catch { }
    await sleep(1000);
  }
  throw new Error(`等不到 ${label}（${Math.round((Date.now() - start) / 1000)}s）`);
}

(async () => {
  const PROFILE = `C:/Users/74581/AppData/Local/Temp/nubbench-${PORT}-${nub}-${CHARS}-${Date.now()}`;
  chrome = spawn(CHROME, [
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', '--enable-unsafe-webgpu',
    '--window-size=900,700', 'about:blank',
  ], { stdio: 'ignore' });

  for (let i = 0; i < 80; i++) {
    try { await httpJson('/json/version'); break; } catch { await sleep(250); }
  }
  log('chrome 就绪');

  const browser = await Session.attach((await httpJson('/json/version')).webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: `${APP}/?nb=2048&nub=${nub}` });
  await sleep(800);
  const list = await httpJson('/json/list');
  const tab = list.find(x => x.id === targetId);
  const page = await Session.attach(tab.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  log(`打开页面 nub=${nub}`);

  await waitFor(page, `!!document.querySelector('#btnStart')`, 30000, '#btnStart');
  await page.eval(`document.querySelector('#btnStart').click()`);
  log('点击加载模型');

  await waitFor(page, `(() => {
    const st = window.__omni && window.__omni.state;
    return !!(st && st.ready);
  })()`, 300000, '模型 ready');
  const backend = await page.eval(`window.__omni.state.backend`);
  log(`模型就绪 backend=${backend}`);

  // 填 prompt，确认发送按钮真的被启用（否则点 submit 是空操作）
  // 字符串在页面内构造，避免长字面量经 CDP 传输后被改写
  const diag = await page.eval(`(() => {
    const ta = document.querySelector('#prompt');
    ta.value = ${JSON.stringify(UNIT)}.repeat(${Math.ceil(CHARS / UNIT.length)}).slice(0, ${CHARS});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = document.querySelector('#sendBtn');
    return { len: ta.value.length, disabled: btn.disabled, status: document.querySelector('#statusText').textContent };
  })()`);
  log('填入 prompt:', JSON.stringify(diag));
  if (diag.disabled) throw new Error('发送按钮仍是 disabled，拒绝发送');
  if (diag.len !== CHARS) throw new Error('prompt 长度不对: ' + diag.len);

  await sleep(200);
  // 记录发送前的气泡数：必须等到「新」气泡出现，否则会读到上一次运行残留的旧统计
  const beforeCount = await page.eval(`document.querySelectorAll('.msg-stat').length`);
  await page.eval(`document.querySelector('#composer').requestSubmit()`);
  log('已提交（发送前已有统计气泡 ' + beforeCount + ' 个）');

  await waitFor(page, `document.querySelectorAll('.msg-stat').length > ${beforeCount} && [...document.querySelectorAll('.msg-stat')].some(x => /首字|总 /.test(x.textContent))`, 300000, '新气泡的 .msg-stat');
  const stat = await page.eval(`(() => {
    const s = [...document.querySelectorAll('.msg-stat')].filter(x => /首字|总 /.test(x.textContent));
    return s.length ? s[s.length - 1].textContent.trim() : '';
  })()`);
  log('结果: ' + stat);

  const tail = await page.eval(`(window.__omniLogs||[]).filter(l=>/sched_reserve:|reserve_compute_meta:/.test(l)).slice(-6).join(' | ')`);
  log('日志: ' + tail);

  console.log(`RESULT nub=${nub} backend=${backend} ${stat}`);
  page.close();
  await browser.send('Target.closeTarget', { targetId });
  browser.close();
  try { chrome.kill(); } catch { }
  process.exit(0);
})().catch(async (e) => {
  console.log('FAILED: ' + e.message);
  try { chrome.kill(); } catch { }
  process.exit(1);
});

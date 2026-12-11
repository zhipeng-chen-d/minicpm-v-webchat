// 3 次中位重测：每轮全新 profile + 重新加载模型，单次测量，避免 prefix cache 污染。
// 用法: node bench_median.mjs <scenario> <rep>
//   scenario: text912 | text1856 | noimg | img448 | img1024
// 额外查询参数用 EXTRA 环境变量传入，例如 EXTRA="&mmproj=cpu"
//
// 注意两个坑（都踩过）：
//   1. 判断图片是否附上不能找 .thumb img —— 待发送附件是 #chips 里的 background-image；
//   2. probe() 要取它「返回」的毫秒数，不能量外层 wall clock（会多出约 300 ms 的 CDP 往返）。
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9341);
const APP = process.env.APP || 'http://localhost:8792';
const EXTRA = process.env.EXTRA || '';

const scenario = process.argv[2] || 'text912';
const rep = Number(process.argv[3] || 1);

const UNIT = '夏天傍晚的风穿过走廊，把窗帘吹得鼓起来。我坐在桌前，把今天读过的材料重新摊开，想找出那组数字对不上的原因。';
const CHARS = scenario === 'text1856' ? 1856 : 912;
const IMAGE = process.env.IMG || (scenario === 'img1024'
  ? 'C:\\Users\\74581\\AppData\\Local\\Temp\\img1024.png'
  : 'C:\\Users\\74581\\AppData\\Local\\Temp\\img448.png');

const t0 = Date.now();
const log = (...a) => console.error(`[r${rep} ${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const httpJson = async (p) => (await fetch(`http://127.0.0.1:${PORT}${p}`)).json();

let chrome;

class Sess {
  constructor(ws) { this.ws = ws; this.id = 0; this.p = new Map(); }
  static async attach(u) {
    const ws = new WebSocket(u);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    const s = new Sess(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && s.p.has(m.id)) {
        const { r, j } = s.p.get(m.id);
        s.p.delete(m.id);
        m.error ? j(new Error(JSON.stringify(m.error))) : r(m.result);
      }
    };
    return s;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((r, j) => {
      this.p.set(id, { r, j });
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

async function waitFor(page, expr, ms, label) {
  const s = Date.now();
  while (Date.now() - s < ms) {
    try { if (await page.eval(expr)) return true; } catch { }
    await sleep(1000);
  }
  throw new Error(`等不到 ${label}`);
}
(async () => {
  // PROFILE_DIR 可覆盖：传同一个目录跑两次，就能看出「HTTP 缓存命中后重新加载」快多少
  const PROFILE = process.env.PROFILE_DIR || `C:/Users/74581/AppData/Local/Temp/median-${scenario}-${rep}-${Date.now()}`;
  chrome = spawn(CHROME, [
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', '--enable-unsafe-webgpu',
    '--window-size=900,700', 'about:blank',
  ], { stdio: 'ignore' });

  for (let i = 0; i < 80; i++) {
    try { await httpJson('/json/version'); break; } catch { await sleep(250); }
  }

  const browser = await Sess.attach((await httpJson('/json/version')).webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', {
    url: `${APP}/?nb=2048&nub=256${EXTRA}`,
  });
  await sleep(800);
  const page = await Sess.attach(
    (await httpJson('/json/list')).find(x => x.id === targetId).webSocketDebuggerUrl,
  );
  await page.send('Runtime.enable');

  // MM 可指定图片长边设置（0/448/896）。设置存在 localStorage，所以在导航到正式 URL
  // 之前先落到同源页面上写进去，再导航过去——否则会读到默认值。
  if (process.env.MM !== undefined) {
    await page.send('Page.enable');
    await page.eval(`localStorage.setItem('wllama.imageSize', ${JSON.stringify(process.env.MM)})`);
    await page.send('Page.navigate', { url: `${APP}/?nb=2048&nub=256${EXTRA}` });
    await sleep(1200);
  }

  await waitFor(page, `!!document.querySelector('#btnStart')`, 30000, '#btnStart');
  const loadStart = Date.now();
  await page.eval(`document.querySelector('#btnStart').click()`);
  await waitFor(page, `!!(window.__omni && window.__omni.state.ready)`, 300000, 'ready');
  const loadMs = Date.now() - loadStart;
  const backend = await page.eval(`window.__omni.state.backend`);

  // probe() 取「返回」的毫秒数（内部自测值），不是外层 wall clock
  const probe = await page.eval(`(async () => {
    const v = await window.__omni.probe();
    return typeof v === 'number' ? Math.round(v) : v;
  })()`);
  log(`就绪 backend=${backend} 加载 ${(loadMs / 1000).toFixed(1)}s probe=${probe}ms extra="${EXTRA}"`);

  const hasImage = scenario.startsWith('img');
  const shortPrompt = hasImage || scenario === 'noimg';

  // 看图场景：把图片塞进隐藏 input，再等 #chips 里的附件出现
  if (hasImage) {
    await page.send('DOM.enable');
    const { root } = await page.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' });
    if (!nodeId) throw new Error('找不到 #file');
    await page.send('DOM.setFileInputFiles', { nodeId, files: [IMAGE] });
    await waitFor(page, `(() => {
      const c = document.querySelector('#chips');
      return !!(c && !c.hidden && c.querySelector('.att'));
    })()`, 20000, '附件出现');
    log('图片已附加');
  }
  const promptText = shortPrompt ? '描述这张图。' : null;
  const diag = await page.eval(promptText
    ? `(() => {
        const ta = document.querySelector('#prompt');
        ta.value = ${JSON.stringify(promptText)};
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return { len: ta.value.length, disabled: document.querySelector('#sendBtn').disabled };
      })()`
    : `(() => {
        const ta = document.querySelector('#prompt');
        ta.value = ${JSON.stringify(UNIT)}.repeat(${Math.ceil(CHARS / UNIT.length)}).slice(0, ${CHARS});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return { len: ta.value.length, disabled: document.querySelector('#sendBtn').disabled };
      })()`);
  if (diag.disabled) throw new Error('发送按钮 disabled');
  if (diag.len !== (promptText ? promptText.length : CHARS)) throw new Error('prompt 长度 ' + diag.len);

  await sleep(200);
  const beforeCount = await page.eval(`document.querySelectorAll('.msg-stat').length`);
  await page.eval(`document.querySelector('#composer').requestSubmit()`);

  // 必须等到「新」气泡出现，否则读到的是上次残留的旧统计
  await waitFor(page, `document.querySelectorAll('.msg-stat').length > ${beforeCount}`, 300000, '新统计气泡');
  const m = await page.eval(`(() => {
    const s = [...document.querySelectorAll('.msg-stat')];
    const txt = s[s.length - 1].textContent.trim();
    const art = document.querySelectorAll('article.msg-ai');
    const body = art.length ? art[art.length - 1].querySelector('.content') : null;
    return { txt, answer: body ? body.innerText.trim().length : 0 };
  })()`);

  const num = (re) => { const x = m.txt.match(re); return x ? Number(x[1]) : null; };
  const ttft = num(/首字\s*([\d.]+)\s*s/);
  const total = num(/总\s*([\d.]+)\s*s/);
  const decode = (ttft !== null && total !== null && m.answer > 0 && total > ttft)
    ? +(m.answer / (total - ttft)).toFixed(1)
    : null;

  console.log(JSON.stringify({
    scenario, rep, extra: EXTRA, backend, loadMs, probe, ttft, total, answer: m.answer, decode, stat: m.txt,
  }));

  page.close();
  try { await browser.send('Target.closeTarget', { targetId }); } catch { }
  browser.close();
  try { chrome.kill(); } catch { }
  process.exit(0);

})().catch((e) => {
  console.log(JSON.stringify({ scenario, rep, extra: EXTRA, error: String(e.message || e) }));
  try { chrome.kill(); } catch { }
  process.exit(1);
});


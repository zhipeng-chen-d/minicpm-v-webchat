// 多标签页干扰实验：分清「占显存」和「占算力」各能拖慢多少。
//
// 关键设计：在同一轮里先测基线、再开干扰页测一次。两次之间只差那个干扰页，
// 机器漂移被消掉；跨轮只比「基线 → 加干扰」的比值。
//
// 判据用 probe()：它内部 cache_prompt:false、固定 '1+1='、只取 1 token，
// 不受 prefix cache 影响，是这里最干净的量。
//
// 用法: node bench_multitab.mjs <基线|alloc489|alloc978|compute|compute489> <rep> [tabs]
import { spawn, execSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9351);
const APP = process.env.APP || 'http://localhost:8792';

const mode = process.argv[2] || '基线';
const rep = Number(process.argv[3] || 1);
const TABS = Number(process.argv[4] || 1);

const util = () => {
  try {
    return Number(String(execSync(
      'nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits', { encoding: 'utf8' },
    )).trim().split('\n')[0]);
  } catch { return -1; }
};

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
    await sleep(500);
  }
  throw new Error(`等不到 ${label}`);
}

// probe() 取它「返回」的毫秒数，不是外层 wall clock（后者含 CDP 往返，多约 300 ms）
const probe = (page) => page.eval(`(async () => {
  const v = await window.__omni.probe();
  return typeof v === 'number' ? Math.round(v) : -1;
})()`);

// 报告里那个 8.42 s 是「917 字预填充的首字」，不是 probe。所以还要发真提示词去量。
// 两次测量必须用**不同文本**：应用开了 cache_prompt，同一句话第二次会命中前缀缓存
// 直接变快，那样量到的就不是预填充了。
const UNIT_A = '夏天傍晚的风穿过走廊，把窗帘吹得鼓起来。我坐在桌前，把今天读过的材料重新摊开，想找出那组数字对不上的原因。';
const UNIT_B = '清晨的雾还没散，厂房的灯一盏盏亮起来。我把上一轮跑出来的曲线叠在新数据上，发现两条线的拐点根本不在同一个位置。';

async function ttft912(page, unit, chars = 912) {
  const before = await page.eval(`document.querySelectorAll('.msg-stat').length`);
  const ok = await page.eval(`(() => {
    const ta = document.querySelector('#prompt');
    ta.value = ${JSON.stringify(unit)}.repeat(${Math.ceil(chars / unit.length)}).slice(0, ${chars});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const b = document.querySelector('#sendBtn');
    if (b.disabled) return false;
    document.querySelector('#composer').requestSubmit();
    return true;
  })()`);
  if (!ok) throw new Error('发送按钮 disabled');
  await waitFor(page, `document.querySelectorAll('.msg-stat').length > ${before}`, 300000, '新气泡');
  const txt = await page.eval(`(() => {
    const s = [...document.querySelectorAll('.msg-stat')];
    return s[s.length - 1].textContent.trim();
  })()`);
  const m = txt.match(/首字\s*([\d.]+)\s*s/);
  return m ? Number(m[1]) : null;
}

(async () => {
  const PROFILE = `C:/Users/74581/AppData/Local/Temp/multitab-${rep}-${Date.now()}`;
  chrome = spawn(CHROME, [
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', '--enable-unsafe-webgpu',
    '--window-size=900,700', 'about:blank',
  ], { stdio: 'ignore' });

  for (let i = 0; i < 80; i++) {
    try { await httpJson('/json/version'); break; } catch { await sleep(250); }
  }

  const browser = await Sess.attach((await httpJson('/json/version')).webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: `${APP}/?nb=2048&nub=256` });
  await sleep(800);
  const page = await Sess.attach(
    (await httpJson('/json/list')).find(x => x.id === targetId).webSocketDebuggerUrl,
  );
  await page.send('Runtime.enable');

  await waitFor(page, `!!document.querySelector('#btnStart')`, 30000, '#btnStart');
  await page.eval(`document.querySelector('#btnStart').click()`);
  await waitFor(page, `!!(window.__omni && window.__omni.state.ready)`, 300000, 'ready');
  const backend = await page.eval(`window.__omni.state.backend`);

  // 基线：同一实例内的干净读数（probe + 917 字首字）
  await probe(page);                       // 第一遍含着色器预热，丢掉
  const base = [];
  for (let i = 0; i < 3; i++) { base.push(await probe(page)); await sleep(300); }
  const baseMed = [...base].sort((a, b) => a - b)[1];
  const utilBase = util();

  // 预填充基线：用文本 A
  const ttftBase = await ttft912(page, UNIT_A);
  log(`基线 probe=${base.join('/')} 中位 ${baseMed} ms，917 字首字 ${ttftBase} s，GPU ${utilBase}%`);
  // 按模式开干扰页
  const plan = {
    基线:      { url: null,            label: '无干扰' },
    alloc489:  { url: 'hog.html?mode=alloc&mb=489',   label: '只占显存 489 MB' },
    alloc978:  { url: 'hog.html?mode=alloc&mb=978',   label: '只占显存 978 MB' },
    compute:   { url: 'hog.html?mode=compute&mb=0',   label: '只占算力（FMA）' },
    compute489:{ url: 'hog.html?mode=compute&mb=489', label: '算力 + 489 MB' },
    bandwidth: { url: 'hog.html?mode=bandwidth&mb=0', label: '只占带宽 512 MB' },
    bandwidth1g:{ url: 'hog.html?mode=bandwidth&mb=0&bwmb=1024', label: '只占带宽 1 GB' },
  }[mode];
  if (!plan) throw new Error('未知模式: ' + mode);

  const hogTabs = [];
  if (plan.url) {
    for (let i = 0; i < TABS; i++) {
      const { targetId: hid } = await browser.send('Target.createTarget', { url: `${APP}/${plan.url}` });
      await sleep(600);
      const info = (await httpJson('/json/list')).find(x => x.id === hid);
      const hp = await Sess.attach(info.webSocketDebuggerUrl);
      await hp.send('Runtime.enable');
      await waitFor(hp, `!!(window.__hog && window.__hog.ready) || !!(window.__hog && window.__hog.err)`, 30000, 'hog ready');
      const st = await hp.eval(`({ ready: window.__hog.ready, err: window.__hog.err, mb: window.__hog.allocatedMB })`);
      if (st.err) throw new Error('干扰页出错: ' + st.err);
      hogTabs.push({ hp, hid, st });
      log(`干扰页 ${i + 1}/${TABS} 就绪：${plan.label}，实际分配 ${st.mb} MB`);
    }
    // 等它进入稳态（尤其算力模式，队列需要时间堆积）
    await sleep(3000);
  }

  const withHog = [];
  for (let i = 0; i < 3; i++) { withHog.push(await probe(page)); await sleep(300); }
  const withMed = [...withHog].sort((a, b) => a - b)[1];
  const utilHog = util();

  // 预填充测量：用文本 B（与基线不同，避免前缀缓存）
  const ttftHog = await ttft912(page, UNIT_B);

  const ratio = baseMed > 0 ? +(withMed / baseMed).toFixed(2) : null;
  const ttftRatio = (ttftBase && ttftHog) ? +(ttftHog / ttftBase).toFixed(2) : null;
  log(`加干扰后 probe=${withHog.join('/')} 中位 ${withMed} ms，917 字首字 ${ttftHog} s，GPU ${utilHog}%`);

  console.log(JSON.stringify({
    mode, rep, tabs: plan.url ? TABS : 0, label: plan.label,
    backend, base: baseMed, with: withMed, ratio,
    ttftBase, ttftHog, ttftRatio,
    baseAll: base, withAll: withHog, utilBase, utilHog,
    hogMB: hogTabs.reduce((s, h) => s + (h.st.mb || 0), 0),
  }));

  for (const h of hogTabs) { try { await browser.send('Target.closeTarget', { targetId: h.hid }); } catch { } h.hp.close(); }
  page.close();
  try { await browser.send('Target.closeTarget', { targetId }); } catch { }
  browser.close();
  try { chrome.kill(); } catch { }
  process.exit(0);

})().catch((e) => {
  console.log(JSON.stringify({ mode, rep, tabs: TABS, error: String(e.message || e) }));
  try { chrome.kill(); } catch { }
  process.exit(1);
});


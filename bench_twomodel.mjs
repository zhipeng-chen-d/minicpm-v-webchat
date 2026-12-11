// 两份真模型同时推理 —— 补上「合成干扰」之外唯一的空白。
//
// 应用用 navigator.locks 做互斥，而 Web Locks 是「同 profile 内」的，所以两个
// **独立 profile**（两个 Chrome 进程）天然绕过它，能同时加载两份真模型。
//
// 量四组 probe()：
//   1) 只有 A 加载（单模型基线）
//   2) A、B 都加载完但都空闲（两份模型只是占着显存）
//   3) B 正在推理时测 A（真实算力争抢）
// 并记录两边 deviceLost、显存占用。
//
// 用法: node bench_twomodel.mjs [rep]
import { spawn, execSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const APP = process.env.APP || 'http://localhost:8792';
const PORT_A = 9361, PORT_B = 9362;
const rep = Number(process.argv[2] || 1);

const t0 = Date.now();
const log = (...a) => console.error(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

const vram = () => {
  try {
    const s = execSync(
      'nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv,noheader,nounits',
      { encoding: 'utf8' },
    ).trim().split('\n')[0].split(',').map(x => Number(x.trim()));
    return { usedMB: s[0], util: s[1] };
  } catch { return { usedMB: -1, util: -1 }; }
};

const procs = [];
const httpJson = async (port, p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();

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
  let last;
  while (Date.now() - s < ms) {
    try { last = await page.eval(expr); if (last) return last; } catch (e) { last = String(e.message); }
    await sleep(700);
  }
  throw new Error(`等不到 ${label}（最后读数: ${JSON.stringify(last)}）`);
}

const probe = (page) => page.eval(`(async () => {
  const v = await window.__omni.probe();
  return typeof v === 'number' ? Math.round(v) : -1;
})()`);

const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

// 起一个独立 profile 的 Chrome，返回 { proc, page, port }
async function launch(tag, port) {
  const profile = `C:/Users/74581/AppData/Local/Temp/two-${tag}-${rep}-${Date.now()}`;
  const proc = spawn(CHROME, [
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--enable-unsafe-webgpu',
    '--window-size=800,600', 'about:blank',
  ], { stdio: 'ignore' });
  procs.push(proc);

  for (let i = 0; i < 80; i++) {
    try { await httpJson(port, '/json/version'); break; } catch { await sleep(250); }
  }
  const browser = await Sess.attach((await httpJson(port, '/json/version')).webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: `${APP}/?nb=2048&nub=256` });
  await sleep(800);
  const page = await Sess.attach(
    (await httpJson(port, '/json/list')).find(x => x.id === targetId).webSocketDebuggerUrl,
  );
  await page.send('Runtime.enable');
  return { proc, page, browser };
}

async function loadModel(page, tag) {
  await waitFor(page, `!!document.querySelector('#btnStart')`, 30000, `${tag} #btnStart`);
  await page.eval(`document.querySelector('#btnStart').click()`);
  await waitFor(page, `!!(window.__omni && window.__omni.state.ready)`, 300000, `${tag} ready`);
  return page.eval(`window.__omni.state`);
}
(async () => {
  const out = { rep, stages: [] };
  const before = vram();
  log(`测试前显存 ${before.usedMB} MB，GPU ${before.util}%`);

  // ---- A 单独加载 ----
  const A = await launch('a', PORT_A);
  const stA = await loadModel(A.page, 'A');
  log(`A 就绪 backend=${stA.backend}`);

  await probe(A.page);
  const solo = [];
  for (let i = 0; i < 3; i++) { solo.push(await probe(A.page)); await sleep(250); }
  out.solo = { probe: solo, med: med(solo), vram: vram() };
  log(`单模型基线 probe=${solo.join('/')} 中位 ${med(solo)} ms，显存 ${out.solo.vram.usedMB} MB`);
  out.stages.push('A-solo');

  // 单模型的 917 字首字基线（文本 C；与后面满载时用的文本不同，避开前缀缓存）
  const unitC = '清晨的雾还没散，厂房的灯一盏盏亮起来。我把上一轮跑出来的曲线叠在新数据上，发现两条线的拐点根本不在同一个位置。';
  const c0 = await A.page.eval(`document.querySelectorAll('.msg-stat').length`);
  const okC = await A.page.eval(`(() => {
    const ta = document.querySelector('#prompt');
    ta.value = ${JSON.stringify(unitC)}.repeat(12).slice(0, 912);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const b = document.querySelector('#sendBtn');
    if (b.disabled) return false;
    document.querySelector('#composer').requestSubmit();
    return true;
  })()`);
  if (!okC) throw new Error('A 单模型发送按钮 disabled');
  await waitFor(A.page, `document.querySelectorAll('.msg-stat').length > ${c0}`, 300000, 'A 单模型气泡');
  const cTxt = await A.page.eval(`(() => {
    const s = [...document.querySelectorAll('.msg-stat')];
    return s[s.length - 1].textContent.trim();
  })()`);
  const mc = cTxt.match(/首字\s*([\d.]+)\s*s/);
  out.ttftSolo = mc ? Number(mc[1]) : null;
  log(`单模型 917 字首字 ${out.ttftSolo} s`);

  // ---- B 也加载（这一步可能 OOM / device lost）----
  const B = await launch('b', PORT_B);
  let stB = null, loadErr = null;
  try {
    stB = await loadModel(B.page, 'B');
    log(`B 就绪 backend=${stB.backend}，显存 ${vram().usedMB} MB`);
  } catch (e) {
    loadErr = String(e.message || e);
    log(`B 加载失败：${loadErr}`);
  }
  out.loadB = { ok: !!stB, err: loadErr, state: stB };

  if (!stB) {
    // 第二份模型起不来本身就是结论，直接收尾
    out.verdict = 'second_model_load_failed';
    out.vramAfter = vram();
    console.log(JSON.stringify(out));
    return;
  }

  // ---- 两份都空闲：只有显存占用 ----
  await sleep(2000);
  const bothIdle = [];
  for (let i = 0; i < 3; i++) { bothIdle.push(await probe(A.page)); await sleep(250); }
  out.bothIdle = { probe: bothIdle, med: med(bothIdle), vram: vram() };
  log(`两份空闲 probe(A)=${bothIdle.join('/')} 中位 ${med(bothIdle)} ms，显存 ${out.bothIdle.vram.usedMB} MB`);

  // ---- B 持续推理时测 A：真实算力争抢 ----
  // 不能用「发一条消息」——那只是一阵爆发，单 token 的 probe() 很可能撞不上。
  // 让 B 进入连续 probe 循环，保证 GPU 全程被真模型占着。
  await B.page.eval(`(() => {
    window.__busy = true;
    window.__n = 0;
    (async () => {
      while (window.__busy) {
        try { await window.__omni.probe(); window.__n++; } catch (e) { window.__busy = false; }
      }
    })();
    return 'started';
  })()`);
  log('B 进入连续推理循环');
  await sleep(2500);            // 让 B 真的把队列打满
  const bN0 = await B.page.eval(`window.__n`);
  log(`B 已跑 ${bN0} 次推理，显存 ${vram().usedMB} MB，GPU ${vram().util}%`);

  const during = [];
  for (let i = 0; i < 5; i++) { during.push(await probe(A.page)); await sleep(200); }
  out.duringB = { probe: during, med: med(during), vram: vram() };
  const bN1 = await B.page.eval(`window.__n`);
  const bStill = await B.page.eval(`window.__busy`);
  out.bBusy = { start: bN0, end: bN1, stillBusy: bStill };
  log(`B 推理中 probe(A)=${during.join('/')} 中位 ${med(during)} ms，B 期间又跑了 ${bN1 - bN0} 次`);

  // A 的 917 字首字（这才是报告里用的指标），B 仍在满载
  const unitA = '夏天傍晚的风穿过走廊，把窗帘吹得鼓起来。我坐在桌前，把今天读过的材料重新摊开，想找出那组数字对不上的原因。';
  const before2 = await A.page.eval(`document.querySelectorAll('.msg-stat').length`);
  const okSend = await A.page.eval(`(() => {
    const ta = document.querySelector('#prompt');
    ta.value = ${JSON.stringify(unitA)}.repeat(12).slice(0, 912);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const b = document.querySelector('#sendBtn');
    if (b.disabled) return false;
    document.querySelector('#composer').requestSubmit();
    return true;
  })()`);
  if (!okSend) throw new Error('A 发送按钮 disabled');
  await waitFor(A.page, `document.querySelectorAll('.msg-stat').length > ${before2}`, 300000, 'A 新气泡');
  const statTxt = await A.page.eval(`(() => {
    const s = [...document.querySelectorAll('.msg-stat')];
    return s[s.length - 1].textContent.trim();
  })()`);
  const m = statTxt.match(/首字\s*([\d.]+)\s*s/);
  out.ttftBoth = m ? Number(m[1]) : null;
  out.ttftStat = statTxt;
  const bN2 = await B.page.eval(`window.__n`);
  out.bBusy.end = bN2;
  log(`B 满载下 A 的 917 字首字 ${out.ttftBoth} s（B 累计 ${bN2} 次），GPU ${vram().util}%`);
  await B.page.eval(`window.__busy = false`).catch(() => { });

  // ---- 收尾：两边 deviceLost / 是否被回收 ----
  const stateA = await A.page.eval(`window.__omni.state`).catch(e => ({ err: String(e) }));
  const stateB = await B.page.eval(`window.__omni.state`).catch(e => ({ err: String(e) }));
  out.finalStates = { A: stateA, B: stateB };
  out.vramAfter = vram();

  out.ratioIdle = +(med(bothIdle) / med(solo)).toFixed(2);
  out.ratioBusy = +(med(during) / med(solo)).toFixed(2);
  out.ttftRatio = (out.ttftSolo && out.ttftBoth) ? +(out.ttftBoth / out.ttftSolo).toFixed(2) : null;
  out.deviceLost = { A: !!stateA?.deviceLost, B: !!stateB?.deviceLost };

  console.log(JSON.stringify(out));
})()
  .catch((e) => {
    console.log(JSON.stringify({ rep, error: String(e.message || e), vram: vram() }));
  })
  .finally(() => {
    for (const p of procs) { try { p.kill(); } catch { } }
    setTimeout(() => process.exit(0), 500);
  });


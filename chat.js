// 看图对话 · MiniCPM-V 4.7 1B + wllama
//
// 设计原则：不动任何服务端。模型从 CDN（魔搭 / HF 镜像）下载后由 wllama 缓存在
// 浏览器的 OPFS 里；本地开发时，如果同目录有 /models/*.gguf，就直接用本地文件。
import {
  Wllama,
  ENGINE,
  ENGINE_LABEL,
  wasmUrl,
  compatResources,
} from './engine.js';

const asset = p => new URL(p, import.meta.url).href;
const $ = id => document.getElementById(id);

// ---------- 模型清单 ----------
const MODEL_FILE = 'MiniCPM-V-4_7-1B-Q4_K_M.gguf';
const MMPROJ_FILE = 'mmproj-model-f16.gguf';

const SOURCES = {
  modelscope: {
    label: '魔搭 ModelScope',
    base: 'https://modelscope.cn/models/openbmb/MiniCPM-V-4.7-1B-gguf/resolve/master/',
  },
  hfmirror: {
    label: 'HF 镜像',
    base: 'https://hf-mirror.com/openbmb/MiniCPM-V-4.7-1B-gguf/resolve/main/',
  },
};

const FIRST_LOAD_MB = 1630;

// ---------- 状态 ----------
let model = null;
let ready = false;
let busy = false;
let loading = false;
let backend = 'cpu';
let hasVision = false;
let abortCtrl = null;

let imageData = null;   // ArrayBuffer
let imageURL = null;    // object URL 用于缩略图
let chatHistory = [];   // [{role, content}]（注意别叫 history：会遮蔽 window.history）
let logLines = [];

const settings = {
  source: localStorage.getItem('wllama.source') || 'modelscope',
  backend: localStorage.getItem('wllama.backend') || 'auto',
  engine: ENGINE,
  ctx: Number(localStorage.getItem('wllama.ctx') || 4096),
  imageSize: Number(localStorage.getItem('wllama.imageSize') || 448),
  maxTokens: Number(localStorage.getItem('wllama.maxTokens') || 512),
};

function log(...args) {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  logLines.push(line);
  if (logLines.length > 400) logLines.splice(0, logLines.length - 400);
  const el = $('log');
  if (el && document.querySelector('details.adv[open]')) el.textContent = logLines.join('\n');
}

function setStatus(kind, text) {
  const pill = $('status');
  pill.className = `pill ${kind}`;
  $('status-text').textContent = text;
}

function setBusy(v) {
  busy = v;
  $('btn-send').disabled = !ready;
  $('btn-attach').disabled = v || !ready;
  $('input').disabled = v;
  $('btn-send').textContent = v ? '■' : '↑';
  $('btn-send').title = v ? '停止生成' : '发送';
}

// ---------- 跨源隔离（SharedArrayBuffer 需要） ----------
// GitHub Pages 无法设置 COOP/COEP 响应头，这里注册 Service Worker 注入。
// 用 URL 参数计数，避免任何存储被清空时出现无限刷新。
async function ensureIsolated() {
  const url = new URL(location.href);
  if (crossOriginIsolated) {
    if (url.searchParams.has('coi')) {
      url.searchParams.delete('coi');
      window.history.replaceState(null, '', url);
    }
    return true;
  }
  if (!('serviceWorker' in navigator)) return false;
  const n = Number(url.searchParams.get('coi') || 0);
  if (n >= 3) return false;
  try {
    await navigator.serviceWorker.register(asset('./coi-sw.js'));
    // 等 SW 真正激活并接管当前页面再跳转，否则新页面仍由网络直接返回、
    // 拿不到 COOP/COEP，白白多刷一次。controllerchange 可能已经发生过，
    // 所以检查 controller 后再等，最多 1.5 s 兜底。
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        setTimeout(resolve, 1500);
      });
    }
  } catch {
    return false;
  }
  url.searchParams.set('coi', String(n + 1));
  location.replace(url.href);
  return new Promise(() => {});
}

// ---------- 模型来源 ----------
// 探测结果缓存一次：启动时和点击「开始使用」时都会问，没必要重复请求。
// 静态托管上没有 /__models（仓库里放了一个 `[]` 占位文件，避免 404 噪音）。
let localModelsCache;
async function localModels() {
  if (localModelsCache !== undefined) return localModelsCache;
  try {
    const res = await fetch('./__models', { cache: 'no-store' });
    if (!res.ok) return (localModelsCache = null);
    const list = await res.json();
    const main = Array.isArray(list)
      ? list.find(f => f.name === MODEL_FILE) || list.find(f => /Q4_K_M/.test(f.name))
      : null;
    if (!main) return (localModelsCache = null);
    const proj = list.find(f => f.name === MMPROJ_FILE) || list.find(f => /mmproj/.test(f.name));
    return (localModelsCache = {
      url: new URL(main.url, location.href).href,
      mmprojUrl: proj ? new URL(proj.url, location.href).href : undefined,
      local: true,
      totalBytes: main.bytes + (proj?.bytes || 0),
    });
  } catch {
    return (localModelsCache = null);
  }
}

async function resolveSource() {
  const local = await localModels();
  if (local) return local;
  const base = SOURCES[settings.source]?.base || SOURCES.modelscope.base;
  return {
    url: base + MODEL_FILE,
    mmprojUrl: base + MMPROJ_FILE,
    local: false,
    totalBytes: FIRST_LOAD_MB * 1e6,
  };
}

function sourceMatches(m, src) {
  return m.url === src.url && (m.mmprojUrl || '') === (src.mmprojUrl || '');
}

// ---------- 加载 ----------
async function detectGpu() {
  if (!navigator.gpu) return { ok: false, reason: '浏览器不支持 WebGPU' };
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return { ok: false, reason: '没有可用的 GPU' };
    if (!adapter.features.has('shader-f16')) return { ok: false, reason: 'GPU 不支持 shader-f16' };
    const info = adapter.info || {};
    return { ok: true, name: `${info.vendor || ''} ${info.architecture || ''}`.trim() || 'WebGPU' };
  } catch (e) {
    return { ok: false, reason: String(e.message || e) };
  }
}

function progressUI(loaded, total) {
  const bar = $('bar');
  const wrap = bar?.parentElement;
  if (wrap) wrap.hidden = false;
  if (bar) {
    if (total > 0) {
      bar.classList.remove('indeterminate');
      bar.style.width = `${Math.min(100, (loaded / total) * 100).toFixed(1)}%`;
    } else {
      // 服务器没给总长度：走不确定进度样式
      bar.classList.add('indeterminate');
      bar.style.width = '';
    }
  }
  const mb = n => (n / 1e6).toFixed(0);
  $('gate-hint').textContent = total > 0
    ? `正在下载模型 ${mb(loaded)} / ${mb(total)} MB（只需一次，之后走缓存）`
    : `正在下载模型 ${mb(loaded)} MB…`;
}

async function start() {
  if (loading || ready) return;
  loading = true;
  // 上一次加载失败可能留下未释放的实例
  if (model) {
    try { await model.exit(); } catch {}
    model = null;
  }
  $('btn-start').disabled = true;
  $('btn-start').textContent = '准备中…';
  $('gate-hint').textContent = '正在检查环境…';

  try {
    const isolated = await ensureIsolated();
    if (!isolated) throw new Error('当前页面无法启用跨源隔离（需要 Service Worker / HTTPS）。请用 Chrome、Edge 或 Safari 打开，或改用 npm run serve 的本地服务。');

    const src = await resolveSource();
    log('模型来源', src.local ? '本地 /models' : SOURCES[settings.source].label);

    // 后端选择
    let wantGpu = false;
    if (settings.backend === 'gpu') wantGpu = true;
    else if (settings.backend === 'auto') {
      const g = await detectGpu();
      wantGpu = g.ok;
      log('WebGPU 探测', g.ok ? g.name : `不可用：${g.reason}`);
    }

    await loadModel(src, wantGpu);
  } catch (e) {
    loading = false;
    $('btn-start').disabled = false;
    $('btn-start').textContent = '重试';
    $('gate-hint').textContent = `启动失败：${e.message || e}`;
    setStatus('error', '启动失败');
    log('启动失败', String(e.stack || e));
  } finally {
    loading = false;
  }
}

async function loadModel(src, wantGpu) {
  $('gate-hint').textContent = '准备推理引擎…';
  log('推理引擎', ENGINE_LABEL);
  model = new Wllama(
    { default: wasmUrl },
    { logger: { log, debug: log, warn: log, error: log } }
  );
  model.setCompat(compatResources);

  // 已缓存？
  let cached = null;
  try {
    const all = await model.modelManager.getModels();
    cached = all.find(m => sourceMatches(m, src)) || null;
  } catch { /* ignore */ }

  let entry = cached;
  if (entry && entry.size < 0) entry = null; // 缓存被清理
  if (!entry) {
    setStatus('busy', '下载模型中');
    $('gate-hint').textContent = '正在下载模型（只需一次）…';
    entry = await model.modelManager.downloadModel(
      { url: src.url, mmprojUrl: src.mmprojUrl },
      { progressCallback: ({ loaded, total }) => progressUI(loaded, total) }
    );
  } else {
    log('使用已缓存模型', `${(cached.size / 1e6).toFixed(0)} MB`);
    $('gate-hint').textContent = '已找到本地缓存，直接加载…';
  }

  async function attempt(gpu) {
    // GPU 时也会有一两个算子留在 CPU 上，线程数给够；纯 CPU 更要给够。
    // 以前固定 1 线程，CPU 兜底时慢到不可用。
    const threads = Math.max(
      1,
      Number(new URLSearchParams(location.search).get('threads')) ||
        Math.floor((navigator.hardwareConcurrency || 4) / 2)
    );
    const options = {
      n_ctx: settings.ctx,
      n_threads: threads,
      n_batch: 2048,
      n_ubatch: 512,
      n_gpu_layers: gpu ? 99999 : 0,
      offload_kqv: gpu,
      mmproj_offload: gpu,
      jinja: true,
      reasoning: false,
      log_level: 2,
    };
    log('加载模型', { backend: gpu ? 'WebGPU' : 'CPU', ...options });
    await model.loadModel(entry, options);
    backend = gpu ? 'gpu' : 'cpu';
  }

  try {
    await attempt(wantGpu);
  } catch (e) {
    log('加载失败', String(e.message || e));
    if (!wantGpu) throw e;
    // GPU 失败自动回退 CPU
    setStatus('busy', '回退到 CPU');
    $('gate-hint').textContent = 'GPU 加载失败，改用 CPU 重试…';
    try { await model.exit(); } catch {}
    await attempt(false);
  }

  hasVision = model.supportInputModality('image');
  log('已加载', { hasVision, backend });

  ready = true;
  $('progress').hidden = true;
  $('gate').remove();
  setStatus('ready', backend === 'gpu' ? '就绪 · GPU' : '就绪 · CPU');
  $('backend-note').textContent = `后端：${backend === 'gpu' ? 'WebGPU' : 'CPU'} · ${ENGINE_LABEL}`;
  $('btn-start')?.remove();
  setBusy(false);
  $('input').focus();

  if (!hasVision) addMessage('ai', '模型已加载，但没有检测到视觉能力（mmproj 未生效），只能文字对话。');
  else addMessage('ai', '好了！发一张图片，或者直接和我聊聊。');
}

// ---------- 消息渲染 ----------
function addMessage(role, text, opts = {}) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.textContent = role === 'user' ? '你' : '◉';

  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  if (opts.error) bubble.classList.add('err-bubble');

  if (opts.imageURL) {
    const img = document.createElement('img');
    img.className = 'img';
    img.src = opts.imageURL;
    bubble.append(img);
  }

  const span = document.createElement('span');
  span.textContent = text;
  bubble.append(span);

  wrap.append(avatar, bubble);
  $('messages').append(wrap);
  scrollBottom();
  return { wrap, bubble, span };
}

function scrollBottom() {
  const main = $('main');
  main.scrollTop = main.scrollHeight;
}

// ---------- 图片 ----------
async function prepareImage(file) {
  const bitmap = await createImageBitmap(file);
  const maxSide = settings.imageSize;
  const scale = maxSide ? Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height)) : 1;
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  let blob = file;
  if (scale < 1 || !['image/png', 'image/jpeg'].includes(file.type)) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
  }
  bitmap.close();
  if (imageURL) URL.revokeObjectURL(imageURL);
  imageURL = URL.createObjectURL(blob);
  imageData = await blob.arrayBuffer();

  const thumbs = $('thumbs');
  thumbs.innerHTML = '';
  const t = document.createElement('div');
  t.className = 'thumb';
  const im = document.createElement('img');
  im.src = imageURL;
  const x = document.createElement('button');
  x.textContent = '×';
  x.title = '移除图片';
  x.onclick = clearImage;
  t.append(im, x);
  thumbs.append(t);
}

function clearImage() {
  if (imageURL) URL.revokeObjectURL(imageURL);
  imageURL = null;
  imageData = null;
  $('thumbs').innerHTML = '';
  $('file').value = '';
}

// ---------- 发送 ----------
async function send() {
  if (!ready || busy) return;
  const input = $('input');
  const text = input.value.trim();
  if (!text && !imageData) return;

  const userText = text || '请描述这张图片。';
  const imgURL = imageURL;
  const imgData = imageData;

  input.value = '';
  autoGrow();
  clearImage();
  addMessage('user', userText, { imageURL: imgURL });
  setBusy(true);
  setStatus('busy', '思考中');

  const out = addMessage('ai', '');
  out.span.classList.add('caret');

  const messages = [...chatHistory, {
    role: 'user',
    content: imgData
      ? [{ type: 'image', data: imgData.slice(0) }, { type: 'text', text: userText }]
      : userText,
  }];

  abortCtrl = new AbortController();
  const started = performance.now();
  let firstAt = null;
  let answer = '';
  let lastPaint = 0;

  try {
    const stream = await model.createChatCompletion({
      messages,
      max_tokens: settings.maxTokens,
      temperature: 0.3,
      stream: true,
      cache_prompt: true,
      abortSignal: abortCtrl.signal,
    });

    for await (const chunk of stream) {
      const d = chunk.choices?.[0]?.delta?.content || '';
      if (!d) continue;
      if (firstAt === null) firstAt = performance.now();
      answer += d;
      const now = performance.now();
      if (now - lastPaint > 60) {
        out.span.textContent = answer;
        scrollBottom();
        lastPaint = now;
      }
      if (chunk.prompt_progress) {
        const p = chunk.prompt_progress;
        if (p.total && p.processed < p.total) setStatus('busy', `读图中 ${p.processed}/${p.total}`);
      }
    }

    out.span.textContent = answer;
    out.span.classList.remove('caret');

    const totalMs = performance.now() - started;
    const ttft = firstAt ? firstAt - started : null;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = [
      ttft ? `首字 ${(ttft / 1000).toFixed(2)} s` : null,
      `总 ${(totalMs / 1000).toFixed(1)} s`,
    ].filter(Boolean).join(' · ');
    out.bubble.append(meta);

    chatHistory.push({ role: 'user', content: imgData ? `${userText}（附图）` : userText });
    chatHistory.push({ role: 'assistant', content: answer });
    if (chatHistory.length > 8) chatHistory = chatHistory.slice(chatHistory.length - 8);

    setStatus('ready', backend === 'gpu' ? '就绪 · GPU' : '就绪 · CPU');
  } catch (e) {
    out.span.classList.remove('caret');
    const aborted = abortCtrl?.signal.aborted;
    if (aborted) {
      out.span.textContent = answer ? `${answer}\n\n（已停止）` : '已停止。';
      if (answer) {
        chatHistory.push({ role: 'user', content: imgData ? `${userText}（附图）` : userText });
        chatHistory.push({ role: 'assistant', content: answer });
        if (chatHistory.length > 8) chatHistory = chatHistory.slice(chatHistory.length - 8);
      }
      setStatus(ready ? 'ready' : 'idle', ready ? (backend === 'gpu' ? '就绪 · GPU' : '就绪 · CPU') : '未加载');
    } else {
      out.bubble.classList.add('err-bubble');
      out.span.textContent = `出错了：${e.message || e}`;
      setStatus('error', '出错');
    }
    log(aborted ? '已停止生成' : '生成失败', String(e.stack || e));
  } finally {
    abortCtrl = null;
    setBusy(false);
    scrollBottom();
    $('input').focus();
  }
}

// ---------- 输入框 ----------
function autoGrow() {
  const el = $('input');
  el.style.height = 'auto';
  el.style.height = `${Math.min(160, el.scrollHeight)}px`;
}

// ---------- 事件绑定 ----------
$('btn-start')?.addEventListener('click', start);
$('btn-send').addEventListener('click', () => (busy ? abortCtrl?.abort() : send()));
$('btn-attach').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async () => {
  const f = $('file').files?.[0];
  if (!f) return;
  try {
    setBusy(true);
    await prepareImage(f);
  } catch (e) {
    addMessage('ai', `图片读取失败：${e.message || e}`, { error: true });
  } finally {
    setBusy(false);
  }
});

$('input').addEventListener('input', autoGrow);
$('input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});

// 设置面板
$('btn-settings').addEventListener('click', () => {
  $('sel-source').value = settings.source;
  $('sel-backend').value = settings.backend;
  $('sel-engine').value = settings.engine;
  $('num-ctx').value = settings.ctx;
  $('sel-imgsize').value = String(settings.imageSize);
  $('num-maxtok').value = settings.maxTokens;
  $('log').textContent = logLines.join('\n');
  $('sheet').classList.add('open');
});
$('btn-close').addEventListener('click', () => $('sheet').classList.remove('open'));
$('sheet').addEventListener('click', e => { if (e.target === $('sheet')) $('sheet').classList.remove('open'); });

$('btn-apply').addEventListener('click', async () => {
  settings.source = $('sel-source').value;
  settings.backend = $('sel-backend').value;
  settings.engine = $('sel-engine').value;
  settings.ctx = Number($('num-ctx').value) || 4096;
  settings.imageSize = Number($('sel-imgsize').value);
  settings.maxTokens = Number($('num-maxtok').value) || 512;
  for (const k of ['source', 'backend', 'engine', 'ctx', 'imageSize', 'maxTokens']) {
    localStorage.setItem(`wllama.${k}`, String(settings[k]));
  }
  $('sheet').classList.remove('open');
  // 引擎切换要重新 import 另一份 wasm，直接刷新最省事
  location.reload();
});

$('btn-clear-cache').addEventListener('click', async () => {
  const list = await window.__cacheManager?.modelManager.getModels().catch(() => []);
  const mb = (list || []).reduce((n, m) => n + Math.max(0, m.size), 0) / 1e6;
  if (!list?.length) { $('cache-info').textContent = '当前没有缓存的模型。'; return; }
  if (!confirm(`确定清除已下载的 ${mb.toFixed(0)} MB 模型？下次打开需要重新下载。`)) return;
  try {
    for (const m of list) await m.remove();
    $('cache-info').textContent = '已清除。刷新页面后可重新下载。';
  } catch (e) {
    $('cache-info').textContent = `清除失败：${e.message || e}`;
  }
});

// ---------- 初始化 ----------
(async () => {
  setBusy(false);
  $('btn-send').disabled = true;
  $('btn-attach').disabled = true;
  autoGrow();

  // 已下载模型的缓存体积
  try {
    const mgr = new Wllama(
      { default: wasmUrl },
      { logger: { log: () => {}, debug: () => {}, warn: () => {}, error: () => {} } }
    );
    const list = await mgr.modelManager.getModels();
    if (list.length) {
      const mb = list.reduce((n, m) => n + Math.max(0, m.size), 0) / 1e6;
      $('cache-info').textContent = `已缓存 ${mb.toFixed(0)} MB 模型，下次打开无需重新下载。`;
      $('cache-fact').innerHTML = `<b>已缓存</b><span>${mb.toFixed(0)} MB，无需再次下载</span>`;
    }
    window.__cacheManager = mgr;
  } catch {}

  const local = await localModels().catch(() => null);
  if (local) $('cache-fact').innerHTML = '<b>本地模型</b><span>检测到本地文件，无需下载</span>';

  if (!crossOriginIsolated) {
    $('gate-hint').textContent = '正在启用跨源隔离，页面会自动刷新一次…';
    await ensureIsolated();
  } else if (new URL(location.href).searchParams.has('coi')) {
    // 隔离已生效，把刷新用的计数参数从地址栏清掉
    const u = new URL(location.href);
    u.searchParams.delete('coi');
    window.history.replaceState(null, '', u);
  }
})();

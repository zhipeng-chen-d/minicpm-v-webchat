// 看图对话 · LComni 皮肤 + 真实引擎
//
// 界面取自 lhtool/lcomni-ui 的设计语言（纸与器、双轨波形、青瓷/墨/朱砂），
// 推理走 ./engine.js 里的 wllama（omni 或 upstream），和 chat.js 是同一套 API。
//
// 设计原则：不动服务端。模型从魔搭 / HF 镜像下载后由 wllama 缓存在 OPFS；
// 本地开发时如果同目录有 /models/*.gguf，就直接用本地文件。
// 带版本号是为了让 engine.js 也跟着更新：路径不变的话它会命中 HTTP 缓存，
// 那样 wasm 的 b= 参数也就一起停在旧版本上。
import { Wllama, ENGINE, ENGINE_LABEL, ENGINE_TITLE, ENGINE_NOTE, ENGINE_OTHER, wasmUrl, compatResources } from './engine.js?v=6';

const asset = p => new URL(p, import.meta.url).href;
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (id, cls = 'i') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const uid = (() => { let n = 0; return p => `${p}${++n}`; })();

// ---------- 模型清单 ----------
const MODEL_FILE = 'MiniCPM-V-4_7-1B-Q4_K_M.gguf';
const MMPROJ_FILE = 'mmproj-model-f16.gguf';
const FIRST_LOAD_MB = 1630;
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

// ---------- 主题 ----------
const theme = {
  get() {
    let t = localStorage.getItem('minicpm.theme') || 'system';
    if (t === 'system') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    return t;
  },
  set(v) {
    localStorage.setItem('minicpm.theme', v);
    const t = v === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : v;
    document.documentElement.dataset.theme = t;
    $('#themeColor').content = t === 'dark' ? '#0F1412' : '#F1F3EE';
    // 只换主题，不重绘设置面板：重绘会把用户还没点「应用」的其他选择一起清掉
  },
};

// ---------- 设置 ----------
// 数字输入框拦不住手输，localStorage 里的值也可能是改坏了的；统一夹一下，
// 免得 max_tokens 填成 99999 直接把上下文撑爆
const clampNum = (v, lo, hi, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt;
};
const settings = {
  source: localStorage.getItem('wllama.source') || 'modelscope',
  backend: localStorage.getItem('wllama.backend') || 'auto',
  ctx: clampNum(localStorage.getItem('wllama.ctx') || 4096, 512, 32768, 4096),
  // 注意别写成 `includes(Number(getItem(...)))`：全新 profile 里 getItem 返回 null，
  // Number(null) === 0，而 0 正是「保持原图」的合法值，于是 includes 通过、默认值永远
  // 落到 0（原图/2048 上限），448 这个默认形同虚设。必须先判 null。
  imageSize: (() => {
    const raw = localStorage.getItem('wllama.imageSize');
    if (raw === null) return 448;
    const n = Number(raw);
    return [0, 448, 896].includes(n) ? n : 448;
  })(),
  maxTokens: clampNum(localStorage.getItem('wllama.maxTokens') || 512, 32, 2048, 512),
};
const saveSettings = () => {
  for (const k of ['source', 'backend', 'ctx', 'imageSize', 'maxTokens']) {
    localStorage.setItem(`wllama.${k}`, String(settings[k]));
  }
};

// ---------- 上下文预算 ----------
// 浏览器里没有 tokenizer，只能按字符估，再用引擎每轮回来的 prompt_tokens 校准。
// 估偏了不会出错，只是会提前丢掉几轮历史；估少了才会撞上 n_ctx
// （这个 fork 的 common.h 里 ctx_shift 默认 false，溢出不自动移位，只会失败）。
const TOK_CJK = 0.6;        // 单个中日韩字符约 0.6 token，偏保守
const TOK_OTHER = 1 / 3.6;  // 其余字符约 3.6 字符 1 token
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/;
const clampFloat = (v, lo, hi, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
// 两个学到量：文本校准系数、单张图的 token 数。都存在本地，刷新后接着用。
let tokenCalib = clampFloat(localStorage.getItem('wllama.tokenCalib') || 1, 0.5, 2, 1);
let imageTokens = clampFloat(localStorage.getItem('wllama.imageTokens') || 0, 0, 4096, 0);

const baseTokens = (text) => {
  let cjk = 0, other = 0;
  for (const ch of String(text || '')) (CJK_RE.test(ch) ? cjk++ : other++);
  return cjk * TOK_CJK + other * TOK_OTHER;
};
const estimateTokens = (text) => baseTokens(text) * tokenCalib;

// 从最近一轮往前装，装不下就丢掉最早的整轮。
// 保留的后缀必须从一条 user 开始，否则模型会收到半截问答。
function fitHistory(hist, budget) {
  if (!(budget > 0)) return { history: [], dropped: hist.length };
  let used = 0, keep = 0;
  for (let i = hist.length - 1; i >= 0; i--) {
    const t = estimateTokens(hist[i].content) + 8; // 每条消息的模板开销
    if (used + t > budget) break;
    used += t;
    keep++;
  }
  let start = hist.length - keep;
  while (start < hist.length && hist[start].role !== 'user') start++;
  return { history: hist.slice(start), dropped: start };
}

// 用本轮实测的 prompt_tokens 反过来校准估算比例；只调一点点，避免一轮跑偏。
function calibrate(observed, textAll, sawImage) {
  if (!(observed > 0)) return;
  if (sawImage) {
    const img = observed - estimateTokens(textAll);
    if (img > 0 && img < 4096) {
      imageTokens = img;
      localStorage.setItem('wllama.imageTokens', String(Math.round(img)));
    }
    return;
  }
  const base = baseTokens(textAll);
  if (base < 32) return; // 太短的样本噪声大
  const want = observed / base;
  // 每轮最多动 20%，单轮异常读数（缓存命中、模板差异）不至于把系数带飞
  const blended = tokenCalib * 0.8 + want * 0.2;
  const capped = Math.min(tokenCalib * 1.2, Math.max(tokenCalib * 0.8, blended));
  tokenCalib = clampFloat(capped, 0.5, 2, tokenCalib);
  localStorage.setItem('wllama.tokenCalib', tokenCalib.toFixed(3));
}

// ---------- 运行状态 ----------
let model = null;
let ready = false;
let busy = false;
let loading = false;
let cacheProbing = true;   // 启动时探测设备/本地缓存期间，不先闪一句「模型还没加载」
let downloading = false;   // 下载阶段有独立进度条，不要被加载阶段提示盖掉
let loadStage = '';
let loadStartedAt = 0;
let loadTicker = 0;
let wakeLock = null;
let backend = 'cpu';
let hasVision = false;
let abortCtrl = null;

let imageData = null;
let imageURL = null;      // 缩到模型尺寸的那份，喂模型、也给输入框的小缩略图用
let imageFull = null;     // 原图的 object URL，只用来显示，避免气泡里看到被压糊的图
let imageFullBlob = null;
let imageBlob = null;
let imageThumb = null;
let imageName = '';
const logLines = [];

// 已发送图片的原始字节，重新生成时还要用；刷新后自然就没有了
const imgStore = new Map();

// 现场排查用：控制台里 __omni.state 看当前配置，__omni.probe() 复测一次首字
window.__omni = {
  get state() {
    return { ready, backend, tightMem, gpuLockHeld, gpuBusyHint, deviceLost, lastProbeMs, loadStage, wakeLock: !!wakeLock, cacheProbing };
  },
  probe: () => (ready && model ? probeTtft() : Promise.reject(new Error('模型还没加载'))),
  // 复检不方便等真出现显存压力，留两个钩子手动验：先 setTight(true) 再 recheck()
  setTight: (v) => { tightMem = !!v; setIdleStatus(); return tightMem; },
  recheck: () => recheckMemory(),
  locks: () => navigator.locks?.query?.(),
};

function log(...args) {
  const line = args.map(a => (typeof a === 'string' ? a : safeJSON(a))).join(' ');
  logLines.push(line);
  noteLoadStage(line);
  if (logLines.length > 400) logLines.splice(0, logLines.length - 400);
  // 页面上没有日志面板时会全部丢掉，排查时又需要 C++ 侧的输出（每次 decode 的 token 数之类），
  // 所以在 window 上留一份
  window.__omniLogs = logLines;
  const el = $('#log');
  if (el) el.textContent = logLines.join('\n');
}
function safeJSON(v) { try { return JSON.stringify(v); } catch { return String(v); } }

// ---------- 状态灯 ----------
function setStatus(kind, text) {
  const dot = $('#statusDot');
  dot.className = `dot${kind === 'ready' ? ' ok' : kind === 'busy' ? ' busy' : kind === 'error' ? ' bad' : kind === 'warn' ? ' warn' : ''}`;
  $('#statusText').textContent = text;
  $('#status').className = `pill${kind === 'ready' ? ' ok' : kind === 'warn' ? ' warn' : kind === 'error' ? ' bad' : ''}`;
  // 侧栏底部的模型状态跟着走
  const s = $('#engState');
  if (s) s.textContent = text;
  // 加载阶段的 banner 副标题跟着状态走，不然下载结束后会一直停在最后的下载进度上
  const bt = document.getElementById('bannerText');
  if (bt && loading) bt.textContent = text;
}

// ---------- 加载阶段提示 / 屏幕常亮 ----------
// 手机上加载模型要 70–120 s（启动 wasm、读权重、上传显卡、编译着色器），
// 只写一句「加载中」会让人以为卡死。把引擎日志里的几个里程碑翻成中文，并带上已用秒数。
// 按真实日志顺序排列（mmproj 加载时还会再打一遍 llama_model_loader/load_hparams，
// 所以阶段只许前进、不许后退，否则会从「加载视觉编码器」倒回「读取模型权重」）。
const LOAD_STAGES = [
  [/Calling wllamaStart|Loading "wllama\.wasm"/, '启动推理引擎'],
  [/Loading model|llama_model_loader|load_hparams|llama_model_load/, '读取模型权重'],
  [/load_tensors|WebGPU model buffer/, '上传权重到显卡'],
  [/llama_kv_cache|llama_memory_recurrent|sched_reserve/, '分配显存与计算图'],
  [/clip_ctx|clip_model_loader/, '加载视觉编码器'],
  [/warmup:|reserve_compute_meta/, '预热计算图（编译着色器）'],
];
let loadStageRank = -1;

function paintLoadElapsed() {
  if (!loading || downloading || !loadStage) return;
  const sec = Math.max(0, Math.floor((performance.now() - loadStartedAt) / 1000));
  const text = `${loadStage} · 已用 ${sec} 秒`;
  const hint = document.getElementById('obHint');
  if (hint) hint.textContent = `${text}…`;
  const bt = document.getElementById('bannerText');
  if (bt) bt.textContent = text;
}

function setLoadStage(stage) {
  if (!loading || downloading || !stage || stage === loadStage) return;
  loadStage = stage;
  setStatus('busy', stage);
  paintLoadElapsed();
}

function noteLoadStage(line) {
  if (!loading || downloading) return;
  let rank = -1;
  for (let i = 0; i < LOAD_STAGES.length; i++) {
    if (LOAD_STAGES[i][0].test(line)) rank = i;
  }
  if (rank < 0 || rank < loadStageRank) return;
  loadStageRank = rank;
  setLoadStage(LOAD_STAGES[rank][1]);
}

function startLoadTicker() {
  loadStartedAt = performance.now();
  loadStage = '';
  loadStageRank = -1;
  clearInterval(loadTicker);
  loadTicker = setInterval(paintLoadElapsed, 1000);
}

function stopLoadTicker() {
  clearInterval(loadTicker);
  loadTicker = 0;
  loadStage = '';
}

// 加载和生成时请求屏幕常亮：手机上加载要一分多钟，中途息屏会把页面挂起甚至中断。
async function acquireWakeLock() {
  if (!navigator.wakeLock || wakeLock || document.visibilityState !== 'visible') return;
  try {
    const wl = await navigator.wakeLock.request('screen');
    wakeLock = wl;
    wl.addEventListener('release', () => { if (wakeLock === wl) wakeLock = null; });
  } catch { /* 不支持或被拒绝就算了，不影响功能 */ }
}

async function releaseWakeLock() {
  const wl = wakeLock;
  wakeLock = null;
  try { await wl?.release(); } catch { /* ignore */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (loading || busy)) acquireWakeLock();
});

// ---------- 对话 ----------
let convs = [];
let currentId = null;

function loadConvs() {
  try {
    const raw = JSON.parse(localStorage.getItem('minicpm.convs') || '[]');
    if (Array.isArray(raw)) convs = raw.filter(c => c && c.id && Array.isArray(c.items));
  } catch { convs = []; }
  currentId = localStorage.getItem('minicpm.current') || null;
  if (!convs.length) newConv({ silent: true });
  if (!convs.find(c => c.id === currentId)) currentId = convs[0].id;
}
function persistConvs() {
  // ci 是对话下标，0 是最新的；只给最近的几条留缩略图
  const build = (keepThumbs) => convs.slice(0, 40).map((c, ci) => ({
    ...c,
    items: c.items.map(it => (it.atts
      ? { ...it, atts: it.atts.map(a => (ci < keepThumbs ? { name: a.name, thumb: a.thumb } : { name: a.name })) }
      : it)),
  }));
  const save = data => {
    localStorage.setItem('minicpm.convs', JSON.stringify(data));
    localStorage.setItem('minicpm.current', currentId);
    return true;
  };
  // 缩略图撞上 5 MB 配额时从最旧的对话开始丢，而不是一刀切把所有缩略图都删掉：
  // 刚聊的那几条气泡里总得有图，很早以前的退化成文字也还能看
  for (const keep of [40, 24, 12, 6, 2, 0]) {
    try { return save(build(keep)); } catch { /* 再退一档 */ }
  }
  return false;
}
const cur = () => convs.find(c => c.id === currentId) || convs[0];
const isBlank = c => !c || c.items.length === 0;
const closeDrawer = () => $('#app').classList.remove('nav-open');

// 只有当前对话的气泡需要活着的 object URL（原图、喂模型那份）。
// 其余对话切走时把它们 revoke 掉：一张 4K 原图就是几十 MB，攒几条就把内存吃没了。
// 切回来会回退到 thumb（384 px，够看），需要原图只能重新附图。
function releaseAttURLs(keepConvId) {
  for (const c of convs) {
    if (c.id === keepConvId) continue;
    for (const it of c.items) {
      for (const a of it.atts || []) {
        if (a.url && a.url.startsWith('blob:')) URL.revokeObjectURL(a.url);
        if (a.full && a.full.startsWith('blob:')) URL.revokeObjectURL(a.full);
        delete a.url; delete a.full;
      }
    }
  }
}

function newConv({ silent } = {}) {
  releaseAttURLs(null);
  const c = { id: uid('c'), title: '新对话', at: Date.now(), items: [], history: [] };
  convs.unshift(c);
  currentId = c.id;
  if (!silent) { renderAll(); $('#prompt')?.focus(); }
  persistConvs();
  return c;
}

function deleteConv(id) {
  const i = convs.findIndex(c => c.id === id);
  if (i < 0) return;
  for (const it of convs[i].items) {
    imgStore.delete(it.id);
    for (const a of it.atts || []) {
      if (a.url && a.url.startsWith('blob:')) URL.revokeObjectURL(a.url);
      if (a.full && a.full.startsWith('blob:')) URL.revokeObjectURL(a.full);
    }
  }
  convs.splice(i, 1);
  if (!convs.length) newConv({ silent: true });
  if (currentId === id) currentId = convs[0].id;
  renderAll(); persistConvs();
}

// ---------- Markdown（够用就好，先转义再排） ----------
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}
function md(src) {
  const text = esc(src).replace(/\r\n?/g, '\n');
  const blocks = [];
  // 代码块先摘出来
  let rest = text.replace(/```([\w+-]*)\n([\s\S]*?)```/g, (_, lang, body) => {
    const i = blocks.length;
    blocks.push(`<div class="code"><div class="code-head"><span>${esc(lang || 'code')}</span><button type="button" data-action="copy-code" data-i="${i}">复制</button></div><pre><code>${body.replace(/\n$/, '')}</code></pre></div>`);
    return `\u0000${i}\u0000`;
  });

  const out = [];
  const lines = rest.split('\n');
  let i = 0;
  const listOpen = { ul: false, ol: false };
  const closeLists = () => {
    if (listOpen.ul) { out.push('</ul>'); listOpen.ul = false; }
    if (listOpen.ol) { out.push('</ol>'); listOpen.ol = false; }
  };

  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();

    if (!t) { closeLists(); i++; continue; }

    // 已经摘出去的代码块，独占一行，别再包一层 <p>
    if (/^\u0000\d+\u0000$/.test(t)) { closeLists(); out.push(t); i++; continue; }

    // 表格
    if (/^\|.*\|$/.test(t) && /^\|[\s:|-]+\|$/.test((lines[i + 1] || '').trim())) {
      closeLists();
      const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = cells(t);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) { rows.push(cells(lines[i].trim())); i++; }
      out.push(`<table><thead><tr>${head.map(h => `<th>${inline(h)}</th>`).join('')}</tr></thead><tbody>${
        rows.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }

    // 标题
    const h = /^(#{1,4})\s+(.*)$/.exec(t);
    if (h) {
      closeLists();
      out.push(`<h3>${inline(h[2])}</h3>`);
      i++; continue;
    }

    // 有序 / 无序列表
    const ol = /^(\d+)[.)]\s+(.*)$/.exec(t);
    const ul = /^[-*+]\s+(.*)$/.exec(t);
    if (ol || ul) {
      if (ol) {
        if (listOpen.ul) { out.push('</ul>'); listOpen.ul = false; }
        if (!listOpen.ol) { out.push('<ol>'); listOpen.ol = true; }
        out.push(`<li>${inline(ol[2])}</li>`);
      } else {
        if (listOpen.ol) { out.push('</ol>'); listOpen.ol = false; }
        if (!listOpen.ul) { out.push('<ul>'); listOpen.ul = true; }
        out.push(`<li>${inline(ul[1])}</li>`);
      }
      i++; continue;
    }

    closeLists();
    // 段落：连续非空行合并
    const para = [t];
    i++;
    while (i < lines.length) {
      const n = lines[i].trim();
      if (!n || /^(#{1,4}\s|[-*+]\s|\d+[.)]\s|\|)/.test(n)) break;
      para.push(n); i++;
    }
    out.push(`<p>${para.map(inline).join('<br>')}</p>`);
  }
  closeLists();

  return out.join('').replace(/\u0000(\d+)\u0000/g, (_, n) => blocks[Number(n)]);
}

// ---------- 渲染：侧栏 ----------
function renderNav() {
  const q = ($('#search').value || '').trim().toLowerCase();
  const list = $('#taskList');
  const groups = new Map();
  for (const c of convs) {
    if (q && !(c.title + ' ' + c.items.map(it => it.text || '').join(' ')).toLowerCase().includes(q)) continue;
    const k = dayLabel(c.at);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  if (!groups.size) {
    list.innerHTML = q ? '<div class="nav-empty">没有匹配的对话</div>' : '<div class="nav-empty">还没有对话</div>';
    return;
  }
  list.innerHTML = [...groups].map(([day, items]) => `<div class="nav-group">${esc(day)}</div>${
    items.map(c => `<div class="task${c.id === currentId ? ' current' : ''}" data-id="${c.id}">
      <button class="task-main" data-action="open-task" data-id="${c.id}">
        <span class="task-title"><b>${esc(c.title)}</b></span>
        <span class="task-meta">${esc(metaOf(c))}</span>
      </button>
      <button class="icon-btn task-more" data-action="del-task" data-id="${c.id}" aria-label="删除这条对话" title="删除">${icon('trash')}</button>
    </div>`).join('')
  }`).join('');
}
function metaOf(c) {
  const last = [...c.items].reverse().find(it => it.type === 'ai') || c.items.at(-1);
  const n = c.items.filter(it => it.type === 'user').length;
  return `${n ? n + ' 轮' : '空'} · ${c.items.length ? timeLabel(last && last.at ? last.at : c.at) : timeLabel(c.at)}`;
}
function dayLabel(ts) {
  const d = new Date(ts), now = new Date();
  const same = (a, b) => a.toDateString() === b.toDateString();
  if (same(d, now)) return '今天';
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (same(d, y)) return '昨天';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
function timeLabel(ts) {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return dayLabel(ts);
}

// ---------- 渲染：标题栏 ----------
function renderHead() {
  const c = cur();
  $('#headTitle').textContent = c.title || '新对话';
}

// ---------- 渲染：对话区 ----------
const MARK = '<svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><path class="a" d="M4 10.5V9M8 10.5V6M12 10.5V3.5M16 10.5V7.5M20 10.5V9.5"/><path class="b" d="M4 13.5V15M8 13.5V16.5M12 13.5V16M16 13.5V20.5M20 13.5V17"/></svg>';

function heroHTML() {
  const starters = [
    { ic: 'camera', title: '看看这张图', sub: '上传一张，问它细节', prompt: '帮我看看这张图，说说你看到了什么' },
    { ic: 'file', title: '读一份材料', sub: '提取要点和数字', prompt: '帮我提取这份材料的要点' },
    { ic: 'wave', title: '随便聊聊', sub: '不用图片也行', prompt: '你好，先自我介绍一下' },
  ];
  return `<div class="hero">
    ${MARK}
    <h1>想一起做点什么？</h1>
    <p>打字，或者把图片给它看。</p>
    <p class="privacy">${icon('shield')}只在这台设备上处理，内容不会离开</p>
  </div>
  <div class="starters">${starters.map(s => `<button type="button" class="starter" data-action="use-prompt" data-prompt="${esc(s.prompt)}">${icon(s.ic)}<b>${esc(s.title)}</b><small>${esc(s.sub)}</small></button>`).join('')}</div>`;
}

function userHTML(it) {
  const atts = it.atts?.length
    ? `<div class="attach-row">${it.atts.map(a => {
      // 优先原图，其次喂模型那份，最后才是刷新后仅剩的缩略图
      const src = a.full || a.url || a.thumb;
      const onlyThumb = !(a.full || a.url);
      // 不固定 4:3：竖拍的手机照片会被裁掉大半，看着就像图糊了
      return `<button type="button" class="thumb" data-action="zoom-image"${onlyThumb ? ' data-thumb-only="1"' : ''} aria-label="查看大图">${src ? `<img src="${esc(src)}" alt="${esc(a.name)}" loading="lazy">` : `<span class="thumb-fallback">${icon('camera')}</span>`}</button>`;
    }).join('')}</div>`
    : '';
  return `<div class="msg-user">${atts}${it.text ? `<div class="bubble">${esc(it.text)}</div>` : ''}</div>`;
}

function aiHTML(it) {
  const body = it.error
    ? `<div class="content err-bubble"><p>${esc(it.text)}</p></div>`
    : `<div class="content${it.streaming ? ' caret' : ''}" data-id="${it.id}">${md(it.text || '')}</div>`;
  const stat = it.stat ? `<span class="msg-stat mono">${esc(it.stat)}</span>` : '';
  const tools = it.streaming || it.error ? '' : `<div class="msg-tools">
      <button class="icon-btn" data-action="copy-msg" data-id="${it.id}" aria-label="复制" title="复制">${icon('copy')}</button>
      <button class="icon-btn" data-action="regen" data-id="${it.id}" aria-label="重新生成" title="重新生成">${icon('retry')}</button>
      ${stat}
    </div>`;
  return `<article class="msg-ai" data-id="${it.id}">${body}${tools}</article>`;
}

function renderThread({ stick = false } = {}) {
  const c = cur();
  const blank = isBlank(c);
  const t = $('#thread');
  t.innerHTML = blank ? heroHTML() : c.items.map(it => (it.type === 'user' ? userHTML(it) : aiHTML(it))).join('');
  $('#body').classList.toggle('empty', blank);
  if (stick) scrollToEnd();
  $('#head').classList.toggle('scrolled', $('#scroll').scrollTop > 4);
}

// 用户往上翻着看的时候别硬把他拽回底部：只有本来就贴着底才继续跟随
let followBottom = true;
function scrollToEnd(force = false) {
  if (!force && !followBottom) return;
  const s = $('#scroll');
  s.scrollTop = s.scrollHeight;
}

function renderAll() {
  renderNav();
  renderHead();
  renderThread();
  syncComposer();
  renderBanner();
}

// ---------- 渲染：输入区 ----------
function syncComposer() {
  const has = !!$('#prompt').value.trim() || !!imageData;
  $('#composer').classList.toggle('has-input', has);
  const send = $('#sendBtn');
  send.disabled = busy ? false : (!has || !ready);
  send.innerHTML = icon(busy ? 'stop' : 'up');
  send.setAttribute('aria-label', busy ? '停止生成' : '发送');
  send.title = busy ? '停止生成' : '发送';

  const chips = $('#chips');
  chips.hidden = !imageData;
  if (imageData) {
    chips.innerHTML = `<span class="att"><span class="thumb" style="${imageURL ? `background-image:url('${imageURL}')` : ''}">${imageURL ? '' : icon('camera')}</span><span class="nm">${esc(imageName || '图片')}</span><button type="button" data-action="drop-image" aria-label="移除图片">${icon('close')}</button></span>`;
  }

  const p = $('#prompt');
  p.style.height = 'auto';
  if (p.value) p.style.height = `${Math.min(p.scrollHeight, 220)}px`;
}

// ---------- 渲染：banner ----------
function renderBanner() {
  const b = $('#banner');
  let html = '', bad = false;
  if (deviceLost) {
    bad = true;
    html = `${icon('alert')}<span class="txt"><b>显卡设备被系统回收</b> <span>WebGPU 的 device 被丢掉了，模型内存已失效。关掉占显卡的程序后刷新页面即可恢复。</span></span><button class="btn" data-action="reload-page">刷新页面</button>`;
  } else if (loading) {
    html = `${icon('download')}<span class="txt"><b>正在加载模型</b> <span id="bannerText">准备中…</span><div class="dl-bar"><i id="bannerBar" style="width:0%"></i></div></span>`;
  } else if (!ready) {
    if (runtimeSupport?.blocked) {
      bad = true;
      html = `${icon('alert')}<span class="txt"><b>当前设备暂不支持</b> <span>${esc(runtimeSupport.banner)}</span></span>`;
    } else if (cacheProbing) {
      // 缓存探测只要一两秒；探测完自然会出现「加载模型」按钮或直接进对话，别先报红
      html = `${icon('shield')}<span class="txt"><b>正在检查本地缓存…</b> <span>马上就好。</span></span>`;
    } else {
      bad = true;
      const txt = gpuBusyHint
        ? `<b>显卡被另一个窗口占用</b> <span>同一块显卡同时跑两份模型会明显变慢，关掉那个窗口再点这里。</span>`
        : `<b>模型还没加载</b> <span>加载之后才能发送。你写的内容会留在这里。</span>`;
      html = `${icon('alert')}<span class="txt">${txt}</span><button class="btn" data-action="start">${gpuBusyHint ? '重试' : '加载模型'}</button>`;
    }
  }
  b.hidden = !html;
  b.className = `banner${bad ? ' bad' : ''}`;
  b.innerHTML = html;
  // banner 被重建过，正在下载的话把最近一次的进度补回去
  if (loading && lastProgress) paintProgress(lastProgress.loaded, lastProgress.total);
}

// ---------- 图片 ----------
// 四个变量分工：
//   imageBlob     缩到 imageSize 的那份，实际喂给模型
//   imageData     上面那份的 ArrayBuffer
//   imageFull     原图的 object URL —— 气泡里显示原图，不然 448 px 的版本放大后很糊
//   imageThumb    一条小 dataURL，刷新后 object URL 就没了，靠它回退
async function prepareImage(file) {
  const bitmap = await createImageBitmap(file);
  // 「保持原图」也不能真的原样喂：手机照片动辄 4000 px，视觉编码器会切出上百片，
  // 显存直接顶满。2048 已经比模型需要的多得多，留着当硬上限。
  const maxSide = settings.imageSize || 2048;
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
  imageThumb = makeThumb(bitmap);
  bitmap.close();
  if (imageURL) URL.revokeObjectURL(imageURL);
  if (imageFull) URL.revokeObjectURL(imageFull);
  imageURL = URL.createObjectURL(blob);
  imageFullBlob = file;
  imageFull = URL.createObjectURL(file);
  imageBlob = blob;
  imageData = await blob.arrayBuffer();
  imageName = file.name || '图片';
  syncComposer();
}

// 气泡里 132 px 宽，288 px 够 2x 屏显示；再大 localStorage 就装不下几条对话了
function makeThumb(bitmap) {
  const s = Math.min(1, 288 / Math.max(bitmap.width, bitmap.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bitmap.width * s));
  c.height = Math.max(1, Math.round(bitmap.height * s));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, c.width, c.height);
  try { return c.toDataURL('image/jpeg', 0.78); } catch { return null; }
}

function dropImage() {
  if (imageURL) URL.revokeObjectURL(imageURL);
  if (imageFull) URL.revokeObjectURL(imageFull);
  imageURL = null;
  imageFull = null;
  imageFullBlob = null;
  imageData = null;
  imageBlob = null;
  imageThumb = null;
  imageName = '';
  $('#file').value = '';
  syncComposer();
}

// ---------- 跨源隔离 ----------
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
    await navigator.serviceWorker.register(asset('./coi-sw.js'), { updateViaCache: 'none' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        setTimeout(resolve, 1500);
      });
    }
  } catch { return false; }
  url.searchParams.set('coi', String(n + 1));
  location.replace(url.href);
  return new Promise(() => {});
}

// ---------- 模型来源 ----------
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
const sourceMatches = (m, src) => m.url === src.url && (m.mmprojUrl || '') === (src.mmprojUrl || '');

// ---------- 运行环境预检 ----------
// ggml-webgpu 的 WGSL 着色器用到了 subgroups（Chromium/Dawn 的扩展），WebKit 不认识这些内置变量，
// 着色器直接编译失败；GPU 用不了时只能退到 CPU，把整份权重（约 1.8 GB）塞进 wasm 线性内存——
// 实测 iPhone 15 Pro Max 的 Safari 单标签页 wasm 内存 1 GiB 就会崩（768 MB 尚可）。
// iPhone / iPad 上所有浏览器都是 WebKit，所以这类设备在下载前就拦住，免得白下 1.8 GB 再崩页。
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// 安卓（实测 Redmi K70E / Chrome 156 / Mali Valhall）WebGPU 能跑，但小批量明显更快：
// 2048/256 首字 27.4 s、总 35.7 s；降到 1024/128 首字 9.9 s、总 16.0 s；再降到 64 反而
// 更慢（首字 39.3 s）。所以安卓直接用 1024/128，既省显存又不必等首字自检超时重载。
const IS_ANDROID = /Android/i.test(navigator.userAgent || '');
let runtimeSupport = null;   // probeRuntime() 的结果，renderBanner / start 都会看它

// 判断 WebGPU 能不能真正跑起 ggml 的着色器：
// 优先看 adapter.features 里有没有 subgroups（新一些的 Chrome / Edge）；
// 有些版本不把它列出来、着色器却编得过，这时实际编译一段最准。
async function adapterCanRunShaders(adapter) {
  if (adapter.features.has('subgroups')) return true;
  let dev;
  try {
    dev = await adapter.requestDevice();
    const mod = dev.createShaderModule({ code: 'enable subgroups; @compute @workgroup_size(1) fn main() {}' });
    const info = await mod.getCompilationInfo();
    return !(info.messages || []).some(m => m.type === 'error');
  } catch {
    return false;
  } finally {
    try { dev?.destroy(); } catch { /* ignore */ }
  }
}

async function probeRuntime() {
  const out = { ios: IS_IOS, gpu: 'no-webgpu', gpuName: '', blocked: false, detail: '', banner: '' };
  if (navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) out.gpu = 'no-adapter';
      else if (!adapter.features.has('shader-f16')) out.gpu = 'no-f16';
      else if (!(await adapterCanRunShaders(adapter))) out.gpu = 'no-subgroups';
      else {
        out.gpu = 'ok';
        const info = adapter.info || {};
        out.gpuName = `${info.vendor || ''} ${info.architecture || ''}`.trim() || 'WebGPU';
      }
    } catch { out.gpu = 'error'; }
  }
  if (IS_IOS) {
    out.blocked = true;
    if (out.gpu === 'ok') {
      out.detail = 'iPhone / iPad 的浏览器内存不足以装下约 1.8 GB 权重';
      out.banner = '这台设备有 WebGPU，但浏览器给单个网页的内存装不下约 1.8 GB 权重。请改用电脑上的 Chrome 或 Edge 打开。';
    } else {
      out.detail = 'iPhone / iPad 的浏览器内核（WebKit）缺少 WebGPU 必需的 subgroups 支持，内存也装不下约 1.8 GB 权重';
      out.banner = 'iPhone / iPad 上的浏览器都基于 WebKit，WebGPU 缺少模型推理必需的 subgroups 能力，CPU 也装不下约 1.8 GB 权重。请改用电脑上的 Chrome 或 Edge 打开。';
    }
  }
  return out;
}

// ---------- GPU 探测 ----------
async function detectGpu(attempt = 0) {
  if (!navigator.gpu) return { ok: false, reason: '浏览器不支持 WebGPU' };
  const retry = async (why) => {
    // 设备刚被系统回收时，GPU 进程还在重启，这一刻常常拿不到 adapter。
    // 不重试就会静默落到 CPU，用户看到的只是「突然慢了上百倍」。
    if (attempt < 2) {
      await new Promise(r => setTimeout(r, 1200));
      return detectGpu(attempt + 1);
    }
    return { ok: false, reason: why };
  };
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return retry('没有可用的 GPU');
    if (!adapter.features.has('shader-f16')) return { ok: false, reason: 'GPU 不支持 shader-f16' };
    // 光有 WebGPU 不够：不支持 subgroups 的（Safari/WebKit）编不过着色器，走 GPU 只会白等
    if (!(await adapterCanRunShaders(adapter))) return { ok: false, reason: 'GPU 不支持 subgroups 着色器' };
    const info = adapter.info || {};
    return { ok: true, name: `${info.vendor || ''} ${info.architecture || ''}`.trim() || 'WebGPU' };
  } catch (e) {
    return retry(String(e.message || e));
  }
}

// 空闲状态灯只有一处真源：显卡繁忙时要带标记，否则每次发完请求都会把自检结果冲掉。
function setIdleStatus() {
  if (!ready) { setStatus('idle', '未加载'); return; }
  if (backend !== 'gpu') { setStatus('ready', '就绪 · CPU'); return; }
  setStatus(tightMem ? 'warn' : 'ready', tightMem ? '就绪 · GPU（显卡繁忙）' : '就绪 · GPU');
}

// ---------- 跨标签页显存互斥 ----------
// 同一块显卡上再塞第二份模型（或者另一个占着显卡干活的页面），会互相拖慢。这里要小心
// 一个曾经写错的归因：早先记的是「总量一过线，驱动就把权重降级到慢速内存，首字从 1 s
// 变成 8 s」，但后来复测发现纯显存占用（页内分配 8 GB 哑存）并不会掉速，把 GPU 利用率
// 打满才会慢 4 倍——所以代价主要来自算力争抢，不是显存过线。反正两种情况都该避免：
// 同一时间只让一个标签页持有 GPU 模型，后来者先提示，等前一个关掉或卸载再加载。
// 用 Web Locks 而不是 localStorage 心跳：锁由浏览器托管，页面崩了也会自动释放。
const GPU_LOCK = 'minicpm-v-gpu-model';
// 首字自检阈值。?guardms=<n> 只是给回归测试用的口子（故意调低可以强制走降级分支），
// 正常情况用默认 2.5 s。
const GUARD_MS = Number(new URLSearchParams(location.search).get('guardms')) || 2500;
// 桌面默认 2048/256；安卓默认 1024/128（见 IS_ANDROID 处实测数据）。?nb=/?nub= 可覆盖。
const BATCH_DEFAULTS = IS_ANDROID ? { n_batch: 1024, n_ubatch: 128 } : { n_batch: 2048, n_ubatch: 256 };
const urlParam = k => new URLSearchParams(location.search).get(k);
let gpuLockHeld = false;
let gpuLockRelease = null;
let gpuBusyHint = false;
let gpuBusyPoll = 0;
let tightMem = false;
let lastProbeMs = null;
// WebGPU 设备被系统回收（显存不够时 Chrome 会直接丢设备，而不是报一个可捕获的 OOM）。
// 一旦丢了，这块 device 上所有 buffer 都失效，只能刷新页面重建。
let deviceLost = false;

async function tryGpuLock() {
  if (!navigator.locks) return true;   // 老浏览器没有 Web Locks，只能放过
  if (gpuLockHeld) return true;
  let got = false;
  let ran;
  const started = new Promise(r => { ran = r; });
  gpuLockRelease = null;
  const req = navigator.locks.request(GPU_LOCK, { mode: 'exclusive', ifAvailable: true }, lock => {
    ran();
    if (!lock) return;                 // 已经有标签页占着，回调马上返回
    got = true;
    gpuLockHeld = true;
    return new Promise(res => { gpuLockRelease = res; }); // 一直持有到 release / 关页
  });
  req.catch(() => { ran(); });
  // 回调是异步调度的，光让出一次任务还不够，得等它真的跑过
  await Promise.race([started, new Promise(r => setTimeout(r, 2000))]);
  if (!got) gpuLockRelease = null;
  return got;
}

function releaseGpuLock() {
  gpuLockHeld = false;
  const done = gpuLockRelease;
  gpuLockRelease = null;
  if (done) done();
}

// 别的窗口占着的时候每 2 s 问一次浏览器：锁空了就把按钮恢复，不用用户手动刷新
function watchGpuLock() {
  clearInterval(gpuBusyPoll);
  if (!navigator.locks) return;
  gpuBusyPoll = setInterval(async () => {
    if (gpuLockHeld || ready || loading) { clearInterval(gpuBusyPoll); return; }
    let free = true;
    try {
      const snap = await navigator.locks.query();
      free = !(snap.held || []).some(l => l.name === GPU_LOCK);
    } catch { /* query 不可用就当它空着 */ }
    if (!free) return;
    clearInterval(gpuBusyPoll);
    gpuBusyHint = false;
    const hint = $('#obHint');
    if (hint) hint.textContent = '另一个窗口已经把显卡让出来了，可以加载。';
    const cta = $('#btnStart');
    if (cta) { cta.disabled = false; cta.textContent = '加载模型'; }
    setStatus('idle', '未加载');
    renderBanner();
  }, 2000);
}

window.addEventListener('pagehide', releaseGpuLock);

// ---------- 请求侧复检 ----------
// 加载之后显存才被别人占走的情况，浏览器不会通知我们，只能从推理速度反推：
// 短提示词本该 1 s 内出字，明显超时就补做一次自检，把状态灯改过来并提示。
// 长提示词天然要几秒，不参与判断（3554 字约 3.7 s）。
const RECHECK_TTFT_MS = Number(urlParam('recheckms')) || 2500;
const RECHECK_SHORT_CHARS = 800;
const RECHECK_MIN_GAP_MS = 60000;
let lastRecheckAt = 0;

function maybeRecheck(ttft, chars) {
  // 安卓首字天然 10 s 左右，不能拿桌面阈值当「显卡被占」来复检（会白跑 20 s 推理并误报）
  if (!ready || backend !== 'gpu' || IS_ANDROID || urlParam('guard') === '0') return;
  if (!ttft || chars > RECHECK_SHORT_CHARS || ttft < RECHECK_TTFT_MS) return;
  const now = Date.now();
  if (now - lastRecheckAt < RECHECK_MIN_GAP_MS) return;
  lastRecheckAt = now;
  recheckMemory();
}

async function recheckMemory() {
  if (busy || !ready || !model) return;
  try {
    const wasTight = tightMem;
    const ms = await probeTtft();
    const tight = ms > GUARD_MS;
    tightMem = tight;
    setIdleStatus();
    if (tight && !wasTight) {
      toast('显卡突然变忙了：可能有别的页面或程序在占显卡，关掉会明显更快');
      log('复检：显卡繁忙', `${(ms / 1000).toFixed(2)} s`);
    } else if (wasTight) {
      log('复检：已恢复正常', `${(ms / 1000).toFixed(2)} s`);
    } else {
      log('复检', `${(ms / 1000).toFixed(2)} s`);
    }
  } catch (e) {
    if (isDeviceLoss(e)) markDeviceLost(e);
    else log('复检失败', String(e.message || e));
  }
}

// ---------- 加载 ----------
// 进度要同时喂给首屏和 banner：从 banner 点「加载模型」时首屏是关着的，
// 只写首屏那个进度条就等于什么也没动。
// total 来自一次 HEAD 拿 content-length，镜像或 CORS 不给的时候是 0，
// 这时不能算成 0%，得走不确定进度。
let lastProgress = null;

function paintProgress(loaded, total) {
  const known = total > 0;
  const pct = known ? Math.min(100, (loaded / total) * 100) : 0;
  const mb = n => (n / 1e6).toFixed(0);
  for (const [barId, txtId] of [['obBar', 'obDlText'], ['bannerBar', 'bannerText']]) {
    const bar = document.getElementById(barId);
    const txt = document.getElementById(txtId);
    if (bar) {
      bar.parentElement.classList.toggle('indeterminate', !known);
      bar.style.width = known ? `${pct.toFixed(1)}%` : '';
    }
    if (txt) {
      txt.textContent = known
        ? `正在下载 ${mb(loaded)} / ${mb(total)} MB（${pct.toFixed(0)}%，只需一次）`
        : `正在下载 ${mb(loaded)} MB…`;
    }
  }
}

function progressUI(loaded, total) {
  lastProgress = { loaded, total };
  paintProgress(loaded, total);
}

// 下载模型，中断（锁屏/切后台/换网络时 Safari 关掉 OPFS 同步句柄报 AccessHandle is closed，
// 或网络抖动）时自动重试，不用让用户回到首屏手动点「重试」。
const DOWNLOAD_RETRIES = 2;
async function downloadModelWithRetry(model, src) {
  let lastErr;
  for (let i = 0; i <= DOWNLOAD_RETRIES; i++) {
    const ac = new AbortController();
    try {
      return await model.modelManager.downloadModel(
        { url: src.url, mmprojUrl: src.mmprojUrl },
        {
          progressCallback: ({ loaded, total }) => progressUI(loaded, total),
          signal: ac.signal,
        }
      );
    } catch (e) {
      lastErr = e;
      if (i === DOWNLOAD_RETRIES) break;
      // 一次下载两个文件是并行的；失败的只是其中一个协程，另一个可能还在写 OPFS。
      // 不中止它，重试的协程会和它抢同一个文件句柄，所以 abort 并留一点时间让 worker 退出。
      try { ac.abort(); } catch { /* ignore */ }
      const why = String(e?.message || e).replace(/\s+/g, ' ').slice(0, 120);
      log('下载中断', `第 ${i + 1} 次失败：${why}；${i + 2} 秒后自动重试`);
      $('#obHint').textContent = `下载中断（${why}），正在自动重试（${i + 1}/${DOWNLOAD_RETRIES}）…`;
      lastProgress = null;
      paintProgress(0, 0);
      await new Promise(r => setTimeout(r, 1000 * (i + 2)));
    }
  }
  throw lastErr;
}

async function start() {
  if (loading || ready) return;
  if (runtimeSupport?.blocked) { toast(runtimeSupport.banner); return; }
  if (deviceLost) { toast('显卡设备已丢失，刷新页面后才能重新加载'); return; }
  loading = true;
  startLoadTicker();
  acquireWakeLock();
  gpuBusyHint = false;
  clearInterval(gpuBusyPoll);
  if (model) { try { await model.exit(); } catch { } model = null; }

  const cta = $('#btnStart');
  cta.disabled = true;
  cta.textContent = '准备中…';
  $('#obHint').textContent = '正在检查环境…';
  setStatus('busy', '准备中');
  renderBanner();

  try {
    const isolated = await ensureIsolated();
    if (!isolated) throw new Error('当前页面无法启用跨源隔离（需要 Service Worker / HTTPS）。请用 Chrome、Edge 或 Safari 打开，或改用 npm run serve 的本地服务。');

    const src = await resolveSource();
    log('模型来源', src.local ? '本地 /models' : SOURCES[settings.source].label);

    let wantGpu = false;
    if (settings.backend === 'gpu') wantGpu = true;
    else if (settings.backend === 'auto') {
      const g = await detectGpu();
      wantGpu = g.ok;
      log('WebGPU 探测', g.ok ? g.name : `不可用：${g.reason}`);
      $('#obDevice').textContent = g.ok ? `显卡：${g.name} · 走 WebGPU` : `没有可用的 WebGPU（${g.reason}），用 CPU 兜底`;
    }

    await loadModel(src, wantGpu);
    $('#gate').hidden = true;
  } catch (e) {
    loading = false;
    downloading = false;
    stopLoadTicker();
    releaseWakeLock();
    const occupied = e?.code === 'GPU_BUSY';
    gpuBusyHint = occupied;
    cta.disabled = false;
    cta.textContent = '重试';
    $('#obHint').textContent = occupied ? e.message : `启动失败：${e.message || e}`;
    setStatus(occupied ? 'warn' : 'error', occupied ? '显卡被占用' : '启动失败');
    log(occupied ? '显卡被另一个窗口占用' : '启动失败', String(e.stack || e));
    renderBanner();
    if (occupied) watchGpuLock();
  }
}

// 静默跑一次最短的推理，返回首字延迟。第一遍带着 shader 编译，不能拿来判断，
// 所以跑两遍取第二遍；正常 0.2-0.4 s，被顶满时是 6-9 s。
async function probeTtft() {
  const once = async () => {
    const t0 = performance.now();
    const stream = await model.createChatCompletion({
      messages: [{ role: 'user', content: '1+1=' }],
      max_tokens: 1,
      temperature: 0,
      stream: true,
      cache_prompt: false,
    });
    for await (const chunk of stream) {
      if (chunk.choices?.[0]?.delta?.content) return performance.now() - t0;
    }
    return performance.now() - t0;
  };
  await once();
  const ms = await once();
  lastProbeMs = ms;
  return ms;
}

async function loadModel(src, wantGpu) {
  $('#obHint').textContent = '准备推理引擎…';
  setLoadStage('加载中');
  log('推理引擎', ENGINE_LABEL);
  model = new Wllama({ default: wasmUrl }, { logger: { log, debug: log, warn: log, error: log } });
  model.setCompat(compatResources);

  let cached = null;
  try {
    const all = await model.modelManager.getModels();
    cached = all.find(m => sourceMatches(m, src)) || null;
  } catch { /* ignore */ }

  let entry = cached;
  if (entry && entry.size < 0) entry = null;
  if (!entry) {
    downloading = true;
    $('#obDl').hidden = false;
    setStatus('busy', '下载模型中');
    $('#obHint').textContent = '正在下载模型（只需一次）…';
    entry = await downloadModelWithRetry(model, src);
    downloading = false;
    $('#obDl').hidden = true;
    lastProgress = null;
    setLoadStage('加载中');
    $('#obHint').textContent = '模型下载完成，正在加载…';
  } else {
    log('使用已缓存模型', `${(cached.size / 1e6).toFixed(0)} MB`);
    $('#obHint').textContent = '已找到本地缓存，直接加载…';
  }

  async function attempt(gpu, over = {}) {
    const threads = Math.max(
      1,
      Number(new URLSearchParams(location.search).get('threads')) ||
        Math.floor((navigator.hardwareConcurrency || 4) / 2)
    );
    const options = {
      n_ctx: settings.ctx,
      n_threads: threads,
    // n_ubatch 决定每批并行多少 token，也决定 compute buffer 上限（实测严格线性，
    // 约 0.954 MiB/token：128→122 MiB、256→244、384→366、512→489、1024→977）。
    // 早期这里记过「2048/512 → 8.6 s、2048/256 → 1.1 s」，据此判定 512 是悬崖。
    // 干净环境复测（912 字 prompt、每轮全新 profile 与全新加载、GPU 空载、首个请求，
    // 各 3 次取中位）：128 → 1.39 s  256 → 1.23 s  384 → 1.13 s  512 → 1.23 s  1024 → 1.04 s
    // 是一条「批越大（顺序批数越少）越快」的单调曲线，512 没有任何异常；8.6 s 是显卡上
    // 还有别的负载时的读数。取 256 的理由是显存：buffer 只要 244 MiB，而 1024 要 977 MiB。
    // 注意：测这组数必须用全新 profile，否则会读到上次运行残留的旧统计气泡（假数据）。
    // ?nb=/?nub= 只是给现场调参和回归测试留的口子。
    n_batch: over.n_batch || Number(urlParam('nb')) || BATCH_DEFAULTS.n_batch,
    n_ubatch: over.n_ubatch || Number(urlParam('nub')) || BATCH_DEFAULTS.n_ubatch,
    // 混合架构（SSM + 每 4 层一个全注意力，如 Qwen3.5）的前缀复用靠 context checkpoint：
    // 复用要求「从最近一个 checkpoint 接着算」。但引擎默认 checkpoint_min_step = 8192，
    // 且淘汰规则是「与上一个存活 checkpoint 相距不足 min_step 就删」——短于 8192 token
    // 的会话里，几乎所有 checkpoint 都被删掉、只剩最旧的，于是长会话每 7 轮左右退化成
    // 从头预填充，首字突刺 2–3 倍（llama.cpp #20225 / #25023 / PR #28302）。
    // 设 0 = 关闭最小间距，checkpoint 才留得住。实测 80 轮无突刺，首字 0.28 → 0.33 s 平稳。
    // ?cms= 可覆盖（-1 表示完全不传，退回引擎默认），?ckpt= 改槽位数。
    n_ctx_checkpoints: Number(urlParam('ckpt')) || undefined,
    checkpoint_min_step: urlParam('cms') !== null ? Number(urlParam('cms')) : 0,
      n_gpu_layers: gpu ? 99999 : 0,
      offload_kqv: gpu,
      // ?mmproj=cpu 是给「投影器落在 CPU 还是显卡」做对照用的口子（和 ?nb=/?nub= 同类）。
      // 默认跟随 gpu；实测 1024×1024 看图首字要 4.9 s，需要分辨是否与这条路径有关。
      mmproj_offload: urlParam('mmproj') === 'cpu' ? false : gpu,
      jinja: true,
      reasoning: false,
      log_level: 2,
    };
    log('加载模型', { backend: gpu ? 'WebGPU' : 'CPU', ...options });
    loadStageRank = -1;   // 重载（GPU 回退 / 首字自检降级）时阶段从头开始
    setLoadStage('加载中');
    await model.loadModel(entry, options);
    backend = gpu ? 'gpu' : 'cpu';
  }

  // 同一块显卡只允许一个标签页持有模型
  if (wantGpu && !(await tryGpuLock())) {
    const e = new Error('另一个标签页正在用这块显卡跑模型。同一块显卡跑两份会明显变慢，关掉那个页面再点重试。');
    e.code = 'GPU_BUSY';
    throw e;
  }

  try {
    await attempt(wantGpu);
  } catch (e) {
    log('加载失败', String(e.message || e));
    if (!wantGpu) throw e;
    setLoadStage('回退到 CPU');
    $('#obHint').textContent = 'GPU 加载失败，改用 CPU 重试…';
    try { await model.exit(); } catch { }
    await attempt(false);
    releaseGpuLock();   // 已经退回 CPU，就不占着显卡了
  }

  // 安卓已经默认用 1024/128，首字 9–10 s 是手机 GPU 的正常水平而不是显存吃紧：
  // 再跑自检（两遍 ×10 s）并重载（约 100 s）只会白等，还会被误标成「显卡繁忙」。
  if (IS_ANDROID && backend === 'gpu' && !urlParam('nb') && !urlParam('nub')) {
    log('安卓默认配置', `n_batch ${BATCH_DEFAULTS.n_batch} / n_ubatch ${BATCH_DEFAULTS.n_ubatch}（首字更快、更省显存）`);
  }
  // 首字自检：静默跑两遍最短的推理。第一遍含 shader 编译，不算数；第二遍
  // 首字超过 2.5 s 说明显存已经被顶满（健康时 0.2-0.4 s），自动降到 128 重载一次。
  if (backend === 'gpu' && !IS_ANDROID && urlParam('guard') !== '0' && !urlParam('nb') && !urlParam('nub')) {
    try {
      let ms = await probeTtft();
      if (ms > GUARD_MS) {
        log('首字自检偏慢', `${(ms / 1000).toFixed(2)} s，降到 ubatch 128 重载`);
        setLoadStage('显卡繁忙，重载中');
        $('#obHint').textContent = '显卡繁忙，换更省内存的配置重载…';
        try { await model.exit(); } catch { }
        await attempt(true, { n_batch: 1024, n_ubatch: 128 });
        ms = await probeTtft();
      }
      if (ms > GUARD_MS) {
        tightMem = true;
        log('显卡仍然繁忙', `${(ms / 1000).toFixed(2)} s，可能有别的页面在占显卡`);
        toast('首字偏慢：可能有别的页面或程序占着显卡，关掉会明显更快');
      } else {
        log('首字自检通过', `${(ms / 1000).toFixed(2)} s`);
      }
    } catch (e) {
      log('首字自检失败', String(e.message || e));
    }
  }

  try { hasVision = model.supportInputModality('image'); } catch { hasVision = false; }
  log('已加载', { hasVision, backend });

  ready = true;
  loading = false;
  stopLoadTicker();
  releaseWakeLock();
  gpuBusyHint = false;
  clearInterval(gpuBusyPoll);
  setIdleStatus();
  renderBanner();
  syncComposer();
  $('#prompt').focus();

  const c = cur();
  if (isBlank(c)) {
    c.items.push({
      type: 'ai',
      id: uid('it'),
      at: Date.now(),
      text: hasVision ? '好了，发一张图片，或者直接和我聊聊。' : '模型已加载，但没有检测到视觉能力（mmproj 未生效），只能文字对话。',
    });
    persistConvs();
    renderAll();
  }
}

// ---------- 发送 ----------
async function send() {
  if (deviceLost) { toast('显卡设备已丢失，刷新页面后才能继续'); return; }
  if (!ready || busy) return;
  const input = $('#prompt');
  const text = input.value.trim();
  if (!text && !imageData) return;

  const userText = text || '请描述这张图片。';
  const imgData = imageData;
  const imgBlob = imageBlob;
  const imgFullBlob = imageFullBlob;
  const imgThumb = imageThumb;
  const imgName = imageName || '图片';

  const c = cur();

  // 上下文预算：先扣掉这一条提问和输出额度，剩下的才给历史。
  // 整段 prompt 超窗口时引擎会直接失败，所以在这里就先只带最近的几轮。
  // ?budget=0 关掉裁剪，留一个 A/B 口子（验证裁剪是否影响答案质量时用）。
  const budgetOff = urlParam('budget') === '0';
  const templateOverhead = 32;
  const promptEst = estimateTokens(userText) + (imgData ? (imageTokens || 640) : 0);
  let outTokens = settings.maxTokens;
  let histBudget = settings.ctx - templateOverhead - promptEst - outTokens;
  if (histBudget < 0) {
    // 这条提问本身就顶到窗口了：先把输出额度让出来，至少让问题发得出去
    outTokens = Math.max(64, settings.ctx - templateOverhead - promptEst - 64);
    histBudget = settings.ctx - templateOverhead - promptEst - outTokens;
  }
  if (histBudget < 0 && !budgetOff) {
    toast(`这条内容约 ${Math.ceil(promptEst)} token，已超出上下文窗口 ${settings.ctx}；请缩短内容或调大上下文后再发`);
    return;
  }
  // 注意：从头部裁掉会让这一轮的 prefix cache 失效，只在确实超预算时才发生
  const { history: sentHistory, dropped } = budgetOff
    ? { history: c.history || [], dropped: 0 }
    : fitHistory(c.history || [], histBudget);
  if (dropped) log('上下文裁剪', `省略最早 ${dropped} 条历史；本条约 ${Math.round(promptEst)} token，输出留 ${outTokens}`);

  if (c.title === '新对话') c.title = userText.slice(0, 24) || '看图对话';

  input.value = '';
  dropImage();

  const userItem = {
    type: 'user', id: uid('it'), at: Date.now(), text: userText,
    // 重新生成时要回到这条提问之前，历史对齐到这里
    histBefore: (c.history || []).length,
  };
  if (imgData) {
    // 输入框那个 object URL 刚被 revoke 了，气泡必须用自己的一份
    userItem.atts = [{
      name: imgName,
      // url 给「喂模型的那份」用（重新生成时也要这个），full 是原图，只用于显示
      url: imgBlob ? URL.createObjectURL(imgBlob) : undefined,
      full: imgFullBlob ? URL.createObjectURL(imgFullBlob) : undefined,
      thumb: imgThumb || undefined,
    }];
    imgStore.set(userItem.id, { blob: imgBlob, data: imgData, full: imgFullBlob });
    if (imgStore.size > 12) imgStore.delete(imgStore.keys().next().value);
  }

  c.items.push(userItem);
  const out = { type: 'ai', id: uid('it'), at: Date.now(), text: '', streaming: true };
  c.items.push(out);
  c.at = Date.now();
  persistConvs();
  renderAll();
  scrollToEnd(true); // 刚发出去的内容一定要看到

  busy = true;
  acquireWakeLock();
  syncComposer();
  setStatus('busy', '思考中');

  const messages = [...sentHistory, {
    role: 'user',
    content: imgData
      ? [{ type: 'image', data: imgData.slice(0) }, { type: 'text', text: userText }]
      : userText,
  }];
  // 校准用：把这次真正发出去的文字拼起来（图片不计入文本估算）
  const textAll = messages.map(m => Array.isArray(m.content)
    ? m.content.filter(x => x.type === 'text').map(x => x.text).join(' ')
    : m.content).join('\n');

  abortCtrl = new AbortController();
  const started = performance.now();
  let firstAt = null;
  let reqTtft = null;
  let answer = '';
  // 流式刷新间隔。默认 60 ms；?paint=<ms> 是给「渲染是否拖慢 decode」做 A/B 用的口子
  // （和 ?nb=/?nub=/?mmproj= 同类）。设成很大的值等于关掉流式重绘。
  let lastPaint = 0;
  const paintMs = Number(urlParam('paint')) || 60;
  let observedPrompt = 0;

  const paint = () => {
    const el = document.querySelector(`.msg-ai[data-id="${out.id}"] .content`);
    if (el) el.innerHTML = md(answer);
  };

  try {
    const stream = await model.createChatCompletion({
      messages,
      max_tokens: outTokens,
      temperature: 0.3,
      stream: true,
      cache_prompt: true,
      abortSignal: abortCtrl.signal,
    });

    for await (const chunk of stream) {
      // usage 出现在最后一个 chunk 上，那时 delta 是空的，
      // 所以必须在 continue 之前抓，否则永远读不到校准样本
      if (chunk.usage?.prompt_tokens) observedPrompt = chunk.usage.prompt_tokens;
      const d = chunk.choices?.[0]?.delta?.content || '';
      if (!d) continue;
      if (firstAt === null) firstAt = performance.now();
      answer += d;
      const now = performance.now();
      if (now - lastPaint > paintMs) {
        paint();
        scrollToEnd();
        lastPaint = now;
      }
      if (chunk.prompt_progress) {
        const p = chunk.prompt_progress;
        if (p.total && p.processed < p.total) setStatus('busy', `读图中 ${p.processed}/${p.total}`);
      }
    }

    out.text = answer;
    out.streaming = false;
    calibrate(observedPrompt, textAll, !!imgData);
    const totalMs = performance.now() - started;
    const ttft = firstAt ? firstAt - started : null;
    reqTtft = ttft;
    out.stat = [
      ttft ? `首字 ${(ttft / 1000).toFixed(2)} s` : null,
      `总 ${(totalMs / 1000).toFixed(1)} s`,
      dropped ? `省略最早 ${dropped} 条历史` : null,
    ].filter(Boolean).join(' · ');
    out.at = Date.now();

    pushHistory(c, userText, answer, !!imgData);
    setIdleStatus();
  } catch (e) {
    out.streaming = false;
    const aborted = abortCtrl?.signal.aborted;
    if (aborted) {
      out.text = answer ? `${answer}\n\n（已停止）` : '已停止。';
      if (answer) pushHistory(c, userText, answer, !!imgData);
      setIdleStatus();
    } else if (isDeviceLoss(e)) {
      // 设备丢了，这条消息不会再成功；把状态摊开说清楚，别让用户对着「就绪」一直重试
      out.error = true;
      out.text = '出错了：显卡设备被系统回收（多半是显存不够）。关掉占显卡的程序，再刷新页面。';
      markDeviceLost(e);
    } else {
      out.error = true;
      out.text = `出错了：${e.message || e}`;
      setStatus('error', '出错');
    }
    log(aborted ? '已停止生成' : '生成失败', String(e.stack || e));
  } finally {
    abortCtrl = null;
    busy = false;
    if (!loading) releaseWakeLock();
    persistConvs();
    renderAll();
    scrollToEnd();
    $('#prompt').focus();
    // 出字明显偏慢时补一次自检（不阻塞本次渲染）
    if (reqTtft) setTimeout(() => maybeRecheck(reqTtft, userText.length), 300);
  }
}

function pushHistory(c, userText, answer, withImage) {
  c.history = c.history || [];
  c.history.push({ role: 'user', content: withImage ? `${userText}（附图）` : userText });
  c.history.push({ role: 'assistant', content: answer });
  if (c.history.length > 8) c.history = c.history.slice(c.history.length - 8);
}

function regen(id) {
  if (busy) return;
  if (deviceLost) { toast('显卡设备已丢失，刷新页面后才能继续'); return; }
  if (!ready) { toast('先加载模型，才能重新生成'); return; }
  const c = cur();
  const i = c.items.findIndex(it => it.id === id);
  if (i < 0) return;
  // 往回找这条回答对应的提问
  let u = -1;
  for (let j = i - 1; j >= 0; j--) if (c.items[j].type === 'user') { u = j; break; }
  if (u < 0) return;

  const item = c.items[u];
  const kept = imgStore.get(item.id);
  const hadImage = !!item.atts?.length;

  // 回到提问之前：问答一起丢掉，历史也截回那个位置
  c.items.splice(u);
  c.history = (c.history || []).slice(0, item.histBefore ?? Math.max(0, c.history.length - 2));

  if (hadImage && !kept) {
    // 刷新之后原始字节就不在内存里了，只能请用户重新附上
    $('#prompt').value = item.text === '请描述这张图片。' ? '' : item.text;
    renderAll();
    syncComposer();
    toast('这张图的原始数据已过期，请重新附一张再发');
    return;
  }

  imageData = kept ? kept.data : null;
  imageBlob = kept ? kept.blob : null;
  imageFullBlob = kept?.full || null;
  imageFull = kept?.full ? URL.createObjectURL(kept.full) : null;
  imageThumb = item.atts?.[0]?.thumb || null;
  imageName = item.atts?.[0]?.name || '';
  imageURL = kept?.blob ? URL.createObjectURL(kept.blob) : null;
  $('#prompt').value = item.text === '请描述这张图片。' ? '' : item.text;
  renderAll();
  syncComposer();
  send();
}

// ---------- 看大图 ----------
// 气泡里只有 132 px 宽，看图得能放大。点背景或按 Esc 关掉。
function openLightbox(src, thumbOnly) {
  if (!src) return;
  const box = $('#lightbox');
  if (!box) return;
  const img = box.querySelector('img');
  img.src = src;
  img.alt = '大图';
  // 只剩缩略图时（刷新过）直接说明，免得以为是应用把图压糊了
  box.classList.toggle('is-thumb', !!thumbOnly);
  box.hidden = false;
  document.body.classList.add('lightbox-open');
  // 点图片以外的地方（黑色背景）就关掉，符合大多数看图工具的习惯
  box.onclick = e => { if (e.target === box) closeLightbox(); };
}

function closeLightbox() {
  const box = $('#lightbox');
  if (!box || box.hidden) return;
  box.hidden = true;
  box.classList.remove('is-thumb');
  box.querySelector('img').src = '';
  document.body.classList.remove('lightbox-open');
}

// ---------- Toast ----------
let toastTimer = null;
function toast(msg, actionText, action) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${actionText ? `<button type="button" data-action="toast-act">${esc(actionText)}</button>` : ''}`;
  el.hidden = false;
  el._action = action;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 4200);
}
function hideToast() {
  clearTimeout(toastTimer);
  $('#toast').hidden = true;
}

// ---------- 设置 ----------
const TABS = [
  { id: 'general', name: '通用', icon: 'gear' },
  { id: 'infer', name: '推理', icon: 'chip' },
  { id: 'cache', name: '缓存', icon: 'download' },
  { id: 'about', name: '关于', icon: 'shield' },
];
let settingsTab = 'general';

function renderSettings() {
  const el = $('#settings');
  if (el.hidden) return;
  const t = theme.get();
  const body = {
    general: generalTab(t),
    infer: inferTab(),
    cache: cacheTab(),
    about: aboutTab(),
  }[settingsTab] || '';

  el.innerHTML = `<div class="set-head"><span class="grow">设置</span><button class="icon-btn" data-action="close-settings" aria-label="关闭设置" title="关闭">${icon('close')}</button></div>
    <nav class="set-nav">${TABS.map(x => `<button data-action="set-tab" data-tab="${x.id}"${x.id === settingsTab ? ' aria-current="page"' : ''}>${icon(x.icon)}${x.name}</button>`).join('')}</nav>
    <div class="set-body"><div class="set-in">${body}</div></div>`;
  const lg = $('#log');
  if (lg) lg.textContent = logLines.join('\n');
}

function generalTab(t) {
  return `<h2>通用</h2><p>外观和下载源。一般不需要动。</p>
    <h3>外观</h3>
    <div class="row"><div><b>主题</b><small>跟随系统，或手动锁定浅色 / 深色</small></div>
      <div class="ctrl"><select id="setTheme">
        <option value="system"${t === 'system' ? ' selected' : ''}>跟随系统</option>
        <option value="light">浅色</option>
        <option value="dark">深色</option>
      </select></div></div>
    <h3>模型下载源</h3>
    <div class="row"><div><b>下载源</b><small>首次下载 1.6 GB 时用哪个镜像</small></div>
      <div class="ctrl"><select id="setSource">
        <option value="modelscope">魔搭 ModelScope（国内快）</option>
        <option value="hfmirror">HuggingFace 镜像 hf-mirror</option>
      </select></div></div>
    <div class="row"><div><b>计算后端</b><small>自动会优先用 WebGPU，失败退回 CPU</small></div>
      <div class="ctrl"><select id="setBackend">
        <option value="auto">自动</option>
        <option value="gpu">WebGPU</option>
        <option value="cpu">CPU</option>
      </select></div></div>`;
}

function inferTab() {
  return `<h2>推理</h2><p>改完需要重新加载模型才生效。</p>
    <h3>上下文</h3>
    <div class="row"><div><b>上下文长度</b><small>越大越能记住更长的对话，也更吃内存</small></div>
      <div class="ctrl"><select id="setCtx">
        ${[2048, 4096, 8192].map(n => `<option value="${n}">${n} token</option>`).join('')}
      </select></div></div>
    <h3>图片</h3>
    <div class="row"><div><b>图片最长边</b><small>越小越快，448 一般够看清单据；气泡里显示的一直是原图</small></div>
      <div class="ctrl"><select id="setImgSize">
        <option value="448">448 px（推荐）</option>
        <option value="896">896 px（更清晰、更慢）</option>
        <option value="0">保持原图（上限 2048 px）</option>
      </select></div></div>
    <h3>输出</h3>
    <div class="row"><div><b>最多输出 token</b><small>回答的上限，超了会截断</small></div>
      <div class="ctrl"><input id="setMaxTok" type="number" min="32" max="2048" step="32"></div></div>
    <h3>引擎</h3>
    <div class="row"><div><b>推理引擎</b><small>${esc(ENGINE_TITLE)} —— 融合 Gated Delta Net 与 WebGPU 视觉算子，比上游构建起字更快</small></div>
      <div class="ctrl"><span class="pill">${esc(ENGINE_LABEL)}</span></div></div>
    <div class="row"><div><b>换一套构建</b><small>在网址后面加上 <code>?engine=${esc(ENGINE_OTHER)}</code> 再打开即可，两套跑的是同一个模型</small></div>
      <div class="ctrl"><button class="btn" data-action="switch-engine">换到 ${esc(ENGINE_OTHER)}</button></div></div>
    <div class="row"><div><b>应用</b><small>改完上面的设置后重新加载页面</small></div>
      <div class="ctrl"><button class="btn primary" data-action="apply-settings">应用并重新加载</button></div></div>`;
}

function cacheTab() {
  return `<h2>缓存</h2><p>模型存在浏览器里，下次打开不用再下载。</p>
    <div class="row"><div><b>已缓存</b><small id="cacheInfo">正在读取…</small></div>
      <div class="ctrl"><button class="btn" data-action="clear-cache">${icon('trash')}清除模型</button></div></div>
    <h3>运行日志</h3>
    <pre class="log" id="log"></pre>`;
}

function aboutTab() {
  return `<h2>关于</h2><p>一个在浏览器里跑的看图对话小模型。</p>
    <h3>模型</h3>
    <div class="row"><div><b>MiniCPM-V 4.7 1B</b><small>Q4_K_M 量化，约 641 MB；视觉投影 mmproj 约 1059 MB</small></div></div>
    <h3>引擎</h3>
    <div class="row"><div><b>${esc(ENGINE_TITLE)}</b><small>${esc(ENGINE_NOTE)}。跑在 WASM + WebGPU 上，模型和图片都不出这台设备</small></div></div>
    <h3>隐私</h3>
    <div class="row"><div><b>只在这台设备上处理</b><small>图片和文字不会离开浏览器。首次下载模型需要联网，之后断网也能用。</small></div></div>`;
}

function openSettings(tab) {
  if (tab) settingsTab = tab;
  $('#settings').hidden = false;
  renderSettings();
  syncSettingsControls();
  loadCacheInfo();
}
function closeSettings() { $('#settings').hidden = true; }

function syncSettingsControls() {
  const t = localStorage.getItem('minicpm.theme') || 'system';
  if ($('#setTheme')) $('#setTheme').value = t;
  if ($('#setSource')) $('#setSource').value = settings.source;
  if ($('#setBackend')) $('#setBackend').value = settings.backend;
  // 旧版本存下的值可能不在选项里（比如 3072）。直接赋 value 会变成空选中，
  // 页面显示 2048 而实际还是 3072，一「应用」就静默改掉用户原本的设置。
  if ($('#setCtx')) {
    const sel = $('#setCtx');
    const want = String(settings.ctx);
    if (![...sel.options].some(o => o.value === want)) {
      sel.insertAdjacentHTML('beforeend', `<option value="${want}">${esc(want)} token（当前）</option>`);
    }
    sel.value = want;
  }
  if ($('#setImgSize')) $('#setImgSize').value = String(settings.imageSize);
  if ($('#setMaxTok')) $('#setMaxTok').value = settings.maxTokens;
}

async function loadCacheInfo() {
  const el = $('#cacheInfo');
  if (!el) return;
  try {
    const mgr = window.__cacheManager;
    const list = mgr ? await mgr.modelManager.getModels() : [];
    if (!list.length) { el.textContent = '还没有缓存模型。'; return; }
    const mb = list.reduce((n, m) => n + Math.max(0, m.size), 0) / 1e6;
    el.textContent = `已缓存 ${mb.toFixed(0)} MB，下次打开无需重新下载。`;
  } catch {
    el.textContent = '读取缓存失败。';
  }
}

async function applySettings() {
  if ($('#setSource')) settings.source = $('#setSource').value;
  if ($('#setBackend')) settings.backend = $('#setBackend').value;
  if ($('#setCtx')) settings.ctx = clampNum($('#setCtx').value, 512, 32768, 4096);
  if ($('#setImgSize')) {
    // 空字符串 Number() 会变成 0，那正好是「保持原图」这个合法值，
    // 所以这里必须显式判断，不能让选不中就悄悄切到原图
    const raw = $('#setImgSize').value;
    if (raw !== '' && [0, 448, 896].includes(Number(raw))) settings.imageSize = Number(raw);
  }
  if ($('#setMaxTok')) settings.maxTokens = clampNum($('#setMaxTok').value, 32, 2048, 512);
  saveSettings();
  location.reload();
}

// 缓存里的权重删掉了，但已经加载进 WASM 内存的那一份不会自己消失，
// 不显式卸载的话清完还能接着聊，看起来就像没清掉。
async function unloadModel() {
  if (busy) { try { abortCtrl?.abort(); } catch { } }
  const m = model;
  model = null;
  ready = false;
  busy = false;
  loading = false;
  downloading = false;
  hasVision = false;
  backend = 'cpu';
  tightMem = false;
  stopLoadTicker();
  releaseWakeLock();
  releaseGpuLock();
  lastProgress = null;
  const dl = $('#obDl');
  if (dl) dl.hidden = true;
  if (m) { try { await m.exit(); } catch { } }
  setStatus('idle', '未加载');
  renderAll();
}

// 判断一次失败是不是「设备没了」，而不是普通推理错误。
// wllama 在 device lost 时抛的是 (ABORT)；不同浏览器还会给 device lost / OOM 之类的措辞。
function isDeviceLoss(e) {
  const s = `${e?.name || ''} ${e?.message || e || ''}`;
  return /\(ABORT\)|device\s*lost|external instance|out of memory|\bOOM\b/i.test(s);
}

function markDeviceLost(reason) {
  if (deviceLost) return;
  deviceLost = true;
  model = null;
  ready = false;
  busy = false;
  loading = false;
  downloading = false;
  hasVision = false;
  backend = 'cpu';
  tightMem = false;
  stopLoadTicker();
  releaseWakeLock();
  releaseGpuLock();
  setStatus('error', '显卡设备已丢失');
  renderBanner();
  syncComposer();
  toast('显卡设备被系统回收（显存不够）。关掉占显卡的程序，然后刷新页面');
  log('设备丢失', String(reason || '').slice(0, 200));
  renderAll();
}

async function clearCache() {
  if (loading) { toast('正在加载或下载模型，等它完成再清除'); return; }
  try {
    const mgr = window.__cacheManager;
    const list = mgr ? await mgr.modelManager.getModels() : [];
    if (!list.length) { toast('当前没有缓存的模型'); return; }
    const mb = list.reduce((n, m) => n + Math.max(0, m.size), 0) / 1e6;
    if (!confirm(`确定清除已下载的 ${mb.toFixed(0)} MB 模型？清除后当前对话不能继续，需要重新下载。`)) return;
    for (const m of list) await m.remove();
    await unloadModel();
    toast('已清除并卸载，再对话需要重新下载');
    loadCacheInfo();
  } catch (e) {
    toast(`清除失败：${e.message || e}`);
  }
}

// ---------- 事件 ----------
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const a = btn.dataset.action;
  const id = btn.dataset.id;

  switch (a) {
    case 'toggle-nav': {
      const app = $('#app');
      if (matchMedia('(max-width:820px)').matches) {
        // 手机上是抽屉，开合都走 nav-open
        app.classList.toggle('nav-open');
      } else {
        // 桌面端：收起 / 展开侧栏，收起后由顶栏按钮展开
        const collapsed = app.classList.toggle('nav-collapsed');
        app.classList.remove('nav-open');
        const btn = $('#btnNavCompact');
        if (btn) {
          btn.setAttribute('aria-label', collapsed ? '展开侧栏' : '打开侧栏');
          btn.setAttribute('title', collapsed ? '展开侧栏' : '对话列表');
        }
      }
      break;
    }
    case 'new-task': newConv(); closeSettings(); closeDrawer(); break;
    case 'open-task': currentId = id; releaseAttURLs(id); renderAll(); persistConvs(); closeSettings(); closeDrawer(); break;
    case 'del-task': {
      const c = convs.find(x => x.id === id);
      if (c && !confirm(`删除「${c.title}」？`)) return;
      deleteConv(id);
      break;
    }
    case 'use-prompt':
      $('#prompt').value = btn.dataset.prompt || '';
      syncComposer();
      $('#prompt').focus();
      break;
    case 'drop-image': dropImage(); break;
    case 'zoom-image': openLightbox(btn.querySelector('img')?.src || '', btn.dataset.thumbOnly === '1'); break;
    case 'close-lightbox': closeLightbox(); break;
    case 'copy-msg': {
      const it = cur().items.find(x => x.id === id);
      if (it) navigator.clipboard?.writeText(it.text || '').then(() => toast('已复制'));
      break;
    }
    case 'copy-code': {
      const pre = btn.closest('.code')?.querySelector('code');
      if (pre) navigator.clipboard?.writeText(pre.textContent || '').then(() => toast('已复制'));
      break;
    }
    case 'regen': regen(id); break;
    case 'start': start(); break;
    case 'reload-page': location.reload(); break;
    case 'open-settings': openSettings(btn.dataset.tab); break;
    case 'close-settings': closeSettings(); break;
    case 'set-tab': settingsTab = btn.dataset.tab; renderSettings(); syncSettingsControls(); loadCacheInfo(); break;
    case 'apply-settings': applySettings(); break;
    case 'switch-engine': {
      // 写进 localStorage，engine.js 读它；再加 URL 参数保证立刻生效
      localStorage.setItem('wllama.engine', ENGINE_OTHER);
      const u = new URL(location.href);
      u.searchParams.set('engine', ENGINE_OTHER);
      location.href = u.toString();
      break;
    }
    case 'clear-cache': clearCache(); break;
    case 'toast-act': $('#toast')._action?.(); hideToast(); break;
  }
});

document.addEventListener('change', e => {
  if (e.target.id === 'setTheme') theme.set(e.target.value);
});

$('#btnStart').addEventListener('click', start);
$('#btnSetFromGate').addEventListener('click', () => { $('#gate').hidden = true; $('#prompt').focus(); });

$('#composer').addEventListener('submit', e => {
  e.preventDefault();
  if (busy) abortCtrl?.abort();
  else send();
});

$('#btnAttach').addEventListener('click', () => $('#file').click());
$('#file').addEventListener('change', async () => {
  const f = $('#file').files?.[0];
  if (!f) return;
  try { await prepareImage(f); }
  catch (e) { toast(`图片读取失败：${e.message || e}`); }
});

$('#prompt').addEventListener('input', syncComposer);
$('#prompt').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});

$('#search').addEventListener('input', renderNav);

// 轻提示点一下就收，不用等它自己走
$('#toast').addEventListener('click', e => { if (!e.target.closest('button')) hideToast(); });

$('#headTitle').addEventListener('click', () => {
  const c = cur();
  const v = prompt('重命名这条对话', c.title);
  if (v == null) return;
  c.title = v.trim() || c.title;
  renderAll(); persistConvs();
});

$('#scroll').addEventListener('scroll', () => {
  const s = $('#scroll');
  // 离底部 80 px 以内就算「还在跟随」，轻微抖动不会把跟随关掉
  followBottom = s.scrollHeight - s.scrollTop - s.clientHeight < 80;
  $('#head').classList.toggle('scrolled', s.scrollTop > 4);
});

// 拖图片进来
document.addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
document.addEventListener('drop', async e => {
  // 拖进非图片文件时也要拦下来：不拦的话浏览器会直接导航到那个文件，对话就没了
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  const f = [...(e.dataTransfer.files || [])].find(x => x.type.startsWith('image/'));
  if (!f) { toast('只支持拖入 PNG / JPEG / WebP 图片'); return; }
  try { await prepareImage(f); } catch { toast('图片读取失败'); }
});

// 快捷键
document.addEventListener('keydown', e => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); newConv(); }
  else if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#search').focus(); }
  else if (e.key === 'Escape') {
    if ($('#lightbox') && !$('#lightbox').hidden) closeLightbox();
    else if (!$('#settings').hidden) closeSettings();
    else if (busy) abortCtrl?.abort();
  }
});

// ---------- 初始化 ----------
(async () => {
  loadConvs();
  renderAll();
  syncComposer();
  $('#themeColor').content = document.documentElement.dataset.theme === 'dark' ? '#0F1412' : '#F1F3EE';

  // 设备与缓存探测
  const rt = await probeRuntime();
  runtimeSupport = rt;

  let cachedMb = 0;
  try {
    const mgr = new Wllama({ default: wasmUrl }, { logger: { log: () => { }, debug: () => { }, warn: () => { }, error: () => { } } });
    window.__cacheManager = mgr;
    const list = await mgr.modelManager.getModels();
    if (list.length) cachedMb = list.reduce((n, m) => n + Math.max(0, m.size), 0) / 1e6;
  } catch { /* ignore */ }

  // 探测结束：首屏默认文案（「正在检查本地缓存…」）可以换成真实状态了
  cacheProbing = false;

  if (rt.blocked) {
    // 跑不了的设备（iPhone / iPad）：拦在「开始使用」之前，不触发下载；就算之前已经缓存过权重也不让点加载
    $('#obDevice').textContent = `当前设备暂不支持：${rt.detail}`;
    $('#btnStart').disabled = true;
    $('#btnStart').textContent = '当前设备暂不支持';
    $('#obHint').textContent = '请改用电脑上的 Chrome 或 Edge 打开本页；这台设备上不会下载模型' +
      (cachedMb ? `（此前已缓存 ${cachedMb.toFixed(0)} MB 权重，可在 设置 → 缓存 里清除）。` : '。');
    $('#gate').hidden = false;
    setStatus('warn', '设备不支持');
    renderBanner();
    log('设备预检', `${rt.detail}（gpu=${rt.gpu}）`);
  } else {
    const reason = {
      'no-webgpu': '浏览器不支持 WebGPU', 'no-adapter': '没有可用的 GPU',
      'no-f16': 'GPU 不支持 shader-f16', 'no-subgroups': 'GPU 不支持 subgroups 着色器', 'error': '探测失败',
    }[rt.gpu] || '不可用';
    $('#obDevice').textContent = rt.gpu === 'ok'
      ? `显卡：${rt.gpuName} · 会用 WebGPU`
      : `没有可用的 WebGPU（${reason}）· 用 CPU 兜底`;
    $('#btnStart').disabled = false;

    if (cachedMb) {
      $('#btnStart').textContent = `开始使用（已缓存 ${cachedMb.toFixed(0)} MB）`;
      $('#obHint').textContent = '模型已经在浏览器里了，点开始就直接加载。';
      // 已经缓存过，就不必看首屏，直接进对话
      $('#gate').hidden = true;
      setStatus('warn', '点这里加载');
      renderBanner();
    } else {
      $('#obHint').textContent = '首次需要下载约 1.6 GB 模型，之后打开几乎瞬间可用。建议用 Chrome / Edge。';
      renderBanner();
    }

    const local = await localModels().catch(() => null);
    // 已经有缓存时别用本地权重把它盖掉，不然按钮上的缓存大小会莫名其妙消失
    if (local && !cachedMb) {
      $('#btnStart').textContent = '开始使用（本地模型）';
      $('#obHint').textContent = '检测到 /models 里的本地权重，不下载。';
    }

    if (!crossOriginIsolated) {
      $('#obHint').textContent = '正在启用跨源隔离，页面会自动刷新一次…';
      await ensureIsolated();
    } else if (new URL(location.href).searchParams.has('coi')) {
      const u = new URL(location.href);
      u.searchParams.delete('coi');
      window.history.replaceState(null, '', u);
    }
  }

  $('#prompt').focus();
})();

// 质量回归集：只有 ?bench=quality 时才动态加载，正常使用完全不引入这份代码
window.__omniBuild = (() => {
  const s = [...document.querySelectorAll('script[src*="lcomni.js"]')].pop();
  return s ? (s.src.split('?')[1] || null) : null;
})();
if (urlParam('bench') === 'quality') {
  // 带版本号，否则改过 quality-bench.js 后浏览器还会用缓存里的旧文件
  import('./quality-bench.js?v=2')
    .then((m) => m.setup({ getModel: () => model, isReady: () => ready, settings, log }))
    .catch((e) => log('回归集加载失败', String(e.message || e)));
}

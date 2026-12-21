// 推理引擎选择
//
// 同一个界面下跑两套引擎，对比用：
//   omni      llama.cpp-omni 的构建（Gated Delta Net 融合 + WebGPU 视觉算子 + bf16）
//   upstream  wllama 3.13.0（界面原本自带的构建）
//
// 两者在聊天界面用到的 API 是同一套，差别只有 vendor 目录和 wasm 文件名，
// 所以把 import 和路径都收在这里，chat.js 只认这里的导出。
const asset = (p) => new URL(p, import.meta.url).href;
const params = new URLSearchParams(location.search);

// 换 wasm 构建时必须跟着加一，否则浏览器/CDN 会拿旧的那份（路径没变就等于没换）
const BUILD = 'f16dot3';
const versioned = (p) => `${asset(p)}?b=${BUILD}`;

const stored = localStorage.getItem('wllama.engine');
export const ENGINE =
  params.get('engine') ?? (stored === 'upstream' ? 'upstream' : 'omni');

const VENDORS = {
  omni: {
    label: 'omni',
    title: 'llama.cpp-omni 构建',
    note: 'Gated Delta Net 融合、WebGPU 视觉算子、bf16 matmul 都已合入',
    module: './vendor-omni/wllama.js',
    wasm: './vendor-omni/wllama.wasm',
    compatWasm: './vendor-omni/compat.wasm',
    compatWorker: './vendor-omni/compat.js',
  },
  upstream: {
    label: 'wllama 3.13',
    title: 'wllama 3.13.0',
    note: '上游发布的构建，用来对照性能和正确性',
    module: './vendor/wllama.js',
    wasm: './vendor/wllama.wasm',
    compatWasm: './vendor/compat.wasm',
    compatWorker: './vendor/compat.js',
  },
};

const vendor = VENDORS[ENGINE];

export const ENGINE_LABEL = vendor.label;
export const ENGINE_TITLE = vendor.title;
export const ENGINE_NOTE = vendor.note;
// 换构建时给用户看的说法：不是让他们改 engine.js，而是在网址上加参数
export const ENGINE_OTHER = ENGINE === 'omni' ? 'upstream' : 'omni';
export const wasmUrl = versioned(vendor.wasm);
export const compatResources = {
  wasm: versioned(vendor.compatWasm),
  worker: versioned(vendor.compatWorker),
};

const mod = await import(`${vendor.module}?b=${BUILD}`);
export const Wllama = mod.Wllama;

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

const stored = localStorage.getItem('wllama.engine');
export const ENGINE =
  params.get('engine') ?? (stored === 'upstream' ? 'upstream' : 'omni');

const VENDORS = {
  omni: {
    label: 'omni',
    module: './vendor-omni/wllama.js',
    wasm: './vendor-omni/wllama.wasm',
    compatWasm: './vendor-omni/compat.wasm',
    compatWorker: './vendor-omni/compat.js',
  },
  upstream: {
    label: 'wllama 3.13',
    module: './vendor/wllama.js',
    wasm: './vendor/wllama.wasm',
    compatWasm: './vendor/compat.wasm',
    compatWorker: './vendor/compat.js',
  },
};

const vendor = VENDORS[ENGINE];

export const ENGINE_LABEL = vendor.label;
export const wasmUrl = asset(vendor.wasm);
export const compatResources = {
  wasm: asset(vendor.compatWasm),
  worker: asset(vendor.compatWorker),
};

const mod = await import(vendor.module);
export const Wllama = mod.Wllama;

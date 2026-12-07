# 看图对话 · MiniCPM-V 4.7 1B in the browser

在浏览器里直接跑一个**能看图对话**的多模态小模型。没有后端、没有 API Key、照片不出本机。

- **模型**：`MiniCPM-V 4.7 1B`（Q4_K_M ≈ 641 MB）+ `mmproj-model-f16`（≈ 1059 MB）
- **引擎**：`wllama 3.13.0`（llama.cpp 的 WebAssembly 版，含 `mtmd`，原生支持 `minicpmv4_7` + `qwen35`）
- **浏览器**：Chrome / Edge（WebGPU，最快）、Safari（自动切 Asyncify 兼容模式）、Firefox

## 直接体验

**方式一：本地服务（推荐，速度最快）**

```bash
node serve.mjs          # 默认 http://localhost:8787/
```

首次点击「开始使用」会下载约 1.6 GB 模型并缓存在浏览器（OPFS）里，之后打开是秒级。

**方式二：`models/` 放本地权重**

```bash
mkdir models
# 把下面两个文件放进 models/
#   MiniCPM-V-4_7-1B-Q4_K_M.gguf
#   mmproj-model-f16.gguf
node serve.mjs
```

启动后网页会通过 `/__models` 自动发现它们，不再走网络下载。

**方式三：纯静态托管（GitHub Pages / 任意 CDN）**

把仓库内容直接托管即可。页面会自己注册 Service Worker 注入 `COOP/COEP`
（静态托管无法设置响应头，`SharedArrayBuffer` 就靠这个），然后从
[魔搭 ModelScope](https://modelscope.cn/models/openbmb/MiniCPM-V-4.7-1B-gguf)
或 [hf-mirror](https://hf-mirror.com/openbmb/MiniCPM-V-4.7-1B-gguf) 下载模型。

## 实测性能

同一张 300×241 的图片、同一台机器（NVIDIA Blackwell）：

| 指标 | CPU 单线程 | WebGPU |
|---|---|---|
| 图片描述首字延迟 | 239.8 s | **0.74 s** |
| 生成速度 | 4.7 tok/s | **约 60 tok/s** |
| 一次完整看图回答 | 266.6 s | **1.7 s** |
| 模型加载 | — | 13 s（缓存命中） |

图像编码（448×448，27 层 ViT）在 GPU 上约 8.5 s → 0.01 s。

## 文件结构

```
index.html      聊天界面（面向使用者）
chat.js         对话逻辑：加载 / 流式生成 / 中止 / 图片预处理
chat.css        样式
coi-sw.js       Service Worker：给静态托管注入 COOP/COEP
lab.html        原来的性能实验台（保留，可调 n_batch / Flash Attention 等）
app.js          lab.html 的逻辑
vendor/         wllama 3.13.0 的 wasm 与 compat 构建
serve.mjs       本地服务：Range + COOP/COEP + /models 挂载
tools/gguf-inspect.mjs   读 GGUF 头，检查版本/张量兼容性
```

## 为什么必须升级 wllama

`MiniCPM-V 4.7` 换了新的 GGUF 格式：主模型架构是 `qwen35`，带 `rope.section_order`
（canvas M-RoPE）；mmproj 声明 `clip.projector_type = minicpmv4_7` 并新增
`v.tok_embd_sep` 张量。

旧版 `wllama 3.6.1` 的 `compat.wasm` 里只有 `minicpmv4_6`，没有 `tok_embd_sep`，
加载 4.7 的 mmproj 会直接失败。`3.13.0` 两者的符号都在，替换 vendor 后即可用，
API（`setCompat` / `loadModel` / `createChatCompletion`）完全一致。

自查命令：

```bash
node tools/gguf-inspect.mjs models/mmproj-model-f16.gguf | head -25
# clip.projector_type = minicpmv4_7
```

## 注意事项

- **首次必须联网**下载模型；之后模型存在浏览器里，断网也能用。
- 清理磁盘：设置面板 →「清除已下载的模型」。
- 同一浏览器里模型是**按 URL 缓存**的。本地服务（`localhost/models/...`）和
  CDN（`modelscope.cn/...`）算两份，会各占约 1.6 GB。
- 浏览器隐私模式 / 清站点数据会丢掉缓存。
- 上下文默认 4096 token，图片按 448 px 最长边预处理（`896` 更清晰但明显更慢）。

## 许可证

`vendor/` 内的 wllama 与 llama.cpp 为 MIT（见 `THIRD_PARTY.txt`）。
模型权重遵循 OpenBMB 的模型许可，本仓库不包含权重。

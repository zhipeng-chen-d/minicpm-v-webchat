# 看图对话 · MiniCPM-V 4.7 1B in the browser

在浏览器里直接跑一个**能看图对话**的多模态小模型。没有后端、没有 API Key、照片不出本机。

- **模型**：`MiniCPM-V 4.7 1B`（Q4_K_M ≈ 641 MB）+ `mmproj-model-f16`（≈ 1059 MB）
- **引擎**：两套可选，界面里「设置 → 推理引擎」切换
  - `omni`（默认）：`@wllama/wllama` 的 llama.cpp-omni 构建，自带 Gated Delta Net 融合、
    WebGPU 视觉算子（CONV_2D_DW / GROUP_NORM / bf16 matmul）等改动
  - `wllama 3.13`：上游 wllama 3.13.0 的构建，用于对照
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

同一台机器（NVIDIA Blackwell），同一张 448×448 的图，Chrome + WebGPU，着色器已经暖过
（第一次会付 WGSL 编译时间，首字大约多 1.5 s）：

| 指标 | omni | wllama 3.13 | CPU 单线程 |
|---|---|---|---|
| 看图首字延迟 | 2.03 s（其中图像编码 0.53 s） | **0.73 s** | 239.8 s |
| 一次完整看图回答 | 2.1 s | **0.8 s** | 266.6 s |
| ~400 token 文字预填充首字 | 6.51 s | **2.28 s** | — |

上面是最早的基线（`n_batch 2048 / n_ubatch 512`）。那个 6.51 s 后来查清了，**不是算子慢**：

- `n_batch` / `n_ubatch` 决定 compute buffer 有多大（2048/512 时约 489 MB）。投影器再放上 GPU
  （1059 MB）之后整机显存刚好顶满，驱动把主模型降级到慢速内存：纯文字预填充从 1.2 s 变成
  8.6 s，decode 从 63 掉到 19 tok/s，而看图反而只要 1.7 s。
- 把 `n_ubatch` 从 512 降到 256（compute buffer 约 245 MB）就完全恢复，`n_batch` 可以留在 2048。

实测扫描（同一句 912 字提示词，投影器都在 GPU，只改这两个参数）：

| n_batch / n_ubatch | 首字 |
|---|---|
| 2048 / 512 | 8.61 / 8.81 s |
| 2048 / 384 | 1.22 / 1.43 s |
| **2048 / 256（当前默认）** | **1.08 / 1.29 s** |
| 1024 / 256 | 1.11 / 1.26 s |
| 512 / 128 | 1.22 / 1.37 s |

512 就是悬崖，所以取 256 留一倍余量。今天用同一句提示词复测：

| 指标 | omni（当前 vendor-omni） | wllama 3.13 |
|---|---|---|
| 文字预填充首字（912 字） | **1.08 – 1.29 s** | 0.93 / 0.95 / 1.01 s |
| 文字预填充首字（917 字，空载复测） | **1.26 / 1.28 s** | — |
| 文字预填充首字（3554 字） | 3.70 s（线性，约 960 tok/s） | — |
| 同轮追问（KV cache 命中） | 0.59 / 0.60 s | — |
| 448×448 看图首字 | **0.80 – 0.88 s**（答对） | 0.86 s（答对） |
| 1024×1024 看图首字 | **0.80 s**（答对） | — |
| 首字自检（健康值） | 0.26 – 0.28 s | — |

定位过程用的诊断开关留在了 fork 里：`-DGGML_WEBGPU_HOG_MB=<n>` 会在 WebGPU device 上
空占 n MiB，且与视觉代码无关。给「投影器在 CPU」的版本挂上 1 GB，预填充立刻从 1.2 s 掉到
8.5 s —— 这就证明变慢的是显存压力，而不是 CLIP 的算子实现。

### 显存被别的页面占着，同样会慢 6 倍以上

同一句 917 字提示词、同一时段、同一份构建，只改变浏览器里还有几个页面占着显存：

| 状态 | 提示词 | 首字 |
|---|---|---|
| 另有 2 个 `bench.html` 标签页，各按 512 ubatch 占约 489 MB | 917 字 | **8.42 s** |
| 只留本应用，机器空载 | 917 字（同一句） | **1.26 – 1.28 s** |

也就是说「本应用自己的分配没超限」并不等于「不会变慢」——问题的边界在 `wgpu::Device`
（整块 GPU），页面之间既没有共享预算，也没有任何告警。所以 `lcomni.js` 加了两道防护：

- **跨标签页互斥**（`navigator.locks`）：同一时间只允许一个标签页持有 GPU 模型。
  第二个标签页会提示「显卡被另一个窗口占用」，前一个关掉后约 2 s 自动恢复可加载。
- **加载后首字自检**：静默跑两遍最短推理（第一遍含 shader 编译，取第二遍）。
  健康时 0.26 – 0.28 s，超过 2.5 s 自动降到 `1024 / 128` 重载一次；仍超时则状态标为
  「就绪 · GPU（显存偏紧）」。想关掉自检加 `?guard=0`。
  降级分支已用 `?guardms=50` 验证过（加载中 → 显存偏紧，重载中 → 就绪 · GPU（显存偏紧），
  重载后正常出字）。
- **用起来之后再复检**：自检只能看到「加载那一刻」的显存状况。加载完再去开游戏、开一堆
  重页面，页面自己不会知道。所以短提问（< 800 字）如果首字超过 2.5 s，会在后台补跑一次
  自检（不阻塞本次回答）：复测超阈值就把状态改成「就绪 · GPU（显存偏紧）」并提示一次，
  恢复后自动改回「就绪 · GPU」。两次复检至少间隔 60 s，避免反复测速。
  可调：`?recheckms=3000` 改触发阈值，`?guard=0` 一并关掉自检与复检。
  复检的「变紧 / 恢复」两条分支用 `__omni.setTight(true)` + `__omni.recheck()` 手动验过，
  发完一问之后状态也不会再被普通「就绪 · GPU」冲掉。

排查时可在控制台看 `__omni.state`（当前配置与最近一次自检耗时），
用 `__omni.probe()` 现场复测首字。**测速前先关掉其他标签页**，否则读数会差好几倍。

两套引擎现在基本齐平；剩下的差距在 omni 的 bf16 matmul 仍走标量装载（`VEC_SIZE=1`）。

上表是最初的基线。之后 omni 侧陆续合入了几轮 WebGPU 优化（ViT 切片编码、bind group
跨 token 复用、tiled flash_attn 的 f16 packed dot），本节数字尚未按新构建重测；
仓库里 `vendor-omni/` 实际对应的 commit 见 `vendor-omni/manifest.json`。

## 质量回归集

速度之外还要盯住「答对没有」。`quality-bench.js` 里固定了 11 道题，覆盖之前踩过的坑：

| 用例 | 期望 | 说明 |
|---|---|---|
| `count25` / `count40` | 25 / 40 | 逐条编号的清单，只答条数 |
| `count110` | 110 | 历史退化点：曾经答成 111 |
| `lookup` | 4 | 定点查某个编号的数量 |
| `reverse` | P503 | 反查「数量为 9 的编号」 |
| `arith` | 29 | 17+3+3+3+3，模型会写推理过程 |
| `format` | OK | 严格只回两个字母 |
| `logic` | 否 | 三段论否定 |
| `multiturn` | 7413 | 多轮指代 |
| `needle` | ZQ7K | 约 3 千字里找暗号 |
| `vision` | 红 + 蓝 | 本地 canvas 生成左红右蓝图 |

跑法（只有带参数时才加载这份代码，正常使用零开销）：

```bash
# 打开后点「加载模型」，再在控制台执行
__bench.run()                    # 全量
__bench.run({ only: ['count110'] })  # 只跑某几条
```

结果会同时打到控制台的日志里：`回归 通过/失败：计数 110 条`，返回的 JSON 含每条的首字、
总耗时和原始回答。也可以直接 `?bench=quality&autorun=1` 让它在加载完成后自动跑一遍
（结果打到 console，`__benchResult` 里也有）。

当前基线（RTX 4060 Laptop，4096 ctx，权重热）：

| 轮次 | 通过 | 平均首字 |
|---|---|---|
| 冷启动后第一遍 | 11/11 | 0.89 s |
| 紧接着第二遍 | 11/11 | 0.44 s |

完整记录在 `bench/quality-baseline.json`。

## 引擎切换

`engine.js` 决定加载哪份 wasm：

```bash
node serve.mjs
# http://localhost:8787/                      默认 omni
# http://localhost:8787/?engine=upstream      换成 wllama 3.13
# http://localhost:8787/?engine=omni&threads=8  顺便指定线程数
```

设置面板里的「推理引擎」会写进 `localStorage`，点「应用并重新加载」生效。

## 文件结构

```
index.html      聊天界面（LComni 皮肤，正式入口）
lcomni.js       对话逻辑：加载 / 流式生成 / 中止 / 图片预处理 / 显存互斥与自检
quality-bench.js 质量回归集（11 道固定题），仅 ?bench=quality 时动态加载
bench/          质量回归集的基线记录
lcomni.css      界面样式（青瓷 / 墨 / 朱砂 token，浅色与深色）
classic.html    上一版深色界面（保留对照）
chat.js         classic.html 的逻辑
chat.css        classic.html 的样式
coi-sw.js       Service Worker：给静态托管注入 COOP/COEP
lab.html        性能实验台（保留，可调 n_batch / Flash Attention 等）
app.js          lab.html 的逻辑
engine.js       选择引擎（omni / upstream）与 wasm 路径
vendor/         wllama 3.13.0 的 wasm 与 compat 构建
vendor-omni/    llama.cpp-omni 构建的 wasm 与 compat 构建（manifest.json 记录对应 commit）
serve.mjs       本地服务：Range + COOP/COEP + /models 挂载
tools/gguf-inspect.mjs   读 GGUF 头，检查版本/张量兼容性
```

界面配色不是随手取的：`lcomni.css` 里的 `--chrome / --surface / --ink / --jade / --cinnabar`
逐字来自 `lhtool/minicpm-design/tokens/*.json`，改色请先改 token 再同步过来。
`ui.html` 是同一套设计的高保真原型（不接引擎），留着对照。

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

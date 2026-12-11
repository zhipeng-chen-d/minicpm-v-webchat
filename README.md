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
空占 n MiB，且与视觉代码无关。**注意它的用途在本轮被修正**：干净机器上挂 1 GB 只确认了
「显存确实多占了」，并没有让推理变慢（1362 → 1359 ms）；当年「挂 1 GB → 8.5 s」那次读数
是被机器上其他 GPU 负载污染的。它适合用来验证显存占用，不适合当慢速的复现开关。

### 变慢的主因是 GPU 被抢占，不只是显存被占

同一台机器、同一份构建、同一个页面，只改变「还有谁在用显卡」，自检首字（`1+1=`）：

| 场景 | 显存总量 | GPU 利用率 | 自检首字 |
|---|---|---|---|
| 机器干净，只有本页面 | 4.3 GB | 4 % | **0.26 – 0.28 s** |
| 页内额外空闲分配 2 GB（写入过） | 5.6 GB | 2 % | 0.36 s |
| 另有一个 3D 游戏在跑 | 4.8 GB | **100 %** | **1.02 – 1.04 s** |
| HOG 诊断构建（额外常驻 1.28 GB） | 5.6 GB | 2 % | 0.27 s |

三件事可以分开看：

- **纯显存占用，代价有限**：多占 1.3 – 2 GB、显存还剩 2 GB 以上时，只慢约 40 %。
- **算力争抢，代价很大**：游戏把 GPU 利用率打满时，还有 3 GB 空闲显存，首字照样从
  0.26 s 变成 1.02 s（4 倍）。这不是权重被降级到慢速内存，而是计算队列在等显卡。
- **两者叠加**才会出现更糟的情况：一方面显存吃紧，另一方面还要跟别的负载抢算力。

### 顺带更正一条早先的结论

早先做过一次「同 device 空占 1 GB → 预填充从 1.2 s 掉到 8.5 s」的实验，并据此把 8 倍退化
归因于显存被顶满。这次用 `omni-wasm.yml` 的 `hog_mb=1024` 重新构建（run `48716784403`），
干净环境下实测：

| 构建 | 常驻显存 | needle 首字 |
|---|---|---|
| 原版 | 4302 MiB | 1362 ms |
| HOG（额外 1024 MiB） | 5585 MiB | **1359 ms** |

分配确实生效了（总量 +1283 MiB），但推理一点没变慢。所以那次 8.5 s 应该是当时机器上
还有其他 GPU 负载（游戏/别的标签页）造成的，**不是**那 1 GB 本身。早先「2 个 bench 标签页
→ 8.42 s」也一样可疑：如果那两个页面当时在跑推理，那就是算力争抢而不是显存压力。
这一条仍待在干净环境下重测。

同时解释一下当时为什么「重编的产物没占到 1 GB」：`#ifdef GGML_WEBGPU_HOG_MB` 里还有一层
`if (hog_bytes > 0)`，没传 `hog_mb` 时宏为 0，代码照常编进去（二进制里能看到字符串）却不会
真的分配 —— 正是当时的现象。

### 对应的防护

不管慢是来自显存还是算力，**症状都是首字变慢**，所以判据用首字耗时是对的，只是文案不该
只提显存。如果只靠「本应用自己的分配没超限」判断，会漏掉这两种情况：

- **跨标签页互斥**（`navigator.locks`）：同一时间只允许一个标签页持有 GPU 模型。
  第二个标签页会提示「显卡被另一个窗口占用」，前一个关掉后约 2 s 自动恢复可加载。
- **加载后首字自检**：静默跑两遍最短推理（第一遍含 shader 编译，取第二遍）。
  健康时 0.26 – 0.28 s，超过 2.5 s 自动降到 `1024 / 128` 重载一次；仍超时则状态标为
  「就绪 · GPU（显卡繁忙）」。想关掉自检加 `?guard=0`。
  降级分支已用 `?guardms=50` 验证过（加载中 → 显卡繁忙，重载中 → 就绪 · GPU（显卡繁忙），
  重载后正常出字）。
- **用起来之后再复检**：自检只能看到「加载那一刻」的状况。加载完再去开游戏、开一堆
  重页面，页面自己不会知道。所以短提问（< 800 字）如果首字超过 2.5 s，会在后台补跑一次
  自检（不阻塞本次回答）：复测超阈值就把状态改成「就绪 · GPU（显卡繁忙）」并提示一次，
  恢复后自动改回「就绪 · GPU」。两次复检至少间隔 60 s，避免反复测速。
  可调：`?recheckms=3000` 改触发阈值，`?guard=0` 一并关掉自检与复检。
  复检的「变紧 / 恢复」两条分支用 `__omni.setTight(true)` + `__omni.recheck()` 手动验过，
  发完一问之后状态也不会再被普通「就绪 · GPU」冲掉。

### 显存超额分配的结果不是变慢，是设备被丢弃

继续加显存时没有出现「平滑变慢」，而是直接丢设备：

| 额外分配 | 结果 |
|---|---|
| 2 GB（8 × 250 MB，写入过） | 自检 0.26 → 0.36 s，只是略慢 |
| 再 2 GB | `submit: A valid external Instance reference no longer exists`，`__omni.probe()` 报 `(ABORT)`，显存瞬间回落到空闲 —— **device lost** |

原来这种情况下页面仍然显示「就绪」、能继续发消息，但每一条都会失败（`出错了：(ABORT)`），
用户只能自己想到刷新。现在补了处理：

- 识别 device lost（`(ABORT)` / `device lost` / `OOM` 等），立刻 `deviceLost = true`：
  横幅改成「显卡设备被系统回收」并给出**刷新页面**按钮，状态灯变成「显卡设备已丢失」，
  发送按钮禁用，GPU 锁释放，这一条消息里直接说明原因而不是只抛 `(ABORT)`。
- `detectGpu()` 加重试：设备刚被回收时 GPU 进程还在重启，第一次往往拿不到 adapter，
  原来会静默落到 CPU（这台机器上等于慢上百倍），现在等 1.2 s 重试两次再决定。
- 已验证：故意占满显存 → 发消息 → 横幅出现、状态正确、发送禁用；刷新后恢复。

排查时可在控制台看 `__omni.state`（含 `deviceLost`、最近一次自检耗时），
用 `__omni.probe()` 现场复测首字。**测速前先关掉其他标签页和占显卡的程序**，否则读数会差好几倍。

两套引擎现在基本齐平。bf16 matmul 也早已不是标量装载：`89e11d9`（load bf16 weights
four values at a time）把权重装载改成一次读两个 u32、覆盖 4 个值，已在 `vendor-omni/`
对应的构建里。

上表是最初的基线。之后 omni 侧陆续合入了几轮 WebGPU 优化（ViT 切片编码、bind group
跨 token 复用、tiled flash_attn 的 f16 packed dot、bf16 向量化装载）。按当前构建重测
（v22，11 题回归集）：平均首字 940 ms、平均 77 tok/s、3 千字长文首字 1.41 s、448×448
看图首字 1.08 s、11/11 通过。仓库里 `vendor-omni/` 实际对应的 commit 见
`vendor-omni/manifest.json`。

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
__bench.run()                     # 全量（含每条的解码速度）
__bench.run({ only: ['count110'] })   # 只跑某几条
__bench.pin()                     # 把最近一次结果固定为基线
__bench.compare()                 # 与基线对比，返回 { ok, items }
__bench.soak({ turns: 80 })       # 长会话浸泡
__bench.export()                  # 导出最近一次回归 + 浸泡 + 基线
```

结果会同时打到控制台的日志里：`回归 通过/失败：计数 110 条 · 78.2 字符/秒`。返回的 JSON
含每条的首字、总耗时、解码速度和原始回答；最近一次结果自动存进 `localStorage`，
`__bench.compare()` 只报「通过→失败」和「首字涨超 30% 且至少 100 ms」这两类真正需要看的差异。

也可以 `?bench=quality&autorun=1` 让页面加载完成后自动跑一遍；再加 `&soak=80` 会接着跑浸泡。

当前基线（RTX 4060 Laptop，4096 ctx）：

| 轮次 | 通过 | 平均首字 | 平均解码 |
|---|---|---|---|
| 冷启动后第一遍 | 11/11 | 0.89 s | — |
| 紧接着第二遍 | 11/11 | 0.44 s | 64–78 字符/秒 |

### 长会话浸泡

`__bench.soak()` 每轮让模型回答一个唯一数字，历史只增不减，最后回查第 1 轮的数字。
`soak({ turns, pad })` 的 `pad` 给每轮追加等长填充，用来区分「周期由轮数决定」还是
「由累计 token 数决定」。

**修复前**（默认 `checkpoint_min_step`）80 轮：

| 指标 | 结果 |
|---|---|
| 准确率 | **80/80**，回查第 1 轮得 `101`（早期内容没丢） |
| 首字 | 0.27 → 0.48 s（1.76×，随历史线性增长） |
| 解码 | 64 字符/秒，全程稳定 |
| JS 堆 | 4 → 6 MB（无泄漏迹象） |
| 复测自检 | 0.26 s → 0.26 s（跑完浸泡后仍然健康） |

首字序列有明显锯齿：**每 7 轮出现一次 2–3 倍的尖峰**（0.56 → 0.73 s，随总历史变高），
尖峰过后立刻回落到缓慢上升的基线。当时推测是提示缓存被周期性丢弃，但上下文才几百
token，远没到 4096 的上限。

### 锯齿的成因：混合架构的 context checkpoint 被间距规则删光

模型是 `qwen35` 混合架构（SSM + 每 4 层一个全注意力，`full_attention_interval = 4`）。
这类模型的全注意力层很少，前缀复用靠 llama.cpp 的 **context checkpoint**：复用要求
「从最近一个 checkpoint 接着算」。而 checkpoint 的淘汰规则是「与上一个存活 checkpoint
相距不足 `checkpoint_min_step` 就删」，默认 `8192`——短于 8192 token 的会话里几乎每个
checkpoint 都落在这个范围内，于是只剩最旧的一个，需要时只能从头重新预填充。

日志把两种状态分得很清楚：

```
restored context checkpoint (n_tokens = 574, n_past = 574, ...)   ← 正常轮次
erased invalidated context checkpoint (pos_min = 11, ...)          ← 尖峰那轮
```

两个对照实验确认了它：

- 固定 prompt 连跑 18 次：97–108 ms，完全平直 —— 短 prompt 说明不了问题
- 每轮加 300 字填充：周期从 7 轮压缩到 2 轮 —— 周期由累计 token 数决定，不是轮数

修法是把 `checkpoint_min_step` 设 0（关闭最小间距）。`wllama` 的 glue 层早就声明了
这个字段，但 `loadModel()` 没转发，所以调用方设了也不生效（已在 `feat/omni-backend`
修复）。**修复后** 80 轮：

| 指标 | 修复前 | 修复后（`checkpoint_min_step = 0`） |
|---|---|---|
| 首字 | 0.27 → 0.48 s，每 7 轮 2–3 倍尖峰 | **0.28 → 0.33 s，无尖峰** |
| 漂移（末/首） | 1.76× | **1.08×** |
| 准确率 | 80/80 | 50/50（另跑 80 轮同样无尖峰） |
| 显存 | 4302 MiB | 4268 MiB（无额外占用） |

代价是短会话前几轮的基线略高（约 0.19 → 0.28 s，每轮都要存/恢复 checkpoint），
换来的是一条不再随历史增长的平线。参考 llama.cpp #20225、#25023、PR #28302。

数据在 `bench/soak-baseline.json`。

完整记录：`bench/quality-baseline.json`、`bench/soak-baseline.json`。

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

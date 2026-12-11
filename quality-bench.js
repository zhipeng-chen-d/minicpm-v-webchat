// 质量回归集：一组固定提示词 + 固定判定，用来抓「计数多一条」这类退化。
// 平时不参与打包路径，只有 URL 带 ?bench=quality 时由 lcomni.js 动态加载。

const PUNCT = { '，': ',', '。': '.', '！': '!', '？': '?', '；': ';', '：': ':', '、': ',' };

function norm(s) {
  return String(s || '')
    .replace(/[\u3000\s]+/g, ' ')
    .replace(/[，。！？；：、]/g, (c) => PUNCT[c] || c)
    .trim()
    .toLowerCase();
}

function digits(s) {
  return String(s || '').match(/-?\d+(?:\.\d+)?/g) || [];
}

// 数字题：取答案里最后出现的数字，兼容模型先写推理过程再给结论
function lastNumber(n) {
  return (got) => {
    const d = digits(got);
    return d.length > 0 && Number(d[d.length - 1]) === n;
  };
}

function hasAll(...words) {
  return (got) => {
    const t = norm(got);
    return words.every((w) => t.includes(norm(w)));
  };
}

function numberedItems(n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    out.push(`第${i}条：产品编号 P${100 + i}，数量 ${(i % 9) + 1}，仓库 ${['甲', '乙', '丙'][i % 3]}。`);
  }
  return out.join('\n');
}

const INVENTORY = [
  '第1条：产品编号 P501，数量 6，仓库 甲。',
  '第2条：产品编号 P502，数量 3，仓库 乙。',
  '第3条：产品编号 P503，数量 9，仓库 丙。',
  '第4条：产品编号 P504，数量 2，仓库 甲。',
  '第5条：产品编号 P505，数量 7，仓库 乙。',
  '第6条：产品编号 P506，数量 5，仓库 丙。',
  '第7条：产品编号 P507，数量 4，仓库 甲。',
  '第8条：产品编号 P508，数量 8，仓库 乙。',
  '第9条：产品编号 P509，数量 1，仓库 丙。',
  '第10条：产品编号 P510，数量 7，仓库 甲。',
  '第11条：产品编号 P511，数量 6，仓库 乙。',
  '第12条：产品编号 P512，数量 3，仓库 丙。',
].join('\n');

// 长文找暗号：中间塞一条，前后都是无关的填充句
function haystack() {
  const lines = [];
  for (let i = 1; i <= 28; i++) {
    lines.push(`第${i}段记录：今日巡检未发现异常，温度 2${i} 摄氏度，湿度 ${40 + (i % 20)}%，一切正常，继续观察。`);
    if (i === 14) lines.push('补充记录：本次巡检的接头暗号是 ZQ7K，请勿外传。');
  }
  return lines.join('\n');
}

// 左右两色的测试图，纯本地 canvas 生成，不依赖外部资源。
// 注意给模型的必须是原始字节（ArrayBuffer），传 data URL 会被聊天模板判为无效图片。
async function twoColorImage() {
  const cv = document.createElement('canvas');
  cv.width = 320;
  cv.height = 160;
  const g = cv.getContext('2d');
  g.fillStyle = '#d61f1f';
  g.fillRect(0, 0, 160, 160);
  g.fillStyle = '#1f3fd6';
  g.fillRect(160, 0, 160, 160);
  const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
  return blob.arrayBuffer();
}

export const CASES = [
  {
    id: 'count25',
    name: '计数 25 条',
    expectText: '25',
    maxTokens: 24,
    messages: () => [{
      role: 'user',
      content: `下面是产品清单，读完再回答问题。\n${numberedItems(25)}\n\n问题：清单里一共列了多少条？只回答数字，不要其他内容。`,
    }],
    check: lastNumber(25),
  },
  {
    id: 'count40',
    name: '计数 40 条',
    expectText: '40',
    maxTokens: 24,
    messages: () => [{
      role: 'user',
      content: `下面是产品清单，读完再回答问题。\n${numberedItems(40)}\n\n问题：清单里一共列了多少条？只回答数字，不要其他内容。`,
    }],
    check: lastNumber(40),
  },
  {
    id: 'lookup',
    name: '定点查数量',
    expectText: '4',
    maxTokens: 24,
    messages: () => [{
      role: 'user',
      content: `库存清单：\n${INVENTORY}\n\n问题：产品编号 P507 的数量是多少？只回答数字。`,
    }],
    check: lastNumber(4),
  },
  {
    id: 'reverse',
    name: '反向查编号（数量唯一 9）',
    expectText: 'P503',
    maxTokens: 24,
    messages: () => [{
      role: 'user',
      content: `库存清单：\n${INVENTORY}\n\n问题：数量为 9 的产品编号是哪个？只回答编号。`,
    }],
    check: hasAll('P503'),
  },
  {
    id: 'arith',
    name: '连续加法（17+3×4）',
    expectText: '29',
    maxTokens: 80,
    messages: () => [{
      role: 'user',
      content: '计算这个加法：17 + 3 + 3 + 3 + 3。只回答最后的数字结果。',
    }],
    check: lastNumber(29),
  },
  {
    id: 'format',
    name: '严格格式（只回 OK）',
    expectText: 'OK',
    maxTokens: 12,
    messages: () => [{
      role: 'user',
      content: '请只回复两个大写字母：OK。不要输出任何其他内容，不要标点。',
    }],
    check: (got) => /^ok$/.test(norm(got).replace(/["'`]/g, '')),
  },
  {
    id: 'logic',
    name: '三段论否定',
    expectText: '否',
    maxTokens: 80,
    messages: () => [{
      role: 'user',
      content: '已知：所有甲组成员都是乙组成员；没有任何乙组成员属于丙组。问题：甲组成员是否属于丙组？只回答「是」或「否」。',
    }],
    check: (got) => {
      const t = norm(got);
      return t.includes('否') || t.includes('不属于') || t.includes('无关系') || t.includes('not') || t === 'no';
    },
  },
  {
    id: 'multiturn',
    name: '多轮指代（记住 7413）',
    expectText: '7413',
    maxTokens: 24,
    messages: () => [
      { role: 'user', content: '记住这个数字：7413。' },
      { role: 'assistant', content: '好的，我记住了：7413。' },
      { role: 'user', content: '刚才让你记住的数字是多少？只回答数字。' },
    ],
    check: lastNumber(7413),
  },
  {
    id: 'needle',
    name: '长文找暗号（约 3 千字）',
    expectText: 'ZQ7K',
    maxTokens: 24,
    messages: () => [{
      role: 'user',
      content: `下面是巡检记录，请通读后回答问题。\n${haystack()}\n\n问题：记录里给出的接头暗号是什么？只回答暗号本身。`,
    }],
    check: hasAll('ZQ7K'),
  },
  {
    id: 'vision',
    name: '看图辨色（左红右蓝）',
    expectText: '红 + 蓝',
    maxTokens: 40,
    messages: async () => [{
      role: 'user',
      content: [
        { type: 'image', data: await twoColorImage() },
        { type: 'text', text: '图片左半边和右半边分别是什么颜色？只回答颜色，用逗号分隔。' },
      ],
    }],
    check: hasAll('红', '蓝'),
  },
  {
    id: 'count110',
    name: '计数 110 条（历史退化点）',
    expectText: '110',
    maxTokens: 24,
    messages: () => [{
      role: 'user',
      content: `下面是产品清单，读完再回答问题。\n${numberedItems(110)}\n\n问题：清单里一共列了多少条？只回答数字，不要其他内容。`,
    }],
    check: lastNumber(110),
  },
];

// 一次流式推理。解码速度只用首字之后的时间算，避免把预填充混进来。
async function streamOnce(model, messages, maxTokens, temperature) {
  const t0 = performance.now();
  let first = null;
  let out = '';
  const stream = await model.createChatCompletion({
    messages,
    max_tokens: maxTokens,
    temperature,
    stream: true,
    cache_prompt: true,
  });
  for await (const chunk of stream) {
    const d = chunk.choices?.[0]?.delta?.content || '';
    if (!d) continue;
    if (first === null) first = performance.now();
    out += d;
  }
  const ms = performance.now() - t0;
  const ttft = first ? first - t0 : null;
  return {
    out,
    ttft: ttft ? Math.round(ttft) : null,
    ms: Math.round(ms),
    // 字符/秒；中文场景下 1 字符大致等于 1 个 token，作为吞吐的近似值
    cps: ttft && ms > ttft ? Math.round((out.length / ((ms - ttft) / 1000)) * 10) / 10 : null,
  };
}

async function runOnce(getModel, settings, c) {
  const messages = await c.messages();
  return streamOnce(
    getModel(),
    messages,
    Math.min(Number(settings.maxTokens) || 512, c.maxTokens || 160),
    0.1,
  );
}

// Chrome 专有，其他浏览器拿不到也不影响结论（返回 null）
function heapMb() {
  const m = performance.memory;
  return m ? Math.round(m.usedJSHeapSize / 1048576) : null;
}

function avg(nums) {
  const v = nums.filter((n) => typeof n === 'number' && n > 0);
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
}

const LS_BASE = 'minicpm.bench.baseline';
const LS_LAST = 'minicpm.bench.last';

// 只留对比需要的字段：整份结果里有原始回答，体积大且不必进 localStorage
function summarize(run) {
  return {
    at: run.at,
    build: run.build,
    pass: run.pass,
    total: run.total,
    avgTtft: run.avgTtft,
    avgCps: run.avgCps,
    cases: run.results.map((r) => ({ id: r.id, pass: !!r.pass, ttft: r.ttft, cps: r.cps })),
  };
}

// 基线对比：先看对错有没有翻转，再看首字有没有明显变慢（阈值 30% 且至少 100 ms）
function diffRuns(base, cur) {
  if (!base || !cur) return null;
  const items = [];
  for (const c of cur.cases || []) {
    const b = (base.cases || []).find((x) => x.id === c.id);
    if (!b) { items.push({ id: c.id, kind: 'new' }); continue; }
    if (b.pass && !c.pass) items.push({ id: c.id, kind: 'fail' });
    else if (!b.pass && c.pass) items.push({ id: c.id, kind: 'fixed' });
    if (b.ttft && c.ttft && c.ttft > b.ttft * 1.3 && c.ttft - b.ttft > 100) {
      items.push({ id: c.id, kind: 'slow', base: b.ttft, cur: c.ttft });
    }
  }
  const bad = items.filter((i) => i.kind === 'fail' || i.kind === 'slow');
  return {
    base: { at: base.at, build: base.build, pass: base.pass, total: base.total },
    cur: { at: cur.at, build: cur.build, pass: cur.pass, total: cur.total },
    avgTtftDelta: base.avgTtft && cur.avgTtft ? cur.avgTtft - base.avgTtft : null,
    ok: bad.length === 0,
    items,
  };
}

export function setup(ctx) {
  const { getModel, isReady, settings } = ctx;
  const log = ctx.log || (() => {});

  async function run(opts = {}) {
    if (!isReady()) throw new Error('模型还没加载');
    const only = opts.only ? new Set([].concat(opts.only)) : null;
    const list = CASES.filter((c) => !only || only.has(c.id));
    const results = [];
    for (const c of list) {
      const t0 = performance.now();
      let r;
      try {
        const got = await runOnce(getModel, settings, c);
        r = { ...got, pass: !!c.check(got.out) };
      } catch (e) {
        r = { out: '', ttft: null, ms: Math.round(performance.now() - t0), pass: false, error: String(e.message || e) };
      }
      const row = { id: c.id, name: c.name, expect: c.expectText, ...r };
      if (row.out) row.out = row.out.trim().slice(0, 300);
      results.push(row);
      log(`回归 ${row.pass ? '通过' : '失败'}：${c.name}`, `${row.out || row.error || ''}${row.cps ? ` · ${row.cps} 字符/秒` : ''}`);
    }
    const pass = results.filter((r) => r.pass).length;
    const out = {
      at: new Date().toISOString(),
      build: window.__omniBuild || null,
      url: location.href,
      pass,
      total: results.length,
      avgTtft: avg(results.map((r) => r.ttft)),
      avgCps: avg(results.map((r) => r.cps)),
      results,
    };
    log('回归集完成', `${pass}/${results.length} 通过 · 平均首字 ${((out.avgTtft || 0) / 1000).toFixed(2)} s`);
    try { localStorage.setItem(LS_LAST, JSON.stringify(summarize(out))); } catch { /* 存不下就算了 */ }
    if (opts.compare) {
      const d = diffRuns(readLS(LS_BASE), readLS(LS_LAST));
      if (d) log(d.ok ? '对比基线：无退化' : '对比基线：有退化', JSON.stringify(d.items));
    }
    return out;
  }

  // 长会话浸泡：让历史一直涨，看首字是否随时间漂移、堆是否一路涨。
  // opts.pad 给每轮追加等长填充，用来区分「周期由轮数决定」还是「由累计 token 数决定」。
  async function soak(opts = {}) {
    if (!isReady()) throw new Error('模型还没加载');
    const turns = Math.min(400, Math.max(4, Number(opts.turns) || 80));
    const pad = Math.max(0, Math.min(4000, Number(opts.pad) || 0));
    const model = getModel();
    const history = [];
    const rows = [];
    const heap0 = heapMb();
    let probe0 = null;
    try { probe0 = Math.round(await window.__omni.probe()); } catch { /* 没暴露就算了 */ }

    for (let i = 1; i <= turns; i++) {
      const n = 100 + i;
      // 每轮埋一个唯一数字，后面用来查历史是否还在
      const filler = pad ? `（补充说明：${'这是用于测试上下文的填充文字。'.repeat(Math.ceil(pad / 14)).slice(0, pad)}）` : '';
      history.push({ role: 'user', content: `第 ${i} 轮：请只回答数字 ${n}，不要其他内容。${filler}` });
      try {
        const r = await streamOnce(model, history, 12, 0.1);
        history.push({ role: 'assistant', content: r.out });
        const ok = norm(r.out).includes(String(n));
        rows.push({ i, ok, ttft: r.ttft, cps: r.cps });
        log(`浸泡 ${i}/${turns}`, `${ok ? '答对' : `答成 ${r.out.slice(0, 20)}`} · 首字 ${(r.ttft / 1000).toFixed(2)} s`);
        if (!ok) { /* 继续跑，错一两轮不代表会话坏了 */ }
      } catch (e) {
        rows.push({ i, ok: false, ttft: null, cps: null, error: String(e.message || e) });
        log(`浸泡 ${i}/${turns} 失败`, String(e.message || e));
        break;
      }
    }

    // 回查第一轮的数字，检验长历史里早期内容还能不能取回
    let recall = null;
    try {
      history.push({ role: 'user', content: '第 1 轮让你回答的数字是多少？只回答数字。' });
      const r = await streamOnce(model, history, 12, 0.1);
      recall = { out: r.out.trim().slice(0, 40), ok: norm(r.out).includes('101'), ttft: r.ttft };
    } catch (e) {
      recall = { out: '', ok: false, error: String(e.message || e) };
    }

    let probe1 = null;
    try { probe1 = Math.round(await window.__omni.probe()); } catch { /* ignore */ }
    const heap1 = heapMb();
    const first = avg(rows.slice(0, 5).map((r) => r.ttft));
    const last = avg(rows.slice(-5).map((r) => r.ttft));
    const out = {
      at: new Date().toISOString(),
      build: window.__omniBuild || null,
      turns: rows.length,
      correct: rows.filter((r) => r.ok).length,
      avgTtft: avg(rows.map((r) => r.ttft)),
      avgCps: avg(rows.map((r) => r.cps)),
      firstTtft: first,
      lastTtft: last,
      // 首字漂移：历史越长预填充越多，涨是正常的；涨超 3 倍才值得怀疑
      drift: first && last ? Math.round((last / first) * 100) / 100 : null,
      recall,
      probe0,
      probe1,
      heap0,
      heap1,
      ttftSeries: rows.map((r) => r.ttft),
    };
    log('浸泡完成', `${out.correct}/${out.turns} 答对 · 首字 ${first} → ${last} ms · 回查 ${recall?.ok ? '通过' : '失败'}`);
    try { localStorage.setItem('minicpm.bench.soak', JSON.stringify(out)); } catch { /* ignore */ }
    return out;
  }

  function readLS(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
  }

  function pinBaseline() {
    const last = readLS(LS_LAST);
    if (!last) throw new Error('还没有跑过回归集');
    localStorage.setItem(LS_BASE, JSON.stringify(last));
    log('已固定基线', `${last.pass}/${last.total} · ${last.build || '未记录构建'}`);
    return last;
  }

  function compare() {
    const d = diffRuns(readLS(LS_BASE), readLS(LS_LAST));
    if (!d) throw new Error('缺少基线或最近一次结果：先 __bench.run()，再 __bench.pin() 固定基线');
    log(d.ok ? '对比基线：无退化' : '对比基线：有退化', JSON.stringify(d.items));
    return d;
  }

  // 导出最近一次结果，方便贴进报告或存档
  function exportLast() {
    const data = { run: readLS(LS_LAST), soak: readLS('minicpm.bench.soak'), baseline: readLS(LS_BASE) };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `quality-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    return data;
  }

  window.__bench = {
    list: () => CASES.map((c) => ({ id: c.id, name: c.name, expect: c.expectText })),
    run,
    soak,
    pin: pinBaseline,
    compare,
    export: exportLast,
    last: () => readLS(LS_LAST),
    baseline: () => readLS(LS_BASE),
  };
  log('质量回归集已挂载', '__bench.run() 跑对错，__bench.soak() 跑长会话，__bench.pin()/compare() 管基线');

  if (/[?&]autorun=1/.test(location.search)) {
    setTimeout(() => {
      run().then((r) => {
        console.log('[bench]', JSON.stringify(r));
        if (/[?&]soak=1/.test(location.search)) return soak({ turns: Number(new URL(location.href).searchParams.get('soak')) || 80 });
        return null;
      }).then((s) => { if (s) console.log('[soak]', JSON.stringify(s)); }).catch((e) => console.error(e));
    }, 500);
  }
}

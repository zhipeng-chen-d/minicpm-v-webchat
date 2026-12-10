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

async function runOnce(getModel, settings, c) {
  const model = getModel();
  const messages = await c.messages();
  const t0 = performance.now();
  let first = null;
  let out = '';
  const stream = await model.createChatCompletion({
    messages,
    max_tokens: Math.min(Number(settings.maxTokens) || 512, c.maxTokens || 160),
    temperature: 0.1,
    stream: true,
    cache_prompt: true,
  });
  for await (const chunk of stream) {
    const d = chunk.choices?.[0]?.delta?.content || '';
    if (!d) continue;
    if (first === null) first = performance.now();
    out += d;
  }
  return {
    out,
    ttft: first ? Math.round(first - t0) : null,
    ms: Math.round(performance.now() - t0),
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
      log(`回归 ${row.pass ? '通过' : '失败'}：${c.name}`, row.out || row.error || '');
    }
    const pass = results.filter((r) => r.pass).length;
    const ttfts = results.map((r) => r.ttft).filter((n) => n);
    log('回归集完成', `${pass}/${results.length} 通过`);
    return {
      at: new Date().toISOString(),
      build: window.__omniBuild || null,
      url: location.href,
      pass,
      total: results.length,
      avgTtft: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
      results,
    };
  }

  window.__bench = {
    list: () => CASES.map((c) => ({ id: c.id, name: c.name, expect: c.expectText })),
    run,
  };
  log('质量回归集已挂载', '控制台运行 __bench.run() 开始，或访问 ?bench=quality&autorun=1');

  if (/[?&]autorun=1/.test(location.search)) {
    setTimeout(() => { run().then((r) => console.log('[bench]', JSON.stringify(r))).catch((e) => console.error(e)); }, 500);
  }
}

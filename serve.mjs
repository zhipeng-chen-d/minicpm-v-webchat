// 本地开发服务器
//
//   node serve.mjs [端口]        默认 8787
//
// 作用：
//   1. 发送 COOP/COEP 响应头，让 SharedArrayBuffer 可用（wllama 必需）；
//   2. 支持 HTTP Range，模型可以边下边读；
//   3. 把 ./models 目录挂到 /models/，网页会自动发现本地模型，不用手选文件。
//
// 没有模型也能用：网页会退回到从魔搭 / HF 镜像下载（只需一次，之后走浏览器缓存）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = __dirname;
const MODEL_ROOT = path.join(__dirname, 'models');
const PORT = Number(process.argv[2] || process.env.PORT || 8787);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.gguf': 'application/octet-stream',
  '.ico': 'image/x-icon',
};

// 值得压缩的文本类型（wasm / 图片 / gguf 已经是二进制或已压缩）
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt']);

function acceptsGzip(req) {
  return /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
}

function baseHeaders(extra = {}) {
  return {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Cache-Control': 'no-cache',
    ...extra,
  };
}

function safeJoin(root, urlPath) {
  const decoded = decodeURIComponent(urlPath).replace(/\\/g, '/');
  const target = path.resolve(root, '.' + decoded);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

function serveFile(req, res, absPath) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    res.writeHead(404, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('404 Not Found');
    return;
  }
  if (stat.isDirectory()) {
    absPath = path.join(absPath, 'index.html');
    try { stat = fs.statSync(absPath); } catch {
      res.writeHead(404, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('404 Not Found');
      return;
    }
  }

  const ext = path.extname(absPath).toLowerCase();
  const headers = baseHeaders({
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Last-Modified': stat.mtime.toUTCString(),
    'ETag': `W/"${stat.size}-${Number(stat.mtime)}"`,
  });

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      let start = m[1] === '' ? null : Number(m[1]);
      let end = m[2] === '' ? null : Number(m[2]);
      if (start === null && end !== null) { start = Math.max(0, stat.size - end); end = stat.size - 1; }
      else if (start !== null && end === null) end = stat.size - 1;
      if (start === null) start = 0;
      if (end === null || end >= stat.size) end = stat.size - 1;
      if (start > end || start >= stat.size) {
        res.writeHead(416, baseHeaders({ 'Content-Range': `bytes */${stat.size}` }));
        res.end();
        return;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
      headers['Content-Length'] = String(end - start + 1);
      res.writeHead(206, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(absPath, { start, end }).pipe(res);
      return;
    }
  }

  headers['Content-Length'] = String(stat.size);
  if (req.method === 'HEAD') { res.writeHead(200, headers); res.end(); return; }

  // 文本资源走 gzip：GitHub Pages 等静态托管会自动压缩，本地服务不压的话
  // 首屏要多传 200 KB 以上（wllama.js 未压缩就 266 KB），FCP/LCP 明显变慢。
  // Range 请求（模型权重）不压，否则字节偏移会错。
  if (COMPRESSIBLE.has(ext) && stat.size >= 1024 && acceptsGzip(req)) {
    delete headers['Content-Length'];
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    res.writeHead(200, headers);
    fs.createReadStream(absPath).pipe(zlib.createGzip()).pipe(res);
    return;
  }

  res.writeHead(200, headers);
  fs.createReadStream(absPath).pipe(res);
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, baseHeaders());
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, baseHeaders());
    res.end('Method Not Allowed');
    return;
  }
  const urlPath = (req.url || '/').split('?')[0];

  // 模型目录
  if (urlPath.startsWith('/models/')) {
    const abs = safeJoin(MODEL_ROOT, urlPath.slice('/models'.length));
    if (!abs) { res.writeHead(400, baseHeaders()); res.end('Bad path'); return; }
    serveFile(req, res, abs);
    return;
  }

  // 模型清单：前端据此自动发现本地模型
  if (urlPath === '/__models') {
    let names = [];
    try { names = fs.readdirSync(MODEL_ROOT).filter(n => n.toLowerCase().endsWith('.gguf')); } catch {}
    const body = JSON.stringify(names.map(n => ({
      name: n,
      url: `/models/${encodeURIComponent(n)}`,
      bytes: fs.statSync(path.join(MODEL_ROOT, n)).size,
    })));
    res.writeHead(200, baseHeaders({ 'Content-Type': 'application/json; charset=utf-8' }));
    res.end(body);
    return;
  }

  // 不暴露 .git 等敏感目录
  if (urlPath.startsWith('/.git')) {
    res.writeHead(404, baseHeaders());
    res.end('404 Not Found');
    return;
  }

  const abs = safeJoin(WEB_ROOT, urlPath);
  if (!abs) { res.writeHead(400, baseHeaders()); res.end('Bad path'); return; }
  serveFile(req, res, abs);
});

server.listen(PORT, () => {
  console.log(`\n  看图对话 · 本地服务已启动`);
  console.log(`  网页:  http://localhost:${PORT}/`);
  console.log(`  实验台: http://localhost:${PORT}/lab.html`);
  console.log(`  模型:  ${MODEL_ROOT}`);
  console.log(`\n  首次加载会下载约 1.6 GB 模型并缓存到浏览器；Ctrl+C 停止。\n`);
});

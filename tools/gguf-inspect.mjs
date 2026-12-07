// 读取 GGUF 头部：元数据键与张量名，用于确认模型格式与 wllama 兼容性。
// 用法: node gguf-inspect.mjs <file.gguf> [--json]
import fs from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('usage: node gguf-inspect.mjs <file.gguf> [--json]'); process.exit(2); }
const asJson = process.argv.includes('--json');

const fd = fs.openSync(file, 'r');
const size = fs.fstatSync(fd).size;
let pos = 0;
function readBuf(n) {
  const b = Buffer.allocUnsafe(n);
  let off = 0;
  while (off < n) {
    const r = fs.readSync(fd, b, off, n - off, pos + off);
    if (r <= 0) throw new Error('unexpected EOF at ' + (pos + off));
    off += r;
  }
  pos += n;
  return b;
}
const u32 = () => readBuf(4).readUInt32LE(0);
const u64 = () => Number(readBuf(8).readBigUInt64LE(0));
const i8 = () => readBuf(1).readInt8(0);
const i16 = () => readBuf(2).readInt16LE(0);
const i32 = () => readBuf(4).readInt32LE(0);
const i64 = () => Number(readBuf(8).readBigInt64LE(0));
const f32 = () => readBuf(4).readFloatLE(0);
const f64 = () => readBuf(8).readDoubleLE(0);
const bool = () => readBuf(1)[0] !== 0;
function str() { const n = u64(); return readBuf(n).toString('utf8'); }

function value(t) {
  switch (t) {
    case 0: return readBuf(1)[0];          // UINT8
    case 1: return i8();                   // INT8
    case 2: return readBuf(2).readUInt16LE(0); // UINT16
    case 3: return i16();                  // INT16
    case 4: return u32();                  // UINT32
    case 5: return i32();                  // INT32
    case 6: return f32();                  // FLOAT32
    case 7: return bool();                 // BOOL
    case 8: return str();                  // STRING
    case 9: { // ARRAY：必须完整消费，否则后续解析错位
      const et = u32(); const n = u64();
      const items = [];
      for (let i = 0; i < n; i++) {
        const v = value(et);
        if (i < 32) items.push(v);
      }
      return { arrayType: et, length: n, items: n <= 32 ? items : [...items, `[${n - 32} more items elided]`] };
    }
    case 10: return u64();                 // UINT64
    case 11: return i64();                 // INT64
    case 12: return f64();                 // FLOAT64
    default: throw new Error(`unknown gguf value type ${t}`);
  }
}

const magic = readBuf(4).toString('ascii');
if (magic !== 'GGUF') throw new Error('not a GGUF file: ' + magic);
const version = u32();
const tensorCount = u64();
const kvCount = u64();

const kv = {};
for (let i = 0; i < kvCount; i++) {
  const key = str();
  const type = u32();
  kv[key] = value(type);
}

const tensors = [];
for (let i = 0; i < tensorCount; i++) {
  const name = str();
  const nDims = u32();
  const dims = Array.from({ length: nDims }, () => u64());
  const ttype = u32();
  const offset = u64();
  tensors.push({ name, dims, ttype, offset });
}

fs.closeSync(fd);

const out = { file, size, version, tensorCount, kvCount, kv, tensors };
if (asJson) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(`file      : ${file}`);
  console.log(`size      : ${(size / 1e6).toFixed(1)} MB`);
  console.log(`gguf ver  : ${version}`);
  console.log(`tensors   : ${tensorCount}`);
  console.log(`metadata  : ${kvCount}`);
  console.log('\n--- metadata ---');
  for (const [k, v] of Object.entries(kv)) {
    let s = typeof v === 'string' ? v : JSON.stringify(v);
    if (s.length > 200) s = s.slice(0, 200) + '…';
    console.log(`${k} = ${s}`);
  }
  console.log('\n--- tensors ---');
  for (const t of tensors) console.log(`${t.name}  [${t.dims.join('x')}] type=${t.ttype}`);
}

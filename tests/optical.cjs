// Offline raster-to-WASM round trips, optionally for arbitrary local samples.
'use strict';
const assert = require('node:assert/strict'),
  path = require('node:path'),
  fs = require('node:fs'),
  vm = require('node:vm');
const { createHash } = require('node:crypto'),
  { performance } = require('node:perf_hooks');
for (const p of ['vendor/sha256', 'src/encode', 'src/nack', 'src/wire', 'src/transport'])
  require('../' + p + '.js');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f));
const digest = (a) => new Uint8Array(createHash('sha256').update(a).digest());
let result;
const env = vm.createContext({
  WebAssembly,
  performance,
  URL,
  Uint8Array,
  Uint8ClampedArray,
  TextDecoder,
  TextEncoder,
  console,
  fetch() {
    throw Error('Unexpected network access');
  },
  postMessage(data) {
    result = data;
  }
});
env.self = env;
vm.runInContext(read('vendor/reader.js') + '\n' + read('src/decode-worker.js'), env);
async function ask(data) {
  result = null;
  await env.onmessage({ data });
  assert.notEqual(result?.type, 'error', result?.message);
  return result;
}
async function turn(bytes, v, e, t) {
  const start = performance.now(),
    grid = QRE.encode(bytes, v, e),
    after = performance.now();
  const n = Math.sqrt(grid.length),
    scale = 4,
    side = (n + 8) * scale;
  const rgba = new Uint8ClampedArray(side * side * 4),
    px = new Uint32Array(rgba.buffer);
  px.fill(0xffffffff);
  for (let y = 0; y < n; y++) {
    const p = ((y + 4) * side + 4) * scale;
    for (let x = 0; x < n; x++) if (grid[y * n + x]) px.fill(0xff000000, p + x * scale, p + (x + 1) * scale);
    for (let j = 1; j < scale; j++) px.copyWithin(p + j * side, p, p + scale * n);
  }
  const rendered = performance.now();
  const response = await ask({ type: 'frame', id: t.qr, width: side, height: side, rgba });
  assert.equal(response.type, 'result');
  assert.deepEqual(response.bytes, bytes);
  t.qr++;
  t.encode += after - start;
  t.raster += rendered - after;
  t.decode += response.ms;
  return response.bytes;
}
async function file(name, mime, bytes, drop = false, v = 20, e = 'M') {
  const hash = digest(bytes),
    t = { qr: 0, encode: 0, raster: 0, decode: 0 },
    begin = performance.now();
  const m = Wire.settings({
    sid: 345678912,
    size: bytes.length,
    chunk: Wire.limits(v, e).max,
    v,
    e,
    window: 512,
    hash,
    name,
    mime
  });
  const tx = new Optical.Sender(m),
    rx = new Optical.Receiver();
  for (const a of tx.meta) rx.input(await turn(a, 10, 'M', t));
  const gaps = [0, 7, 43, 225, 503];
  let passes = 0;
  while (tx.state !== 'done') {
    assert(passes++ < 128);
    for (const fb of rx.feedback) tx.input(await turn(fb, 10, 'M', t));
    if (tx.state === 'done') break;
    assert.equal(tx.state, 'stream');
    for (const i of tx.list) {
      tx.displayed(i);
      if (!tx.retry && drop && gaps.includes(i)) continue;
      const a = Wire.dataPacket(m, i, bytes.subarray(i * m.chunk, (i + 1) * m.chunk));
      rx.input(await turn(a, v, e, t));
    }
    if (rx.state !== 'done') {
      rx.input(await turn(tx.endPacket(), 10, 'M', t));
      rx.closeRound();
    }
  }
  assert.equal(tx.resent, drop ? gaps.length : 0);
  assert.equal(rx.corrupt, 0);
  assert.equal(rx.m.name, name);
  assert.equal(rx.file.type, mime);
  const out = new Uint8Array(await rx.file.arrayBuffer());
  assert.deepEqual(out, bytes);
  assert.deepEqual(digest(out), hash);
  const delta = performance.now() - begin;
  console.log(
    JSON.stringify({
      name,
      bytes: bytes.length,
      packets: m.count,
      qr: t.qr,
      repeat: tx.resent,
      enc_ms: +(t.encode / t.qr).toFixed(3),
      raster_ms: +(t.raster / t.qr).toFixed(3),
      decode_ms: +(t.decode / t.qr).toFixed(3),
      total_ms: +delta.toFixed(1),
      SHA256_OK: true
    })
  );
}
(async () => {
  assert.equal((await ask({ type: 'init', wasm: read('vendor/reader.wasm') })).type, 'ready');
  await file('空.bin', '', new Uint8Array());
  await file(
    '全バイト.bin',
    'application/octet-stream',
    Uint8Array.from({ length: 256 }, (_, i) => i)
  );
  await file('光学転送.txt', 'text/plain', new TextEncoder().encode('文字列・🌸・日本語\r\n'.repeat(100)));
  await file(
    '最大容量.dat',
    'application/octet-stream',
    Uint8Array.from({ length: 2936 }, (_, i) => i),
    false,
    40,
    'L'
  );
  if (process.argv.includes('--mib'))
    await file(
      '1MiB.bin',
      'application/octet-stream',
      Uint8Array.from({ length: 1048576 }, (_, i) => i + (i >>> 8)),
      true
    );
  for (const p of process.argv.slice(2).filter((x) => !x.startsWith('--'))) {
    const mime =
      {
        '.zip': 'application/zip',
        '.png': 'image/png',
        '.mp4': 'video/mp4',
        '.oga': 'audio/ogg',
        '.jpg': 'image/jpeg',
        '.wav': 'audio/wav',
        '.webm': 'video/webm'
      }[path.extname(p)] || 'application/octet-stream';
    await file(path.basename(p), mime, new Uint8Array(fs.readFileSync(p)));
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

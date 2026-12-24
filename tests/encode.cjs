'use strict';
// Offline, Node >= 18.  No camera and no DOM needed.
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { cpus } = require('node:os');
const { createHash } = require('node:crypto');
require('../src/encode.js');
const { encode, capacity } = globalThis.QRE;
const jsQR = require('./vendor/jsQR.js');

function payload(n, seed) {
  const result = new Uint8Array(n);
  let state = (seed | 1) >>> 0;
  for (let i = 0; i < n; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    result[i] = state >>> 24;
  }
  return result;
}

function render(grid, scale = 4) {
  const side = Math.sqrt(grid.length);
  const width = (side + 8) * scale;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < side; y++) {
    const start = (4 + y) * scale * width * 4;
    for (let x = 0; x < side; x++) {
      if (!grid[y * side + x]) continue;
      const pixel = start + (x + 4) * scale * 4;
      for (let i = pixel; i < pixel + scale * 4; i += 4) data[i] = data[i + 1] = data[i + 2] = 0;
    }
    for (let r = 1; r < scale; r++) data.copyWithin(start + r * width * 4, start, start + width * 4);
  }
  return { data, width };
}
function read({ data, width }) {
  return jsQR(data, width, width, { inversionAttempts: 'dontInvert' });
}
function verify(result, bytes, v) {
  assert.ok(result, 'Independent jsQR scanner failed to locate V' + v);
  assert.equal(result.version, v);
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].type, 'byte');
  assert.deepEqual(Uint8Array.from(result.binaryData), bytes);
}

for (const [v, sizes] of [
  [1, [17, 14, 11, 7]], [2, [32, 26, 20, 14]], [9, [230, 180, 130, 98]],
  [10, [271, 213, 151, 119]], [20, [858, 666, 482, 382]], [40, [2953, 2331, 1663, 1273]],
]) {
  assert.deepEqual([...'LMQH'].map(e => capacity(v, e)), sizes);
}
for (const v of [0, 41, 4.5, NaN]) assert.throws(() => capacity(v, 'L'), RangeError);
for (const e of ['A', '', 'LM', null]) assert.throws(() => capacity(1, e), RangeError);
assert.throws(() => encode('bad', 1, 'H'), TypeError);
assert.throws(() => encode(new Uint8Array(4), 1, 'H', 8), RangeError);

// Independent matrix regression vector. Generated with npm qrcode 1.5.4 by
// hashing qr.create([{data: bytes, mode: 'byte'}], {version:v,
// errorCorrectionLevel:e, maskPattern:mask}).modules.data in loop order.
const reference = createHash('sha256');
let verified = 0;
for (let v = 1; v <= 40; v++) {
  for (const [j, e] of [...'LMQH'].entries()) {
    const n = capacity(v, e);
    const bytes = payload(n, 107 * v + 17 * j);
    for (let mask = 0; mask < 8; mask++) reference.update(encode(bytes, v, e, mask));
    const matrix = encode(bytes, v, e);
    assert.equal(matrix.length, (4 * v + 17) ** 2);
    assert.throws(() => encode(new Uint8Array(n + 1), v, e), RangeError);
    const image = render(matrix);
    verify(read(image), bytes, v);
    verified++;
  }
}
assert.deepEqual(Array.from(reference.digest()), [
  27, 141, 113, 73, 18, 231, 116, 154, 169, 125, 49, 70, 76, 48, 65, 75,
  146, 16, 37, 162, 200, 58, 105, 249, 167, 161, 127, 194, 120, 30, 83, 131,
]);
console.log('All 1280 fixed-mask matrices match the independent qrcode 1.5.4 vector.');
console.log('Byte mode: ' + verified + '/160 maximum-capacity symbols decoded, capacity + 1 rejected for all.');
for (const mask of [0, 1, 2, 3, 4, 5, 6, 7, -1]) {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const q = encode(bytes, 13, 'M', mask);
  verify(read(render(q)), bytes, 13);
}
for (const n of [0, 1, 17, 127, 255, 256, 257, 1024]) {
  const bytes = payload(n, 43);
  verify(read(render(encode(bytes, 30, 'M'))), bytes, 30);
}
console.log('Byte values 0..255, all masks, length and padding boundaries passed.');
if (process.argv.includes('--no-bench')) process.exit(0);

console.log('Benchmark: ' + process.version + ', ' + cpus()[0].model);
console.log('Warm per-symbol timings in milliseconds, synthetic 4px/module straight-on RGBA.');
console.log('version level bytes   autoMask  fixedMask0  jsQRdecode  runs(auto,fixed,decode)');
for (const [v, e] of [[10, 'M'], [20, 'M'], [30, 'M'], [40, 'L']]) {
  const bytes = payload(capacity(v, e), 97 * v);
  const image = render(encode(bytes, v, e));
  function measure(fn) {
    for (let i = 0; i < 3; i++) fn();
    let elapsed = 0, count = 0;
    const t = performance.now();
    do {
      fn(); count++;
      elapsed = performance.now() - t;
    } while (count < 10 || elapsed < 400);
    return [(elapsed / count).toFixed(3), count];
  }
  const a = measure(() => { bytes[0]++; encode(bytes, v, e); });
  const f = measure(() => { bytes[0]++; encode(bytes, v, e, 0); });
  const d = measure(() => assert.ok(read(image)));
  console.log([v, e, bytes.length, a[0], f[0], d[0], [a[1], f[1], d[1]].join(',')].join('\t'));
}

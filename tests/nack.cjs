'use strict';
const assert = require('node:assert/strict');
require('../src/nack.js');
const {pack, unpack, split} = globalThis.Gaps;
const top = 2 ** 32;
const cases = [
  [0, [top - 1]],
  [1, [12, 14, 15, 17, 18, 19, 23]],
  [2, [11, 12, 13, 14, 15, 16, 29, 30, 31, 32, 33, 34]],
  [3, [200, 225, 250, 275, 300, 325, 350]],
  [4, [0, 100, 104, 299, 321]]
];
for (const [mode, xs] of cases) {
  const wire = pack(xs);
  assert.equal(wire[0], mode);
  assert.deepEqual(unpack(wire, top), xs);
  const offset = new Uint8Array(wire.length + 2);
  offset.set(wire, 1);
  assert.deepEqual(unpack(offset.subarray(1, wire.length + 1), top), xs);
}
assert.deepEqual(unpack(pack([]), 0), []);
assert.deepEqual(split([], 5), []);
assert.equal(pack([4, 5, 6, 7, 8, 9]).length, 3);
assert.deepEqual(Array.from(pack([4, 5, 6, 7, 8, 9])), [2, 4, 5]);
assert.deepEqual(Array.from(pack([0, 10, 20, 30, 40])), [3, 0, 9, 3]);
assert.deepEqual(Array.from(pack([2, 4, 5, 7, 8, 9])), [1, 2, 237]);
assert.deepEqual(unpack(pack(Uint32Array.of(1, 10, 25)), 26), [1, 10, 25]);
const full = Array.from({length: 2048}, (_, i) => top - 2048 + i);
assert.deepEqual(unpack(pack(full), top), full);
assert.deepEqual(unpack(pack([0, 1, top - 1]), top), [0, 1, top - 1]);
assert.deepEqual(unpack(pack([0, 2 ** 31, top - 1]), top), [0, 2 ** 31, top - 1]);
assert.deepEqual(unpack(pack([0, top - 1]), top), [0, top - 1]);
assert.deepEqual(unpack(pack(full.map((_, i) => 100 * i)), top), full.map((_, i) => 100 * i));
for (const xs of [[1, 1], [2, 1], [-1], [1.1], [top], [NaN], [0, ...full], undefined, '5']) {
  assert.throws(() => pack(xs));
  assert.throws(() => split(xs, 10));
}
assert.throws(() => split([10], 1));
assert.throws(() => split([top - 1], 4));
assert.throws(() => split([0], Infinity));
assert.throws(() => unpack(pack([0]), 0));
assert.throws(() => unpack(pack([2, 4, 5]), 5));
assert.throws(() => unpack(pack([0]), top + 1));
for (const bytes of [
  [], [9], [0, 1], [0, 0, 0, 0, 1, 0, 0, 0, 1],
  [1, 3], [1, 1, 2], [1, 1, 3, 0], [1, 255, 255, 255, 255, 15, 3],
  [2], [2, 1], [2, 0, 128, 16], [2, 0, 255, 255, 255, 255, 15],
  [3, 1], [3, 1, 5], [3, 1, 5, 128, 16], [3, 1, 5, 6, 5, 6],
  [4], [4, 128, 0], [4, 128], [4, 128, 128, 128, 128, 16],
  [4, 255, 255, 255, 255, 15, 0], [4, ...new Array(2049).fill(0)]
]) assert.throws(() => unpack(new Uint8Array(bytes), top), RangeError);

// An independent, nonincremental count of all five representations.
function candidateSizes(xs) {
  const size = x => Math.ceil(x.toString(2).length / 7);
  const first = xs[0];
  let delta = 1 + size(first), ranges = 1, rle = 1 + size(first);
  for (let i = 1; i < xs.length; i++) delta += size(xs[i] - xs[i - 1] - 1);
  for (let i = 0; i < xs.length;) {
    const begin = i++;
    while (i < xs.length && xs[i] === xs[i - 1] + 1) i++;
    ranges += size(begin === 0 ? first : xs[begin] - xs[begin - 1] - 2) + size(i - begin - 1);
  }
  for (let i = 1; i < xs.length;) {
    const stride = xs[i] - xs[i - 1], begin = i++;
    while (i < xs.length && xs[i] - xs[i - 1] === stride) i++;
    rle += size(stride - 1) + size(i - begin - 1);
  }
  return [1 + 4 * xs.length, 1 + size(first) + Math.ceil((xs.at(-1) - first + 1) / 8), ranges, rle, delta];
}
let seed = 1708;
function random(bound) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor(seed / top * bound);
}
for (let trial = 0; trial < 600; trial++) {
  const count = 1 + random(500);
  const xs = [random(2 ** random(31))];
  const step = 1 + random(400), range = 2 ** random(22);
  while (xs.length < count) {
    const x = xs.at(-1) + (trial % 3 === 0 && random(30) ? 1 :
                          trial % 3 === 1 && random(20) ? step : 1 + random(range));
    if (x >= top) break;
    xs.push(x);
  }
  const wire = pack(xs);
  assert.equal(wire.length, Math.min(...candidateSizes(xs)));
  assert.deepEqual(unpack(wire, top), xs);
  const budget = 5 + random(120);
  const pages = split(xs, budget);
  const recovered = [];
  for (const page of pages) {
    assert.ok(page.length <= budget);
    const ids = unpack(page, top);
    assert.deepEqual(page, pack(ids));
    recovered.push(...ids);
    if (recovered.length < xs.length) assert.ok(pack([...ids, xs[recovered.length]]).length > budget);
  }
  assert.deepEqual(recovered, xs);
}
console.log('NACK: 5 modes, 600 randomized minimum-cost/fragment round trips, bounds and malformed inputs passed.');

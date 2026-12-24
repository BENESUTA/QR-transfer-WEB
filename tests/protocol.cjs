'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
for (const p of ['vendor/sha256', 'src/encode', 'src/nack', 'src/wire', 'src/transport'])
  require('../' + p + '.js');
const { Sender, Receiver } = Optical;
const independent = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest());
const bytes = (n) => Uint8Array.from({ length: n }, (_, i) => (i + Math.floor(i / 256) * 19) & 255);
const cfg = (a, opt = {}) =>
  Wire.settings({
    sid: 987654321,
    size: a.length,
    chunk: Wire.limits(20, 'M').max,
    v: 20,
    e: 'M',
    window: 512,
    hash: independent(a),
    name: '復元 🎥.bin',
    mime: 'application/octet-stream',
    ...opt
  });
const start = (m) => {
  const tx = new Sender(m),
    rx = new Receiver();
  for (const a of [...tx.meta].reverse()) {
    rx.input(a);
    rx.input(a);
  }
  assert.equal(rx.m.name, m.name);
  assert.equal(rx.m.mime, m.mime);
  tx.input(rx.feedback[0]);
  return { tx, rx };
};
const data = (m, a, i) => Wire.dataPacket(m, i, a.subarray(i * m.chunk, (i + 1) * m.chunk));
async function run(a, options = {}, drop = new Set(), multi = false) {
  const m = cfg(a, options);
  const { tx, rx } = start(m);
  let lostAck = null,
    iterations = 0;
  while (tx.state !== 'done') {
    assert.equal(tx.state, 'stream');
    assert(++iterations <= m.count + 2);
    const delivery = [];
    for (const i of tx.list) {
      tx.displayed(i);
      if (!tx.retry && drop.has(i)) continue;
      delivery.push(data(m, a, i));
    }
    rx.input(tx.endPacket());
    for (const a of delivery.reverse()) {
      rx.input(a);
      rx.input(a);
    }
    rx.closeRound();
    assert(['done', 'receiving'].includes(rx.state));
    const feedback = rx.feedback.slice();
    if (lostAck) {
      tx.input(lostAck);
      assert.equal(tx.state, 'wait');
    }
    lostAck = feedback[0];
    assert(rx.feedback.every((a) => a.length <= Wire.CTRL_MAX + 17));
    if (multi && !tx.retry) assert(feedback.length > 1);
    // Lose the first page. Deliver the others in reverse order with duplicates.
    for (const b of feedback.slice(1).reverse()) {
      tx.input(b);
      tx.input(b);
    }
    assert.equal(tx.state, 'wait');
    rx.input(tx.endPacket());
    rx.closeRound();
    assert.deepEqual(rx.feedback, feedback);
    tx.input(rx.feedback[0]);
    if (tx.retry && tx.state === 'stream') {
      assert.deepEqual(
        tx.list,
        [...drop].filter((n) => n >= tx.start && n < tx.end).sort((a, b) => a - b)
      );
    }
  }
  assert.equal(rx.state, 'done');
  assert.equal(rx.received, m.count);
  assert.equal(tx.resent, drop.size);
  assert.equal(tx.sent, m.count);
  assert.equal(rx.file.size, a.length);
  assert.deepEqual(new Uint8Array(await rx.file.arrayBuffer()), a);
  assert.deepEqual(independent(a), m.hash);
  return { tx, rx };
}
async function large(sizeMiB) {
  const t = performance.now(),
    rss = () => process.memoryUsage().rss / 1048576;
  const base = rss();
  let peak = base;
  const size = sizeMiB * 1048576,
    pattern = bytes(1048576),
    h = createHash('sha256');
  for (let i = 0; i < sizeMiB; i++) h.update(pattern);
  const m = cfg(new Uint8Array(0), { size, hash: new Uint8Array(h.digest()), chunk: 632 });
  const { tx, rx } = start(m);
  const buf = Wire.concat(pattern, pattern.subarray(0, m.chunk));
  while (tx.state !== 'done') {
    assert.equal(tx.state, 'stream');
    for (const i of tx.list) {
      const pos = i * m.chunk,
        at = pos % pattern.length;
      tx.displayed(i);
      rx.input(Wire.dataPacket(m, i, buf.subarray(at, at + Math.min(m.chunk, size - pos))));
    }
    rx.input(tx.endPacket());
    rx.closeRound();
    tx.input(rx.feedback[0]);
    peak = Math.max(peak, rss());
  }
  assert.equal(rx.file.size, size);
  const out = createHash('sha256');
  for await (const block of rx.file.stream()) out.update(block);
  assert.deepEqual(new Uint8Array(out.digest()), m.hash);
  console.log(
    JSON.stringify({
      MiB: sizeMiB,
      packets: m.count,
      ms: +(performance.now() - t).toFixed(1),
      initialRSSMiB: +base.toFixed(1),
      sampledPeakMiB: +peak.toFixed(1),
      sha256: true
    })
  );
}
async function main() {
  if (process.argv[2] === '--large') return large(+process.argv[3]);
  assert.equal(Wire.crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(QRE.capacity(10, 'M'), 213);
  assert.throws(() => cfg(bytes(4), { size: Wire.MAX_FILE + 1 }));
  assert.throws(() => cfg(bytes(4), { chunk: 1024 }));
  for (const n of [0, 1, 9, 256, 1024, 73701])
    await run(bytes(n), { name: '長'.repeat(380) + '.txt', mime: 'text/plain' });
  for (const v of [1, 2, 3, 4, 9, 10, 20, 40])
    for (const e of 'LMQH') {
      const { max } = Wire.limits(v, e);
      await run(bytes(12 * max), { v, e, chunk: max, window: 7 }, new Set([0, 5, 6, 9]));
    }
  await run(bytes(65548), { v: 1, e: 'H', chunk: 1, window: 2048 }, new Set([65535, 65536, 65542]));
  const a = bytes(100000);
  const { tx, rx } = await run(a, { chunk: 100, window: 1000 }, new Set([0, 14, 507, 892, 999]));
  assert.equal(tx.resent, 5);
  assert(rx.dups >= 995);
  const missing = new Set(
    Array.from({ length: 2048 }, (_, i) => i).filter((k) => (Math.imul(k, 1103515245) >>> 8) % 11 < 5)
  );
  await run(bytes(2048), { chunk: 1, window: 2048 }, missing, true);
  // All DATA missing incl the last one, then loss during selective repeat.
  {
    const b = bytes(10),
      m = cfg(b, { chunk: 5 }),
      { tx, rx } = start(m);
    for (let round = 0; round < 3; round++) {
      for (const i of tx.list) {
        tx.displayed(i);
        if (i < round) rx.input(data(m, b, i));
      }
      rx.input(tx.endPacket());
      rx.closeRound();
      tx.input(rx.feedback[0]);
    }
    assert.equal(tx.state, 'done');
    assert.equal(tx.resent, 3);
  }
  // Corrupt body, different SID, old ACK, invalid COMPLETE and valid CRC with wrong file content.
  {
    const m = cfg(a, { chunk: 100, window: 2 }),
      { tx, rx } = start(m);
    const bad = data(m, a, 0);
    bad[13] ^= 1;
    rx.input(bad);
    assert.equal(rx.corrupt, 1);
    rx.input(data({ ...m, sid: 17 }, a, 0));
    assert.equal(rx.foreign, 1);
    assert.equal(rx.received, 0);
    tx.input(Wire.packet(Wire.COMPLETE, m.sid, 1, bytes(32)));
    assert.equal(tx.state, 'stream');
    tx.input(Wire.packet(Wire.COMPLETE, 17, 1, m.hash));
    assert.equal(tx.state, 'stream');
    const c = bytes(12),
      f = cfg(c),
      pair = start(f);
    c[5] ^= 1;
    pair.rx.input(data(f, c, 0));
    pair.tx.input(pair.rx.feedback[0]);
    assert.equal(pair.tx.state, 'error');
    assert.equal(pair.rx.state, 'error');
    assert(!pair.rx.file);
  }
  console.log(
    'PASS protocol: empty + tiny + all byte values, UTF-8 metadata, 32 layouts, compact wrap, 5/1000 selective, lost repeated & reordered multi-NACK, mixed sessions, CRC and SHA rejection'
  );
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

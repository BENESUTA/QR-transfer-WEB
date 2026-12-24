// node tests/decoders.cjs  — offline regression + bounded, reproducible decoder samples.
// --compare                 — three trials in an isolated Node process per decoder.
// --compare --stream        — sequential DATA packets, CRC and whole-file SHA-256.
// ZBAR_PATH=.../dist/main.cjs adds the optional @undecaf/zbar-wasm benchmark.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const read = name => fs.readFileSync(path.join(__dirname, '..', name));
require('../src/encode.js');
require('../src/secondary.js');

const compare = process.argv.includes('--compare');
const repeat = compare ? 3 : 1;
const targets = [[10, 'M'], [20, 'M'], [32, 'M'], [40, 'L']];
const clean = Array.from({ length: 160 }, (_, i) => [1 + (i >> 2), 'LMQH'[i % 4]]);
const scenes = ['320', '640', '960', 'rot90', 'rot19', 'blur', 'noise', 'contrast', 'perspective', 'blank'];

function render(v, ecc, scene, seed, payload) {
  const n = 17 + v * 4;
  const bytes = payload ?? Uint8Array.from({ length: QRE.capacity(v, ecc) }, (_, i) => (17 * i + seed) & 255);
  const bits = QRE.encode(bytes, v, ecc, (v + seed) & 7);
  const w = Number(scene) || (n + 8) * 5;
  const rgba = new Uint8ClampedArray(w * w * 4);
  const angle = (scene === 'rot90' ? 90 : scene === 'rot19' ? 19 : 0) * Math.PI / 180;
  const scale = (n + 8) * (scene === 'rot19' ? 1.33 : scene === 'perspective' ? 1.18 : 1) / w;
  const c = Math.cos(angle) * scale, s = Math.sin(angle) * scale;
  let state = 123;
  for (let y = 0, i = 0; y < w; y++) {
    const dy = y + 0.5 - w / 2;
    for (let x = 0; x < w; x++, i += 4) {
      const dx = x + 0.5 - w / 2;
      const z = scene === 'perspective' ? 1 + (dx * 0.18 + dy * 0.1) / w : 1;
      const col = Math.floor((dx * c + dy * s) / z + n / 2);
      const row = Math.floor((-dx * s + dy * c) / z + n / 2);
      const dark = scene !== 'blank' && col >= 0 && row >= 0 && col < n && row < n && bits[row * n + col];
      let value = dark ? 0 : 255;
      if (scene === 'contrast') value = dark ? 105 : 147;
      if (scene === 'noise') {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        value += (state >>> 24) - 128;
      }
      rgba[i] = rgba[i+1] = rgba[i+2] = value;
      rgba[i+3] = 255;
    }
  }
  if (scene === 'blur') {
    // Two separable box passes. Leave the white border untouched.
    const tmp = new Uint8Array(w * w);
    for (let i = 2; i < w * w - 2; i++) {
      tmp[i] = (rgba[i*4-8] + rgba[i*4-4] + rgba[i*4] + rgba[i*4+4] + rgba[i*4+8]) / 5;
    }
    for (let i = 2*w; i < w*w - 2*w; i++) {
      rgba[i*4] = rgba[i*4+1] = rgba[i*4+2] =
        (tmp[i-2*w] + tmp[i-w] + tmp[i] + tmp[i+w] + tmp[i+2*w]) / 5;
    }
  }
  return { width: w, height: w, rgba, bytes };
}

async function zxing() {
  const context = vm.createContext({ WebAssembly, performance, URL, Uint8Array, Uint8ClampedArray,
    TextDecoder, TextEncoder, console, fetch() { throw Error('No network'); } });
  context.self = context;
  vm.runInContext(read('vendor/reader.js').toString(), context);
  const z = context.ZXingWASM;
  await z.prepareZXingModule({ overrides: { wasmBinary: read('vendor/reader.wasm'),
    locateFile: () => 'reader.wasm' }, fireImmediately: true });
  // Match Lumen 7e862b5 exactly, including the raw-byte copy for worker transfer.
  return async ({ rgba, width, height }) => {
    const results = await z.readBarcodes({ width, height, data: rgba },
      { formats: ['QRCodeModel2'], maxNumberOfSymbols: 1, tryInvert: false,
        tryDownscale: false, tryHarder: true, returnErrors: false });
    const hit = results.find(r => r.isValid && r.bytes?.length);
    return hit && { bytes: new Uint8Array(hit.bytes), position: hit.position, version: Number(hit.version) };
  };
}

async function engine(name) {
  if (name === 'ZXing') return { read: await zxing() };
  if (name === 'jsQR') {
    const jsQR = require('./vendor/jsQR.js');
    return { read: ({ rgba, width, height }) => {
      const hit = jsQR(rgba, width, height, { inversionAttempts: 'dontInvert' });
      return hit && { bytes: Uint8Array.from(hit.binaryData) };
    } };
  }
  if (name === 'ZBar') {
    const z = require(path.resolve(process.env.ZBAR_PATH));
    const scanner = await z.ZBarScanner.create();
    const { ZBAR_QRCODE: qr, ZBAR_NONE: none } = z.ZBarSymbolType;
    const { ZBAR_CFG_BINARY: binary, ZBAR_CFG_ENABLE: enable } = z.ZBarConfigType;
    assert.equal(scanner.setConfig(none, enable, 0), 0);
    assert.equal(scanner.setConfig(qr, enable, 1), 0);
    assert.equal(scanner.setConfig(qr, binary, 1), 0);
    scanner.enableCache(false);
    return { read: async ({ rgba, width, height }) => {
      const hits = await z.scanRGBABuffer(rgba.buffer, width, height, scanner);
      return hits[0] && { bytes: Uint8Array.from(hits[0].data) };
    }, close: () => scanner.destroy() };
  }
  const q = await AlternateDecoder.create(read('vendor/quirc.wasm'));
  if (name === 'quirc') return q;
  assert.equal(name, 'tracked');
  const locate = await zxing();
  let previous;
  return {
    async acquire(frame) { previous = await locate(frame); },
    reset() { previous = null; },
    async read(frame) {
      const tracked = previous && q.readTracked(frame, previous.position, previous.version);
      const result = tracked || await locate(frame);
      previous = result;
      return { ...result, direct: Boolean(tracked) };
    },
    get memoryBytes() { return q.memoryBytes; }
  };
}

// Decoder-stage throughput only. Each timed run includes initial detection,
// CRC validation, packet placement and final SHA-256. No sender clock or ARQ.
async function stream(name) {
  require('../src/wire.js');
  require('../vendor/sha256.js');
  const impl = await engine(name);
  const results = {};
  const count = 16;
  for (const [v, ecc] of targets) {
    const size = QRE.capacity(v, ecc) - Wire.HEADER;
    const runs = [];
    for (let i = 0; i < 3; i++) await impl.read(render(v, ecc, 'clean', i));
    for (let trial = 0; trial < repeat; trial++) {
      const sid = 5001 + trial;
      const source = Uint8Array.from({ length: count * size }, (_, i) => (i * 17 + trial) & 255);
      const hash = sha256(source), output = new Uint8Array(source.length);
      const frames = Array.from({ length: count }, (_, no) => {
        const body = source.subarray(no * size, (no + 1) * size);
        return render(v, ecc, 'clean', no + trial, Wire.packet(Wire.DATA, sid, no, body));
      });
      const seen = new Set();
      impl.reset?.();
      const start = performance.now();
      for (const frame of frames) {
        const hit = await impl.read(frame);
        if (!hit?.bytes) continue;
        const msg = Wire.parse(hit.bytes);
        assert.equal(msg.sid, sid);
        assert.equal(msg.type, Wire.DATA);
        assert.ok(msg.no < count);
        output.set(msg.body, msg.no * size);
        seen.add(msg.no);
      }
      const verified = seen.size === count && Wire.equal(sha256(output), hash);
      const ms = performance.now() - start;
      if (['ZXing', 'tracked', 'quirc'].includes(name)) assert.ok(verified, name + ' V' + v + ecc);
      runs.push({ valid: seen.size, verified, ms: round(ms) });
    }
    const elapsed = runs.reduce((acc, run) => acc + run.ms, 0);
    const unique = runs.reduce((acc, run) => acc + run.valid, 0);
    const complete = runs.filter(run => run.verified).length;
    results['V' + v + ecc] = {
      packets: count, payloadBytes: size * count, complete, runs,
      meanCompletionMs: complete === repeat ? round(elapsed / repeat) : null,
      validPacketsPerSecond: round(1000 * unique / elapsed),
      verifiedKiBPerSecond: round(1000 * complete * size * count / 1024 / elapsed)
    };
  }
  impl.close?.();
  return results;
}

const round = x => +x.toFixed(3);
function summary(records) {
  const times = records.map(item => item.ms).sort((a, b) => a - b);
  const count = times.length, total = times.reduce((a, b) => a + b, 0);
  return { count, exact: records.filter(r => r.ok).length, wrong: records.filter(r => r.wrong).length,
    ...(records[0].direct !== undefined ? { tracked: records.filter(r => r.direct).length } : {}),
    meanMs: round(total / count), medianMs: round((times[(count-1) >> 1] + times[count >> 1]) / 2),
    p95Ms: round(times[Math.ceil(0.95 * count) - 1]) };
}

async function sample(name) {
  const impl = await engine(name);
  const records = [];
  const strict = ['ZXing', 'quirc', 'tracked'].includes(name);
  for (const [v, ecc] of targets) {
    const frame = render(v, ecc, 'clean', 3);
    await impl.acquire?.(frame);
    for (let i = 0; i < 3; i++) await impl.read(frame);
  }
  for (const scene of ['clean', ...scenes]) {
    for (const [v, ecc] of scene === 'clean' ? clean : targets) {
      // Acquire on a DIFFERENT symbol at the same location. Never supply
      // known test corners or version to the tracked decoder.
      if (impl.acquire) await impl.acquire(render(v, ecc, scene === 'blank' ? 'clean' : scene, 41));
      for (let trial = 0; trial < repeat; trial++) {
        const frame = render(v, ecc, scene, trial);
        const start = performance.now();
        const hit = await impl.read(frame);
        const ms = performance.now() - start;
        const ok = scene === 'blank' ? !hit?.bytes : Boolean(hit?.bytes && Buffer.compare(hit.bytes, frame.bytes) === 0);
        const layout = 'V' + v + ecc;
        if (strict && (scene === 'clean' || scene === 'blank')) {
          assert.ok(ok, name + ' ' + layout + ' ' + scene + ' trial ' + trial);
          if (scene === 'clean') {
            assert.equal(hit.version, v);
            assert.ok(hit.position?.bottomRight);
          }
        }
        records.push({ layout, scene, ok, wrong: Boolean(!ok && hit?.bytes), ms, direct: hit?.direct });
      }
    }
  }
  impl.close?.();
  const subset = records.filter(r => r.scene !== 'blank' && r.scene !== 'clean');
  const grouped = {};
  for (const scene of ['clean', ...scenes]) grouped[scene] = summary(records.filter(r => r.scene === scene));
  return {
    clean: grouped.clean, impaired: summary(subset), byCondition: grouped,
    failures: [...new Set(records.filter(r => !r.ok).map(r => r.scene + '/' + r.layout))],
    peakRssKiB: process.resourceUsage().maxRSS,
    quircWasmBytes: impl.memoryBytes
  };
}

async function regress() {
  await assert.rejects(AlternateDecoder.create(new Uint8Array(10)));
  const q = await AlternateDecoder.create(read('vendor/quirc.wasm'));
  const frame = render(40, 'L', 'clean', 0);
  const gray = new Uint8Array(frame.width * frame.height);
  for (let i = 0; i < gray.length; i++) gray[i] = frame.rgba[i * 4];
  const input = { width: frame.width, height: frame.height, gray };
  const prior = q.read(input);
  assert.deepEqual(prior.bytes, frame.bytes);
  assert.equal(new Set(prior.bytes).size, 256);
  assert.deepEqual(q.readTracked(input, prior.position, 40).bytes, frame.bytes);
  assert.equal(q.read({ ...input, width: 1 }), null);
  assert.equal(q.readTracked(input, {}, 40), null);
  assert.equal(q.readTracked(input, prior.position, 41), null);
  assert.equal(q.readTracked(input, { ...prior.position, topLeft: { x: Infinity, y: 0 } }, 40), null);
  assert.equal(q.readTracked(input, { ...prior.position, topLeft: { x: -100, y: 0 } }, 40), null);
  const next = render(40, 'L', 'clean', 22);
  const tracked = q.readTracked(next, prior.position, 40);
  assert.deepEqual(tracked.bytes, next.bytes);
  assert.deepEqual(prior.bytes, frame.bytes);  // independent transferable copy
  structuredClone(tracked.bytes, { transfer: [tracked.bytes.buffer] });
  assert.deepEqual(q.readTracked(frame, prior.position, 40).bytes, frame.bytes);
}

async function workerRegression() {
  // Execute exactly the three scripts that build.cjs embeds. Detach each
  // returned buffer as a real worker would. A switch must preserve the wire
  // packets, and an unusable WASM must not disable the other engine.
  require('../src/wire.js');
  require('../vendor/sha256.js');
  let response;
  const context = vm.createContext({ WebAssembly, performance, URL, Uint8Array, Uint8ClampedArray,
    TextDecoder, TextEncoder, console, fetch() { throw Error('No network'); },
    postMessage(msg, transfer = []) { response = structuredClone(msg, { transfer }); } });
  context.self = context;
  vm.runInContext(['vendor/reader.js', 'src/secondary.js', 'src/decode-worker.js']
    .map(f => read(f).toString()).join('\n;\n'), context);
  async function ask(data) {
    response = null;
    await context.onmessage({ data });
    assert.ok(response);
    return response;
  }
  const init = { type: 'init', wasm: read('vendor/reader.wasm'), quirc: read('vendor/quirc.wasm') };
  const invalid = new Uint8Array(2);
  assert.equal((await ask({ type: 'init', wasm: invalid, quirc: invalid })).type, 'error');
  const frame = { type: 'frame', id: 1, ...render(20, 'M', 'clean', 25) };
  for (const [field, method] of [['wasm', 'quirc'], ['quirc', 'zxing']]) {
    const ready = await ask({ ...init, [field]: invalid });
    assert.equal(ready.type, 'ready');
    assert.ok(ready.warning);
    const hit = await ask({ ...frame, decoder: field === 'wasm' ? 'zxing' : 'quirc' });
    assert.equal(hit.method, method);
    assert.deepEqual(hit.bytes, frame.bytes);
  }
  const ready = await ask(init);
  assert.ok(ready.zxing && ready.quirc);
  const sid = 731, size = QRE.capacity(20, 'M') - Wire.HEADER;
  const source = Uint8Array.from({ length: 6 * size }, (_, i) => (i * 17) & 255);
  const output = new Uint8Array(source.length);
  const modes = ['auto', 'auto', 'quirc', 'zxing', 'auto', 'auto'];
  const methods = ['zxing', 'grid', 'quirc', 'zxing', 'zxing', 'grid'];
  let previous;
  for (let id = 0; id < modes.length; id++) {
    const packet = Wire.packet(Wire.DATA, sid, id, source.subarray(id * size, (id + 1) * size));
    const { width, height, rgba } = render(20, 'M', 'clean', id, packet);
    const position = id === 2 ? null : previous?.position;
    if (id === 4) position.topLeft.x -= 1000; // simulate stale coordinates
    const hit = await ask({ type: 'frame', width, height, rgba, decoder: modes[id], id,
      position, version: previous?.version });
    assert.equal(hit.method, methods[id]);
    assert.equal(hit.id, id);
    const parsed = Wire.parse(hit.bytes);
    assert.equal(parsed.sid, sid);
    assert.equal(parsed.no, id);
    output.set(parsed.body, id * size);
    previous = hit;
  }
  assert.deepEqual(sha256(output), sha256(source));
}

async function main() {
  const child = process.argv.indexOf('--sample');
  const sequential = process.argv.includes('--stream');
  if (child > 0) {
    const measure = sequential ? stream : sample;
    process.stdout.write(JSON.stringify(await measure(process.argv[child + 1])));
    return;
  }
  await regress();
  await workerRegression();
  const names = ['ZXing', 'quirc', 'tracked'];
  if (compare) names.push('jsQR');
  if (process.env.ZBAR_PATH) names.push('ZBar');
  const data = { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model,
    repeat, results: {} };
  for (const name of names) {
    const result = JSON.parse(execFileSync(process.execPath,
      [__filename, '--sample', name, ...(compare ? ['--compare'] : []), ...(sequential ? ['--stream'] : [])],
      { encoding: 'utf8' }));
    data.results[name] = result;
    if (sequential) console.log(name, result);
    else console.log(name, 'clean', result.clean, 'impaired', result.impaired, 'peak RSS KiB', result.peakRssKiB);
  }
  if (process.argv.includes('--save')) {
    const file = sequential ? 'decoders-stream.json' : 'decoders.json';
    fs.writeFileSync(path.join(__dirname, '../results', file), JSON.stringify(data, null, 2) + '\n');
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });

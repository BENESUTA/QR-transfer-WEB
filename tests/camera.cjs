// Run offline with node tests/camera.cjs. All camera permissions here are mocks.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file));

async function testPermissions() {
  const errors = [], stats = [], frames = [], slots = [];
  const video = { srcObject: null, videoWidth: 900, videoHeight: 720, readyState: 4,
    play: () => Promise.resolve(),
    requestVideoFrameCallback(fn) { this.fn = fn; return 123; },
    cancelVideoFrameCallback() { this.fn = null; } };
  let blocked = false;
  const browser = vm.createContext({
    isSecureContext: true,
    navigator: { mediaDevices: {}, hardwareConcurrency: 8 },
    document: { permissionsPolicy: { allowsFeature: () => !blocked },
      createElement: () => ({ getContext: () => ({
        drawImage() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) })
      }) }) },
    Worker: function () {},
    makeWorker: () => {
      const worker = {
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready' } });
          else this.request = m;
        },
        terminate() { this.stopped = true; }
      };
      slots.push(worker);
      return worker;
    },
    readerWasm: () => new Uint8Array(8),
    setTimeout, clearTimeout, setInterval, clearInterval, performance
  });
  vm.runInContext(read('src/camera.js').toString(), browser);
  const camera = new browser.OpticCamera({
    video, onError: e => errors.push(e), onStats: s => stats.push(s), onBytes: b => frames.push(b[0])
  });
  const expectProblem = async regexp => {
    errors.length = 0;
    assert.equal(await camera.start(), false);
    assert.equal(camera.active, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], regexp);
  };
  browser.isSecureContext = false;
  await expectProblem(/localhost/);
  browser.isSecureContext = true;
  await expectProblem(/プレビュー/);
  blocked = true;
  await expectProblem(/権限ポリシー/);
  blocked = false;
  const devices = browser.navigator.mediaDevices;
  for (const [name, pattern] of [
    ['NotAllowedError', /プライバシー/], ['SecurityError', /カメラを許可/],
    ['NotFoundError', /見つかりません/], ['NotReadableError', /他のタブ/],
    ['OverconstrainedError', /別のカメラ/], ['InvalidStateError', /前面/],
    ['AbortError', /再試行/]
  ]) {
    devices.getUserMedia = async () => { throw { name }; };
    await expectProblem(pattern);
  }
  browser.top = {};
  devices.getUserMedia = async () => { throw { name: 'NotAllowedError' }; };
  await expectProblem(/埋め込み/);

  // Late permission after cancellation must release the newly acquired track.
  let accept;
  const track = { stop() { this.stopped = true; } };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  devices.getUserMedia = () => new Promise(resolve => { accept = resolve; });
  const pending = camera.start();
  camera.stop();
  accept(stream);
  assert.equal(await pending, false);
  assert.equal(track.stopped, true);
  track.stopped = false;
  devices.getUserMedia = async constraints => {
    assert.equal(constraints.audio, false);
    assert.equal(constraints.video.facingMode.ideal, 'environment');
    return stream;
  };
  try {
    assert.equal(await camera.start('environment'), true);
    assert.equal(slots.length, 2);
    const tick = i => video.fn(0, { presentedFrames: i });
    const respond = (slot, b, offset = 0) => {
      const id = slots[slot].request.id;
      const position = {
        topLeft: { x: 180 + offset, y: 250 }, topRight: { x: 380 + offset, y: 250 },
        bottomRight: { x: 380 + offset, y: 450 }, bottomLeft: { x: 180 + offset, y: 450 }
      };
      slots[slot].onmessage({ data: { type: 'result', id, bytes: b ? Uint8Array.of(b) : null, ms: 3, position } });
    };
    tick(1); tick(1); tick(2); tick(3);  // one duplicate and one skip
    assert.equal(camera.incoming, 3);
    assert.equal(camera.dropped, 1);
    assert.equal(slots[1].request.id, 2);
    respond(1, 2, 100);
    const savedRegion = camera.region;
    respond(0, 1);
    assert.deepEqual(frames, [2, 1]);
    assert.equal(camera.region, savedRegion);
    tick(4);
    assert.ok(slots[0].request.width < 500);
    respond(0); tick(5); respond(0); tick(6); respond(0);
    assert.equal(camera.region, null);
    tick(7);
    assert.equal(slots[0].request.width, 900);
    respond(0, 3);
    camera._report();
    assert.equal(stats[0].success, 50);
    assert.equal(stats[0].scanned, 6);
    track.onended();
    assert.match(errors.at(-1), /切断/);
    assert.ok(slots.every(w => w.stopped));
    assert.equal(video.srcObject, null);
    assert.equal(track.stopped, true);
  } finally { camera.stop(); }
  console.log('Camera mocks passed: 11 failure cases, cancellation, 2-worker backpressure, stale ROI, reacquisition, stats, disconnect.');
}

async function testWorker() {
  let response, blocked = 0;
  const decoder = vm.createContext({
    WebAssembly, performance, URL, Uint8Array, Uint8ClampedArray, TextDecoder, TextEncoder,
    console, fetch() { ++blocked; throw Error('Network access disabled'); },
    postMessage(msg) { response = msg; }
  });
  decoder.self = decoder;
  vm.runInContext(read('vendor/reader.js') + '\n' + read('src/decode-worker.js'), decoder);
  const ask = async data => {
    response = null;
    await decoder.onmessage({ data });
    return response;
  };
  assert.equal((await ask({ type: 'init', wasm: new Uint8Array() })).type, 'error');
  assert.equal((await ask({ type: 'init', wasm: read('vendor/reader.wasm') })).type, 'ready');
  const raw = { type: 'frame', width: 128, height: 128, rgba: new Uint8ClampedArray(128 * 128 * 4), id: 0 };
  assert.equal((await ask({ ...raw, width: 17 })).type, 'error');
  assert.equal((await ask(raw)).bytes, null);
  require('../src/encode.js');
  const compare = process.argv.includes('--compare');
  const jsQR = compare ? require('./vendor/jsQR.js') : null;
  const readings = [];
  const targets = process.argv.includes('--all')
    ? Array.from({ length: 160 }, (_, i) => [Math.floor(i / 4) + 1, 'LMQH'[i % 4]])
    : [[1, 'H'], [10, 'M'], [20, 'Q'], [40, 'L']];
  for (const [v, level] of targets) {
    const bytes = Uint8Array.from({ length: QRE.capacity(v, level) }, (_, i) => (i * 17) & 255);
    const modules = QRE.encode(bytes, v, level);
    const side = Math.sqrt(modules.length), scale = 5;
    // Place a QR off center on a white canvas, with 90 degree rotation.
    const width = (side + 20) * scale, height = (side + 12) * scale;
    const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let y = 0; y < side; ++y) for (let x = 0; x < side; ++x) {
      if (!modules[(side - x - 1) * side + y]) continue;
      for (let r = 0; r < scale; ++r) {
        const start = ((y + 4) * scale + r) * width + (x + 12) * scale;
        for (let p = start; p < start + scale; ++p) rgba[p * 4] = rgba[p * 4 + 1] = rgba[p * 4 + 2] = 0;
      }
    }
    for (const thorough of [true, false]) {
      const msg = await ask({ type: 'frame', id: v, width, height, rgba, thorough });
      assert.equal(msg.type, 'result');
      assert.ok(msg.bytes, 'No QR at v' + v + level + ', thorough=' + thorough);
      assert.deepEqual(msg.bytes, bytes);
      assert.ok(msg.position.topLeft);
      readings.push(msg.ms);
    }
    if (compare) {
      // Time only decoding on the same rotated RGBA input, no rasterization.
      const frame = { type: 'frame', id: v, width, height, rgba, thorough: true };
      const native = async () => (await ask(frame)).bytes;
      const pureJs = () => jsQR(rgba, width, height, { inversionAttempts: 'dontInvert' })?.binaryData;
      async function measure(decode) {
        for (let t = 0; t < 5; ++t) assert.deepEqual(Uint8Array.from(await decode()), bytes);
        const n = 16, begin = performance.now();
        for (let t = 0; t < n; ++t) await decode();
        return ((performance.now() - begin) / n).toFixed(3);
      }
      console.log('v' + v + level + ' (' + width + 'x' + height + ') mean ms, 16 iterations: ZXing WASM ' +
        await measure(native) + ' / jsQR ' + await measure(pureJs));
    }
  }
  assert.equal(blocked, 0);
  console.log('Camera decoder passed: no fetch, malformed/blank frames, ' + readings.length + ' rotated, off-centre maximum-size QR images including all octets.');
}

(async () => { await testPermissions(); await testWorker(); })()
  .catch(error => { console.error(error); process.exitCode = 1; });

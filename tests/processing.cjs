// Deterministic scheduler and ROI tests, no browser or npm dependencies.
'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
let time = 0;
const clock = { now: () => time };
const ctx = vm.createContext({ performance: clock, navigator: { hardwareConcurrency: 8, deviceMemory: 8 } });
for (const file of ['settings', 'camera'])
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/' + file + '.js'), 'utf8'), ctx);

const frames = [];
let pixelReads = 0;
const camera = new ctx.OpticCamera({
  video: { videoWidth: 1920, videoHeight: 1080, readyState: 4 },
  onBytes: () => true,
  telemetry: () => ({ version: 40, loss: 0 })
});
camera.config = ctx.CameraSettings.defaults('receive');
Object.assign(camera, {
  active: true,
  serial: 0,
  scanned: 0,
  decoded: 0,
  unique: 0,
  incoming: 0,
  throttled: 0,
  dropped: 0,
  avg: 0,
  canvas: {},
  ctx: {
    drawImage() {},
    getImageData() {
      ++pixelReads;
      return { data: new Uint8ClampedArray(4) };
    }
  }
});
const slot = {
  ready: true,
  worker: {
    postMessage(m) {
      frames.push(m);
    }
  }
};
camera.slots = [slot];
function tick() {
  camera._capture(++tick.seq);
  time += 1000 / 60;
}
tick.seq = 0;
Object.assign(camera.config, { manual: 70, scanFps: 45, scale: 75, longEdge: 640 });
camera._tuneReset();
for (let i = 0; i < 120; i++) {
  tick();
  slot.busy = false;
}
assert.equal(pixelReads, 90);
assert.equal(camera.throttled, 30);
assert.equal(frames[0].width, 640);
assert.ok(frames[0].height <= 361);
assert.equal(slot.crop.w, 1344);
assert.equal(slot.crop.h, 756);

Object.assign(camera.config, { manual: 100, scale: 100, longEdge: 0, scanFps: 0, recheck: 8 });
camera._tuneReset();
frames.length = 0;
camera.serial = camera.trackId = 0;
tick();
assert.equal(frames[0].width, 1920);
const corners = {
  topLeft: { x: 700, y: 230 },
  topRight: { x: 1300, y: 230 },
  bottomRight: { x: 1300, y: 830 },
  bottomLeft: { x: 700, y: 830 }
};
function resolve(hit) {
  const data = {
    id: slot.id,
    ms: 1,
    method: 'zxing',
    bytes: hit ? Uint8Array.of(1) : null,
    version: 40,
    position: hit ? corners : null
  };
  slot.busy = false;
  camera._result(data, slot.crop);
}
resolve(true);
const widths = [];
for (let i = 0; i < 4; i++) {
  tick();
  widths.push(slot.crop.w);
  resolve(false);
}
assert.ok(widths[0] < widths[1] && widths[1] < widths[2] && widths[2] < widths[3]);
assert.equal(widths[3], 1920);
assert.ok(frames[1].position);
assert.equal(frames[2].position, null);
assert.equal(camera.unique, 1);
camera.points = corners;
camera.misses = 0;
camera.region = { x: 600, y: 130, w: 800, h: 800 };
camera.serial = 7;
tick();
assert.equal(slot.crop.w, 1920);
assert.equal(frames.at(-1).position, null);
resolve(true);
camera.config.roi = false;
camera.config.manual = 50;
camera._tuneReset();
tick();
assert.equal(slot.crop.w, 960);
assert.equal(frames.at(-1).position, null);
for (let i = 0; i < 10; i++) tick();
assert.equal(camera.dropped, 10);
assert.equal(camera.incoming, camera.throttled + camera.dropped + pixelReads);

const sizes = [];
camera._resize = (n) => {
  sizes.push(n);
  camera.slots = new Array(n).fill(slot);
  return Promise.resolve();
};
camera._tuneReset();
const load = (n, ratio, skips) => {
  for (let i = 0; i < n; i++) {
    time += 1000;
    camera._adapt({ utilization: ratio, uniqueFps: 25 }, time, 1, skips, 25, 25);
  }
};
load(3, 1, 10);
assert.deepEqual(sizes, []);
load(1, 1, 10);
assert.deepEqual(sizes, [2]);
load(4, 1, 10);
assert.deepEqual(sizes, [2, 4]);
load(4, 1, 10);
assert.equal(camera.level, 1);
load(8, 0.05, 0);
assert.equal(camera.level, 0);
assert.equal(sizes.at(-1), 2);
camera.config.adaptive = false;
load(8, 1, 10);
assert.equal(sizes.at(-1), 2);
assert.equal(camera.level, 0);
console.log(
  'PASS 45 Hz cadence, scale/edge bounds, progressive ROI recovery, manual crop, no queue, adaptive hysteresis'
);

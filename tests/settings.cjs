'use strict';
// Run with node tests/settings.cjs. No camera permission or external packages required.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../src/settings.js'), 'utf8');
const env = vm.createContext({ navigator: {} });
vm.runInContext(source, env);
const { defaults, maxWorkers, constraints, apply } = env.CameraSettings;

function presets() {
  const tx = defaults('send');
  const rx = defaults('receive');
  assert.equal(constraints(tx).frameRate.ideal, 15);
  assert.equal(constraints(rx).frameRate.ideal, 60);
  assert.equal(constraints(tx).facingMode.ideal, 'user');
  tx.advanced.zoom = 2;
  assert.equal(rx.advanced.zoom, undefined);
  assert.ok(rx.adaptive);
  for (const [preset, width, height, fps] of [
    ['power', 640, 480, 15],
    ['standard', 1280, 720, 30],
    ['fast', 1280, 720, 60],
    ['dense', 1920, 1080, 30]
  ]) {
    const c = defaults('receive', preset);
    const v = constraints(c);
    assert.equal(v.width.ideal, width);
    assert.equal(v.height.ideal, height);
    assert.equal(v.frameRate.ideal, fps);
    assert.equal(c.scanFps, fps);
    assert.ok(!c.adaptive);
  }
  const choice = constraints({ ...rx, width: 1536, height: 900, fps: 23.976, facing: 'another' });
  assert.equal(choice.deviceId.exact, 'another');
  assert.ok(!choice.facingMode);
  assert.equal(choice.frameRate.ideal, 23.976);
  assert.equal(choice.width.ideal, 1536);
  assert.equal(choice.height.ideal, 900);
  for (const [cpu, gb, expected] of [
    [2, 8, 1],
    [8, 1, 1],
    [8, 2, 1],
    [4, 8, 2],
    [8, undefined, 2],
    [8, 8, 4],
    [20, 16, 4]
  ]) {
    env.navigator.hardwareConcurrency = cpu;
    env.navigator.deviceMemory = gb;
    assert.equal(maxWorkers(), expected);
  }
}

const caps = {
  zoom: { min: 1, max: 4, step: 0.25 },
  torch: true,
  focusMode: ['manual', 'continuous'],
  focusDistance: { min: 1, max: 5, step: 0.1 },
  exposureMode: ['manual', 'continuous'],
  iso: { min: 100, max: 3200, step: 10 },
  exposureTime: { min: 50, max: 1200, step: 1 },
  exposureCompensation: { min: -4, max: 4, step: 0.25 },
  whiteBalanceMode: ['continuous', 'manual'],
  colorTemperature: { min: 2500, max: 7500, step: 100 }
};

function camera() {
  const settings = { width: 1280, height: 720, frameRate: 30, zoom: 1, torch: false };
  const calls = [];
  return {
    calls,
    readyState: 'live',
    getCapabilities: () => caps,
    getSettings: () => ({ ...settings }),
    applyConstraints: async function (v) {
      calls.push(v);
      if (v.advanced && v.width && this.splitOnly)
        throw Object.assign(new Error('Mixed constraints'), { name: 'NotSupportedError' });
      if (v.advanced && this.ignoreMixedFormat) v = { advanced: v.advanced };
      if (v.width) settings.width = Math.min(1600, v.width.ideal);
      if (v.height) settings.height = Math.min(900, v.height.ideal);
      if (v.frameRate) settings.frameRate = Math.min(30, v.frameRate.ideal);
      if (v.advanced && !this.ignorePhoto) Object.assign(settings, v.advanced[0]);
      if (this.failures > 0) {
        this.failures--;
        throw Object.assign(new Error('Cannot apply'), { name: 'OverconstrainedError', constraint: 'zoom' });
      }
    }
  };
}

async function run() {
  presets();
  const original = defaults('receive', 'standard');
  const desired = {
    ...original,
    width: 1920,
    height: 1080,
    fps: 60,
    advanced: {
      zoom: 2,
      torch: true,
      focusMode: 'manual',
      focusDistance: 2,
      exposureMode: 'manual',
      iso: 1200,
      exposureTime: 120,
      whiteBalanceMode: 'manual',
      colorTemperature: 3000
    }
  };
  const track = camera();
  await apply(track, { ...original, decoder: 'zxing', scanFps: 3, preview: false, workers: 2 }, original);
  assert.equal(track.calls.length, 0, 'processing options must leave capture alone');
  await apply(track, desired, original);
  const obtained = track.getSettings();
  assert.equal(obtained.width, 1600, 'device can approximate ideal values');
  assert.equal(obtained.frameRate, 30);
  for (const [key, value] of Object.entries(desired.advanced)) assert.equal(obtained[key], value);
  await apply(track, original, desired);
  assert.equal(track.getSettings().torch, false);
  assert.equal(track.getSettings().width, 1280);
  const split = camera();
  split.splitOnly = true;
  await apply(split, desired, original);
  assert.equal(split.calls.length, 3);
  assert.equal(split.getSettings().zoom, 2);
  const silentlyMixed = camera();
  silentlyMixed.ignoreMixedFormat = true;
  await apply(silentlyMixed, desired, original);
  assert.equal(silentlyMixed.getSettings().width, 1600);
  assert.equal(silentlyMixed.getSettings().zoom, 2);
  const partial = camera();
  partial.failures = 1;
  await assert.rejects(apply(partial, desired, original), /ズーム.*直前の設定に戻しました/);
  assert.equal(partial.getSettings().width, 1280);
  assert.equal(partial.getSettings().zoom, 1);
  assert.equal(partial.getSettings().torch, false);
  partial.failures = 2;
  await assert.rejects(apply(partial, desired, original), /戻せません/);
  const ignored = camera();
  ignored.ignorePhoto = true;
  await assert.rejects(apply(ignored, desired, original), /反映されません/);
  const disconnected = camera();
  disconnected.readyState = 'ended';
  await assert.rejects(apply(disconnected, desired, original), /切断/);
  for (const advanced of [
    { zoom: 8 },
    { focusMode: 'auto' },
    { iso: Infinity },
    { unsupported: 1 },
    { torch: 'true' }
  ]) {
    await assert.rejects(apply(track, { ...desired, advanced }, original), /対応範囲外/);
  }
  await assert.rejects(apply({}, desired, original), /停止/);
  await assert.rejects(apply({ ...camera(), getCapabilities: null }, desired, original), /対応範囲外/);
  console.log(
    'Camera settings OK — presets, worker limits, optional controls, device changes and rollback (mock track)'
  );
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

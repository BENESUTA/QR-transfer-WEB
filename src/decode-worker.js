// One reusable scanner of each available kind per worker. Raw bytes only.
(() => {
  'use strict';
  let alternate,
    zxing = false;
  const options = {
    formats: ['QRCodeModel2'],
    maxNumberOfSymbols: 1,
    tryInvert: false,
    tryDownscale: false,
    tryHarder: true,
    returnErrors: false
  };

  async function init(msg) {
    alternate = null;
    zxing = false;
    const problems = [];
    const initZX = async () => {
      const wasmBinary = msg.wasm instanceof Uint8Array ? msg.wasm : new Uint8Array(msg.wasm);
      if (
        wasmBinary.length < 8 ||
        wasmBinary[0] ||
        wasmBinary[1] !== 97 ||
        wasmBinary[2] !== 115 ||
        wasmBinary[3] !== 109
      )
        throw Error('同梱の読み取りモジュールが見つかりません。');
      await ZXingWASM.prepareZXingModule({
        overrides: { wasmBinary, locateFile: () => 'reader.wasm' },
        fireImmediately: true
      });
      zxing = true;
    };
    const zx = initZX().catch((e) => problems.push('ZXing: ' + e.message));
    if (msg.quirc) {
      try {
        alternate = await globalThis.AlternateDecoder.create(msg.quirc);
      } catch (e) {
        problems.push('quirc: ' + e.message);
      }
    }
    await zx;
    if (!zxing && !alternate) throw Error(problems.join(' / '));
    self.postMessage({ type: 'ready', zxing, quirc: !!alternate, warning: problems.join(' / ') });
  }

  async function scan(msg) {
    const { id, width, height, rgba, position, version, decoder = 'auto' } = msg;
    if (!zxing && !alternate) throw Error('読み取り準備中です。');
    if (
      !(rgba instanceof Uint8ClampedArray || rgba instanceof Uint8Array) ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width * height * 4 !== rgba.length
    )
      throw Error('画像データのサイズが一致しません。');
    const started = performance.now();
    let hit = null,
      method = '',
      tried = false,
      warning;
    // With stable geometry, sample only the module centres. A failed sample
    // needs re-localisation. Never run two full detectors on each frame.
    if (alternate && (decoder !== 'zxing' || !zxing)) {
      try {
        if (position && version) {
          tried = true;
          hit = alternate.readTracked(msg, position, version);
          if (hit) method = 'grid';
        }
        if (!hit && (decoder === 'quirc' || !zxing || msg.probe)) {
          hit = alternate.read(msg);
          method = 'quirc';
        }
      } catch (e) {
        if (!zxing) throw e;
        alternate = null;
        warning = 'quirc を停止し ZXing に切り替えました。' + e.message;
      }
    }
    if (!method && zxing) {
      options.tryHarder = msg.thorough !== false || tried;
      const results = await ZXingWASM.readBarcodes({ width, height, data: rgba }, options);
      hit = results.find((r) => r.isValid && r.bytes?.length);
      method = 'zxing';
    }
    const bytes = hit ? (method === 'zxing' ? new Uint8Array(hit.bytes) : hit.bytes) : null;
    self.postMessage(
      {
        type: 'result',
        id,
        bytes,
        position: hit?.position || null,
        version: Number(hit?.version) || 0,
        method,
        tried,
        warning,
        ms: performance.now() - started
      },
      bytes ? [bytes.buffer] : []
    );
  }

  self.onmessage = async ({ data: msg }) => {
    try {
      if (msg.type === 'init') await init(msg);
      else if (msg.type === 'frame') await scan(msg);
    } catch (e) {
      self.postMessage({ type: 'error', id: msg.id, message: e?.message || String(e) });
    }
  };
})();

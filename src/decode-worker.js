// Each worker holds one decoder instance. Feed it one RGBA frame at a time.
(() => {
  'use strict';
  let loaded = false;
  self.onmessage = async ({ data: msg }) => {
    try {
      if (msg.type === 'init') {
        const wasmBinary = msg.wasm instanceof Uint8Array ? msg.wasm : new Uint8Array(msg.wasm);
        if (
          wasmBinary.length < 8 ||
          wasmBinary[0] ||
          wasmBinary[1] !== 97 ||
          wasmBinary[2] !== 115 ||
          wasmBinary[3] !== 109
        ) {
          throw Error('同梱の読み取りモジュールが見つかりません。');
        }
        await ZXingWASM.prepareZXingModule({
          overrides: { wasmBinary, locateFile: () => 'reader.wasm' },
          fireImmediately: true
        });
        loaded = true;
        self.postMessage({ type: 'ready' });
        return;
      }
      if (msg.type !== 'frame') return;
      if (!loaded) throw Error('読み取り準備中です。');
      const { id, width, height, rgba } = msg;
      if (
        !(rgba instanceof Uint8ClampedArray || rgba instanceof Uint8Array) ||
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width < 1 ||
        height < 1 ||
        width * height * 4 !== rgba.length
      ) {
        throw Error('画像データのサイズが一致しません。');
      }
      const started = performance.now();
      const results = await ZXingWASM.readBarcodes(
        { width, height, data: rgba },
        {
          formats: ['QRCodeModel2'],
          maxNumberOfSymbols: 1,
          tryInvert: false,
          tryDownscale: false,
          tryHarder: msg.thorough !== false,
          returnErrors: false
        }
      );
      const hit = results.find((r) => r.isValid && r.bytes?.length);
      // Use the original octets only. No UTF-8 or character-set round trip.
      const bytes = hit ? new Uint8Array(hit.bytes) : null;
      self.postMessage(
        {
          type: 'result',
          id,
          bytes,
          position: hit?.position || null,
          ms: performance.now() - started
        },
        bytes ? [bytes.buffer] : []
      );
    } catch (e) {
      self.postMessage({ type: 'error', id: msg.id, message: e?.message || String(e) });
    }
  };
})();

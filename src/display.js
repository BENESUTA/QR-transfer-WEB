// Modules occupy an integer number of backing pixels. The margin is 4 modules.
(() => {
  'use strict';
  class Screen {
    constructor(canvas) {
      this.node = canvas;
      this.ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: canvas.id === 'testCanvas' });
      this.stamp = document.createElement('canvas');
      this.pen = this.stamp.getContext('2d', { alpha: false });
      this.image = null;
    }
    draw(grid, sideLimit = 0) {
      const n = Math.sqrt(grid.length),
        side = n + 8;
      if (this.stamp.width !== side || !this.image) {
        this.stamp.width = this.stamp.height = side;
        this.image = this.pen.createImageData(side, side);
        this.buf = new Uint32Array(this.image.data.buffer);
        this.buf.fill(0xffffffff);
      }
      for (let y = 0, i = 0; y < n; y++) {
        let p = (y + 4) * side + 4;
        for (let x = 0; x < n; x++, p++) this.buf[p] = grid[i++] ? 0xff000000 : 0xffffffff;
      }
      this.pen.putImageData(this.image, 0, 0);
      const width = side * Math.max(1, Math.round((sideLimit || Math.max(540, side * 4)) / side));
      const node = this.node;
      if (node.width !== width || node.height !== width) {
        node.width = node.height = width;
        this.ctx.imageSmoothingEnabled = false;
      }
      this.ctx.drawImage(this.stamp, 0, 0, width, width);
    }
  }
  // Decodes a raster from file input and the local loopback tool through the
  // same WebAssembly worker that is used by the live cameras.
  class ImageReader {
    constructor(decoder = ImageReader.choice) {
      this.decoder = decoder;
      this.worker = makeWorker('decode');
      this.id = 0;
      this.ready = this.exchange({ type: 'init', wasm: readerWasm(), quirc: globalThis.alternateWasm?.() });
    }
    exchange(request, transfer = []) {
      return new Promise((resolve, reject) => {
        const w = this.worker;
        this.cancel = () => reject(Error('読み取りを中断しました'));
        w.onmessage = ({ data }) => (data.type === 'error' ? reject(Error(data.message)) : resolve(data));
        w.onerror = () => reject(Error('QR 読み取り処理を起動できません'));
        w.postMessage(request, transfer);
      });
    }
    async scan(canvas) {
      await this.ready;
      const { width, height } = canvas;
      const rgba = canvas.getContext('2d').getImageData(0, 0, width, height).data;
      return this.exchange({ type: 'frame', width, height, rgba, decoder: this.decoder, id: ++this.id }, [
        rgba.buffer
      ]);
    }
    stop() {
      this.worker.terminate();
      this.cancel?.();
    }
  }
  Object.assign(globalThis, { QRScreen: Screen, ImageReader });
})();

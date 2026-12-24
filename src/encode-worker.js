// The sender reads each range once and keeps only this range for repeat requests.
(() => {
  'use strict';
  let file, meta, base, windowBytes;
  self.onmessage = async ({ data: r }) => {
    try {
      if (r.op === 'hash') {
        file = r.file;
        const hash = sha256.create(),
          step = 1024 * 1024;
        for (let p = 0; p < file.size; p += step) {
          hash.update(new Uint8Array(await file.slice(p, p + step).arrayBuffer()));
          if (p % (step * 4) === 0) postMessage({ op: 'progress', done: Math.min(p + step, file.size) });
        }
        const digest = hash.digest();
        postMessage({ op: 'hash', digest }, [digest.buffer]);
      } else if (r.op === 'load') {
        meta = r.meta;
        const { start, end } = r;
        const offset = start * meta.chunk;
        if (!windowBytes || base !== offset) {
          base = offset;
          windowBytes = new Uint8Array(
            await file.slice(offset, Math.min(file.size, end * meta.chunk)).arrayBuffer()
          );
        }
        postMessage({ op: 'ready', round: r.round });
      } else if (r.op === 'draw') {
        for (const no of r.nos) {
          const p = no * meta.chunk - base;
          const bytes = Wire.dataPacket(meta, no, windowBytes.subarray(p, p + meta.chunk));
          const grid = QRE.encode(bytes, meta.v, meta.e);
          postMessage({ op: 'frame', no, grid, round: r.round }, [grid.buffer]);
        }
      }
    } catch (e) {
      postMessage({ op: 'error', message: e.message });
    }
  };
})();

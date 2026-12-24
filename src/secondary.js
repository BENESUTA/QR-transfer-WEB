// One quirc scanner per worker. Neither path turns QR payloads into strings.
(() => {
  'use strict';
  const keys = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];
  const maxCells = 177 * 177;

  function valid({ width: w, height: h, rgba, gray }) {
    const size = w * h;
    return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 &&
      w <= 8192 && h <= 8192 && size <= 16777216 &&
      (gray ? gray.length === size : rgba?.length === size * 4);
  }

  // Project the centres of QR modules onto the last known quadrilateral.
  // Cache the pixel indices, never the previous frame's pixel values.
  function mapCells(points, n, w, h, offsets) {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = points;
    const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
    const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
    const det = dx1 * dy2 - dy1 * dx2;
    if (!Number.isFinite(det) || Math.abs(det) < n * n * 0.4) return false;
    const g = (dx3 * dy2 - dy3 * dx2) / det;
    const k = (dx1 * dy3 - dy1 * dx3) / det;
    const a = (x1 - x0 + g * x1) / n, b = (x3 - x0 + k * x3) / n;
    const c = (y1 - y0 + g * y1) / n, d = (y3 - y0 + k * y3) / n;
    let index = 0;
    for (let y = 0.5; y < n; y++) {
      for (let x = 0.5; x < n; x++) {
        const scale = 1 / (1 + (g * x + k * y) / n);
        const px = (a * x + b * y + x0) * scale;
        const py = (c * x + d * y + y0) * scale;
        if (!(px >= 0 && py >= 0 && px < w && py < h)) return false;
        offsets[index++] = (py | 0) * w + (px | 0);
      }
    }
    return true;
  }

  async function create(wasm) {
    const { instance } = await WebAssembly.instantiate(wasm);
    const api = instance.exports;
    const offsets = new Uint32Array(maxCells), luma = new Uint8Array(maxCells);
    const points = new Float64Array(8);
    const payload = api.payload(), grid = api.grid(), corners = api.corners();
    let savedN = 0, savedW = 0, savedH = 0;
    // input() may grow WASM memory, detaching all earlier JS views.
    let heap = new Uint8Array(api.memory.buffer);
    const result = (length, position) => ({
      bytes: heap.slice(payload, payload + length), position, version: api.version()
    });

    function read(frame) {
      if (!valid(frame)) return null;
      const { width, height, gray, rgba } = frame;
      const ptr = api.input(width, height);
      if (!ptr) throw Error('quirc の画像領域を確保できません。');
      if (heap.buffer !== api.memory.buffer) heap = new Uint8Array(api.memory.buffer);
      if (gray) heap.set(gray, ptr);
      else {
        for (let i = 0, j = ptr; i < rgba.length; i += 4) {
          heap[j++] = (77 * rgba[i] + 150 * rgba[i+1] + 29 * rgba[i+2]) >>> 8;
        }
      }
      const length = api.scan();
      if (!length) return null;
      const xy = new Int32Array(heap.buffer, corners, 8);
      const position = {};
      for (let i = 0; i < 4; i++) position[keys[i]] = { x: xy[2*i], y: xy[2*i+1] };
      return result(length, position);
    }

    // A miss is not a packet. Let the caller re-acquire with a detector.
    function readTracked(frame, position, version) {
      if (!position || !Number.isInteger(version) || version < 1 || version > 40 || !valid(frame)) return null;
      const { width, height, gray, rgba } = frame;
      const n = 17 + 4 * version, count = n * n;
      let same = n === savedN && width === savedW && height === savedH;
      for (let i = 0; i < 4; i++) {
        const point = position[keys[i]];
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
          savedN = 0;
          return null;
        }
        if (point.x !== points[2*i] || point.y !== points[2*i+1]) same = false;
        points[2*i] = point.x;
        points[2*i+1] = point.y;
      }
      if (!same) {
        savedN = 0;
        if (!mapCells(points, n, width, height, offsets)) return null;
        savedN = n;
        savedW = width;
        savedH = height;
      }
      // QR masking balances black and white. Estimate the midpoint afresh
      // per frame, then pack eight independent black modules in each byte.
      let sum = 0;
      if (gray) {
        for (let i = 0; i < count; i++) sum += (luma[i] = gray[offsets[i]]);
      } else {
        for (let i = 0; i < count; i++) {
          const j = offsets[i] * 4;
          sum += (luma[i] = (77 * rgba[j] + 150 * rgba[j+1] + 29 * rgba[j+2]) >>> 8);
        }
      }
      const midpoint = sum / count;
      let bits = 0;
      for (let i = 0; i < count; i++) {
        bits |= (luma[i] < midpoint) << (i & 7);
        if ((i & 7) === 7) {
          heap[grid + (i >>> 3)] = bits;
          bits = 0;
        }
      }
      heap[grid + (count >>> 3)] = bits; // n is odd, always a partial byte
      const length = api.decode(version);
      return length ? result(length, position) : null;
    }
    return { read, readTracked, get memoryBytes() { return heap.byteLength; } };
  }
  globalThis.AlternateDecoder = Object.freeze({ create });
})();

// NACK payload codec. Each fragment describes independent, absolute packet IDs.
(() => {
  'use strict';
  const LIST = 0,
    BITMAP = 1,
    RANGES = 2,
    RLE = 3,
    DELTA = 4;
  const MAX = 2048;
  const UINT32 = 2 ** 32;
  function check(ok) {
    if (!ok) throw new RangeError('Invalid NACK payload or packet range');
  }
  function validate(xs) {
    check((Array.isArray(xs) || ArrayBuffer.isView(xs)) && Number.isInteger(xs.length) && xs.length <= MAX);
    let prev = -1;
    for (const x of xs) {
      check(Number.isInteger(x) && x > prev && x < UINT32);
      prev = x;
    }
  }
  // Size of canonical unsigned little-endian base-128 (ULEB128).
  function size(x) {
    return x < 128 ? 1 : x < 16384 ? 2 : x < 2097152 ? 3 : x < 268435456 ? 4 : 5;
  }

  // Keep running costs, including the type and absolute first value. Costs
  // never shrink on extension, so the first over-budget prefix ends the page.
  function plan(xs, start, budget) {
    const first = xs[start],
      base = size(first);
    let delta = 1,
      ranges = 1,
      rle = 1;
    let length = 0,
      stride = 0,
      repeats = 0;
    let mode = 0,
      bytes = 0,
      end = start;
    for (let j = start; j < xs.length; j++) {
      const step = j === start ? 0 : xs[j] - xs[j - 1];
      const list = 1 + 4 * (j - start + 1);
      const bitmap = 2 + base + Math.floor((xs[j] - first) / 8);
      delta += step ? size(step - 1) : base;
      if (step === 1) {
        ranges += size(length) - size(length - 1);
        length++;
      } else {
        // Between runs, skip at least one received packet.
        ranges += (step ? size(step - 2) : base) + 1;
        length = 1;
      }
      if (!step) {
        rle += base;
      } else if (stride === step) {
        rle += size(repeats) - size(repeats - 1);
        repeats++;
      } else {
        rle += size(step - 1) + 1;
        stride = step;
        repeats = 1;
      }
      const min = Math.min(delta, ranges, rle, bitmap, list);
      if (min > budget) break;
      mode = min === delta ? DELTA : min === ranges ? RANGES : min === rle ? RLE : min === bitmap ? BITMAP : LIST;
      bytes = min;
      end = j + 1;
    }
    if (end === start) throw new RangeError('NACK budget too small for a packet ID');
    return { mode, bytes, end };
  }

  function write(xs, start, { mode, bytes, end }) {
    const out = new Uint8Array(bytes);
    out[0] = mode;
    let p = 1;
    function emit(x) {
      while (x >= 128) {
        out[p++] = 128 | (x & 127);
        x >>>= 7;
      }
      out[p++] = x;
    }
    let i = start;
    if (mode === LIST) {
      const view = new DataView(out.buffer);
      while (i < end) {
        view.setUint32(p, xs[i++], false);
        p += 4;
      }
    } else if (mode === BITMAP) {
      emit(xs[start]);
      while (i < end) {
        const bit = xs[i++] - xs[start];
        out[p + (bit >>> 3)] |= 1 << (bit & 7);
      }
    } else if (mode === RANGES) {
      while (i < end) {
        emit(i === start ? xs[i] : xs[i] - xs[i - 1] - 2);
        const first = xs[i++];
        while (i < end && xs[i] === xs[i - 1] + 1) i++;
        emit(xs[i - 1] - first);
      }
    } else {
      emit(xs[i++]);
      while (i < end) {
        const step = xs[i] - xs[i - 1];
        emit(step - 1);
        const begin = i++;
        if (mode === RLE) {
          while (i < end && xs[i] - xs[i - 1] === step) i++;
          emit(i - begin - 1);
        }
      }
    }
    return out;
  }

  function pack(indices) {
    validate(indices);
    if (!indices.length) return Uint8Array.of(LIST);
    return write(indices, 0, plan(indices, 0, Infinity));
  }
  function split(indices, maxBytes) {
    validate(indices);
    check(Number.isSafeInteger(maxBytes) && maxBytes >= 1);
    const pages = [];
    let start = 0;
    while (start < indices.length) {
      const page = plan(indices, start, maxBytes);
      pages.push(write(indices, start, page));
      start = page.end;
    }
    return pages;
  }

  function unpack(bytes, limit) {
    check(bytes instanceof Uint8Array && bytes.length >= 1 && bytes.length <= 1 + MAX * 4);
    check(Number.isInteger(limit) && limit >= 0 && limit <= UINT32);
    const mode = bytes[0],
      n = bytes.length,
      ids = [];
    let p = 1,
      last = -1;
    function read() {
      let x = 0;
      for (let i = 0; i < 5; i++) {
        check(p < n);
        const b = bytes[p++];
        check(i !== 4 || b < 16);
        x += (b & 127) * 2 ** (7 * i);
        if (b < 128) {
          check(i === 0 || b !== 0);
          return x;
        }
      }
      throw new RangeError('NACK integer overflow');
    }
    function append(x) {
      check(ids.length < MAX && x > last && x < limit);
      ids.push(x);
      last = x;
    }
    if (mode === LIST) {
      check((n - 1) % 4 === 0);
      const view = new DataView(bytes.buffer, bytes.byteOffset, n);
      for (; p < n; p += 4) append(view.getUint32(p, false));
    } else if (mode === BITMAP) {
      const base = read();
      check(p < n && bytes[p] & 1 && bytes[n - 1] !== 0);
      const offset = p;
      for (; p < n; p++) {
        for (let b = 0; b < 8; b++) {
          if (bytes[p] & (1 << b)) append(base + 8 * (p - offset) + b);
        }
      }
    } else if (mode === RANGES) {
      check(p < n);
      while (p < n) {
        const start = last < 0 ? read() : last + 2 + read();
        const count = 1 + read();
        check(count <= MAX - ids.length && start + count <= limit);
        for (let i = 0; i < count; i++) append(start + i);
      }
    } else if (mode === RLE) {
      append(read());
      check(p < n);
      let stride = 0;
      while (p < n) {
        const step = read() + 1,
          count = read() + 1;
        check(step !== stride && count <= MAX - ids.length && last + count * step < limit);
        stride = step;
        for (let i = 0; i < count; i++) append(last + stride);
      }
    } else if (mode === DELTA) {
      append(read());
      while (p < n) append(last + read() + 1);
    } else {
      throw new RangeError('Unknown NACK mode');
    }
    return ids;
  }
  globalThis.Gaps = Object.freeze({ pack, unpack, split });
})();

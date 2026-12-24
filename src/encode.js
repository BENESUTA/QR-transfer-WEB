/*
 * QR Code generator library (TypeScript)
 *
 * Copyright (c) Project Nayuki. (MIT License)
 * https://www.nayuki.io/page/qr-code-generator-library
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 * - The above copyright notice and this permission notice shall be included in
 *   all copies or substantial portions of the Software.
 * - The Software is provided "as is", without warranty of any kind, express or
 *   implied, including but not limited to the warranties of merchantability,
 *   fitness for a particular purpose and noninfringement. In no event shall the
 *   authors or copyright holders be liable for any claim, damages or other
 *   liability, whether in an action of contract, tort or otherwise, arising from,
 *   out of or in connection with the Software or the use or other dealings in the
 *   Software.
 */
// Lumen adaptation of QR Code generator, npm nayuki-qr-code-generator 1.8.0.
// Only Model 2, exactly one Byte segment, no ECI, no ECL upgrade.
// Flat grids, cached placement/mask templates and accelerated GF(256) arithmetic.
(() => {
  'use strict';
  // Reed-Solomon error correction codewords per block, then number of blocks.
  // Each row L, M, Q, H is indexed by version 1..40.
  const PARITY = [
    [
      -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28,
      30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30
    ],
    [
      -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28,
      28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28
    ],
    [
      -1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28,
      30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30
    ],
    [
      -1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30,
      30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30
    ] // High
  ];
  const BLOCKS = [
    [
      -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17,
      18, 19, 19, 20, 21, 22, 24, 25
    ],
    [
      -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29,
      31, 33, 35, 37, 38, 40, 43, 45, 47, 49
    ],
    [
      -1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38,
      40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68
    ],
    [
      -1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45,
      48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81
    ] // High
  ];
  function levelIndex(v, level) {
    if (!Number.isInteger(v) || v < 1 || v > 40) throw new RangeError('QR version 1..40');
    const e = typeof level === 'string' && level.length === 1 ? 'LMQH'.indexOf(level) : -1;
    if (e < 0) throw new RangeError('QR level L/M/Q/H');
    return e;
  }

  function rawBits(v) {
    let bits = (16 * v + 128) * v + 64;
    if (v > 1) {
      const a = Math.floor(v / 7) + 2;
      bits -= (25 * a - 10) * a - 55;
      if (v >= 7) bits -= 36;
    }
    return bits;
  }

  function capacity(v, level) {
    const e = levelIndex(v, level);
    const dataWords = (rawBits(v) >>> 3) - PARITY[e][v] * BLOCKS[e][v];
    return dataWords - (v < 10 ? 2 : 3); // Mode + count + 4-bit terminator
  }

  // Build one 256 x degree multiplication table per used generator polynomial.
  const rsCache = new Map();
  function product(a, b) {
    let c = 0;
    for (; b; b >>>= 1) {
      if (b & 1) c ^= a;
      a = (a << 1) ^ ((a >>> 7) * 0x11d);
    }
    return c;
  }

  function rsProducts(degree) {
    if (rsCache.has(degree)) return rsCache.get(degree);
    const poly = new Uint8Array(degree + 1);
    poly[0] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = i + 1; j > 0; j--) poly[j] ^= product(poly[j - 1], root);
      root = product(root, 2);
    }
    const table = new Uint8Array(degree * 256);
    for (let x = 1; x < 256; x++) for (let i = 0; i < degree; i++) table[x * degree + i] = product(x, poly[i + 1]);
    rsCache.set(degree, table);
    return table;
  }

  function codewords(bytes, v, e) {
    const blocks = BLOCKS[e][v],
      degree = PARITY[e][v];
    const total = rawBits(v) >>> 3,
      count = total - blocks * degree;
    const words = new Uint8Array(count);
    const n = bytes.length;
    // Concatenate 0100, the 8/16-bit byte count, raw bytes and the zero terminator.
    let p = 0;
    if (v < 10) words[p++] = 0x40 | (n >>> 4);
    else {
      words[p++] = 0x40 | (n >>> 12);
      words[p++] = n >>> 4;
    }
    let carry = n << 4;
    for (let i = 0; i < n; i++) {
      words[p++] = carry | (bytes[i] >>> 4);
      carry = bytes[i] << 4;
    }
    words[p++] = carry;
    for (let b = 0xec; p < count; b ^= 0xfd) words[p++] = b;

    const table = rsProducts(degree);
    const output = new Uint8Array(total);
    const short = Math.floor(count / blocks),
      firstLong = blocks - (count % blocks);
    const rem = new Uint8Array(degree + 1);
    let start = 0;
    for (let b = 0; b < blocks; b++) {
      const len = short + (b >= firstLong ? 1 : 0);
      rem.fill(0);
      for (let j = 0; j < len; j++) {
        const value = words[start++];
        output[j * blocks + b - (j === short ? firstLong : 0)] = value;
        const base = (rem[0] ^ value) * degree;
        for (let k = 0; k < degree; k++) rem[k] = rem[k + 1] ^ table[base + k];
      }
      for (let j = 0; j < degree; j++) output[count + j * blocks + b] = rem[j];
    }
    return output;
  }

  // Build the function modules and visit each data/remainder coordinate once.
  // Eight templates hold masked zero bits, including the remainder bits.
  const layouts = new Map();
  function layout(v, e) {
    const key = v * 4 + e;
    if (layouts.has(key)) return layouts.get(key);
    const side = 17 + 4 * v,
      size = side * side;
    const grid = new Uint8Array(size),
      reserved = new Uint8Array(size);
    const write = (x, y, bit) => {
      const pos = y * side + x;
      reserved[pos] = 1;
      grid[pos] = bit & 1;
    };
    const target = (x, y, r) => {
      for (let i = Math.max(0, y - r); i <= Math.min(side - 1, y + r); i++) {
        for (let j = Math.max(0, x - r); j <= Math.min(side - 1, x + r); j++) {
          const d = Math.max(Math.abs(j - x), Math.abs(i - y));
          write(j, i, r === 4 ? d !== 2 && d !== 4 : d !== 1);
        }
      }
    };
    for (let i = 0; i < side; i++) {
      write(6, i, 1 - (i & 1));
      write(i, 6, 1 - (i & 1));
    }
    target(3, 3, 4);
    target(side - 4, 3, 4);
    target(3, side - 4, 4);
    if (v > 1) {
      const a = Math.floor(v / 7) + 2;
      const step = v === 32 ? 26 : 2 * Math.ceil((2 * v + 2) / (a - 1));
      const axes = [6];
      for (let i = a - 2; i >= 0; i--) axes.push(side - 7 - step * i);
      for (const x of axes)
        for (const y of axes) {
          if ((x === 6 && (y === 6 || y === side - 7)) || (x === side - 7 && y === 6)) continue;
          target(x, y, 2);
        }
    }
    if (v >= 7) {
      let r = v;
      for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1f25);
      const version = (v << 12) | r;
      for (let i = 0; i < 18; i++) {
        const a = side - 11 + (i % 3),
          b = Math.floor(i / 3);
        write(a, b, version >>> i);
        write(b, a, version >>> i);
      }
    }

    const templates = [];
    for (let mask = 0; mask < 8; mask++) {
      const info = ([1, 0, 3, 2][e] << 3) | mask;
      let r = info;
      for (let j = 0; j < 10; j++) r = (r << 1) ^ ((r >>> 9) * 0x537);
      const bits = ((info << 10) | r) ^ 0x5412;
      for (let i = 0; i < 15; i++) {
        if (i < 8) {
          write(8, i < 6 ? i : i + 1, bits >>> i);
          write(side - i - 1, 8, bits >>> i);
        } else {
          write(i === 8 ? 7 : 14 - i, 8, bits >>> i);
          write(8, side - 15 + i, bits >>> i);
        }
      }
      write(8, side - 8, 1);
      templates.push(grid.slice());
    }
    const path = new Uint16Array(rawBits(v));
    let cursor = 0,
      upward = true;
    for (let right = side - 1; right > 0; right -= 2, upward = !upward) {
      if (right === 6) right = 5;
      for (let j = 0; j < side; j++) {
        const y = upward ? side - 1 - j : j;
        for (let x = right; x >= right - 1; x--) {
          const k = y * side + x;
          if (reserved[k]) continue;
          path[cursor++] = k;
          const xy = x * y;
          templates[0][k] = (x + y) % 2 === 0;
          templates[1][k] = y % 2 === 0;
          templates[2][k] = x % 3 === 0;
          templates[3][k] = (x + y) % 3 === 0;
          templates[4][k] = (Math.floor(x / 3) + (y >>> 1)) % 2 === 0;
          templates[5][k] = (xy % 2) + (xy % 3) === 0;
          templates[6][k] = ((xy % 2) + (xy % 3)) % 2 === 0;
          templates[7][k] = (((x + y) % 2) + (xy % 3)) % 2 === 0;
        }
      }
    }
    if (cursor !== path.length) throw new Error('QR placement mismatch');
    const plan = { templates, path, side };
    if (layouts.size >= 4) layouts.delete(layouts.keys().next().value);
    layouts.set(key, plan);
    return plan;
  }

  // N1/N3. Lines start and end in light padding, which counts only for N3.
  function lines(m, n, minor, major, runs) {
    let score = 0;
    for (let i = 0; i < n; i++) {
      let color = 0,
        run = 0,
        count = 0;
      for (let j = 0, k = i * major; j < n; j++, k += minor) {
        if (m[k] === color) run++;
        else {
          if (run >= 5) score += run - 2;
          runs[count++] = run;
          color ^= 1;
          run = 1;
        }
      }
      if (run >= 5) score += run - 2;
      runs[count++] = run;
      if (color === 1) runs[count++] = 0;
      runs[0] += n;
      runs[count - 1] += n;
      for (let j = 3; j < count - 3; j += 2) {
        const unit = runs[j - 2];
        if (runs[j] === 3 * unit && runs[j - 1] === unit && runs[j + 1] === unit && runs[j + 2] === unit) {
          if (runs[j - 3] >= 4 * unit && runs[j + 3] >= unit) score += 40;
          if (runs[j + 3] >= 4 * unit && runs[j - 3] >= unit) score += 40;
        }
      }
    }
    return score;
  }

  function penalty(m, n, runs) {
    let dark = 0,
      squares = 0;
    for (let x = 0; x < n; x++) dark += m[x];
    for (let y = 1; y < n; y++) {
      dark += m[y * n];
      for (let k = y * n + 1, end = k + n - 1; k < end; k++) {
        const a = m[k];
        dark += a;
        squares += 1 ^ ((a ^ m[k - 1]) | (a ^ m[k - n]) | (a ^ m[k - n - 1]));
      }
    }
    const balance = Math.ceil(Math.abs((dark * 20) / m.length - 10)) - 1;
    return squares * 3 + 10 * balance + lines(m, n, 1, n, runs) + lines(m, n, n, 1, runs);
  }

  function encode(bytes, v, level, mask = -1) {
    const cap = capacity(v, level);
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
    if (bytes.length > cap) throw new RangeError('Byte segment exceeds QR capacity');
    if (!Number.isInteger(mask) || mask < -1 || mask > 7) throw new RangeError('QR mask -1..7');
    const e = levelIndex(v, level);
    const words = codewords(bytes, v, e);
    const { templates, path, side } = layout(v, e);
    const grid = new Uint8Array(side * side);
    for (let i = 0; i < words.length; i++) {
      const value = words[i];
      for (let b = 0; b < 8; b++) grid[path[8 * i + b]] = (value >>> (7 - b)) & 1;
    }
    if (mask < 0) {
      const tmp = new Uint8Array(grid.length),
        runs = new Uint16Array(side + 2);
      let best = Infinity;
      for (let m = 0; m < 8; m++) {
        const pattern = templates[m];
        for (let i = 0; i < grid.length; i++) tmp[i] = grid[i] ^ pattern[i];
        const score = penalty(tmp, side, runs);
        if (score < best) {
          best = score;
          mask = m;
        }
      }
    }
    const pattern = templates[mask];
    for (let i = 0; i < grid.length; i++) grid[i] ^= pattern[i];
    return grid;
  }

  globalThis.QRE = Object.freeze({ capacity, encode });
})();

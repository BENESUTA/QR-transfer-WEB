// Lumen Optical Transfer v1. All multi-byte fields are big-endian.
(() => {
  'use strict';
  const types = { META: 1, DATA: 2, ACK: 3, NACK: 4, COMPLETE: 5, ERROR: 6, END: 7 };
  const { META, DATA, ACK, NACK, COMPLETE, ERROR, END } = types;
  const HEADER = 17,
    MAX_FILE = 512 * 1024 * 1024,
    CTRL_V = 10,
    CTRL_E = 'M',
    CTRL_MAX = 213 - HEADER;
  const LEVEL = 'LMQH',
    EMPTY = new Uint8Array(0);
  const view = (a) => new DataView(a.buffer, a.byteOffset, a.byteLength);
  function ensure(condition, msg = 'パケット形式が不正です') {
    if (!condition) throw Error(msg);
  }
  const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
    for (let j = 0; j < 8; j++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
    return i >>> 0;
  });
  function crc32(a, end = a.length) {
    let s = -1;
    for (let i = 0; i < end; i++) s = crcTable[(s ^ a[i]) & 255] ^ (s >>> 8);
    return ~s >>> 0;
  }
  function equal(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function concat(...parts) {
    const a = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let p = 0;
    for (const part of parts) {
      a.set(part, p);
      p += part.length;
    }
    return a;
  }
  function words(...n) {
    const a = new Uint8Array(n.length * 4),
      d = view(a);
    n.forEach((v, i) => d.setUint32(i * 4, v));
    return a;
  }
  function packet(type, sid, no, payload = EMPTY) {
    ensure(
      type >= 1 &&
        type <= 7 &&
        sid > 0 &&
        sid <= 0xffffffff &&
        no >= 0 &&
        no <= 0xffffffff &&
        payload.length <= 2953 - HEADER
    );
    const a = new Uint8Array(payload.length + HEADER),
      d = view(a);
    d.setUint16(0, 0x4c55);
    a[2] = 0x10 | type;
    d.setUint32(3, sid);
    d.setUint32(7, no);
    d.setUint16(11, payload.length);
    a.set(payload, 13);
    d.setUint32(a.length - 4, crc32(a, a.length - 4));
    return a;
  }
  function parse(a) {
    ensure(a instanceof Uint8Array && a.length >= HEADER && a.length <= 2953);
    const d = view(a);
    ensure(d.getUint16(0) === 0x4c55 && a[2] >= 0x11 && a[2] <= 0x17 && d.getUint32(3) !== 0);
    ensure(d.getUint16(11) === a.length - HEADER && d.getUint32(a.length - 4) === crc32(a, a.length - 4), 'CRC32');
    return { type: a[2] & 15, sid: d.getUint32(3), no: d.getUint32(7), body: a.subarray(13, -4) };
  }
  function limits(v, e) {
    ensure(Number.isInteger(v) && v >= 1 && v <= 40 && LEVEL.includes(e) && e.length === 1);
    const bytes = QRE.capacity(v, e),
      compact = bytes <= HEADER;
    return { bytes, compact, max: bytes - (compact ? 6 : HEADER) };
  }
  // In short form transmit only the low 16 sequence bits, body and full CRC.
  function dataPacket(m, no, bytes) {
    const a = packet(DATA, m.sid, no, bytes);
    return m.compact ? concat(a.subarray(9, 11), a.subarray(13)) : a;
  }
  function shortRead(a, m, base) {
    ensure(m && m.compact && a.length >= 7 && a.length <= HEADER);
    const seq = base + ((view(a).getUint16(0) - base) & 65535);
    const body = a.subarray(2, -4);
    const full = packet(DATA, m.sid, seq, body);
    ensure(view(a).getUint32(a.length - 4) === view(full).getUint32(full.length - 4), 'CRC32');
    return { type: DATA, sid: m.sid, no: seq, body };
  }
  function settings({ sid, size, chunk, v, e, window = 512, hash, name, mime }) {
    ensure(Number.isInteger(size) && size >= 0 && size <= MAX_FILE, 'ファイルの上限は512 MiBです');
    const { compact, max } = limits(v, e);
    ensure(Number.isInteger(chunk) && chunk >= 1 && chunk <= max, 'ペイロードが容量を超えています');
    ensure(Number.isInteger(window) && window >= 1 && window <= 2048);
    ensure(hash instanceof Uint8Array && hash.length === 32 && name && mime !== undefined);
    const count = Math.ceil(size / chunk);
    return { sid, size, chunk, v, e, window, hash, name, mime, count, compact };
  }
  function metaPackets(m) {
    const enc = new TextEncoder(),
      n = enc.encode(m.name),
      t = enc.encode(m.mime);
    ensure(n.length <= 4096 && t.length <= 512, 'ファイル名またはMIMEが長すぎます');
    const head = new Uint8Array(46),
      d = view(head);
    d.setUint32(0, m.size);
    d.setUint16(4, m.chunk);
    head[6] = m.v;
    head[7] = LEVEL.indexOf(m.e);
    d.setUint16(8, m.window);
    head.set(m.hash, 10);
    d.setUint16(42, n.length);
    d.setUint16(44, t.length);
    const raw = concat(head, n, t),
      nbytes = CTRL_MAX - 1,
      total = Math.ceil(raw.length / nbytes);
    return Array.from({ length: total }, (_, i) =>
      packet(META, m.sid, i, concat(Uint8Array.of(total), raw.subarray(i * nbytes, (i + 1) * nbytes)))
    );
  }
  class MetaParts {
    constructor() {
      this.pending = new Map();
    }
    add({ sid, no, body }) {
      const total = body[0];
      ensure(total >= 1 && total <= 24 && no < total && body.length >= 2 && body.length <= CTRL_MAX);
      if (!this.pending.has(sid)) {
        if (this.pending.size >= 4) this.pending.delete(this.pending.keys().next().value);
        this.pending.set(sid, Array(total).fill(null));
      }
      const parts = this.pending.get(sid);
      ensure(parts.length === total);
      parts[no] = body.slice(1);
      if (parts.includes(null)) return null;
      this.pending.delete(sid);
      const raw = concat(...parts),
        d = view(raw),
        dec = new TextDecoder('utf-8', { fatal: true });
      const nn = d.getUint16(42),
        nt = d.getUint16(44);
      ensure(nn <= 4096 && nt <= 512 && raw.length === 46 + nn + nt);
      return settings({
        sid,
        size: d.getUint32(0),
        chunk: d.getUint16(4),
        v: raw[6],
        e: LEVEL[raw[7]],
        window: d.getUint16(8),
        hash: raw.slice(10, 42),
        name: dec.decode(raw.subarray(46, 46 + nn)),
        mime: dec.decode(raw.subarray(46 + nn))
      });
    }
  }
  Object.assign(globalThis, {
    Wire: {
      ...types,
      HEADER,
      MAX_FILE,
      CTRL_V,
      CTRL_E,
      CTRL_MAX,
      view,
      ensure,
      crc32,
      concat,
      words,
      equal,
      packet,
      parse,
      limits,
      dataPacket,
      shortRead,
      settings,
      metaPackets,
      MetaParts
    }
  });
})();

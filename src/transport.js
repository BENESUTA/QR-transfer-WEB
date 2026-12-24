// State machines. No clocks, cameras, sockets or UI dependencies.
(() => {
  'use strict';
  const {
    META,
    DATA,
    ACK,
    NACK,
    COMPLETE,
    ERROR,
    END,
    CTRL_MAX,
    view,
    ensure,
    packet,
    parse,
    words,
    concat,
    equal
  } = Wire;
  const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);

  class Sender {
    constructor(meta) {
      this.m = meta;
      this.meta = Wire.metaPackets(meta);
      this.round = 0;
      this.start = 0;
      this.end = 0;
      this.state = 'meta';
      this.confirmed = 0;
      this.sent = 0;
      this.resent = 0;
      this.corrupt = 0;
      this.pending = null;
      this.retry = false;
      this.list = [];
      this.badFrames = 0;
    }
    open() {
      if (this.state !== 'meta' || !this.m.count) return false;
      this.end = Math.min(this.m.window, this.m.count);
      this.begin(range(0, this.end), false);
      return true;
    }
    begin(numbers, retry) {
      this.round++;
      ensure(this.round <= 0xffffffff);
      this.pending = null;
      this.list = numbers;
      this.retry = retry;
      this.state = 'stream';
      this.index = 0;
    }
    displayed(no) {
      ensure(this.state === 'stream' && this.list[this.index] === no);
      this.index++;
      if (this.retry) this.resent++;
      else this.sent++;
      if (this.index === this.list.length) this.state = 'wait';
    }
    endPacket() {
      return packet(END, this.m.sid, this.round, words(this.start, this.end));
    }
    input(a) {
      if (this.state === 'done' || this.state === 'error') return;
      try {
        const { type, sid, no, body } = parse(a);
        if (sid !== this.m.sid) return;
        if (type === COMPLETE) {
          ensure(equal(body, this.m.hash));
          this.confirmed = this.m.count;
          this.state = 'done';
          return { kind: 'done' };
        }
        if (type === ERROR && body.length === 1) {
          this.state = 'error';
          return { kind: 'error', code: body[0] };
        }
        if (type !== ACK && type !== NACK) return;
        ensure(body.length >= 12);
        const d = view(body),
          start = d.getUint32(0),
          end = d.getUint32(4),
          count = d.getUint32(8);
        ensure(start <= count && count <= end && end <= this.m.count);
        if (no === 0 && type === ACK) {
          if (this.state === 'meta' && start === 0 && end === Math.min(this.m.count, this.m.window) && this.open())
            return { kind: 'stream' };
          if (start === this.start && end === this.end) this.confirmed = Math.max(this.confirmed, count);
          return;
        }
        if (this.state !== 'wait' || no !== this.round || start !== this.start || end !== this.end) return;
        if (type === ACK) {
          ensure(count === end && end < this.m.count && body.length === 12);
          this.confirmed = end;
          this.start = end;
          this.end = Math.min(this.m.count, end + this.m.window);
          this.begin(range(end, this.end), false);
          return { kind: 'stream', loss: 0 };
        }
        ensure(body.length > 16 && body.length <= CTRL_MAX);
        const part = d.getUint16(12),
          n = d.getUint16(14);
        ensure(part < n && n <= end - count);
        const gaps = Gaps.unpack(body.subarray(16), end);
        ensure(gaps.length && gaps[0] >= start);
        if (!this.pending) this.pending = { parts: Array(n).fill(null), count };
        const p = this.pending;
        ensure(n === p.parts.length && count === p.count);
        if (p.parts[part]) return;
        this.confirmed = Math.max(this.confirmed, count);
        p.parts[part] = gaps;
        if (p.parts.includes(null)) return { kind: 'collect', got: p.parts.filter(Boolean).length, total: n };
        const list = p.parts.flat();
        this.pending = null;
        ensure(list.length === end - count && list.every((v, i) => !i || v > list[i - 1]));
        const loss = list.length / this.list.length;
        this.begin(list, true);
        return { kind: 'stream', loss };
      } catch {
        this.badFrames++;
      }
    }
  }

  class Receiver {
    constructor() {
      this.parts = new Wire.MetaParts();
      this.m = null;
      this.state = 'idle';
      this.feedback = [];
      this.received = 0;
      this.bytes = 0;
      this.dups = 0;
      this.corrupt = 0;
      this.foreign = 0;
      this.start = 0;
      this.end = 0;
      this.lastRound = 0;
      this.revision = 0;
      this.blobs = [];
      this.missing = 0;
    }
    announce(frames) {
      this.feedback = frames;
      this.revision++;
    }
    progress() {
      if (this.state === 'receiving' && !this.frozen) {
        this.announce([packet(ACK, this.m.sid, 0, words(this.start, this.end, this.received))]);
      }
    }
    allocate() {
      const m = this.m;
      this.end = Math.min(m.count, this.start + m.window);
      this.seen = new Uint8Array(this.end - this.start);
      this.buffer = new Uint8Array(Math.min(this.end * m.chunk, m.size) - this.start * m.chunk);
      this.highest = this.start;
      this.missing = 0;
    }
    acceptMeta(m) {
      this.m = m;
      this.hash = sha256.create();
      this.state = 'receiving';
      this.allocate();
      this.progress();
      if (!m.count) this.finish(0);
      return 'meta';
    }
    append() {
      this.hash.update(this.buffer);
      this.blobs.push(new Blob([this.buffer]));
      this.buffer = null;
      if (this.blobs.length > 1024) this.blobs = [new Blob(this.blobs)];
    }
    finish(no) {
      this.append();
      const digest = this.hash.digest();
      if (!equal(digest, this.m.hash)) return this.fail(1);
      this.file = new Blob(this.blobs, { type: this.m.mime });
      this.blobs = [];
      this.state = 'done';
      this.missing = 0;
      this.announce([packet(COMPLETE, this.m.sid, no, digest)]);
      return 'done';
    }
    fail(code) {
      this.state = 'error';
      this.file = null;
      this.blobs = [];
      this.buffer = null;
      this.error = code;
      this.announce([packet(ERROR, this.m.sid, this.lastRound, Uint8Array.of(code))]);
      return 'error';
    }
    data(no, body) {
      const m = this.m;
      if (no < this.start) {
        this.dups++;
        return;
      }
      if (no >= this.end) return;
      const i = no - this.start;
      ensure(body.length === Math.min(m.chunk, m.size - no * m.chunk));
      if (this.seen[i]) {
        this.dups++;
        return;
      }
      this.buffer.set(body, i * m.chunk);
      this.seen[i] = 1;
      this.received++;
      this.bytes += body.length;
      this.highest = Math.max(this.highest, no + 1);
      this.missing = this.highest - this.received;
      if (this.received === m.count) return this.finish(this.lastRound);
      // Keep a multipart NACK snapshot immutable until the following END.
      if (this.frozen === 'ack') {
        this.frozen = null;
        this.progress();
      }
      return 'data';
    }
    // Caller defers this step briefly so out-of-order worker results can arrive.
    closeRound() {
      if (this.state !== 'receiving' || !this.closing) return;
      const no = this.closing;
      this.closing = 0;
      const { sid } = this.m;
      this.lastRound = no;
      this.highest = this.end;
      const missing = [];
      for (let i = 0; i < this.seen.length; i++) if (!this.seen[i]) missing.push(i + this.start);
      this.missing = missing.length;
      const head = words(this.start, this.end, this.received);
      if (missing.length) {
        const chunks = Gaps.split(missing, CTRL_MAX - 16);
        this.frozen = 'nack';
        this.announce(
          chunks.map((part, i) => packet(NACK, sid, no, concat(head, words((i << 16) | chunks.length), part)))
        );
        return 'nack';
      }
      if (this.end === this.m.count) return this.finish(no);
      this.append();
      this.start = this.end;
      this.allocate();
      this.frozen = 'ack';
      this.announce([packet(ACK, sid, no, head)]);
      return 'ack';
    }
    input(a) {
      if (this.state === 'done' || this.state === 'error') return;
      try {
        const m = this.m;
        const p = a.length <= Wire.HEADER && m?.compact ? Wire.shortRead(a, m, this.start) : parse(a);
        const { type, sid, no, body } = p;
        if (m && sid !== m.sid) {
          this.foreign++;
          return;
        }
        if (type === META && !m) {
          const got = this.parts.add(p);
          if (got) return this.acceptMeta(got);
          return 'part';
        }
        if (!m) return;
        if (type === DATA) return this.data(no, body);
        if (type === END && no > this.lastRound && !this.closing) {
          ensure(body.length === 8);
          const d = view(body);
          if (d.getUint32(0) !== this.start || d.getUint32(4) !== this.end) return;
          this.closing = no;
          return 'end';
        }
      } catch (e) {
        if (e instanceof RangeError && this.m && !this.buffer && this.state === 'receiving') return this.fail(2);
        this.corrupt++;
      }
    }
  }
  globalThis.Optical = { Sender, Receiver };
})();

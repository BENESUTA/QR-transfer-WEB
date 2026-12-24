// Camera controller for either side of the optical link. No visual mirroring is
// applied to the source canvas, even when the preview is mirrored with CSS.
(() => {
  'use strict';

  function policyBlocked() {
    const policy = document.permissionsPolicy || document.featurePolicy;
    try {
      return policy?.allowsFeature?.('camera') === false;
    } catch {
      return false;
    }
  }

  function cameraProblem(error = {}) {
    if (!globalThis.isSecureContext) {
      return 'カメラには安全な接続が必要です。ブラウザで HTTPS またはこの端末の localhost から開いてください。';
    }
    if (policyBlocked()) {
      return 'ページの権限ポリシーでカメラが無効です。プレビューや埋め込みを閉じ、ブラウザの独立したタブで開いてください。管理者は Permissions-Policy の camera 設定も確認してください。';
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      return 'この環境ではカメラを利用できません。アプリ内のプレビューを閉じ、Safari や Chrome の新しいタブで HTTPS または localhost から開いてください。';
    }
    switch (error.name) {
      case 'SecurityError':
      case 'PermissionDeniedError':
      case 'NotAllowedError':
        return (
          (globalThis.top !== globalThis.self
            ? '埋め込み画面ではカメラが制限されます。ブラウザの新しいタブで直接開いてください。'
            : 'ブラウザのサイト設定と端末のプライバシー設定で、カメラを許可して再試行してください。') +
          ' iPhone・iPad では Safari の Web サイト設定と「設定」のカメラ権限も確認してください。'
        );
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return 'カメラが見つかりません。接続を確認し、前面・背面を切り替えてください。';
      case 'NotReadableError':
      case 'TrackStartError':
      case 'AbortError':
        return 'カメラの映像を取得できません。他のタブや通話アプリを閉じて、再試行してください。';
      case 'ConstraintNotSatisfiedError':
      case 'OverconstrainedError':
        return '指定されたカメラが使えません。別のカメラを選んでください。';
      case 'InvalidStateError':
        return 'このタブを前面に表示してから、カメラを開始してください。';
      default:
        return error.message || 'カメラを開始できません。ブラウザの権限とカメラの接続を確認してください。';
    }
  }

  const controls = globalThis.CameraSettings;
  const auto = (facing) => ({
    ...(controls?.defaults('receive') || {
      scale: 100,
      preview: true,
      manual: 100,
      roi: true,
      decoder: 'auto',
      recheck: 32,
      advanced: {}
    }),
    facing
  });
  const keys = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];
  function project(position, crop, reverse = false) {
    const result = {};
    for (const k of keys) {
      const p = position[k];
      if (!Number.isFinite(p?.x) || !Number.isFinite(p.y)) return null;
      result[k] = reverse
        ? { x: ((p.x - crop.x) * crop.width) / crop.w, y: ((p.y - crop.y) * crop.height) / crop.h }
        : { x: crop.x + (p.x * crop.w) / crop.width, y: crop.y + (p.y * crop.h) / crop.height };
    }
    return result;
  }
  // Keep one geometry in native coordinates. Project it onto each crop;
  // never accumulate rounding errors from the previous frame's downscale.
  function nextRegion(points, vw, vh, margin) {
    if (!points) return null;
    const xs = keys.map((k) => points[k].x),
      ys = keys.map((k) => points[k].y);
    const x = Math.min(...xs),
      y = Math.min(...ys);
    const w = Math.max(...xs) - x,
      h = Math.max(...ys) - y;
    if (!(w > 30 && h > 30 && w <= vw && h <= vh)) return null;
    const pad = Math.max(22, Math.max(w, h) * margin);
    const left = Math.max(0, Math.floor(x - pad)),
      top = Math.max(0, Math.floor(y - pad));
    return {
      x: left,
      y: top,
      w: Math.min(vw, Math.ceil(x + w + pad)) - left,
      h: Math.min(vh, Math.ceil(y + h + pad)) - top
    };
  }
  function centre(vw, vh, percent) {
    const x = Math.floor((vw * (100 - percent)) / 200),
      y = Math.floor((vh * (100 - percent)) / 200);
    return { x, y, w: vw - 2 * x, h: vh - 2 * y };
  }
  function poolSize(c) {
    const limit =
      controls?.maxWorkers() ||
      ((navigator.hardwareConcurrency || 2) >= 4 && (navigator.deviceMemory || 4) >= 4 ? 2 : 1);
    return Math.min(limit, c.workers || (c.role === 'send' ? 1 : 2));
  }

  function disposeStream(stream) {
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
  }

  class OpticCamera {
    constructor({
      video,
      onBytes,
      monitor,
      monitorOff,
      telemetry = () => ({}),
      onNotice = () => {},
      maxScanFps = 0,
      onError = () => {},
      onStats = () => {}
    }) {
      this.video = video;
      this.onBytes = onBytes;
      this.maxScanFps = maxScanFps;
      this.telemetry = telemetry;
      this.monitor = monitor;
      this.monitorOff = monitorOff;
      this.onNotice = onNotice;
      this.onStats = onStats;
      this.onError = onError;
      this.epoch = 0;
      this.slots = [];
      this.active = false;
    }

    static explain(error) {
      return cameraProblem(error);
    }

    async start(facing = 'user') {
      this.stop();
      const cfg = typeof facing === 'string' ? auto(facing) : facing;
      this.config = cfg;
      facing = cfg.facing;
      const generation = this.epoch;
      let phase = 'camera';
      try {
        if (!globalThis.isSecureContext || policyBlocked() || !navigator.mediaDevices?.getUserMedia) {
          throw Error(cameraProblem());
        }
        if (!globalThis.Worker || !globalThis.WebAssembly) {
          throw Error('QR の読み取りには Web Workers と WebAssembly が使えるブラウザが必要です。');
        }
        const selection = ['user', 'environment'].includes(facing)
          ? { facingMode: { ideal: facing } }
          : { deviceId: { exact: facing } };
        const media = navigator.mediaDevices
          .getUserMedia({
            audio: false,
            video: controls?.constraints(cfg) || {
              ...selection,
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 60 }
            }
          })
          .catch((error) => {
            // Ideals are optional. Some drivers reject an unsupported format
            // outright. Retry exactly once with the same lens and no format.
            if (
              generation !== this.epoch ||
              error.name !== 'OverconstrainedError' ||
              !(cfg.width || cfg.fps) ||
              ['deviceId', 'facingMode'].includes(error.constraint)
            )
              throw error;
            this.onNotice('指定の解像度または FPS に対応していないため、カメラの標準設定を使います。');
            return navigator.mediaDevices.getUserMedia({ audio: false, video: selection });
          });
        // Permission may resolve after the user stopped or selected another camera.
        const cancelled = new Promise((resolve) => {
          this.cancelStart = () => resolve(null);
        });
        const stream = await Promise.race([media, cancelled]);
        if (!stream) {
          media.then(disposeStream, () => {});
          return false;
        }
        if (generation !== this.epoch) {
          disposeStream(stream);
          return false;
        }
        this.stream = stream;
        const track = (this.track = stream.getVideoTracks()[0]);
        if (controls && Object.keys(cfg.advanced || {}).length) {
          try {
            await controls.apply(track, cfg);
          } catch (err) {
            if (generation !== this.epoch) return false;
            this.onNotice(err.message);
            cfg.advanced = {};
          }
          if (generation !== this.epoch) return false;
        }
        track.onended = () => {
          if (generation === this.epoch) this._fail('カメラが切断されました。再度カメラを開始してください。');
        };
        const video = this.video;
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        this.canvas = document.createElement('canvas');
        this.ctx = this.canvas.getContext('2d', { alpha: false, willReadFrequently: true });
        if (!this.ctx) throw Error('カメラ映像用の描画領域を作成できません。');
        phase = 'decode';
        const pending = this._resize(poolSize(cfg), generation);
        const started = new Promise((resolve, reject) => {
          this.playTimer = setTimeout(
            () =>
              reject(Error('カメラ映像が届きません。このタブを前面に表示し、カメラを再起動してください。')),
            20000
          );
          Promise.resolve(video.play()).then(resolve, (error) =>
            reject(
              error.name === 'NotAllowedError'
                ? Error(
                    '映像の再生が制限されています。タブを前面に表示し、カメラの開始ボタンをもう一度押してください。'
                  )
                : error
            )
          );
        });
        await Promise.race([Promise.all([pending, started]), cancelled]);
        if (generation !== this.epoch) return false;
        clearTimeout(this.playTimer);
        this.cancelStart = null;
        this.active = true;
        this.useRVFC = typeof video.requestVideoFrameCallback === 'function';
        this.trackId = this.serial = this.misses = 0;
        this.region = this.lastFrame = null;
        this.vw = this.vh = 0;
        this.avg = this.unique = this.throttled = this.busyMs = 0;
        this.prevUnique = this.prevDropped = this.prevBusy = 0;
        this.method = '';
        this._tuneReset();
        this.scanned = this.decoded = this.dropped = this.incoming = 0;
        this.startWindow = performance.now();
        this.lastScan = -Infinity;
        this.prevScans = this.prevReads = this.prevIncoming = 0;
        this.statsTimer = setInterval(() => this._report(), 1000);
        this.callback = (_, meta) => {
          if (this.epoch !== generation || !this.active) return;
          try {
            this._capture(meta?.presentedFrames ?? video.currentTime);
            this._schedule();
          } catch (err) {
            this._fail('カメラ映像を取得できません。カメラを再起動してください。' + (err.message || ''));
          }
        };
        this._schedule();
        return true;
      } catch (e) {
        if (generation === this.epoch) {
          if (phase === 'decode' && e.name === 'SecurityError') {
            this._fail(
              'ページのポリシーで読み取り処理が制限されています。埋め込みを閉じ、ブラウザの新しいタブで開いてください。'
            );
          } else this._fail(cameraProblem(e));
        }
        return false;
      }
    }

    _tuneReset() {
      this.points = this.region = null;
      this.misses = this.streak = 0;
      this.trackId = this.serial;
      this.gridVersion = 0;
      this.gridRest = this.noTrackUntil = 0;
      this.emaLoss = this.emaLoad = 0;
      this.lastTune = performance.now();

      this.level = 0;
      this.lastPreview = this.nextScan = -Infinity;
      this._view();
    }

    // Device switches are handled by the owner. Tuning a live track leaves
    // the stream, pending packets and all transport objects in place.
    async configure(c) {
      const epoch = this.epoch;
      const old = this.config;
      const count = poolSize(c);
      const before = this.slots.length;
      if (count > before) await this._resize(count, epoch);
      if (this.epoch !== epoch) return false;
      try {
        if (controls) await controls.apply(this.track, c, old);
      } catch (e) {
        if (this.epoch === epoch) await this._resize(before, epoch);
        throw e;
      }
      if (this.epoch !== epoch) return false;
      this.config = c;
      this._tuneReset();
      if (count < before) await this._resize(count, epoch);
      this._report();
      return true;
    }

    _releaseSlot(slot) {
      slot.closed = true;
      slot.cancel?.();
      slot.worker.terminate();
      const idx = this.slots.indexOf(slot);
      if (idx >= 0) this.slots.splice(idx, 1);
    }

    async _resize(count, generation) {
      if (generation !== this.epoch) return;
      this.target = count;
      const growing = [];
      const add = count - this.slots.length;
      for (let i = 0; i < add; i++) {
        try {
          growing.push(this._initWorker(globalThis.readerWasm(), generation));
        } catch (e) {
          growing.push(Promise.reject(e));
          break;
        }
      }
      while (this.slots.length > count) {
        const spare = this.slots
          .slice()
          .reverse()
          .find((s) => !s.busy && s.ready);
        if (!spare) break;
        this._releaseSlot(spare);
      }
      const results = await Promise.allSettled(growing);
      if (generation !== this.epoch) return;
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) {
        if (!this.slots.some((s) => s.ready)) throw failed.reason;
        this.onNotice('一部の読み取り処理を起動できません。' + this.slots.length + ' 個で続行します。');
      }
    }

    _initWorker(wasm, generation) {
      let worker;
      try {
        worker = globalThis.makeWorker('decode');
      } catch {
        throw Error('QR の読み取りワーカーを開始できません。タブを開き直すかワーカー数を減らしてください。');
      }
      const slot = { worker, busy: false };
      this.slots.push(slot);
      return new Promise((resolve, reject) => {
        let ready = false;
        const timeout = setTimeout(() => fail('読み取りモジュールの準備がタイムアウトしました。'), 20000);
        slot.cancel = () => {
          clearTimeout(timeout);
          resolve();
        };
        const fail = (message) => {
          if (generation !== this.epoch || slot.closed) return;
          clearTimeout(timeout);
          if (!ready) reject(Error(message));
          this._releaseSlot(slot);
          if (ready) {
            if (!this.slots.length) this._fail(message);
            else this.onNotice(message + ' 残りのワーカーで続行します。');
          }
        };
        worker.onerror = () =>
          fail('QR の読み取り処理を起動できません。埋め込みを閉じ、最新版のブラウザで開き直してください。');
        worker.onmessage = ({ data }) => {
          if (generation !== this.epoch || slot.closed) return;
          if (data.type === 'ready') {
            slot.ready = ready = true;
            if (data.warning)
              this.onNotice(
                '読み取りモジュールの一部を使用できません。' +
                  (data.quirc ? 'quirc' : 'ZXing') +
                  ' で続行します。' +
                  data.warning
              );
            clearTimeout(timeout);
            resolve();
          } else if (data.type === 'error') {
            fail('QR の読み取りエラー。' + data.message);
          } else if (data.type === 'result' && slot.busy && slot.id === data.id) {
            slot.busy = false;
            this.busyMs += performance.now() - slot.start;
            if (this.slots.length > this.target) this._releaseSlot(slot);
            if (data.warning) this.onNotice(data.warning);
            this._result(data, slot.crop);
          }
        };
        try {
          worker.postMessage({ type: 'init', wasm, quirc: globalThis.alternateWasm?.() });
        } catch (e) {
          fail(e.message);
        }
      });
    }

    _schedule() {
      this.frameToken = this.useRVFC
        ? this.video.requestVideoFrameCallback(this.callback)
        : requestAnimationFrame(this.callback);
    }

    _view() {
      const c = this.config;
      const limited = c.preview && c.previewFps > 0;
      // Keep a live, in-viewport inline video for browser frame callbacks.
      if (this.video.style) this.video.style.opacity = c.preview && !limited ? '' : '0.001';
      if (this.monitor) this.monitor.hidden = !limited;
      if (this.monitorOff) this.monitorOff.hidden = c.preview;
    }

    _preview(now, vw, vh) {
      const dest = this.monitor;
      if (!dest || dest.hidden || now - this.lastPreview < 1000 / this.config.previewFps - 1) return;
      this.lastPreview = now;
      const k = Math.min(1, (this.config.role === 'send' ? 256 : 640) / Math.max(vw, vh));
      const w = Math.round(vw * k),
        h = Math.round(vh * k);
      if (dest.width !== w || dest.height !== h) {
        dest.width = w;
        dest.height = h;
      }
      dest.getContext('2d', { alpha: false }).drawImage(this.video, 0, 0, w, h);
    }

    _capture(frame) {
      const { video, canvas, ctx, config: c } = this;
      const vw = video.videoWidth,
        vh = video.videoHeight;
      if (frame === this.lastFrame || !vw || !vh || video.readyState < 2) return;
      this.lastFrame = frame;
      ++this.incoming;
      const now = performance.now();
      this._preview(now, vw, vh);
      const info = this.telemetry();
      const cap = c.scanFps || this.maxScanFps || (c.role === 'send' ? (info.streaming ? 6 : 24) : 0);
      const limitHz = this.level >= 2 ? Math.min(cap || 60, this.level >= 3 ? 20 : 30) : cap;
      if (this.limitHz !== limitHz) this.nextScan = -Infinity;
      this.limitHz = limitHz;
      // Fractional ratios such as 45 attempts on a 60 Hz source need a
      // rolling deadline. Do not issue catch-up bursts after a long stall.
      const early = c.scanFps ? now < this.nextScan - 1 : now - this.lastScan < 1000 / limitHz - 1.5;
      if (limitHz && early) {
        ++this.throttled;
        return;
      }
      // Test availability before reading pixels. No frame queue.
      const slot = this.slots.find((s) => s.ready && !s.busy);
      if (!slot) {
        ++this.dropped;
        return;
      }
      if (c.scanFps) {
        const step = 1000 / limitHz;
        this.nextScan = (now - this.nextScan >= step ? now : this.nextScan) + step;
      }
      this.lastScan = now;
      if (vw !== this.vw || vh !== this.vh) {
        this.region = this.points = null;
        this.vw = vw;
        this.vh = vh;
      }
      const id = ++this.serial;
      const rediscover = c.roi && (id % c.recheck === 0 || this.misses >= 3);
      const tracked = c.roi && !rediscover && !!this.region;
      const area = tracked ? this.region : centre(vw, vh, rediscover ? 100 : c.manual);
      const { x, y, w, h } = area;
      const version = this.gridVersion || info.version || 0;
      // Keep at least three samples/module for a tracked dense code where
      // possible. Explicit resolution/scale limits remain hard upper bounds.
      const floor = version ? (17 + 4 * version) * 4 : 0;
      const search = this.misses > 0 || !tracked;
      const edge = search
        ? id % 3 === 0 || id === 1 || rediscover
          ? 1920
          : 1280
        : this.level > 0
          ? Math.max(floor, 640)
          : 960;
      const scale = Math.min(c.scale / 100, (c.longEdge || edge) / Math.max(w, h));
      const width = Math.max(1, Math.round(w * scale)),
        height = Math.max(1, Math.round(h * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.drawImage(video, x, y, w, h, 0, 0, width, height);
      const rgba = ctx.getImageData(0, 0, width, height).data;
      slot.id = id;
      slot.busy = true;
      slot.start = performance.now();
      slot.crop = { x, y, w, h, width, height, vw, vh };
      this.area = tracked ? '追跡' : w === vw ? '全体' : '中央';
      const tryGrid = tracked && !this.misses && c.decoder !== 'zxing' && now >= this.noTrackUntil;
      const thorough =
        c.priority === 'accuracy' ||
        (search && (c.priority !== 'speed' || this.misses > 0)) ||
        (c.priority === 'balanced' && this.level === 0 && id % 12 === 0);
      slot.worker.postMessage(
        {
          type: 'frame',
          id,
          width,
          height,
          rgba,
          thorough,
          decoder: c.decoder,
          version,
          position: tryGrid ? project(this.points, slot.crop, true) : null,
          probe: c.decoder === 'auto' && this.misses >= 3 && id % 5 === 0
        },
        [rgba.buffer]
      );
    }

    _result(data, crop) {
      ++this.scanned;
      if (data.bytes) ++this.decoded;
      this.avg = this.avg ? this.avg * 0.9 + data.ms * 0.1 : data.ms;
      this.method = data.method;
      if (data.tried && this.config.decoder === 'auto') {
        this.gridRest = this.gridRest * 0.8 + (data.method === 'grid' ? 0 : 0.2);
        // Don't double the work on moving or out-of-focus symbols.
        if (this.gridRest > 0.58) {
          this.noTrackUntil = performance.now() + 2200;
          this.gridRest = 0;
        }
      }
      // Results can arrive in either order. Pass both packets to the
      // transport, but only the most recent geometry steers the next frame.
      if (data.id > this.trackId && crop.vw === this.vw && crop.vh === this.vh) {
        this.trackId = data.id;
        if (data.bytes && data.position) {
          this.misses = 0;
          ++this.streak;
          this.gridVersion = data.version || 0;
          if (data.method !== 'grid') this.points = project(data.position, crop);
        } else {
          this.streak = 0;
          if (++this.misses >= 3) this.points = null;
        }
        const margin =
          this.misses >= 2
            ? 0.65
            : this.misses
              ? 0.36
              : this.streak > 3 && this.config.priority !== 'accuracy'
                ? this.level
                  ? 0.09
                  : 0.12
                : 0.22;
        this.region = this.config.roi ? nextRegion(this.points, this.vw, this.vh, margin) : null;
      }
      if (data.bytes && this.onBytes(data.bytes) === true) ++this.unique;
    }

    _adapt(s, now, dt, drops, recognized, attempts) {
      const c = this.config;
      if (!this.active || !c.adaptive || c.role === 'send' || dt < 0.7 || attempts < 1) return;
      const info = this.telemetry();
      const loss = Math.max(info.loss || 0, 1 - recognized / attempts);
      const load = Math.max(s.utilization, (drops / Math.max(1, drops + attempts)) * 3);
      this.emaLoad = 0.55 * this.emaLoad + 0.45 * load;
      this.emaLoss = 0.55 * this.emaLoss + 0.45 * loss;
      if (now - this.lastTune < 3500) return;
      const n = this.slots.length;
      const ceiling = controls?.maxWorkers() || 2;
      let target = n;
      if (this.emaLoad > 0.62) {
        if (!c.workers && n < ceiling && drops > 0) target = Math.min(ceiling, n * 2);
        else if (this.emaLoss < 0.16 || this.emaLoad > 0.9) this.level = Math.min(3, this.level + 1);
      } else if (this.emaLoss > 0.25 || this.emaLoad < 0.35) {
        if (this.level) this.level--;
        else if (!c.workers && n > 1 && this.emaLoad < 0.18 && !drops && s.uniqueFps > 0)
          target = Math.max(1, Math.floor(n / 2));
      }
      this.lastTune = now;
      if (target !== n) this._resize(target, this.epoch).catch((e) => this.onNotice(e.message));
    }

    _report() {
      const now = performance.now(),
        seconds = Math.max(0.01, (now - this.startWindow) / 1000);
      const attempts = this.scanned - this.prevScans,
        reads = this.decoded - this.prevReads;
      const hw = this.track?.getSettings?.() || {};
      const s = {
        fps: attempts / seconds,
        acceptedFps: reads / seconds,
        cameraFps: (this.incoming - this.prevIncoming) / seconds,
        uniqueFps: (this.unique - this.prevUnique) / seconds,
        success: this.scanned ? (100 * this.decoded) / this.scanned : 0,
        scanned: this.scanned,
        decoded: this.decoded,
        dropped: this.dropped,
        throttled: this.throttled,
        ms: this.avg,
        workers: this.slots.length,
        utilization: Math.min(
          1,
          (this.busyMs - this.prevBusy) / Math.max(1, this.slots.length) / seconds / 1000
        ),
        width: this.vw || hw.width,
        height: this.vh || hw.height,
        trackFps: hw.frameRate,
        decodeWidth: this.serial ? this.canvas.width : 0,
        decodeHeight: this.serial ? this.canvas.height : 0,
        area: this.area,
        method: this.method,
        limit: this.limitHz,
        level: this.level
      };
      this._adapt(s, now, seconds, this.dropped - this.prevDropped, reads, attempts);
      this.prevScans = this.scanned;
      this.prevReads = this.decoded;
      this.prevIncoming = this.incoming;
      this.prevUnique = this.unique;
      this.prevBusy = this.busyMs;
      this.prevDropped = this.dropped;
      this.startWindow = now;
      this.onStats(s);
    }

    _fail(message) {
      this.stop();
      this.onError(message);
    }

    stop() {
      ++this.epoch;
      const wasActive = this.active;
      this.active = false;
      if (wasActive && performance.now() - this.startWindow > 250) this._report();
      clearInterval(this.statsTimer);
      clearTimeout(this.playTimer);
      this.cancelStart?.();
      this.cancelStart = null;
      if (this.frameToken != null) {
        if (this.useRVFC) this.video.cancelVideoFrameCallback?.(this.frameToken);
        else cancelAnimationFrame(this.frameToken);
      }
      this.frameToken = null;
      disposeStream(this.stream);
      this.stream = this.track = null;
      if (this.monitor) this.monitor.hidden = true;
      if (this.monitorOff) this.monitorOff.hidden = true;
      if (this.video.style) this.video.style.opacity = '';
      if (this.video.srcObject) this.video.srcObject = null;
      for (const slot of this.slots) {
        slot.cancel?.();
        slot.worker.terminate();
      }
      this.slots.length = 0;
      this.canvas = this.ctx = null;
    }
  }

  globalThis.OpticCamera = OpticCamera;
})();

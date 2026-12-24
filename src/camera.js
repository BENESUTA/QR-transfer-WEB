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

  // Coordinates are relative to the intrinsic dimensions of the video.
  function nextRegion(position, crop) {
    const points = Object.values(position);
    const xs = points.map((p) => crop.x + (p.x * crop.w) / crop.width);
    const ys = points.map((p) => crop.y + (p.y * crop.h) / crop.height);
    const x = Math.min(...xs),
      w = Math.max(...xs) - x;
    const y = Math.min(...ys),
      h = Math.max(...ys) - y;
    if (!(w > 30 && h > 30)) return null;
    const margin = Math.max(30, Math.max(w, h) * 0.24);
    const left = Math.max(0, Math.floor(x - margin));
    const top = Math.max(0, Math.floor(y - margin));
    return {
      x: left,
      y: top,
      w: Math.min(crop.vw, Math.ceil(x + w + margin)) - left,
      h: Math.min(crop.vh, Math.ceil(y + h + margin)) - top
    };
  }

  function disposeStream(stream) {
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
  }

  class OpticCamera {
    constructor({ video, onBytes, maxScanFps = 0, onError = () => {}, onStats = () => {} }) {
      this.video = video;
      this.onBytes = onBytes;
      this.scanInterval = maxScanFps > 0 ? 1000 / maxScanFps : 0;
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
        const media = navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { ...selection, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } }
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
        const track = stream.getVideoTracks()[0];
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
        const wasm = globalThis.readerWasm();
        const count = (navigator.hardwareConcurrency || 2) >= 4 && (navigator.deviceMemory || 4) >= 4 ? 2 : 1;
        const pending = [];
        for (let i = 0; i < count; ++i) pending.push(this._initWorker(wasm, generation));
        const started = new Promise((resolve, reject) => {
          this.playTimer = setTimeout(
            () => reject(Error('カメラ映像が届きません。このタブを前面に表示し、カメラを再起動してください。')),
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
        await Promise.race([Promise.all([...pending, started]), cancelled]);
        if (generation !== this.epoch) return false;
        clearTimeout(this.playTimer);
        this.cancelStart = null;
        this.active = true;
        this.useRVFC = typeof video.requestVideoFrameCallback === 'function';
        this.trackId = this.serial = this.misses = 0;
        this.region = this.lastFrame = null;
        this.vw = this.vh = 0;
        this.avg = 0;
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

    _initWorker(wasm, generation) {
      const worker = globalThis.makeWorker('decode');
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
          if (generation !== this.epoch) return;
          clearTimeout(timeout);
          if (!ready) reject(Error(message));
          else this._fail(message);
        };
        worker.onerror = () =>
          fail('QR の読み取り処理を起動できません。埋め込みを閉じ、最新版のブラウザで開き直してください。');
        worker.onmessage = ({ data }) => {
          if (generation !== this.epoch) return;
          if (data.type === 'ready') {
            ready = true;
            clearTimeout(timeout);
            resolve();
          } else if (data.type === 'error') {
            fail('QR の読み取りエラー。' + data.message);
          } else if (data.type === 'result' && slot.busy && slot.id === data.id) {
            slot.busy = false;
            this._result(data, slot.crop);
          }
        };
        worker.postMessage({ type: 'init', wasm });
      });
    }

    _schedule() {
      this.frameToken = this.useRVFC
        ? this.video.requestVideoFrameCallback(this.callback)
        : requestAnimationFrame(this.callback);
    }

    _capture(frame) {
      const { video, canvas, ctx } = this;
      const vw = video.videoWidth,
        vh = video.videoHeight;
      if (frame === this.lastFrame || !vw || !vh || video.readyState < 2) return;
      this.lastFrame = frame;
      ++this.incoming;
      // Return-channel codes stay on screen for >= 290 ms. Sampling at
      // 10 Hz leaves the forward encoder and display more CPU/GPU time.
      if (this.scanInterval) {
        const now = performance.now();
        if (now - this.lastScan < this.scanInterval - 2) return;
        this.lastScan = now;
      }
      const slot = this.slots.find((s) => !s.busy);
      // Skip before touching pixels. There is no JS queue of unprocessed frames.
      if (!slot) {
        ++this.dropped;
        return;
      }
      if (vw !== this.vw || vh !== this.vh) {
        this.region = null;
        this.vw = vw;
        this.vh = vh;
      }
      const id = ++this.serial;
      const tracked = !!this.region;
      const { x, y, w, h } = this.region || { x: 0, y: 0, w: vw, h: vh };
      // Keep a high-resolution retry path for dense symbols and slow devices.
      const limit = tracked
        ? this.misses
          ? 1280
          : this.avg > 24
            ? 640
            : 960
        : id % 3 === 0 || id === 1
          ? 1600
          : 1024;
      const scale = Math.min(1, limit / Math.max(w, h));
      const width = Math.round(w * scale),
        height = Math.round(h * scale);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.drawImage(video, x, y, w, h, 0, 0, width, height);
      const rgba = ctx.getImageData(0, 0, width, height).data;
      slot.id = id;
      slot.busy = true;
      slot.crop = { x, y, w, h, width, height, vw, vh };
      slot.worker.postMessage(
        {
          type: 'frame',
          id,
          width,
          height,
          rgba,
          thorough: !tracked || this.misses > 0 || id % 12 === 0
        },
        [rgba.buffer]
      );
    }

    _result(data, crop) {
      ++this.scanned;
      if (data.bytes) ++this.decoded;
      this.avg = this.avg ? this.avg * 0.9 + data.ms * 0.1 : data.ms;
      // An older worker may finish after a newer one. Its packet is still
      // useful, but only the newest coordinates should steer the crop.
      if (data.id > this.trackId && crop.vw === this.vw && crop.vh === this.vh) {
        this.trackId = data.id;
        if (data.bytes && data.position) {
          this.misses = 0;
          this.region = nextRegion(data.position, crop);
        } else if (++this.misses >= 3) {
          this.region = null;
        }
      }
      if (data.bytes) this.onBytes(data.bytes);
    }

    _report() {
      const now = performance.now(),
        seconds = Math.max(0.01, (now - this.startWindow) / 1000);
      this.onStats({
        fps: (this.scanned - this.prevScans) / seconds,
        acceptedFps: (this.decoded - this.prevReads) / seconds,
        cameraFps: (this.incoming - this.prevIncoming) / seconds,
        success: this.scanned ? (100 * this.decoded) / this.scanned : 0,
        scanned: this.scanned,
        decoded: this.decoded,
        dropped: this.dropped,
        ms: this.avg,
        workers: this.slots.length,
        width: this.vw,
        height: this.vh
      });
      this.prevScans = this.scanned;
      this.prevReads = this.decoded;
      this.prevIncoming = this.incoming;
      this.startWindow = now;
    }

    _fail(message) {
      this.stop();
      this.onError(message);
    }

    stop() {
      ++this.epoch;
      this.active = false;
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
      this.stream = null;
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

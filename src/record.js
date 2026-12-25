// Only the explicit record action requests audio. The QR transport receives
// an ordinary File after review and never holds a microphone stream.
(() => {
  'use strict';
  const { $, size } = UI;
  const formats = [
    'audio/mp4;codecs=mp4a.40.2', // AAC-LC, including iOS
    'audio/webm;codecs=opus',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/webm'
  ];
  const extensions = { 'audio/mp4': 'm4a', 'audio/webm': 'weba', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };
  const pad = (n) => String(n).padStart(2, '0');
  function fileName(ext) {
    const t = new Date();
    return 'Lumen-' + t.getFullYear() + pad(t.getMonth() + 1) + pad(t.getDate()) + '-' +
      pad(t.getHours()) + pad(t.getMinutes()) + pad(t.getSeconds()) + '.' + ext;
  }
  const release = (stream) => stream?.getTracks().forEach((track) => track.stop());
  const wavAvailable = () => !!(window.AudioContext && window.AudioWorkletNode);
  function unavailable() {
    if (!isSecureContext) return 'HTTPS の公開版またはこの端末の localhost で開いてください。';
    if ((document.permissionsPolicy || document.featurePolicy)?.allowsFeature?.('microphone') === false)
      return 'このページではマイクが制限されています。ブラウザの独立したタブで開いてください。';
    if (!navigator.mediaDevices?.getUserMedia || (!window.MediaRecorder && !wavAvailable()))
      return 'このブラウザでは録音できません。ボイスメモなどで録音し、ファイルに保存して選択してください。';
    return '';
  }
  function problem(e) {
    if (['NotAllowedError', 'SecurityError', 'PermissionDeniedError'].includes(e.name))
      return 'マイクの使用が許可されていません。ブラウザのサイト設定と端末のマイク権限を確認してください。';
    if (e.name === 'NotFoundError') return 'マイクが見つかりません。端末の接続を確認してください。';
    if (['NotReadableError', 'AbortError'].includes(e.name))
      return 'マイクを使用できません。通話やほかの録音を終了してからお試しください。';
    return '録音できませんでした。ブラウザで開き直すか、保存済みの音声ファイルを選択してください。';
  }

  function nativeRecorder(stream) {
    if (!window.MediaRecorder) return;
    for (const mimeType of formats) {
      try {
        if (MediaRecorder.isTypeSupported && !MediaRecorder.isTypeSupported(mimeType)) continue;
        return new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64000 });
      } catch {} // Some engines accept a MIME probe but reject its options.
    }
    try {
      return new MediaRecorder(stream);
    } catch {}
  }

  // Web Audio fallback for engines without a MediaRecorder encoder.
  function waveHeader(bytes, rate) {
    const header = new DataView(new ArrayBuffer(44));
    for (const [offset, tag] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']])
      for (let i = 0; i < tag.length; i++) header.setUint8(offset + i, tag.charCodeAt(i));
    for (const [offset, value] of [[4, bytes + 36], [16, 16], [24, rate], [28, rate * 2], [40, bytes]])
      header.setUint32(offset, value, true);
    for (const [offset, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) header.setUint16(offset, value, true);
    return header;
  }

  globalThis.VoiceRecorder = (selectFile) => {
    const dialog = $('recordDialog'), play = $('recordAudio');
    let session = null, clip = null, url = null;
    function screen(phase, label, note, error = '') {
      dialog.dataset.phase = phase;
      $('recordState').textContent = label;
      $('recordNote').textContent = note;
      $('recordProblem').textContent = error;
      $('recordProblem').hidden = !error;
      $('recordStart').hidden = phase !== 'ready';
      $('recordStop').hidden = phase !== 'recording';
      $('recordCancel').hidden = phase === 'review';
      $('recordAgain').hidden = $('recordUse').hidden = play.hidden = phase !== 'review';
    }
    function ready(message = '') {
      $('recordTime').textContent = '00:00';
      const reason = unavailable();
      if (reason) screen('unsupported', '録音を利用できません', reason);
      else screen('ready', '録音待ち', '録音を開始するとマイクを使用します。停止後に試聴や録り直しができます。', message);
    }
    function clearClip() {
      if (url) {
        play.onerror = null;
        play.pause();
        play.removeAttribute('src');
        play.load();
        URL.revokeObjectURL(url);
      }
      url = clip = null;
    }
    function dispose() {
      const s = session;
      session = null;
      if (!s) return;
      clearInterval(s.timer);
      clearTimeout(s.timeout);
      if (s.moduleURL) URL.revokeObjectURL(s.moduleURL);
      if (s.recorder?.state === 'recording') {
        try { s.recorder.stop(); } catch {}
      }
      release(s.stream);
      s.node?.disconnect();
      s.input?.disconnect();
      s.ctx?.close().catch(() => {});
      s.chunks.length = 0;
    }
    function close() {
      dispose();
      clearClip();
      if (dialog.open) dialog.close();
    }
    function fail(s, message) {
      if (s !== session) return;
      dispose();
      ready(message);
    }
    function tick(s) {
      const sec = Math.floor((performance.now() - s.started) / 1000);
      $('recordTime').textContent = pad(Math.floor(sec / 60)) + ':' + pad(sec % 60);
    }
    function append(s, blob) {
      if (s !== session || !blob.size) return;
      s.bytes += blob.size;
      if (s.bytes + (s.ctx ? 44 : 0) > Wire.MAX_FILE) {
        fail(s, '録音が送信上限の512 MiBを超えました。短く録り直してください。');
        return;
      }
      s.chunks.push(blob);
    }
    function finish(s) {
      if (s !== session) return;
      if (!s.bytes) return fail(s, '音声を取得できませんでした。少し長めに録り直してください。');
      const mime = (s.recorder?.mimeType || s.chunks[0].type || '').split(';')[0].trim().toLowerCase();
      const type = s.ctx ? 'audio/wav' : mime.replace(/^video\//, 'audio/');
      const ext = extensions[type];
      if (!ext) return fail(s, 'この録音形式には対応していません。保存済みの音声ファイルを選択してください。');
      if (s.ctx) s.chunks.unshift(waveHeader(s.bytes, s.ctx.sampleRate));
      clip = new File(s.chunks, fileName(ext), { type });
      if (!s.stopping) tick(s);
      dispose();
      url = URL.createObjectURL(clip);
      play.onerror = () => {
        $('recordProblem').textContent = 'この録音はブラウザで試聴できません。録り直すか、そのまま送信できます。';
        $('recordProblem').hidden = false;
      };
      play.src = url;
      screen('review', '録音完了', clip.name + ' ・ ' + size(clip.size));
    }
    async function startWave(s) {
      s.ctx = new AudioContext({ sampleRate: 16000 });
      // A suspended audio context can leave resume() pending indefinitely.
      s.timeout = setTimeout(() => fail(s, '録音の準備ができませんでした。もう一度お試しください。'), 10000);
      s.moduleURL = URL.createObjectURL(new Blob([$('worklet-record').textContent], { type: 'text/javascript' }));
      await Promise.all([s.ctx.resume(), s.ctx.audioWorklet.addModule(s.moduleURL)]);
      if (s !== session) return;
      clearTimeout(s.timeout);
      URL.revokeObjectURL(s.moduleURL);
      s.moduleURL = null;
      s.input = s.ctx.createMediaStreamSource(s.stream);
      s.node = new AudioWorkletNode(s.ctx, 'lumen-pcm', { channelCount: 1, channelCountMode: 'explicit' });
      s.node.port.onmessage = ({ data }) => data === null ? finish(s) : append(s, new Blob([data]));
      s.node.onprocessorerror = () => fail(s, '録音が中断されました。もう一度お試しください。');
      // The worklet never copies the microphone to its output.
      s.input.connect(s.node).connect(s.ctx.destination);
    }
    async function start() {
      if (session || !dialog.open) return;
      clearClip();
      $('recordTime').textContent = '00:00';
      const s = session = { bytes: 0, chunks: [] };
      screen('starting', 'マイクを準備中', '確認画面が表示されたら、マイクの使用を許可してください。');
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: { ideal: 1 } }, video: false
        });
        // Permission can resolve after cancel, navigation or a new recording.
        if (session !== s) return release(stream);
        s.stream = stream;
        const recorder = s.recorder = nativeRecorder(stream);
        if (recorder) {
          recorder.ondataavailable = ({ data }) => append(s, data);
          recorder.onerror = (e) => fail(s, problem(e.error || e));
          recorder.onstop = () => finish(s);
          recorder.start(1000);
        } else if (wavAvailable()) {
          await startWave(s);
          if (session !== s) return;
        } else throw Error();
        s.started = performance.now();
        s.timer = setInterval(() => tick(s), 250);
        screen('recording', '録音中', '画面を閉じたり、別のアプリに移動したりすると録音が止まります。');
        const track = stream.getAudioTracks()[0];
        track.onended = () => stop(s);
        if (track.readyState === 'ended') stop(s);
      } catch (e) {
        fail(s, problem(e));
      }
    }
    function stop(s) {
      if (!s || s !== session || s.stopping) return;
      if (!s.timer) return fail(s, '録音の準備を中止しました。');
      s.stopping = true;
      clearInterval(s.timer);
      tick(s);
      screen('finishing', '録音を処理中', '試聴用の音声を準備しています。');
      s.timeout = setTimeout(() => fail(s, '録音を完了できませんでした。もう一度お試しください。'), 10000);
      try {
        if (s.node) s.node.port.postMessage('finish');
        else if (s.recorder.state !== 'inactive') s.recorder.stop();
      } catch (e) {
        fail(s, problem(e));
      } finally {
        release(s.stream);
      }
    }
    $('recordOpen').onclick = () => {
      ready();
      dialog.showModal();
    };
    $('recordStart').onclick = $('recordAgain').onclick = start;
    $('recordStop').onclick = () => stop(session);
    $('recordClose').onclick = $('recordCancel').onclick = close;
    $('recordUse').onclick = () => {
      if (!clip) return;
      const file = clip;
      close();
      selectFile(file);
      $('start').focus({ preventScroll: true });
    };
    dialog.oncancel = (e) => { e.preventDefault(); close(); };
    dialog.onclose = () => { if (!dialog.open) close(); };
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stop(session);
        play.pause();
      }
    });
    return { close };
  };
})();

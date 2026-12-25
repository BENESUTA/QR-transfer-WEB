(() => {
  'use strict';
  const { $, icon, size } = UI;
  const { Sender, Receiver } = Optical;
  const { parse, limits, settings } = Wire;
  const clock = () => performance.now();
  const defaultConfig = () => ({
    v: 20,
    e: 'M',
    requested: 0,
    fps: 60,
    window: 512,
    scale: 100,
    adaptive: true,
    duplex: 'full'
  });
  const cameras = { send: CameraSettings.defaults('send'), receive: CameraSettings.defaults('receive') };
  let camTicket = 0,
    changing = false,
    lastLoss = null,
    requestedAgain = 0;
  const current = () => cameras[role];
  let config = defaultConfig(),
    role = 'send',
    file = null,
    rx,
    tx,
    camera,
    encoder,
    stats = {},
    url = null;
  let running = false,
    hashing = false,
    paused = false,
    camBusy = false,
    awaitStep = false,
    loaded = false;
  let began = null,
    held = 0,
    pausedAt = 0,
    ended = null,
    fps = 0,
    rate = config.fps;
  let buffer = [],
    prepared = 0,
    next = 0,
    pulse = 0,
    ackTimer = 0,
    rxRevision = 0,
    flashIndex = 0,
    deadline = 0;
  let frameTimes = [];
  let previousGrid = null,
    previousFB = null,
    noticeUntil = 0,
    showing = null,
    afterConfirm,
    importEpoch = 0,
    wake = null;
  const txScreen = new QRScreen($('txQR')),
    rxScreen = new QRScreen($('rxQR'));
  const setButton = (el, id, text) => {
    el.innerHTML = icon(id) + text;
  };
  const show = (id, visible) => {
    $(id).hidden = !visible;
  };
  const half = () => config.duplex === 'half';
  const locked = () => running || !!rx?.m;
  const send = () => role === 'send';
  function warn(msg) {
    $('warning').textContent = msg || '';
    show('alert', !!msg);
    if (msg && showing) focusPanel();
  }
  $('hideAlert').onclick = () => warn('');
  function state(name, hint, live = true) {
    $('stateLabel').textContent = name;
    $('hint').textContent = hint;
    $('stageState').classList.toggle('active', live);
    show('hint', !!hint);
  }
  function resetClock() {
    began = null;
    held = 0;
    pausedAt = 0;
    ended = null;
    fps = 0;
    frameTimes = [];
    lastLoss = null;
    requestedAgain = 0;
    rate = config.fps;
  }
  function elapsed() {
    return began === null ? 0 : Math.max(0, ((ended ?? (paused ? pausedAt : clock())) - began - held) / 1000);
  }
  function report() {
    const now = clock();
    // Measure distinct DATA presentations. Do not include waiting for
    // control QR codes, user pauses, hashing or camera negotiation.
    if (frameTimes.length > 1) {
      fps = ((frameTimes.length - 1) * 1000) / (frameTimes[frameTimes.length - 1] - frameTimes[0]);
    } else if (!ended && (!running || paused || tx?.state !== 'stream')) fps = 0;
    UI.update({
      role,
      tx,
      rx,
      file,
      conf: config,
      fps,
      rate,
      seconds: elapsed(),
      stats,
      hashing,
      camera: current(),
      lastLoss,
      requestedAgain
    });
  }
  async function power() {
    if (document.hidden || !navigator.wakeLock || wake || paused || (!running && !camera?.active)) return;
    try {
      const token = await navigator.wakeLock.request('screen');
      if (paused || (!running && !camera?.active)) token.release();
      else {
        wake = token;
        token.onrelease = () => {
          if (wake === token) wake = null;
        };
      }
    } catch {}
  }
  function release() {
    wake?.release().catch(() => {});
    wake = null;
  }
  document.addEventListener('visibilitychange', power);

  function statusCamera() {
    const terminal = !send() && ['done', 'error'].includes(rx?.state);
    $('toggleCamera').disabled = $('flipSmall').disabled = $('flipBtn').disabled = terminal;
    const on = !!camera?.active,
      text = camBusy ? '準備中' : on ? 'オン' : 'オフ';
    $('camFlag').classList.toggle('active', on);
    const facing = camera?.track?.getSettings?.().facingMode || current().facing;
    $('camState').textContent =
      (on ? (facing === 'user' ? '前面 ・ ' : facing === 'environment' ? '背面 ・ ' : '') : '') + text;
    const title = camBusy ? '起動を中止' : on ? 'カメラを停止' : 'カメラを開始';
    setButton($('toggleCamera'), on ? 'off' : 'cam', title);
    setButton($('readCamera'), 'cam', title);
    show('readCamera', !on && !terminal);
    show('cameraOff', !on);
    $('monitor').style.transform = $('video').style.transform = facing === 'user' ? 'scaleX(-1)' : '';
    if (!send()) {
      $('stage').classList.toggle('live', on);
      if (!rx?.m)
        state(
          on ? '読み取り中' : '待機中',
          on ? '送信側のQRコード全体を映してください' : 'カメラを開始し、送信端末の画面を映してください',
          on
        );
      else if (!on && rx.state === 'receiving')
        state('一時停止中', 'カメラを開始すると続きから受信します', false);
      else if (on && rx.state === 'receiving') state('受信中', '送信側のQRコード全体を映してください');
    }
    if (!on && !running) release();
  }
  function stopCamera() {
    ++camTicket;
    camera?.stop();
    camBusy = false;
    statusCamera();
  }
  async function startCamera() {
    if (camBusy || camera?.active) return;
    warn('');
    camBusy = true;
    stats = {};
    statusCamera();
    const owner = camera,
      ticket = ++camTicket;
    const started = await owner.start(current());
    if (camera !== owner || ticket !== camTicket) return;
    if (!started) return false;
    camBusy = false;
    statusCamera();
    power();
    return true;
  }
  function toggleCamera() {
    if (camBusy || camera?.active) stopCamera();
    else startCamera();
  }
  async function setCamera(next, force = false) {
    if (changing) return;
    const previous = current(),
      owner = camera;
    const active = camera.active;
    changing = true;
    $('settingsBtn').disabled = true;
    try {
      if (camBusy || ((force || active) && previous.facing !== next.facing)) {
        stopCamera();
        cameras[role] = next;
        // Release the old lens first for devices that cannot open two cameras.
        if ((await startCamera()) === false && owner === camera && active) {
          const problem = $('warning').textContent;
          cameras[role] = previous;
          if (await startCamera()) warn(problem + ' 直前のカメラに戻しました。');
        }
      } else {
        if (active && !(await owner.configure(next))) return;
        if (owner === camera) cameras[role] = next;
      }
    } catch (error) {
      if (owner === camera) warn(error.message);
    } finally {
      changing = false;
      $('settingsBtn').disabled = false;
      ImageReader.choice = current().decoder;
      statusCamera();
      report();
    }
  }
  function flip() {
    const front = (camera.track?.getSettings?.().facingMode || current().facing) === 'user';
    setCamera({ ...current(), facing: front ? 'environment' : 'user', advanced: {} }, true);
  }
  $('flipSmall').onclick = $('flipBtn').onclick = flip;
  $('readCamera').onclick = $('toggleCamera').onclick = toggleCamera;
  function controlGrid(a) {
    let v = 4;
    while (v < Wire.CTRL_V && QRE.capacity(v, Wire.CTRL_E) < a.length) v++;
    return QRE.encode(a, v, Wire.CTRL_E);
  }
  function control(a) {
    if (previousGrid === a) return;
    previousGrid = a;
    txScreen.draw(controlGrid(a));
    const code = $('txQR');
    if (code.hidden) {
      code.hidden = false;
      // The start button may be a screen below the QR. Reveal it only once,
      // leaving subsequent scrolling (settings, pause, etc.) to the user.
      const stage = $('stage');
      if (stage.offsetHeight <= innerHeight) stage.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      else code.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }
  function resetSender() {
    importEpoch++;
    running = hashing = paused = awaitStep = loaded = false;
    encoder?.terminate();
    encoder = null;
    tx = null;
    buffer = [];
    prepared = 0;
    previousGrid = null;
    show('art', true);
    show('txQR', false);
    $('stage').classList.remove('live');
    $('advance').disabled = false;
    show('clear', true);
    show('cancel', false);
    show('halfTools', false);
    $('start').disabled = !file;
    setButton($('start'), 'play', '送信を開始');
    state(
      file ? '送信準備完了' : '待機中',
      file
        ? '送信を開始して受信端末にQRコードを見せてください'
        : 'ファイルを選択すると、ここにQRコードが表示されます',
      false
    );
    resetClock();
    release();
  }
  function select(f) {
    if (running || !send()) return;
    warn('');
    if (f && f.size > Wire.MAX_FILE) {
      warn('この版の上限は512 MiBです。ファイルを分割してお試しください。');
      return;
    }
    file = f || null;
    $('file').value = '';
    if (file) {
      $('fileName').textContent = file.name;
      $('fileSize').textContent =
        size(file.size) + ' ・ ' + Math.ceil(file.size / config.chunk).toLocaleString() + ' パケット';
    }
    show('fileSources', !file);
    show('picked', !!file);
    resetSender();
    report();
  }
  const recording = VoiceRecorder(select);
  $('choose').onclick = () => $('file').click();
  $('file').onchange = () => {
    if ($('file').files.length) select($('file').files[0]);
  };
  $('clear').onclick = () => select(null);
  for (const type of ['dragenter', 'dragover', 'dragleave', 'drop'])
    document.addEventListener(type, (e) => {
      e.preventDefault();
      if (!send() || running || $('recordDialog').open) return;
      $('choose').classList.toggle('over', type === 'dragenter' || type === 'dragover');
      if (type === 'drop' && e.dataTransfer.files[0]) select(e.dataTransfer.files[0]);
    });
  function fatal(text) {
    resetSender();
    stopCamera();
    warn(text);
    focusPanel();
    report();
  }
  function fill() {
    if (!loaded || !tx || tx.state !== 'stream' || paused || awaitStep) return;
    const room = 18 - (prepared - tx.index);
    if (room < 5 || prepared === tx.list.length) return;
    const nos = tx.list.slice(prepared, prepared + room);
    prepared += nos.length;
    encoder.postMessage({ op: 'draw', nos, round: tx.round });
  }
  function streamLabel() {
    state(
      tx.retry ? '再送中' : '送信中',
      tx.retry
        ? '欠損した ' + tx.list.length + ' 枚を再送しています'
        : half()
          ? '区間終了まで受信側のカメラを向けてください'
          : '受信側のカメラにQR全体を映してください'
    );
  }
  function go() {
    awaitStep = false;
    show('halfTools', false);
    streamLabel();
    frameTimes = [];
    next = clock() + (half() ? 80 : 40);
    fill();
    $('focusAction').textContent = '一時停止';
  }
  function stageRound(auto = true) {
    previousGrid = null;
    prepared = 0;
    loaded = false;
    buffer = [];
    deadline = 0;
    encoder.postMessage({ op: 'load', meta: tx.m, start: tx.start, end: tx.end, round: tx.round });
    if (auto) go();
    else {
      awaitStep = true;
      show('halfTools', true);
      $('advance').textContent = tx.retry ? '欠損分を再送する' : '次の区間を表示する';
      $('focusAction').textContent = '表示開始';
      state('向きを戻してください', '受信側のカメラを向けてから表示を開始してください', false);
    }
  }
  function advance() {
    if (!running || paused || !tx || !half()) return;
    if (tx.state === 'meta' && tx.open()) stageRound(true);
    else if (awaitStep) go();
  }
  $('advance').onclick = advance;
  function encoderMessage(r) {
    if (r.op === 'error') throw Error(r.message);
    if (r.op === 'progress') {
      state('準備中', 'SHA-256 を計算中　' + Math.floor((r.done / file.size) * 100) + '%');
      return;
    }
    if (r.op === 'hash') {
      const sid = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
      const m = settings({
        ...config,
        sid,
        size: file.size,
        hash: r.digest,
        name: file.name,
        mime: file.type
      });
      tx = new Sender(m);
      hashing = false;
      pulse = 0;
      deadline = 0;
      $('stage').classList.add('live');
      show('art', false);
      $('start').disabled = false;
      setButton($('start'), 'pause', '一時停止');
      state(
        '接続待ち',
        half()
          ? '受信側でファイル名を確認後、データ表示に進んでください'
          : '受信側でこのQRを読み取り、応答QRをこちらに向けてください'
      );
      show('halfTools', half() && m.count > 0);
      $('advance').textContent = 'データ表示に進む';
      $('focusAction').textContent = half() ? '表示開始' : '一時停止';
      if (!m.count) state('確認待ち', '空ファイルの受信完了QRを読み取ります');
      // Draw META before pause or a manual half-duplex advance can run.
      drawTx(clock());
      return;
    }
    if (!tx || tx.round !== r.round) return;
    if (r.op === 'ready') {
      loaded = true;
      fill();
    }
    if (r.op === 'frame') buffer.push(r);
  }
  function startSend() {
    if (!file || !send() || running) return;
    warn('');
    resetSender();
    running = hashing = true;
    began = clock();
    power();
    show('clear', false);
    show('cancel', true);
    $('start').disabled = true;
    setButton($('start'), 'scan', '準備中');
    if (!camera.active && !camBusy) startCamera();
    try {
      encoder = makeWorker('encode');
      encoder.onmessage = (e) => {
        try {
          encoderMessage(e.data);
        } catch (err) {
          fatal(err.message);
        }
      };
      encoder.onerror = () =>
        fatal('QR生成処理を起動できません。ブラウザの独立したタブで開き直してください。');
      encoder.postMessage({ op: 'hash', file });
    } catch (err) {
      fatal(err.message);
    }
  }
  function pause() {
    if (!running || hashing) return;
    if (paused) {
      held += clock() - pausedAt;
      paused = false;
      deadline = 0;
      next = clock() + 100;
      setButton($('start'), 'pause', '一時停止');
      $('focusAction').textContent = '一時停止';
      if (tx.state === 'stream' && !awaitStep) {
        streamLabel();
        fill();
      } else if (tx.state === 'wait') waiting();
      else if (awaitStep) state('向きを戻してください', '準備ができたら次の区間を開始してください');
      else state('接続待ち', '受信側にこのQRを読み取らせてください');
      frameTimes = [];
      power();
    } else {
      paused = true;
      pausedAt = clock();
      setButton($('start'), 'play', '再開');
      $('focusAction').textContent = '再開';
      state('一時停止中', '再開すると続きから送信します', false);
      release();
    }
    $('advance').disabled = paused;
    report();
  }
  $('start').onclick = () => (running ? pause() : startSend());
  $('cancel').onclick = () =>
    confirmDiscard(() => {
      resetSender();
      stopCamera();
      focusPanel();
      report();
    });
  function waiting() {
    state(
      '応答待ち',
      half()
        ? '受信側の「応答を表示中」または「受信完了」で向きを入れ替えます'
        : '受信側の応答QRを確認しています'
    );
  }
  function drawTx(t) {
    if (!tx || paused || !running || awaitStep) return;
    if (tx.state === 'stream') {
      if (!buffer.length || t + 1.2 < next) return;
      const r = buffer.shift();
      txScreen.draw(r.grid);
      previousGrid = null;
      frameTimes.push(t);
      while (frameTimes.length > 2 && t - frameTimes[0] > 1000) frameTimes.shift();
      tx.displayed(r.no);
      fill();
      const spacing = 1000 / rate;
      next = next + spacing;
      if (next < t - 1.2) next = t + spacing;
      if (tx.state === 'wait') {
        waiting();
        deadline = t + Math.max(half() ? 95 : 50, spacing);
        pulse = 0;
        tx.beacon = tx.endPacket();
      }
    } else if (t >= deadline) {
      if (tx.state === 'meta') {
        control(tx.meta[pulse++ % tx.meta.length]);
        deadline = t + 300;
      } else if (tx.state === 'wait') {
        // Repeat END until feedback. Periodically rebroadcast META for late joiners.
        const count = pulse++;
        control(count % 6 === 5 ? tx.meta[Math.floor(count / 6) % tx.meta.length] : tx.beacon);
        deadline = t + 240;
      }
    }
  }
  function inputTx(a) {
    if (!tx || paused || !running) return;
    if (awaitStep) {
      try {
        if (![Wire.COMPLETE, Wire.ERROR].includes(parse(a).type)) return;
      } catch {
        return;
      }
    }
    if (half() && tx.state === 'meta' && tx.m.count > 0) {
      try {
        if (parse(a).type === Wire.ACK) return;
      } catch {
        return;
      }
    }
    const event = tx.input(a);
    if (!event) return;
    if (event.kind === 'done') {
      running = false;
      ended = clock();
      encoder?.terminate();
      encoder = null;
      buffer = [];
      show('cancel', false);
      show('clear', true);
      show('halfTools', false);
      setButton($('start'), 'play', 'もう一度送信');
      show('txQR', false);
      show('art', true);
      $('stage').classList.remove('live');
      state('転送完了', '受信側でファイルの SHA-256 が一致しました');
      stopCamera();
      release();
      focusPanel();
      report();
      return;
    }
    if (event.kind === 'error') {
      fatal(
        event.code === 1
          ? '受信側でSHA-256が一致しませんでした。両側をリセットして再試行してください。'
          : '受信側で保存できませんでした。空き容量を確認してください。'
      );
      return;
    }
    if (event.kind === 'collect') {
      state('応答を読み取り中', event.got + ' / ' + event.total + ' 枚を確認しました');
      return;
    }
    if (event.kind === 'stream') {
      if (event.loss !== undefined) lastLoss = event.loss;
      if (config.adaptive && event.loss !== undefined) {
        if (event.loss > 0.16)
          rate = Math.max(Math.min(4, config.fps), Math.floor(rate * Math.max(0.48, 1 - event.loss * 0.84)));
        else if (event.loss < 0.04 && tx.list.length >= 32)
          rate = Math.min(config.fps, rate + Math.ceil(rate * 0.08));
      }
      stageRound(!half());
    }
  }
  function clearReceiver() {
    importEpoch++;
    clearTimeout(ackTimer);
    FilePreview.clear();
    rx = new Receiver();
    document.body.classList.remove('linked');
    resetClock();
    previousFB = null;
    rxRevision = 0;
    flashIndex = 0;
    noticeUntil = 0;
    deadline = 0;
    if (url) {
      URL.revokeObjectURL(url);
      url = null;
    }
    $('download').removeAttribute('href');
    $('download').setAttribute('aria-disabled', 'true');
    $('rxName').textContent = 'ファイルを待っています';
    $('rxSize').textContent = '';
    $('verified').textContent = '未受信';
    $('verified').classList.remove('active');
    show('rxQR', false);
    show('emptyQR', true);
    $('feedbackLabel').textContent = '送信側のカメラに見せてください。';
    $('stageDetail').textContent = 'QR スキャン';
  }
  $('resetRx').onclick = () =>
    confirmDiscard(() => {
      stopCamera();
      clearReceiver();
      statusCamera();
      focusPanel();
      warn('');
      report();
    });
  function drawRx(t) {
    if (!rx || !rx.feedback.length) return;
    if (t >= noticeUntil && rx.received !== rx.lastCount && rx.state === 'receiving') {
      rx.progress();
      rx.lastCount = rx.received;
      noticeUntil = t + 500;
    }
    if (rxRevision !== rx.revision) {
      rxRevision = rx.revision;
      flashIndex = 0;
      deadline = 0;
    }
    if (t < deadline) return;
    const idx = flashIndex++ % rx.feedback.length,
      a = rx.feedback[idx];
    deadline = t + 290;
    if (a === previousFB) return;
    previousFB = a;
    rxScreen.draw(controlGrid(a));
    show('rxQR', true);
    show('emptyQR', false);
    const kind = parse(a).type;
    const msg =
      kind === Wire.COMPLETE
        ? '完了通知を送信側に見せてください'
        : kind === Wire.ERROR
          ? 'エラーを通知しています'
          : kind === Wire.NACK
            ? '再送を要求中　' + (idx + 1) + ' / ' + rx.feedback.length + ' 枚'
            : rx.frozen === 'ack'
              ? '区間の完了を通知中'
              : '受信確認を通知中';
    $('feedbackLabel').textContent = msg;
    if (half() && (kind === Wire.NACK || rx.frozen === 'ack') && camera.active)
      state('応答を表示中', '向きを入れ替え、応答QRを送信側に見せてください');
  }
  function finishedRx() {
    ended = clock();
    stopCamera();
    release();
    const ok = rx.state === 'done';
    show('readCamera', false);
    $('verified').textContent = ok ? 'SHA-256 一致' : '検証失敗';
    $('verified').classList.toggle('active', ok);
    if (ok) {
      url = URL.createObjectURL(rx.file.slice(0, rx.file.size, 'application/octet-stream'));
      const link = $('download');
      link.href = url;
      link.download = rx.m.name.replace(/[\/\\\x00-\x1f\x7f]/g, '_');
      link.removeAttribute('aria-disabled');
      state('受信完了', 'SHA-256 が一致しました。ファイルを保存できます');
    } else {
      state('受信エラー', 'リセットしてから、もう一度転送してください', false);
      warn(
        rx.error === 1
          ? 'SHA-256が一致しないため保存できません。最初から再送してください。'
          : 'メモリ不足で受信を続けられません。'
      );
    }
    if (showing === 'stage') focusPanel();
    drawRx(clock());
    report();
    if (ok)
      FilePreview.show(rx.file, rx.m).catch(() => warn('プレビューを開けません。ファイルは保存できます。'));
  }
  function inputRx(a) {
    const result = rx.input(a);
    if (result === 'part') state('ファイル情報を読み取り中', '続きのQRを読み取っています');
    if (result === 'meta') {
      document.body.classList.add('linked');
      if (showing === 'stage') focusPanel();
      const m = rx.m;
      began = clock();
      $('rxName').textContent = m.name;
      $('rxSize').textContent = size(m.size) + ' ・ ' + (m.mime || '種類不明');
      $('verified').textContent = '検証待ち';
      $('stageDetail').textContent = 'V' + m.v + ' · ' + m.e;
      state(
        '受信中',
        half() ? '送信側でデータ表示を開始してください' : '送信側のQRコード全体を映してください'
      );
      if (rx.state === 'done' || rx.state === 'error') return finishedRx();
    }
    if (result === 'end') {
      const target = rx;
      ackTimer = setTimeout(
        () => {
          if (rx !== target || rx.state !== 'receiving') return;
          try {
            const span = rx.end - rx.start;
            const result = rx.closeRound();
            lastLoss = span ? rx.missing / span : 0;
            if (result === 'nack') requestedAgain += rx.missing;
          } catch {
            rx.fail(2);
            finishedRx();
            return;
          }
          drawRx(clock());
          // Give older worker results a chance to land before freezing the NACK.
        },
        half() ? 145 : Math.min(145, Math.max(32, (camera.avg || 0) * 3))
      );
    }
    if (result === 'data' && half() && $('stateLabel').textContent !== '受信中')
      state('受信中', 'このまま送信側のQRを映してください');
    if (result === 'done' || result === 'error') finishedRx();
  }
  function receiveBytes(bytes) {
    if (send()) {
      const count = tx?.confirmed,
        round = tx?.round;
      inputTx(bytes);
      return tx?.confirmed > count || tx?.round > round;
    }
    const count = rx.received;
    inputRx(bytes);
    return rx.received > count;
  }
  function tick(t) {
    try {
      if (send()) drawTx(t);
      else drawRx(t);
    } catch (err) {
      if (send()) fatal(err.message);
      else {
        warn(err.message);
        stopCamera();
      }
    }
    requestAnimationFrame(tick);
  }
  function focusPanel(panel) {
    if (showing) $(showing).classList.remove('focused');
    showing = panel || null;
    document.body.classList.toggle('focused', !!showing);
    if (panel) $(panel).classList.add('focused');
    if (panel === 'stage') {
      show('focusAction', send() && running && !hashing);
      $('focusAction').textContent = paused
        ? '再開'
        : awaitStep || (half() && tx?.state === 'meta')
          ? '表示開始'
          : '一時停止';
    }
  }
  $('expand').onclick = () => focusPanel('stage');
  $('expandFB').onclick = () => focusPanel('feedback');
  $('focusClose').onclick = $('closeFB').onclick = () => focusPanel();
  $('focusAction').onclick = () =>
    !paused && (awaitStep || (half() && tx?.state === 'meta')) ? advance() : pause();
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && showing) focusPanel();
  });
  for (const el of document.querySelectorAll('dialog .close'))
    el.onclick = () => el.closest('dialog').close();
  function confirmDiscard(fn) {
    if (!locked()) return fn();
    afterConfirm = fn;
    $('confirm').showModal();
  }
  $('discard').onclick = () => {
    $('confirm').close();
    afterConfirm?.();
  };
  $('helpBtn').onclick = () => $('guide').showModal();

  for (let i = 1; i <= 40; i++) $('version').add(new Option('V' + i, i));
  function capacity() {
    const { max, bytes, compact } = limits(+$('version').value, $('level').value);
    $('payload').max = max;
    $('payload').placeholder = '自動（' + max + ' B）';
    $('capacity').textContent =
      '容量 ' +
      bytes +
      ' B − ' +
      (compact ? '短縮形式 6' : 'ヘッダー等 17') +
      ' B ＝ 最大 ' +
      max +
      ' B / 枚';
    if (+$('payload').value > max) $('payload').value = max;
  }
  function form(c) {
    for (const [id, val] of Object.entries({
      version: c.v,
      level: c.e,
      payload: c.requested || '',
      fps: c.fps,
      batch: c.window,
      scale: c.scale,
      duplex: c.duplex
    }))
      $(id).value = val;
    $('adaptive').checked = c.adaptive;
    $('scaleOut').textContent = c.scale + '%';
    capacity();
  }
  $('version').onchange = $('level').onchange = capacity;
  $('scale').oninput = () => {
    $('scaleOut').textContent = $('scale').value + '%';
  };
  $('settingsBtn').onclick = () => {
    form(config);
    CameraSettings.open(role, current(), camera.track);
    $('encodeOptions').disabled = locked() || !send();
    $('duplex').disabled = locked();
    $('defaults').disabled = locked();
    $('settingNote').textContent = locked()
      ? '転送中もカメラ、デコード、性能、表示サイズを変更できます。'
      : '読み取りにくい場合は、バージョンやFPSを下げてください。';
    $('settings').showModal();
  };
  $('defaults').onclick = () => {
    form(defaultConfig());
    CameraSettings.open(role, CameraSettings.defaults(role), camera.track);
  };
  function applyConfig() {
    const c = config;
    c.chunk = c.requested || limits(c.v, c.e).max;
    if (!running) rate = c.fps;
    $('qrMode').innerHTML = 'V' + c.v + '<em></em>' + c.e + '<em></em>' + c.chunk + ' B / QR';
    $('modeFps').textContent = c.fps + ' FPS' + (c.adaptive ? ' ・ 自動調整' : '');
    $('introText').textContent = send()
      ? half()
        ? '受信端末と交互にQRコードを読み取ります。'
        : '送信するファイルを選び、受信端末のカメラでQRコードを読み取ります。'
      : half()
        ? '送信側のQRコードを読み取り、区間ごとに応答QRを見せます。'
        : 'カメラを開始し、送信端末と画面を向かい合わせてください。';
    $('cameraHint').textContent = send()
      ? half()
        ? '応答待ちになったら、このカメラで受信側の応答QRを読み取ります。'
        : '受信側の応答QRを読み取り、欠損したデータを再送します。'
      : half()
        ? '送信側の画面を映し、応答時に端末の向きを入れ替えてください。'
        : '送信側のQRコード全体がカメラに収まるようにしてください。';
    document.documentElement.style.setProperty('--scale', c.scale + '%');
    document.documentElement.style.setProperty('--qty', c.scale);
  }
  $('tuneForm').onsubmit = (e) => {
    e.preventDefault();
    const next = CameraSettings.read();
    const oldChunk = config.chunk;
    warn('');
    config.scale = +$('scale').value;
    if (!locked()) {
      config.duplex = $('duplex').value;
      if (send()) {
        Object.assign(config, {
          v: +$('version').value,
          e: $('level').value,
          requested: +$('payload').value,
          fps: +$('fps').value,
          adaptive: $('adaptive').checked,
          window: +$('batch').value
        });
      }
    }
    $('settings').close();
    applyConfig();
    if (send() && file && !running && oldChunk !== config.chunk) select(file);
    setCamera(next);
    report();
  };

  $('imageBtn').onclick = () => $('images').click();
  $('images').onchange = async (e) => {
    const images = [...e.target.files];
    e.target.value = '';
    if (!images.length) return;
    if (send() && !tx) {
      warn('送信を開始してから、受信側の応答QR画像を選択してください。');
      return;
    }
    const epoch = ++importEpoch;
    let decoder;
    $('imageBtn').disabled = true;
    try {
      decoder = new ImageReader();
      await decoder.ready;
      let read = 0;
      for (const blob of images) {
        if (epoch !== importEpoch) return;
        const src = URL.createObjectURL(blob),
          img = new Image();
        try {
          img.src = src;
          await img.decode();
        } finally {
          URL.revokeObjectURL(src);
        }
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 2000 / Math.max(img.width, img.height));
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        const r = await decoder.scan(canvas);
        if (r.bytes && epoch === importEpoch) {
          read++;
          receiveBytes(r.bytes);
        }
      }
      if (!read) warn('画像からQRを検出できません。白い余白を含む画像を使ってください。');
    } catch (err) {
      warn(err.message);
    } finally {
      decoder?.stop();
      $('imageBtn').disabled = false;
    }
  };
  function switchTo(r) {
    recording.close();
    focusPanel();
    warn('');
    importEpoch++;
    resetSender();
    stopCamera();
    clearReceiver();
    file = null;
    stats = {};
    role = r;
    document.body.dataset.role = r;
    $('toSend').setAttribute('aria-current', send() ? 'page' : 'false');
    $('toReceive').setAttribute('aria-current', send() ? 'false' : 'page');
    $('title').textContent = send() ? 'ファイルを送信' : 'ファイルを受信';
    document.title = 'Lumen | ' + $('title').textContent;
    $('cameraTitle').textContent = send() ? '応答用カメラ' : '受信用カメラ';
    $(send() ? 'thumbnail' : 'videoMount').prepend($('video'), $('monitor'), $('monitorOff'));
    ImageReader.choice = current().decoder;
    camera = new OpticCamera({
      video: $('video'),
      monitor: $('monitor'),
      monitorOff: $('monitorOff'),
      onNotice: warn,
      telemetry: () => ({
        version: send() ? 0 : rx?.m?.v,
        streaming: tx?.state === 'stream' && !paused,
        loss: send() ? lastLoss : (rx?.missing || 0) / Math.max(1, rx?.highest - rx?.start)
      }),
      onBytes: receiveBytes,
      onStats: (s) => {
        stats = s;
        report();
      },
      onError: (message) => {
        camBusy = false;
        statusCamera();
        warn(message);
      }
    });
    applyConfig();
    UI.metrics(role);
    if (send()) select(null);
    else {
      show('art', false);
      show('txQR', false);
    }
    statusCamera();
    report();
  }
  const readRoute = () => (location.hash === '#receive' ? 'receive' : 'send');
  function putHash(r) {
    try {
      history.replaceState(null, '', '#' + r);
    } catch {
      location.hash = r;
    }
  }
  function navigate(r) {
    if (role === r) return;
    confirmDiscard(() => {
      putHash(r);
      switchTo(r);
    });
  }
  for (const id of ['toSend', 'toReceive'])
    $(id).onclick = (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      navigate($(id).hash.slice(1));
    };
  addEventListener('hashchange', () => {
    const r = readRoute();
    if (r === role) return;
    putHash(role);
    navigate(r);
  });
  addEventListener('pagehide', () => {
    recording.close();
    FilePreview.clear();
    if (running && !paused && !hashing) pause();
    stopCamera();
    release();
  });
  addEventListener('pageshow', (e) => {
    if (e.persisted && !send() && rx.state === 'done') FilePreview.show(rx.file, rx.m);
  });
  addEventListener('beforeunload', (e) => {
    if (running || rx?.state === 'receiving') {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  switchTo(readRoute());
  requestAnimationFrame(tick);
  setInterval(report, 400);
  $('offlineStatus').textContent = 'このHTMLにはQR処理に必要なライブラリがすべて含まれています。';
  if (
    document.querySelector('link[rel=manifest]') &&
    'serviceWorker' in navigator &&
    /^https?:$/.test(location.protocol)
  ) {
    navigator.serviceWorker
      .register('./sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then(() => {
        $('offlineStatus').textContent = 'この端末にオフライン起動用のファイルを保存しました。';
      })
      .catch(() => {
        $('offlineStatus').textContent = 'オフライン起動の準備に失敗しました。単体HTMLも利用できます。';
      });
  }
})();

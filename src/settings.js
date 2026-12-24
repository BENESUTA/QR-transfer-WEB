// Camera choices live in the current tab. Device IDs and settings never leave it.
(() => {
  'use strict';
  const presets = {
    power: '省電力',
    standard: '標準',
    fast: '高速',
    dense: '高密度 QR',
    auto: '自動最適化',
    custom: 'カスタム'
  };
  const labels = {
    focusMode: 'フォーカス',
    focusDistance: 'フォーカス距離',
    exposureMode: '露出モード',
    exposureCompensation: '露出補正',
    exposureTime: '露出時間',
    iso: 'ISO 感度',
    whiteBalanceMode: 'ホワイトバランス',
    colorTemperature: '色温度',
    zoom: 'ズーム',
    torch: 'トーチ'
  };
  const modes = { manual: '手動', continuous: '連続自動', 'single-shot': '単発自動', none: 'オフ' };
  const manualModes = {
    focusDistance: 'focusMode',
    exposureTime: 'exposureMode',
    iso: 'exposureMode',
    colorTemperature: 'whiteBalanceMode'
  };
  const decoderNames = { auto: '自動選択', zxing: 'ZXing-WASM', quirc: 'quirc-WASM', jsqr: 'jsQR' };

  function defaults(role, preset = 'auto') {
    const send = role === 'send';
    const base = {
      role,
      preset,
      facing: 'user',
      width: 0,
      height: 0,
      fps: 0,
      decoder: 'auto',
      longEdge: 0,
      scale: 100,
      scanFps: 0,
      workers: 0,
      roi: true,
      priority: 'balanced',
      recheck: 32,
      preview: true,
      previewFps: 0,
      adaptive: preset === 'auto',
      manual: 100,
      advanced: {}
    };
    const profiles = {
      power: {
        width: 640,
        height: 480,
        fps: 15,
        longEdge: 640,
        workers: 1,
        scanFps: send ? 6 : 15,
        previewFps: 5,
        priority: 'speed'
      },
      standard: { width: 1280, height: 720, fps: 30, scanFps: send ? 10 : 30 },
      fast: { width: 1280, height: 720, fps: 60, priority: 'speed', scanFps: send ? 15 : 60 },
      dense: {
        width: 1920,
        height: 1080,
        fps: 30,
        longEdge: 1920,
        priority: 'accuracy',
        scanFps: send ? 10 : 30,
        recheck: 20
      }
    };
    return Object.assign(base, profiles[preset]);
  }

  function maxWorkers() {
    const { hardwareConcurrency: cpu = 2, deviceMemory: gb = 4 } = globalThis.navigator || {};
    if (cpu < 4 || gb <= 2) return 1;
    return cpu >= 8 && gb >= 8 ? 4 : 2;
  }

  function constraints(c) {
    const facing = ['environment', 'user'].includes(c.facing)
      ? { facingMode: { ideal: c.facing } }
      : { deviceId: { exact: c.facing } };
    return {
      ...facing,
      width: { ideal: c.width || 1280 },
      height: { ideal: c.height || 720 },
      frameRate: { ideal: c.fps || (c.role === 'send' ? 15 : 60) }
    };
  }

  function snapshot(track, method) {
    try {
      return track?.[method]?.() || {};
    } catch {
      return {};
    }
  }

  function supported(cap, key) {
    if (key === 'torch') return cap === true || (Array.isArray(cap) && cap.includes(true));
    if (key.endsWith('Mode')) return Array.isArray(cap) && cap.length > 1;
    return Number.isFinite(cap?.min) && Number.isFinite(cap?.max) && cap.min < cap.max;
  }

  function advancedValues(settings, capabilities) {
    const values = {};
    for (const [k, value] of Object.entries(settings || {})) {
      const cap = capabilities[k];
      if (
        !Object.prototype.hasOwnProperty.call(labels, k) ||
        !supported(cap, k) ||
        (k === 'torch'
          ? typeof value !== 'boolean'
          : Array.isArray(cap)
            ? !cap.includes(value)
            : !Number.isFinite(value) || value < cap.min || value > cap.max)
      ) {
        throw new Error((labels[k] || 'カメラ設定') + 'が現在の機器の対応範囲外です。');
      }
      values[k] = value;
    }
    return values;
  }

  // Some Chromium tracks silently ignore width, height and FPS if a call also
  // contains Image Capture options. Negotiate the format first, then retain
  // the ideals in the combined call for engines that replace all constraints.
  async function configure(track, video, photo, formatChanged = true) {
    if (!Object.keys(photo).length) return track.applyConstraints(video);
    if (formatChanged) await track.applyConstraints(video);
    const image = { advanced: [photo] };
    try {
      await track.applyConstraints({ ...video, ...image });
    } catch (error) {
      if (!['NotSupportedError', 'TypeError'].includes(error.name)) throw error;
      await track.applyConstraints(image);
    }
  }

  function verifyPhoto(track, caps, photo) {
    const actual = snapshot(track, 'getSettings');
    for (const [k, target] of Object.entries(photo)) {
      if (!(k in actual) || target === actual[k]) continue;
      if (typeof target === 'number' && Math.abs(actual[k] - target) < (caps[k]?.step || 0) / 2 + 1e-6)
        continue;
      throw new Error(labels[k] + 'に指定値が反映されませんでした。');
    }
  }

  async function apply(track, c, previous) {
    const old = previous?.advanced || {};
    const keys = new Set([...Object.keys(old), ...Object.keys(c.advanced || {})]);
    const same = previous && ['width', 'height', 'fps', 'facing'].every((k) => previous[k] === c[k]);
    if (same && [...keys].every((k) => old[k] === c.advanced?.[k])) return;
    if (track?.readyState === 'ended')
      throw new Error('カメラが切断されました。接続を確認して再開してください。');
    if (!track?.applyConstraints)
      throw new Error('操作中のカメラ設定を変更できません。カメラを停止してから設定してください。');
    const caps = snapshot(track, 'getCapabilities');
    const photo = advancedValues(c.advanced, caps);
    const before = snapshot(track, 'getSettings');
    const prior = { ...snapshot(track, 'getConstraints') };
    delete prior.advanced;
    // Explicitly turn off a torch on reset, even on devices with sticky controls.
    if (old.torch && !('torch' in photo) && supported(caps.torch, 'torch')) photo.torch = false;
    try {
      await configure(track, constraints(c), photo, !same);
      verifyPhoto(track, caps, photo);
    } catch (error) {
      const restore = { ...old };
      for (const k of keys) if (k in before) restore[k] = before[k];
      const reason =
        error.name === 'OverconstrainedError'
          ? (labels[error.constraint] || '解像度・FPS または設定の組み合わせ') + 'に対応していません。'
          : error.name === 'NotAllowedError'
            ? 'カメラの操作が許可されていません。'
            : error.message || error.name;
      let result = '直前の設定に戻しました。';
      try {
        await configure(track, previous ? constraints(previous) : prior, restore);
        verifyPhoto(track, caps, restore);
      } catch {
        result = '直前の設定に戻せません。カメラを再起動してください。';
      }
      throw new Error('カメラ設定を変更できません。' + reason + ' ' + result);
    }
  }

  const $ = (id) => document.getElementById(id);
  const tabs = { comm: '通信', camera: 'カメラ', decode: 'デコード', performance: '性能', advanced: '詳細' };
  const toggle = (id, label) =>
    '<label class="tick"><input type="checkbox" id="' + id + '">' + label + '</label>';
  const select = (id, label) => '<label>' + label + '<select id="' + id + '"></select></label>';
  const pair = (a, b) => '<div class="two">' + a + b + '</div>';
  const numeric = (id, label, max) =>
    '<label>' +
    label +
    '<input type="number" id="' +
    id +
    '" min="1" max="' +
    max +
    '" inputmode="numeric" required></label>';
  function choices(id, list) {
    const el = $(id);
    el.replaceChildren();
    for (const [value, label] of list) el.add(new Option(label, value));
  }
  function numbers(id, items, zero = '自動', unit = '') {
    choices(
      id,
      items.map((n) => [n, n ? n + unit : zero])
    );
  }

  let role,
    initial,
    session = 0;
  function showTab(name, focus = false) {
    for (const key of Object.keys(tabs)) {
      const button = $('tab-' + key);
      button.setAttribute('aria-selected', String(name === key));
      button.tabIndex = name === key ? 0 : -1;
      $('pane-' + key).hidden = name !== key;
    }
    $('tuneBody').scrollTop = 0;
    if (focus) $('tab-' + name).focus();
  }

  function mount() {
    const form = $('tuneForm');
    const header = form.querySelector('.sectionBar');
    header.querySelector('h2').id = 'settingsTitle';
    $('settings').setAttribute('aria-labelledby', 'settingsTitle');
    header.insertAdjacentHTML(
      'afterend',
      '<div id="tuneTabs" role="tablist" aria-label="設定の種類"></div><div id="tuneBody"></div>'
    );
    const keys = Object.keys(tabs);
    for (const [key, title] of Object.entries(tabs)) {
      $('tuneTabs').insertAdjacentHTML(
        'beforeend',
        '<button type="button" role="tab" id="tab-' +
          key +
          '" aria-controls="pane-' +
          key +
          '">' +
          title +
          '</button>'
      );
      $('tuneBody').insertAdjacentHTML(
        'beforeend',
        '<section id="pane-' + key + '" role="tabpanel" aria-labelledby="tab-' + key + '"></section>'
      );
      $('tab-' + key).setAttribute('aria-label', (key === 'performance' ? 'パフォーマンス' : title) + '設定');
      $('tab-' + key).onclick = () => showTab(key);
    }
    $('tuneTabs').onkeydown = (e) => {
      const current = keys.indexOf(e.target.id.slice(4));
      const step = { ArrowRight: 1, ArrowLeft: -1, Home: -current, End: keys.length - current - 1 }[e.key];
      if (step == null) return;
      e.preventDefault();
      showTab(keys[(current + step + keys.length) % keys.length], true);
    };
    form.addEventListener(
      'invalid',
      (e) => {
        const pane = e.target.closest('[role=tabpanel]');
        if (pane?.hidden) showTab(pane.id.slice(5));
      },
      true
    );
    $('pane-comm').append(
      $('duplex').parentElement,
      $('encodeOptions'),
      $('scale').parentElement,
      $('settingNote')
    );
    $('pane-camera').append($('facing').parentElement);
    $('pane-camera').insertAdjacentHTML(
      'beforeend',
      pair(select('camResolution', '希望解像度'), select('camFps', '希望 FPS')) +
        '<div id="camCustom">' +
        pair(numeric('camWidth', '横幅（px）', 16384), numeric('camHeight', '高さ（px）', 16384)) +
        numeric('customFps', '希望 FPS', 480) +
        '</div>' +
        '<p class="tuneInfo" id="hardwareState"></p>' +
        toggle('camPreview', 'カメラ映像を表示') +
        select('previewFps', 'プレビューの更新頻度') +
        '<p>希望値に近い解像度と FPS をブラウザが選びます。表示をオフにしても読み取りは続きます。</p>'
    );
    $('pane-decode').innerHTML =
      select('decoder', '読み取りライブラリ') +
      pair(select('longEdge', '最大長辺（px）'), select('decodeScale', '縮小後の倍率')) +
      select('priority', '読み取り方') +
      toggle('roi', 'QR の位置を追跡する（ROI）') +
      pair(select('recheck', '全体を再探索'), select('manual', '中央の読取範囲')) +
      '<p>読取範囲を狭めた場合は、QR 全体をカメラの中央に収めてください。細かい QR では長辺と倍率を上げてください。</p>';
    $('pane-performance').innerHTML =
      pair(select('scanFps', '最大試行 FPS'), select('workers', 'ワーカー数')) +
      '<p id="workerHint"></p>' +
      toggle('autoTune', '負荷と読み取り率に合わせて自動調整') +
      '<p>試行 FPS は画像を解析する回数の上限です。カメラの取得 FPS と、送信する QR の表示 FPS は別々に設定できます。</p>';
    $('pane-advanced').innerHTML = '<p id="hardwareHint" class="tuneInfo"></p><div id="trackControls"></div>';
    $('tuneTabs').insertAdjacentHTML(
      'beforebegin',
      '<label id="presetLine">プリセット<select id="camPreset"></select></label>'
    );
    choices('camPreset', Object.entries(presets));
    choices('camResolution', [
      ['auto', '自動'],
      ...['320x240', '640x480', '960x540', '1280x720', '1920x1080'].map((n) => [n, n.replace('x', ' × ')]),
      ['custom', '数値指定']
    ]);
    numbers('camFps', [0, 10, 15, 24, 30, 45, 60]);
    $('camFps').add(new Option('数値指定', 'custom'));
    $('customFps').step = 'any';
    $('customFps').inputMode = 'decimal';
    choices(
      'decoder',
      (globalThis.cameraDecoders || ['auto', 'zxing']).map((k) => [k, decoderNames[k] || k])
    );
    choices('priority', [
      ['balanced', 'バランス'],
      ['speed', '速度優先'],
      ['accuracy', '精度優先']
    ]);
    numbers('longEdge', [0, 320, 480, 640, 720, 800, 960, 1024, 1280, 1440, 1600, 1920, 2160]);
    numbers('decodeScale', [100, 90, 80, 75, 66, 50, 33, 25], '', '%');
    numbers('manual', [100, 90, 80, 70, 60, 50, 40, 30, 20], '', '%');
    numbers('recheck', [4, 8, 16, 20, 24, 32, 48, 60, 90, 120], '', ' 回ごと');
    numbers('previewFps', [0, 1, 5, 10, 15, 24, 30], 'カメラに合わせる', ' FPS');
    numbers('scanFps', [0, 5, 6, 10, 12, 15, 20, 24, 30, 45, 60, 90, 120]);
    numbers(
      'workers',
      [0, 1, 2, 4].filter((n) => n <= maxWorkers())
    );
    $('workerHint').textContent =
      'この端末の上限は ' + maxWorkers() + ' ワーカーです。CPU 数とメモリ容量から決めています。';
    $('camPreset').onchange = () => {
      const preset = $('camPreset').value;
      if (preset !== 'custom') {
        const config = defaults(role, preset);
        config.decoder = $('decoder').value;
        fill(config);
      }
    };
    $('tuneBody').addEventListener('change', (e) => {
      if (e.target.closest('#pane-comm')) return;
      if (e.target.id !== 'facing' && !e.target.closest('#pane-advanced')) $('camPreset').value = 'custom';
      dependencies();
    });
    $('duplex').onchange = () => {
      $('facing').value = $('duplex').value === 'half' ? 'environment' : 'user';
      dependencies();
    };
  }

  function choose(id, raw, fallback) {
    const el = $(id);
    el.value = raw;
    if (el.selectedIndex === -1) el.value = fallback;
  }

  function fill(c) {
    $('camPreset').value = c.preset;
    choose('camResolution', c.width ? c.width + 'x' + c.height : 'auto', 'custom');
    choose('camFps', c.fps, 'custom');
    $('camWidth').value = c.width || 1280;
    $('camHeight').value = c.height || 720;
    $('customFps').value = c.fps || 30;
    choose('decoder', c.decoder, 'auto');
    for (const key of ['longEdge', 'priority', 'scanFps', 'recheck', 'manual', 'previewFps', 'workers']) {
      choose(key, c[key], 0);
    }
    $('decodeScale').value = c.scale;
    $('roi').checked = c.roi;
    $('camPreview').checked = c.preview;
    $('autoTune').checked = c.adaptive;
    dependencies();
  }

  function dependencies() {
    const resolution = $('camResolution').value === 'custom';
    $('camWidth').disabled =
      $('camHeight').disabled =
      $('camWidth').parentElement.parentElement.hidden =
        !resolution;
    $('customFps').disabled = $('customFps').parentElement.hidden = $('camFps').value !== 'custom';
    $('previewFps').disabled = !$('camPreview').checked;
    $('recheck').disabled = !$('roi').checked;
    const switched = initial.facing !== $('facing').value;
    $('trackControls').hidden = switched;
    $('hardwareHint').textContent = switched
      ? '選んだカメラを起動してから、もう一度設定を開いてください。'
      : $('trackControls').dataset.hint;
    for (const input of $('trackControls').querySelectorAll('[data-cap]')) {
      const key = input.dataset.cap;
      const mode = $('cam-' + manualModes[key]);
      const selected = mode?.value || mode?.dataset.current;
      input.disabled = switched || Boolean(selected && selected !== 'manual');
    }
  }

  function hardware(track, config) {
    const controls = $('trackControls');
    controls.replaceChildren();
    const active = track && track.readyState !== 'ended';
    const caps = active && track.applyConstraints ? snapshot(track, 'getCapabilities') : {};
    const s = active ? snapshot(track, 'getSettings') : {};
    const camera = s.width && s.height ? s.width + ' × ' + s.height : '解像度不明';
    const rate = s.frameRate ? Number(s.frameRate.toFixed(2)) + ' FPS' : 'FPS 不明';
    const limits = [];
    if (caps.width?.max && caps.height?.max) limits.push(caps.width.max + ' × ' + caps.height.max);
    if (caps.frameRate?.max) limits.push(Number(caps.frameRate.max.toFixed(2)) + ' FPS');
    $('hardwareState').textContent = active
      ? ['現在の設定値', track.label, camera, rate].filter(Boolean).join(' ・ ') +
        (limits.length ? '\n機器の各上限　' + limits.join(' ・ ') : '')
      : 'カメラを開始すると、ここで実際の解像度と設定 FPS を確認できます。';
    $('hardwareState').textContent += '\n自動の希望値　1280 × 720 ・ ' + (role === 'send' ? 15 : 60) + ' FPS';
    for (const [key, name] of Object.entries(labels)) {
      const cap = caps[key];
      if (!supported(cap, key)) continue;
      const modesForControl = caps[manualModes[key]];
      if (Array.isArray(modesForControl) && !modesForControl.includes('manual')) continue;
      const label = document.createElement('label');
      const description = document.createElement('small');
      const control = document.createElement(key === 'torch' || Array.isArray(cap) ? 'select' : 'input');
      control.id = 'cam-' + key;
      control.dataset.cap = key;
      control.dataset.current = s[key] ?? '';
      const current = key === 'torch' && key in s ? (s[key] ? 'オン' : 'オフ') : modes[s[key]] || s[key];
      description.textContent = current != null ? '現在 ' + current : '';
      if (control.tagName === 'SELECT') {
        control.add(new Option('指定なし', ''));
        if (key === 'torch') {
          control.add(new Option('オフ', 'false'));
          control.add(new Option('オン', 'true'));
        } else {
          for (const option of cap) control.add(new Option(modes[option] || option, option));
        }
      } else {
        control.type = 'number';
        control.min = cap.min;
        control.max = cap.max;
        control.step = cap.step > 0 ? cap.step : 'any';
        control.placeholder = '指定なし';
        description.textContent +=
          '　' + cap.min + ' ～ ' + cap.max + (cap.step ? '（刻み ' + cap.step + '）' : '');
      }
      control.value = config.advanced[key] ?? '';
      label.append(name, description, control);
      controls.append(label);
    }
    controls.dataset.hint = !active
      ? 'カメラを起動後、設定を開くと機器が対応する項目が表示されます。'
      : !controls.childElementCount
        ? 'このカメラとブラウザでは追加の操作を利用できません。'
        : '機器が対応する項目です。手動モードで距離や露出時間などを指定できます。';
  }

  async function devices(token, c) {
    const facing = $('facing');
    choices('facing', [
      ['user', '前面カメラ'],
      ['environment', '背面カメラ']
    ]);
    if (!['user', 'environment'].includes(c.facing)) facing.add(new Option('選択中のカメラ', c.facing));
    facing.value = c.facing;
    try {
      const list = await navigator.mediaDevices?.enumerateDevices?.();
      if (token !== session || !list) return;
      let count = 0;
      for (const d of list) {
        if (d.kind !== 'videoinput' || !d.deviceId) continue;
        const name = d.label || 'カメラ ' + (count + 1);
        const item = Array.from(facing.options).find((option) => option.value === d.deviceId);
        if (item) item.text = name;
        else facing.add(new Option(name, d.deviceId));
        count++;
      }
    } catch {
      // Device labels/IDs may be unavailable until camera access is granted.
    }
  }

  function open(roleName, c, track) {
    if (!$('tuneTabs')) mount();
    role = roleName;
    initial = c;
    $('settingsTitle').textContent = role === 'send' ? '送信設定' : '受信設定';
    devices(++session, c);
    hardware(track, c);
    fill(c);
    showTab('comm');
  }

  function read() {
    const size = $('camResolution').value;
    const [width, height] =
      size === 'custom'
        ? [+$('camWidth').value, +$('camHeight').value]
        : size === 'auto'
          ? [0, 0]
          : size.split('x').map(Number);
    const facing = $('facing').value;
    const advanced = {};
    if (facing === initial.facing) {
      if (!$('trackControls').childElementCount) Object.assign(advanced, initial.advanced);
      for (const input of $('trackControls').querySelectorAll('[data-cap]')) {
        if (input.disabled || !input.value) continue;
        const key = input.dataset.cap;
        advanced[key] =
          key === 'torch' ? input.value === 'true' : input.type === 'number' ? +input.value : input.value;
      }
    }
    return {
      role,
      preset: $('camPreset').value,
      facing,
      width,
      height,
      fps: $('camFps').value === 'custom' ? +$('customFps').value : +$('camFps').value,
      decoder: $('decoder').value,
      longEdge: +$('longEdge').value,
      scale: +$('decodeScale').value,
      scanFps: +$('scanFps').value,
      workers: +$('workers').value,
      roi: $('roi').checked,
      priority: $('priority').value,
      recheck: +$('recheck').value,
      preview: $('camPreview').checked,
      previewFps: +$('previewFps').value,
      adaptive: $('autoTune').checked,
      manual: +$('manual').value,
      advanced
    };
  }
  globalThis.CameraSettings = { defaults, open, read, constraints, apply, maxWorkers };
})();

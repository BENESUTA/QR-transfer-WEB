(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const icon = (id) => '<svg aria-hidden="true" class="icon"><use href="#' + id + '"></use></svg>';
  for (const el of document.querySelectorAll('i[data-i]')) {
    const wrap = document.createElement('span');
    wrap.innerHTML = icon(el.dataset.i);
    if (el.id) wrap.firstChild.id = el.id;
    el.replaceWith(wrap.firstChild);
  }
  // Decorative standby artwork has no QR data or format bits.
  const finder = (x, y) =>
    '<g transform="translate(' +
    x +
    ' ' +
    y +
    ')"><rect x=".7" y=".7" width="5.6" height="5.6" rx="1.1" stroke="#dedaff" stroke-width="1.4" fill="none"/><rect x="2.05" y="2.05" width="2.9" height="2.9" rx=".55" fill="#c8c1ff"/></g>';
  let seed = 281371;
  const rand = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 0) / 4294967296;
  let dots = '';
  for (let y = 0; y < 29; y++)
    for (let x = 0; x < 29; x++) {
      if ((x < 8 && y < 8) || (x > 20 && y < 8) || (x < 8 && y > 20) || rand() < 0.47) continue;
      dots +=
        '<rect x="' +
        (x + 0.045) +
        '" y="' +
        (y + 0.045) +
        '" width=".91" height=".91" rx=".22" opacity="' +
        (0.58 + rand() * 0.42).toFixed(2) +
        '"/>';
    }
  $('pattern').innerHTML =
    '<defs><linearGradient id="ink" x1=".2" x2=".65" y2="1"><stop stop-color="#d3cbff"/><stop offset=".6" stop-color="#b6aaff"/><stop offset="1" stop-color="#7d71ff"/></linearGradient></defs><g fill="url(#ink)">' +
    dots +
    '</g>' +
    finder(0, 0) +
    finder(22, 0) +
    finder(0, 22);
  let rings = '';
  for (let r of [158, 195, 235, 275, 317]) {
    rings +=
      '<circle cx="0" cy="0" r="' +
      r +
      '" fill="none" stroke="#a597ff" opacity=".14" stroke-width=".9" stroke-dasharray="' +
      (r === 195 || r === 275 ? '3 5' : 'none') +
      '"/>';
    for (let i = 0; i < 5; i++) {
      const a = rand() * Math.PI * 2,
        x = (Math.cos(a) * r).toFixed(1),
        y = (Math.sin(a) * r).toFixed(1);
      rings +=
        '<circle cx="' +
        x +
        '" cy="' +
        y +
        '" r="' +
        (rand() * 1.8 + 0.6).toFixed(2) +
        '" fill="#cec7ff" opacity=".78"/>';
    }
  }
  $('orbit').innerHTML =
    '<svg viewBox="-320 -225 640 480" preserveAspectRatio="xMidYMid slice">' + rings + '</svg>';
  function size(n) {
    if (!Number.isFinite(n)) return '—';
    if (n < 1024) return Math.floor(n) + ' B';
    const u = n < 1048576 ? 1024 : 1048576;
    return (n / u).toFixed(n < 10 * u ? 2 : 1) + (u === 1024 ? ' KiB' : ' MiB');
  }
  function eta(s) {
    if (!Number.isFinite(s) || s < 0) return '—';
    const t = Math.ceil(s);
    if (t >= 86400) return (t / 86400).toFixed(1) + ' 日';
    return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60]
      .slice(t >= 3600 ? 0 : 1)
      .map((x) => String(x).padStart(2, '0'))
      .join(':');
  }
  const sendLabels = ['送信パケット', '再送パケット', '実測 FPS', '実効転送速度', '残り時間'];
  const rxLabels = ['受信パケット', '欠損 / 破損', '読み取り成功率', '実効受信速度', '残り時間'];
  const sendInfo = ['受信確認済み', '目標 / 設定 FPS', '応答読取 / 秒', '応答の読取成功率', '経過時間'];
  const rxInfo = ['重複パケット', 'カメラ FPS', 'QR 読取 / 秒', 'デコード時間', '経過時間'];
  const details = (send) => [
    '希望解像度',
    '映像サイズ',
    '希望 / 機器 FPS',
    send ? 'カメラ FPS' : '有効 DATA / 秒',
    '試行 / 上限 FPS',
    '使用中のデコーダー',
    '処理サイズ',
    '探索範囲',
    'ワーカー稼働率',
    '稼働 / 指定数',
    '処理待ちで省略',
    '頻度制限で省略',
    send ? 'デコード時間' : '再送要求枚数',
    '直近の欠損率',
    send ? '有効応答 / 秒' : '読取成功 / 試行'
  ];
  const row = (arr) => arr.map((s) => '<div><small>' + s + '</small><b></b></div>').join('');
  function metrics(role) {
    $('numbers').innerHTML = row(role === 'send' ? sendLabels : rxLabels);
    $('detailsGrid').innerHTML = row([...(role === 'send' ? sendInfo : rxInfo), ...details(role === 'send')]);
  }
  function update({
    role,
    tx,
    rx,
    file,
    conf,
    fps,
    rate,
    seconds,
    stats,
    hashing,
    camera,
    lastLoss,
    requestedAgain
  }) {
    const send = role === 'send',
      m = send ? tx?.m : rx?.m;
    const count = m?.count ?? (send && file ? Math.ceil(file.size / conf.chunk) : 0);
    const got = send ? tx?.confirmed || 0 : rx?.received || 0;
    const done = send ? tx?.state === 'done' : rx?.state === 'done';
    const total = m?.size ?? (send ? file?.size : 0) ?? 0;
    const stored = send ? Math.min(total, got * conf.chunk) : rx?.bytes || 0;
    const pct = done ? 1 : !total ? 0 : Math.min(0.9999, stored / total);
    const f = (val) => val.toLocaleString('en-US');
    const speed = seconds ? stored / seconds : 0;
    const etaText = done ? '00:00' : speed ? eta((total - stored) / speed) : '—';
    const success = stats.scanned ? stats.success.toFixed(1) + '%' : '—';
    const info = send
      ? [f(got), rate + ' / ' + conf.fps, (stats.acceptedFps || 0).toFixed(1), success, eta(seconds)]
      : [
          f(rx?.dups || 0),
          (stats.cameraFps || 0).toFixed(1),
          (stats.acceptedFps || 0).toFixed(1),
          (stats.ms || 0).toFixed(1) + ' ms',
          eta(seconds)
        ];
    const pair = (w, h) => (w && h ? w + ' × ' + h : '—');
    const hz = (v) => (Number.isFinite(v) ? v.toFixed(1) : '—');
    const method = { grid: 'quirc 追跡', quirc: 'quirc', zxing: 'ZXing' };
    info.push(
      camera.width ? pair(camera.width, camera.height) : '自動',
      pair(stats.width, stats.height),
      (camera.fps || '自動') + ' / ' + hz(stats.trackFps),
      hz(send ? stats.cameraFps : stats.uniqueFps),
      hz(stats.fps) + ' / ' + (stats.limit || '自動'),
      method[stats.method] || '—',
      pair(stats.decodeWidth, stats.decodeHeight),
      stats.area || '—',
      stats.workers ? (100 * stats.utilization).toFixed(1) + '%' : '—',
      (stats.workers || '—') + ' / ' + (camera.workers || '自動'),
      f(stats.dropped || 0),
      f(stats.throttled || 0),
      send ? hz(stats.ms) + ' ms' : f(requestedAgain),
      lastLoss === null ? '—' : (lastLoss * 100).toFixed(1) + '%',
      send ? hz(stats.uniqueFps) : f(stats.decoded || 0) + ' / ' + f(stats.scanned || 0)
    );
    const speedLabel = size(speed).replace(' ', ' <span>') + '/s</span>';
    const numbers = [
      f((send ? tx?.sent : got) || 0) + ' <span>/ ' + f(count) + '</span>',
      send ? f(tx?.resent || 0) : f(rx?.missing || 0) + ' <span>/ ' + f(rx?.corrupt || 0) + '</span>',
      send ? fps.toFixed(1) : success,
      speedLabel,
      etaText
    ];
    $('percent').textContent = Math.floor(pct * 100) + '%';
    $('progress').value = pct;
    for (const [i, el] of [...$('numbers').querySelectorAll('b')].entries())
      if (el.innerHTML !== numbers[i]) el.innerHTML = numbers[i];
    for (const [i, el] of [...$('detailsGrid').querySelectorAll('b')].entries())
      if (el.textContent !== String(info[i])) el.textContent = info[i];
    $('focusInfo').textContent = hashing
      ? '準備中'
      : $('stateLabel').textContent + ' ' + Math.floor(pct * 100) + '%';
  }
  globalThis.UI = { $, icon, size, eta, metrics, update };
})();

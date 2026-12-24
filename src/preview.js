'use strict';
// The receiver calls show() only after matching the whole-file digest.
// This module has no access to the receiver, camera, or feedback loop.
(() => {
  const panel = document.getElementById('preview');
  const PAGE = 65536,
    MiB = 1048576;
  let active, pdfModule;
  const el = (tag, text = '', cls = '') => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  };
  function button(text, click) {
    const b = el('button', text, 'secondary');
    b.type = 'button';
    b.onclick = click;
    return b;
  }
  function select(label, options, change) {
    const s = el('select');
    s.setAttribute('aria-label', label);
    for (const [value, name] of options) s.add(new Option(name, value));
    s.onchange = () => change(s.value);
    return s;
  }
  function clear() {
    if (!active) return;
    const old = active;
    active = null;
    old.dispose?.();
    panel.hidden = true;
    panel.replaceChildren();
  }
  function unavailable(view, reason = 'この形式やコーデックはプレビューできません。') {
    if (view !== active) return;
    view.dispose?.();
    view.dispose = null;
    view.body.replaceChildren(el('p', reason + ' 上の「ダウンロード」から保存できます。'));
    view.details.open = true;
  }
  function card(file, meta, ext) {
    const body = el('div', '', 'pvBody'),
      details = el('details');
    const title = el('h2', 'プレビュー');
    title.insertAdjacentHTML('afterbegin', UI.icon('documentIcon'));
    const summary = el('summary', 'ファイルの詳細');
    summary.insertAdjacentHTML('beforeend', UI.icon('chevron'));
    const info = el('dl');
    // Only the verified digest is formatted for display, never the file bytes.
    const digest = Array.from(meta.hash, (x) => x.toString(16).padStart(2, '0')).join('');
    for (const [label, value] of [
      ['ファイル名', meta.name],
      ['拡張子', ext || 'なし'],
      ['MIME タイプ', meta.mime || '不明'],
      ['サイズ', file.size.toLocaleString('ja-JP') + ' バイト'],
      ['SHA-256', digest]
    ])
      info.append(el('dt', label), el('dd', value));
    details.append(summary, info);
    panel.classList.add('card');
    panel.replaceChildren(title, body, details);
    panel.hidden = false;
    return { body, details };
  }
  // Only signatures can route data into a media decoder. File names, declared
  // types and markup are never inserted as HTML or supplied as a URL.
  function detect(bytes, meta, ext) {
    const n = bytes.length;
    const at = (i, s) => {
      for (let k = 0; k < s.length; k++) if (bytes[i + k] !== s.charCodeAt(k)) return false;
      return true;
    };
    if (at(0, '\x89PNG\r\n\x1a\n') && at(12, 'IHDR')) return 'image/png';
    if (at(0, '\xff\xd8\xff')) return 'image/jpeg';
    if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif';
    if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
    if (at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav';
    if (at(4, 'ftyp')) {
      if (at(8, 'avif') || at(8, 'avis')) return 'image/avif';
      if (at(8, 'M4A ') || at(8, 'M4B ')) return 'audio/mp4';
      if (['iso', 'mp4', 'avc1', 'M4V ', 'dash', 'qt  '].some((s) => at(8, s)))
        return ext === 'm4a' ? 'audio/mp4' : 'video/mp4';
    }
    if (at(0, '\x1a\x45\xdf\xa3')) return ext === 'weba' ? 'audio/webm' : 'video/webm';
    if (at(0, 'ID3') || (bytes[0] === 255 && (bytes[1] & 230) === 226)) return 'audio/mpeg';
    if (at(0, 'OggS')) return 'audio/ogg';
    if (at(0, 'fLaC')) return 'audio/flac';
    if (at(0, '%PDF-')) return 'pdf';
    if (at(0, '\xff\xfe')) return 'utf-16le';
    if (at(0, '\xfe\xff')) return 'utf-16be';
    if (!n || bytes.some((x) => x < 9 || (x > 13 && x < 32))) return '';
    const hint =
      /^(txt|csv|tsv|json|xml|html?|xhtml|svg|js|mjs|cjs|css|log|md|ts|tsx|jsx|yaml|yml|py|java|c|cpp|h|rs|go|rb|php|sh|sql|toml|ini)$/i.test(
        ext
      ) || /^(text\/|application\/(json|xml|javascript))/.test(meta.mime);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: n < meta.size });
      return 'utf-8';
    } catch {
      return hint ? 'shift_jis' : '';
    }
  }

  // Inspect dimensions before handing compressed data to the browser. Do not
  // allocate a decoded canvas or a second copy of a large image.
  function dimensions(bytes, type) {
    const d = new DataView(bytes.buffer),
      n = bytes.length;
    if (type === 'image/png') return [d.getUint32(16), d.getUint32(20)];
    if (type === 'image/gif') return [d.getUint16(6, true), d.getUint16(8, true)];
    if (type === 'image/jpeg') {
      for (let i = 2; i + 9 < n && bytes[i] === 255; ) {
        if (bytes[i + 1] === 255) {
          i++;
          continue;
        }
        const marker = bytes[i + 1];
        if ((marker & 240) === 192 && ![196, 200, 204].includes(marker))
          return [d.getUint16(i + 7), d.getUint16(i + 5)];
        if (marker === 218) break;
        i += 2 + d.getUint16(i + 2);
      }
    }
    if (type === 'image/webp' && d.getUint32(12) === 0x56503858)
      return [1 + (d.getUint32(24, true) & 0xffffff), 1 + (d.getUint32(26, true) >>> 8)];
    if (type === 'image/webp' && d.getUint32(12) === 0x56503820)
      return [d.getUint16(26, true) & 16383, d.getUint16(28, true) & 16383];
    if (type === 'image/webp' && d.getUint32(12) === 0x5650384c)
      return [1 + (d.getUint32(21, true) & 16383), 1 + ((d.getUint32(21, true) >>> 14) & 16383)];
    if (type === 'image/avif') {
      for (let i = 12; i + 16 <= n; i++)
        if (d.getUint32(i) === 0x69737065) return [d.getUint32(i + 8), d.getUint32(i + 12)];
    }
    return [0, 0];
  }
  function mediaURL(file, type) {
    return URL.createObjectURL(file.type === type ? file : file.slice(0, file.size, type));
  }
  function picture(view, file, type, bytes) {
    const [w, h] = dimensions(bytes, type);
    if (!w || !h || w * h > 24e6 || Math.max(w, h) > 16384 || file.size > 32 * MiB)
      return unavailable(view, '画像の寸法を確認できないか、表示サイズの上限を超えています。');
    const img = el('img'),
      box = el('div', '', 'pvImage'),
      bar = el('div', '', 'pvBar');
    const size = el('span'),
      scale = el('span'),
      url = mediaURL(file, type);
    img.alt = '受信した画像';
    img.decoding = 'async';
    let zoom = 0;
    const minus = button('縮小', () => changeZoom(-1));
    const plus = button('拡大', () => changeZoom(1));
    function changeZoom(step) {
      zoom = Math.max(-3, Math.min(6, zoom + step));
      const percent = Math.round(100 * Math.pow(Math.SQRT2, zoom));
      scale.textContent = percent + '%';
      img.style.width = percent + '%';
      minus.disabled = zoom === -3;
      plus.disabled = zoom === 6;
    }
    const frame = view.body;
    function sync() {
      const full = document.fullscreenElement === frame || frame.classList.contains('pvFull');
      toggle.textContent = full ? '戻る' : '全画面';
    }
    const toggle = button('全画面', async () => {
      if (frame.classList.contains('pvFull')) frame.classList.remove('pvFull');
      else if (document.fullscreenElement === frame) await document.exitFullscreen().catch(() => {});
      else {
        try {
          await frame.requestFullscreen();
        } catch {
          frame.classList.add('pvFull');
        }
      }
      sync();
    });
    document.addEventListener('fullscreenchange', sync);
    img.onload = () => {
      size.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' px';
    };
    img.onerror = () => unavailable(view);
    view.dispose = () => {
      document.removeEventListener('fullscreenchange', sync);
      if (document.fullscreenElement === frame) document.exitFullscreen().catch(() => {});
      frame.classList.remove('pvFull');
      img.onload = img.onerror = null;
      img.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
    changeZoom(0);
    bar.classList.add('pvImageTools');
    bar.append(size, minus, scale, plus, toggle);
    box.append(img);
    frame.append(bar, box);
    img.src = url;
  }
  function player(view, file, type) {
    const isVideo = type.startsWith('video/'),
      item = el(isVideo ? 'video' : 'audio');
    const bar = el('div', '', 'pvBar'),
      duration = el('span', '再生時間を確認中');
    item.controls = true;
    item.playsInline = true;
    item.preload = 'metadata';
    item.disableRemotePlayback = true;
    item.setAttribute('controlsList', 'noremoteplayback');
    item.ondurationchange = () => {
      const sec = Math.floor(item.duration);
      duration.textContent = Number.isFinite(sec)
        ? '再生時間 ' + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')
        : '再生時間不明';
    };
    item.onerror = () => unavailable(view);
    bar.append(duration);
    if (isVideo) {
      const speed = select(
        '再生速度',
        [0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => [v, v + ' 倍速']),
        (value) => {
          item.playbackRate = Number(value);
        }
      );
      speed.value = '1';
      bar.append(speed);
    }
    const url = mediaURL(file, type);
    view.dispose = () => {
      item.onerror = item.ondurationchange = null;
      if (document.fullscreenElement === item) document.exitFullscreen().catch(() => {});
      else if (item.webkitDisplayingFullscreen) item.webkitExitFullscreen?.();
      item.pause();
      item.removeAttribute('src');
      item.load();
      URL.revokeObjectURL(url);
    };
    view.body.append(item, bar);
    item.src = url;
  }

  function textView(view, file, encoding) {
    const bar = el('div', '', 'pvBar'),
      pre = el('pre'),
      status = el('span'),
      offsets = [0];
    let page = 0,
      generation = 0;
    pre.tabIndex = 0;
    const charset = select(
      '文字コード',
      [
        ['utf-8', 'UTF-8'],
        ['shift_jis', 'Shift_JIS'],
        ['euc-jp', 'EUC-JP'],
        ['utf-16le', 'UTF-16LE'],
        ['utf-16be', 'UTF-16BE'],
        ['windows-1252', 'Windows-1252']
      ].filter(([id]) => {
        try {
          new TextDecoder(id);
          return true;
        } catch {
          return false;
        }
      }),
      () => {
        offsets.length = 1;
        load(0);
      }
    );
    if (Array.from(charset.options).some((o) => o.value === encoding)) charset.value = encoding;
    const prev = button('前へ', () => load(page - 1)),
      next = button('次へ', () => load(page + 1));
    const copy = button('表示部分をコピー', async () => {
      const id = generation;
      try {
        await navigator.clipboard.writeText(pre.textContent);
        if (generation === id) copy.textContent = 'コピーしました';
      } catch {
        if (generation !== id || active !== view) return;
        const selection = getSelection();
        selection.selectAllChildren(pre);
        copy.textContent = '選択中の文字をコピーしてください';
      }
    });
    async function load(index) {
      const id = ++generation,
        start = offsets[index];
      copy.disabled = prev.disabled = next.disabled = true;
      try {
        const chunk = new Uint8Array(await file.slice(start, start + PAGE).arrayBuffer());
        if (active !== view || generation !== id) return;
        // Keep page offsets, not decoded strings. Move a split multibyte
        // character onto the next page so copying pages preserves the text.
        let end = chunk.length;
        if (start + end < file.size) {
          for (let trim = 0; trim < 4; trim++) {
            try {
              new TextDecoder(charset.value, { fatal: true }).decode(chunk.subarray(0, end - trim));
              end -= trim;
              break;
            } catch {}
          }
        }
        pre.textContent = new TextDecoder(charset.value, { ignoreBOM: !!start }).decode(
          chunk.subarray(0, end)
        );
        pre.scrollTop = pre.scrollLeft = 0;
        offsets[index + 1] = start + end;
        page = index;
        copy.textContent = '表示部分をコピー';
        copy.disabled = false;
        prev.disabled = !page;
        next.disabled = start + end >= file.size;
        status.textContent =
          (start + 1).toLocaleString('ja-JP') +
          '–' +
          (start + end).toLocaleString('ja-JP') +
          ' / ' +
          file.size.toLocaleString('ja-JP') +
          ' バイト';
      } catch {
        unavailable(view);
      }
    }
    bar.append(charset, copy);
    if (file.size > PAGE) bar.append(prev, next, status);
    view.body.append(bar, pre);
    return load(0);
  }

  // Only bundled executable assets are unpacked here. Received bytes are
  // passed exclusively to getDocument({data}), never imported or navigated.
  async function pdfCode(id) {
    const packed = document.getElementById(id).textContent,
      bytes = new Uint8Array(packed.length);
    for (let i = 0; i < packed.length; i++) bytes[i] = packed.charCodeAt(i) - 256;
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const script = await new Response(stream).blob();
    return URL.createObjectURL(script.slice(0, script.size, 'text/javascript'));
  }
  async function loadPDFModule() {
    const url = await pdfCode('pdf-main');
    try {
      return await import(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  function pdf(view, file) {
    if (file.size > 16 * MiB || !globalThis.DecompressionStream)
      return unavailable(view, 'PDF の表示には対応ブラウザと 16 MiB 以下のファイルが必要です。');
    const canvas = el('canvas'),
      bar = el('div', '', 'pvBar'),
      label = el('span', '読み込み中');
    label.setAttribute('role', 'status');
    const open = button('PDF を表示', async () => {
      open.disabled = true;
      view.body.replaceChildren(label);
      let doc,
        port,
        worker,
        task,
        render,
        page = 1,
        workerUrl,
        deadline;
      let closed = false;
      const fail = () => {
        if (!closed) unavailable(view, 'この PDF は表示できません。');
      };
      view.dispose = () => {
        closed = true;
        clearTimeout(deadline);
        render?.cancel();
        canvas.width = canvas.height = 0;
        const stop = () => {
          clearTimeout(deadline);
          worker?.destroy();
          port?.terminate();
          if (workerUrl) URL.revokeObjectURL(workerUrl);
          worker = port = workerUrl = null;
        };
        if (task) {
          deadline = setTimeout(stop, 1000);
          task.destroy().then(stop, stop);
        } else stop();
      };
      const prev = button('前へ', () => draw(page - 1)),
        next = button('次へ', () => draw(page + 1));
      async function draw(n) {
        prev.disabled = next.disabled = true;
        deadline = setTimeout(fail, 30000);
        try {
          const sheet = await doc.getPage(n);
          if (closed) return;
          const { width, height } = sheet.getViewport({ scale: 1 });
          if (!(width > 0 && height > 0)) throw new Error();
          const scale = Math.min(2, 2800 / Math.max(width, height), Math.sqrt(3e6 / (width * height)));
          const viewport = sheet.getViewport({ scale });
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          // No viewer, forms, links, attachments, annotations or scripting.
          render = sheet.render({ canvas, viewport, annotationMode: 0 });
          await render.promise;
          clearTimeout(deadline);
          if (closed) return;
          render = null;
          sheet.cleanup();
          page = n;
          label.textContent = page + ' / ' + doc.numPages + ' ページ';
          prev.disabled = page === 1;
          next.disabled = page === doc.numPages;
        } catch {
          fail();
        }
      }
      try {
        deadline = setTimeout(fail, 30000);
        const lib = await (pdfModule ||= loadPDFModule());
        if (closed) return;
        workerUrl = await pdfCode('pdf-worker');
        if (closed) return URL.revokeObjectURL(workerUrl);
        port = new Worker(workerUrl, { name: 'lumen-pdf' });
        port.onerror = fail;
        worker = new lib.PDFWorker({ port });
        const data = new Uint8Array(await file.arrayBuffer());
        if (closed) return;
        task = lib.getDocument({
          data,
          worker,
          // Never request auxiliary CMaps, fonts or codecs over the network.
          BinaryDataFactory: class {
            async fetch() {
              throw new Error('Offline PDF engine');
            }
          },
          enableXfa: false,
          disableFontFace: true,
          useSystemFonts: true,
          useWasm: false,
          useWorkerFetch: false,
          disableWorkerRendering: true,
          disableStream: true,
          disableRange: true,
          disableAutoFetch: true,
          maxImageSize: 8e6,
          canvasMaxAreaInBytes: 16 * MiB,
          stopAtErrors: true
        });
        task.onPassword = fail;
        doc = await task.promise;
        clearTimeout(deadline);
        if (closed) return;
        bar.append(prev, label, next);
        view.body.replaceChildren(bar, canvas);
        await draw(1);
      } catch {
        fail();
      }
    });
    view.body.append(open);
  }

  async function show(file, meta) {
    clear();
    if (!(file instanceof Blob) || file.size !== meta?.size || meta.hash?.length !== 32) return;
    const ext = /\.([^.]+)$/.exec(meta.name)?.[1] || '';
    const view = (active = card(file, meta, ext));
    if (!file.size) return unavailable(view, '空のファイルです。');
    try {
      let bytes = new Uint8Array(await file.slice(0, PAGE).arrayBuffer());
      if (view !== active) return;
      const type = detect(bytes, meta, ext.toLowerCase());
      if (type.startsWith('image/')) {
        if (type === 'image/jpeg' && !dimensions(bytes, type)[0] && file.size > PAGE) {
          bytes = new Uint8Array(await file.slice(0, MiB).arrayBuffer());
          if (view !== active) return;
        }
        return picture(view, file, type, bytes);
      }
      if (type.includes('/')) return player(view, file, type);
      if (type === 'pdf') return pdf(view, file);
      if (type) return textView(view, file, type);
      unavailable(view);
    } catch {
      unavailable(view);
    }
  }
  globalThis.FilePreview = { show, clear };
})();

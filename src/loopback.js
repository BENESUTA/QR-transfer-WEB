// A built-in, network-free smoke test, using both directions of the real optical codec.
(() => {
  'use strict';
  const { $ } = UI;
  let decoder = null;
  $('testBtn').onclick = () => $('test').showModal();
  $('test').onclose = () => {
    decoder?.stop();
    decoder = null;
  };
  $('runTest').onclick = async () => {
    const canvas = $('testCanvas'),
      msg = $('testMessage'),
      button = $('runTest');
    button.disabled = true;
    canvas.hidden = false;
    msg.textContent = '読み取り処理を準備しています…';
    const display = new QRScreen(canvas);
    let d;
    try {
      d = decoder = new ImageReader();
      const ready = await d.ready;
      const selected = (d.decoder === 'quirc' && ready.quirc) || !ready.zxing ? 'quirc-WASM' : 'ZXing-WASM';
      const bytes = Uint8Array.from({ length: 32768 }, (_, i) => (i + 17 * (i >>> 8)) & 255);
      const m = Wire.settings({
        sid: 75,
        v: 20,
        e: 'M',
        chunk: 600,
        window: 512,
        hash: sha256(bytes),
        size: bytes.length,
        name: '動作確認.bin',
        mime: 'application/octet-stream'
      });
      const tx = new Optical.Sender(m),
        rx = new Optical.Receiver();
      const started = performance.now();
      async function transfer(a, side, v = Wire.CTRL_V) {
        if (decoder !== d) throw Error('中断');
        display.draw(QRE.encode(a, v, 'M'));
        const r = await d.scan(canvas);
        if (!r.bytes || !Wire.equal(r.bytes, a)) throw Error('画像のバイト列が一致しません');
        side.input(r.bytes);
      }
      for (const a of tx.meta) await transfer(a, rx);
      const drop = [0, 7, 23, 41, 54];
      for (let round = 0; round < 4 && tx.state !== 'done'; round++) {
        for (const a of rx.feedback) await transfer(a, tx);
        if (tx.state === 'done') break;
        if (tx.state !== 'stream') throw Error('応答を復元できません');
        for (const i of tx.list) {
          tx.displayed(i);
          if (!tx.retry && drop.includes(i)) continue;
          await transfer(Wire.dataPacket(m, i, bytes.subarray(i * m.chunk, (i + 1) * m.chunk)), rx, m.v);
          msg.textContent = (tx.retry ? '再送' : '受信') + '　' + rx.received + ' / ' + m.count + ' 枚';
        }
        await transfer(tx.endPacket(), rx);
        rx.closeRound();
      }
      if (
        tx.resent !== drop.length ||
        tx.state !== 'done' ||
        !rx.file ||
        !Wire.equal(bytes, new Uint8Array(await rx.file.arrayBuffer()))
      )
        throw Error('復元データが異なります');
      const ms = Math.round(performance.now() - started);
      msg.textContent =
        'テスト成功　SHA-256 一致\n' +
        m.count +
        ' 枚中 5 枚を再送し、32 KiBを復元しました。\n処理時間 ' +
        ms +
        ' ms（端末内の画像テスト・' +
        selected +
        '）';
    } catch (err) {
      if (decoder === d) msg.textContent = 'テスト失敗　' + err.message;
    } finally {
      button.disabled = false;
      if (decoder === d) {
        d?.stop();
        decoder = null;
      }
    }
  };
})();

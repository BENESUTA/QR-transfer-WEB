"""Optional Playwright end-to-end sensor simulation. No camera or network used."""
import json
import os
import shutil
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
URL = 'http://localhost:8914/'


def run(browser):
    page = browser.new_page()
    page_errors = []
    attempted = []
    page.on('pageerror', lambda error: page_errors.append(str(error)))

    # The secure localhost document and the inline binary fixture are supplied
    # directly by the test process. Block any additional page request.
    def fixture(route):
        if route.request.url == URL:
            return route.fulfill(
                content_type='text/html',
                body='<!doctype html><video width="320" height="180" autoplay muted playsinline></video>')
        if route.request.url in (URL + 'reader.wasm',URL + 'quirc.wasm'):
            return route.fulfill(content_type='application/wasm', body=(ROOT/'vendor'/route.request.url.split('/')[-1]).read_bytes())
        attempted.append(route.request.url)
        return route.abort()

    page.route('**/*', fixture)
    page.goto(URL)
    page.add_script_tag(content=(ROOT / 'src/encode.js').read_text())
    page.add_script_tag(content=(ROOT / 'src/settings.js').read_text())
    page.add_script_tag(content=(ROOT / 'src/camera.js').read_text())
    worker_source = '\n;\n'.join((ROOT/x).read_text() for x in ['vendor/reader.js','src/secondary.js','src/decode-worker.js'])
    result = page.evaluate("""async ({source,fast}) => {
        const workerURL = URL.createObjectURL(new Blob([source], {type:'text/javascript'}));
        const binary = new Uint8Array(await (await fetch('reader.wasm')).arrayBuffer());
        globalThis.makeWorker = name => {
          if (name !== 'decode') throw Error(name);
          return new Worker(workerURL);
        };
        globalThis.readerWasm = () => binary;
        const alt=new Uint8Array(await (await fetch('quirc.wasm')).arrayBuffer());
        globalThis.alternateWasm=()=>alt;
        const methods={};
        const result=OpticCamera.prototype._result;
        OpticCamera.prototype._result=function(d,crop){
          methods[d.method]=(methods[d.method]||0)+1;
          return result.call(this,d,crop);
        };

        // Move a real QR across the field of view. Each unique packet index
        // changes the payload. Remaining bytes are known for every image.
        const side = 1280, height = 720;
        const sourceCanvas = document.createElement('canvas');
        sourceCanvas.width = side;
        sourceCanvas.height = height;
        const context = sourceCanvas.getContext('2d', {alpha:false});
        const symbol = document.createElement('canvas');
        symbol.width = symbol.height = 17+4*14;
        const src = symbol.getContext('2d', {alpha:false});
        const image = src.createImageData(symbol.width,symbol.height);
        const pixels = new Uint32Array(image.data.buffer);
        context.imageSmoothingEnabled = false;
        const stream = sourceCanvas.captureStream(60);
        const video = document.querySelector('video');
        const bytes = Uint8Array.from({length:QRE.capacity(14,'M')}, (_,i) => i & 255);
        const frames = [], errors = [], stats = [], seen = new Set();
        const draw = (id) => {
          bytes[0] = id;
          const m = QRE.encode(bytes,14,'M',id % 8);
          const n = Math.sqrt(m.length);
          context.save();
          context.fillStyle = '#dcdcdc';
          context.fillRect(0,0,side,height);
          context.translate(id<(fast?90:36) ? 300 : 980,360);
          context.rotate(0.06*Math.sin(id*0.15));
          context.scale(6,6);
          context.translate(-n/2,-n/2);
          context.fillStyle = '#fff';
          context.fillRect(-4,-4,n+8,n+8);
          for (let k=0;k<m.length;k++) pixels[k] = m[k]?0xff000000:0xffffffff;
          src.putImageData(image,0,0);
          context.drawImage(symbol,0,0,n,n);
          context.restore();
          stream.getVideoTracks()[0].requestFrame?.();
        };
        let serial = 0;
        draw(0);
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
          value: async () => { draw(0); return stream; }
        });
        const camera = new OpticCamera({
          video,
          onStats: s => stats.push(s),
          onError: err => errors.push(err),
          onBytes: payload => {
            if (payload.length !== bytes.length || payload.some((v,i) => i>0 && v !== bytes[i])) {
              errors.push('Payload mismatch');
              return;
            }
            frames.push(payload[0]);
            const fresh=!seen.has(payload[0]);seen.add(payload[0]);return fresh;
          }
        });
        const t = setInterval(() => draw(serial), 33);
        const ready = await camera.start('environment');
        clearInterval(t);
        frames.length = 0;
        seen.clear();
        const t0 = performance.now(), maxTime = t0+12000;
        while (ready && serial<(fast?180:72) && performance.now()<maxTime) {
          draw(++serial);
          await new Promise(r => fast ? requestAnimationFrame(r) : setTimeout(r,40));
        }
        const elapsed = (performance.now()-t0)/1000;
        // Give the last callback and worker a chance to resolve.
        await new Promise(r => setTimeout(r,160));
        seen.delete(0); // initial, static frame
        const usedCallback = camera.useRVFC, workerCount = camera.slots.length;
        const hadRegion = !!camera.region;
        camera.stop();
        URL.revokeObjectURL(workerURL);
        return {
          ready, workerCount, usedCallback, hadRegion, methods,
          payloadBytes: bytes.length, frames: frames.length, unique: seen.size,
          displayed:serial, seconds:elapsed, drawFps:serial/elapsed, uniqueFps:seen.size/elapsed,
          before: [...seen].filter(f=>f<(fast?90:36)).length, after: [...seen].filter(f=>f>=(fast?90:36)).length,
          track: stream.getVideoTracks()[0].readyState, errors, stats
        };
    }""", dict(source=worker_source, fast=os.environ.get('CAMERA_BENCH') == '1'))
    print(json.dumps(result, indent=2, ensure_ascii=False))
    assert result['ready'] and result['workerCount'] >= 1 and result['usedCallback']
    assert result['before'] >= 1 and result['after'] >= 1, 'Did not lock on both positions'
    assert result['hadRegion'] and result['track'] == 'ended'
    assert not result['errors'] and not page_errors and not attempted, (result['errors'], page_errors, attempted)
    page.close()


if __name__ == '__main__':
    with sync_playwright() as p:
        binary = os.environ.get('CHROMIUM') or shutil.which('chromium') or shutil.which('google-chrome')
        chromium = p.chromium.launch(executable_path=binary, headless=True)
        try:
            print('Chromium', chromium.version)
            run(chromium)
        finally:
            chromium.close()

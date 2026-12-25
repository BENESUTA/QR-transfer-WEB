"""Exercise the built recorder without access to a physical microphone.

python3 tests/record.py [--webkit]
"""
import argparse
import os
import re
import threading
import time

from browser import Local, ThreadingHTTPServer, pair, sync_playwright


class Quiet(Local):
    def log_message(self, *args):
        pass


# Remember just the preview file and verify that its URL is released on close.
OBSERVE = """() => {
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    window.liveClips = new Set();
    URL.createObjectURL = blob => {
        const u = create(blob);
        if (blob instanceof File) { window.clip = blob; liveClips.add(u); }
        return u;
    };
    URL.revokeObjectURL = u => { liveClips.delete(u); revoke(u); };
}"""


def until(frame, expr):
    # Playwright's wait_for_function uses eval, blocked by the production CSP.
    deadline = time.monotonic() + 8
    while not frame.evaluate(expr):
        if time.monotonic() > deadline:
            raise AssertionError((expr, frame.inner_text('#recordDialog')))
        time.sleep(0.05)


def record_file(tx):
    """Keep the two canvas cameras, use Chromium's virtual device for audio."""
    tx.evaluate(OBSERVE)
    tx.evaluate("""() => {
        const devices = navigator.mediaDevices, camera = devices.getUserMedia;
        Object.defineProperty(devices, 'getUserMedia', {value: async c => {
            if (!c.audio) return camera(c);
            if (c.video !== false) throw Error('unexpected camera');
            window.micStream = await MediaDevices.prototype.getUserMedia.call(devices, c);
            return micStream;
        }});
    }""")
    tx.click('#recordOpen')
    assert tx.evaluate('!window.micStream')
    tx.click('#recordStart')
    tx.locator('#recordStop').wait_for()
    until(tx, "recordTime.textContent !== '00:00'")
    tx.click('#recordStop')
    tx.locator('#recordUse').wait_for()
    until(tx, 'recordAudio.readyState >= 1')
    assert tx.evaluate("recordAudio.paused && micStream.getTracks().every(t=>t.readyState==='ended')")
    tx.evaluate("async () => { recordAudio.muted = true; await recordAudio.play(); }")
    until(tx, 'recordAudio.currentTime > 0')
    tx.evaluate("recordAudio.pause()")
    name, raw = tx.evaluate('async () => [clip.name, Array.from(new Uint8Array(await clip.arrayBuffer()))]')
    assert re.fullmatch(r'Lumen-\d{8}-\d{6}\.(weba|m4a|ogg)', name) and raw
    tx.click('#recordUse')
    assert tx.inner_text('#fileName') == name and tx.evaluate('!liveClips.size')
    return name, bytes(raw)


# Force Web Audio on both engines. A constant signal makes even a silent
# or disconnected worklet detectable. No microphone samples are played.
SETUP = """() => {
    window.calls = 0;
    window.mode = 'wav';
    Object.defineProperty(window, 'MediaRecorder', {configurable:true, value:undefined});
    Object.defineProperty(navigator, 'mediaDevices', {configurable:true, value:{
        getUserMedia: async c => {
            calls++;
            if (!c.audio || c.video !== false) throw Error('bad constraints');
            if (mode === 'denied') throw new DOMException('denied','NotAllowedError');
            if (mode === 'wav') {
                window.sourceCtx = new AudioContext();
                const out = sourceCtx.createMediaStreamDestination(), input = sourceCtx.createConstantSource();
                input.offset.value = 0.1;
                input.connect(out); input.start();
                await sourceCtx.resume();
                window.track = out.stream.getAudioTracks()[0];
                return out.stream;
            }
            window.track = {readyState:'live', stop(){ this.readyState='ended'; }};
            const stream = { getTracks:()=>[track], getAudioTracks:()=>[track] };
            if (mode === 'pending') await new Promise(resolve => window.permit = resolve);
            return stream;
        }
    }});
}"""

# Test AAC option selection and event order, not the platform AAC codec.
FAKE_MP4 = """() => {
    window.mode = 'mp4';
    Object.defineProperty(window, 'MediaRecorder', {configurable:true, value:class {
        static isTypeSupported(type){ return type === 'audio/mp4;codecs=mp4a.40.2'; }
        constructor(stream, opts){ this.mimeType=opts.mimeType; }
        start(){ this.state='recording'; this.ondataavailable({data:new Blob(['a'])}); }
        stop(){
            this.state='inactive';
            setTimeout(()=>{
                if (mode === 'fail') return this.onerror({error:new Error()});
                this.ondataavailable({data:new Blob(['bc'])});
                this.onstop();
            }, 15);
        }
    }});
}"""


def check(browser, url):
    ctx = browser.new_context(viewport={'width': 320, 'height': 568},
                              is_mobile=True, has_touch=True)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.set_default_timeout(9000)
    page.goto(url)
    traffic = []
    page.on('request', lambda r: traffic.append(r.url) if r.url.startswith('http') else None)
    # WebKit's offline emulator also blocks local blob: worklet modules.
    if browser.browser_type.name == "webkit":
        ctx.route(re.compile(r"^https?://"), lambda route: route.abort())
    else:
        ctx.set_offline(True)
    page.evaluate(OBSERVE)
    page.evaluate(SETUP)
    page.tap('#recordOpen')
    assert page.evaluate('!calls && start.disabled && recordDialog.open')
    page.tap('#recordStart')
    page.locator('#recordStop').wait_for()
    page.wait_for_timeout(850)
    page.tap('#recordStop')
    page.locator('#recordUse').wait_for()
    until(page, 'recordAudio.readyState >= 1')
    assert page.evaluate("""async () => {
        const bytes = new Uint8Array(await clip.arrayBuffer()), view = new DataView(bytes.buffer);
        return clip.type==='audio/wav' && clip.name.endsWith('.wav') && bytes.length>44 &&
            view.getUint32(0)===0x52494646 && view.getUint32(40,true)===bytes.length-44 &&
            view.getUint16(22,true)===1 && view.getUint16(34,true)===16 && bytes.slice(44).some(b=>b) &&
            recordAudio.paused && track.readyState==='ended' && liveClips.size===1 &&
            recordDialog.scrollWidth <= recordDialog.clientWidth;
    }""")
    page.evaluate('sourceCtx.close()')
    page.evaluate(FAKE_MP4)
    page.tap('#recordAgain')
    assert page.evaluate('!liveClips.size && calls===2')
    page.evaluate("""() => {
        Object.defineProperty(document,'hidden',{configurable:true,value:true});
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.hidden;
    }""")
    page.locator('#recordUse').wait_for()
    assert page.evaluate("""async () => track.readyState==='ended' && clip.name.endsWith('.m4a') &&
        clip.type==='audio/mp4' && (await clip.text())==='abc'""")
    page.tap('#recordUse')
    assert page.is_enabled('#start') and not page.is_visible('#fileSources')
    assert page.evaluate('!liveClips.size && !recordAudio.hasAttribute("src") && txQR.hidden')
    page.tap('#clear')
    page.tap('#recordOpen')
    page.evaluate("mode='denied'")
    page.tap('#recordStart')
    assert '許可' in page.inner_text('#recordProblem')
    page.evaluate("mode='pending'")
    page.tap('#recordStart')
    page.tap('#recordCancel')
    page.evaluate('permit()')
    until(page, "track.readyState==='ended'")
    assert not page.is_visible('#recordDialog') and page.is_disabled('#start')
    page.evaluate("mode='fail'")
    page.tap('#recordOpen')
    page.tap('#recordStart')
    page.tap('#recordStop')
    page.locator('#recordProblem').wait_for()
    assert not page.is_visible('#recordUse') and page.evaluate("track.readyState==='ended'")
    page.tap('#recordStart')
    page.tap('#recordClose')
    assert page.evaluate("track.readyState==='ended'")
    page.evaluate("Object.defineProperty(navigator,'mediaDevices',{value:undefined})")
    page.tap('#recordOpen')
    assert not page.is_visible('#recordStart') and 'ボイスメモ' in page.inner_text('#recordNote')
    page.tap('#recordCancel')
    page.set_input_files('#file', dict(name='sample.bin', mimeType='application/octet-stream', buffer=b'OK'))
    assert page.inner_text('#fileName') == 'sample.bin'
    assert not errors and not traffic, (errors, traffic)
    ctx.close()
    print('PASS offline mobile UI, WAV worklet, mocked AAC, retry, denial, cancel, cleanup and file picker', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--webkit', action='store_true')
    args = parser.parse_args()
    with sync_playwright() as p, ThreadingHTTPServer(('127.0.0.1', 0), Quiet) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            if args.webkit:
                browser = p.webkit.launch(executable_path=os.getenv('WEBKIT') or None)
            else:
                browser = p.chromium.launch(executable_path=os.getenv('CHROMIUM') or None,
                    args=['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
            check(browser, 'http://127.0.0.1:%d/Lumen.html' % server.server_port)
            if not args.webkit:
                pair(browser, prepare_file=record_file, preview='audio', rate=30)
            browser.close()
        finally:
            server.shutdown()

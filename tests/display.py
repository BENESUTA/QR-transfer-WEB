"""Check the rendered QR, including WebKit's single-column layout.

Run after node build.cjs with python3 tests/display.py [--webkit].
"""
import argparse
import os
import threading

from browser import Local, ThreadingHTTPServer, launch, sync_playwright


class Quiet(Local):
    def log_message(self, *args):
        pass


def visible_square(page, selector):
    # A canvas can have valid backing pixels and still occupy 0 x 0 CSS pixels.
    # Do not use a locator screenshot here: it would scroll the code into view.
    box = page.locator(selector).bounding_box()
    assert box and box['width'] > 150 and abs(box['width'] - box['height']) < 1, box
    for pos, dim in [('x', 'width'), ('y', 'height')]:
        assert -1 <= box[pos] <= page.viewport_size[dim] - box[dim] + 1, box
    return round(box['width'])


def check(browser, url):
    ctx = browser.new_context(viewport={'width': 375, 'height': 667},
                              device_scale_factor=2, is_mobile=True, has_touch=True)
    ctx.set_default_timeout(10000)
    # The first code must be visible independently of the feedback camera.
    ctx.add_init_script("""Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true, value: {getUserMedia: async () => {
            throw new DOMException('Denied', 'NotAllowedError');
        }}
    })""")
    tx = ctx.new_page()
    tx.goto(url)
    name = '表示テスト.txt'
    for w, h in [(375, 667), (320, 550), (667, 375), (740, 820), (768, 1024)]:
        tx.set_viewport_size({'width': w, 'height': h})
        tx.set_input_files('#file', dict(name=name, mimeType='text/plain', buffer=b'Lumen'))
        tx.tap('#start')
        tx.locator('#txQR:not([hidden])').wait_for(state='attached')
        width = visible_square(tx, '#txQR')
        print(f'PASS {w}x{h} -> {width}px QR', flush=True)
        if w == 375:
            # Feed the actual viewport pixels through Lumen's offline image
            # reader. No access to the encoder or canvas backing store.
            frame = tx.screenshot()
            rx = ctx.new_page()
            rx.goto(url + 'Lumen.html#receive')
            assert rx.locator('#stage').is_visible()
            rx.set_input_files('#images', dict(name='view.png', mimeType='image/png', buffer=frame))
            rx.locator('#rxQR:not([hidden])').wait_for(state='attached')
            assert rx.inner_text('#rxName') == name
            visible_square(rx, '#rxQR')
            rx.close()
            tx.bring_to_front()
            tx.tap('#expand')
            visible_square(tx, '#txQR')
            tx.tap('#focusClose')
            print('PASS viewport screenshot decoded, feedback QR and expanded display', flush=True)
        if w == 667:
            for key, scale in [('Home', 0.45), ('End', 1)]:
                tx.tap('#settingsBtn')
                tx.press('#scale', key)
                tx.tap('#settings [type=submit]')
                actual = tx.locator('#txQR').bounding_box()['width']
                assert abs(actual - width * scale) < 1, (actual, width, scale)
        tx.tap('#cancel')
        tx.tap('#discard')
        assert not tx.is_visible('#txQR')
    ctx.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--webkit', action='store_true')
    args = parser.parse_args()
    with sync_playwright() as p, ThreadingHTTPServer(('127.0.0.1', 0), Quiet) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        b = p.webkit.launch(executable_path=os.getenv('WEBKIT')) if args.webkit else launch(p)
        try:
            print(b.browser_type.name, b.version, flush=True)
            check(b, f'http://127.0.0.1:{server.server_port}/')
        finally:
            b.close()
            server.shutdown()

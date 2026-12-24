"""Standalone settings UI and simulated capabilities. Build first with node build.cjs."""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
SIZES = [(320, 560), (390, 736), (640, 320), (768, 1024), (1100, 880)]
TABS = ['comm', 'camera', 'decode', 'performance', 'advanced']


def slider_endpoints(page):
    slider = page.locator('#scale')
    # Native thumbs use the content box, so text-field padding can leave
    # a visible track tail even when the value has reached an endpoint.
    assert slider.evaluate("""el => {
        const style = getComputedStyle(el);
        const label = el.parentElement.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return ['paddingLeft','paddingRight','borderLeftWidth','borderRightWidth']
            .every(k => parseFloat(style[k]) === 0) &&
            Math.abs(box.left - label.left) < 1 && Math.abs(box.right - label.right) < 1;
    }""")
    slider.scroll_into_view_if_needed()
    box = slider.bounding_box()
    for x, value in [(1, '45'), (box['width'] - 1, '100')]:
        page.mouse.click(box['x'] + x, box['y'] + box['height'] / 2)
        assert slider.input_value() == value
        assert page.inner_text('#scaleOut') == value + '%'


def responsive(page):
    for width, height in SIZES:
        page.set_viewport_size(dict(width=width, height=height))
        for name in TABS:
            page.click('#tab-' + name)
            if name == 'comm':
                slider_endpoints(page)
            assert page.locator('#pane-' + name).is_visible()
            assert page.locator('#tuneTabs [aria-selected=true]').count() == 1
            assert page.evaluate("""() => {
                const dialog = document.getElementById('settings');
                const body = document.getElementById('tuneBody');
                const close = dialog.querySelector('.close');
                const c = close.getBoundingClientRect();
                const atCenter = document.elementFromPoint(c.x + c.width/2, c.y + c.height/2);
                return close.contains(atCenter) && (body.clientHeight > 105 || body.clientHeight >= body.scrollHeight)
                  && body.scrollWidth <= body.clientWidth
                  && dialog.scrollHeight <= dialog.clientHeight + 1
                  && dialog.scrollWidth <= dialog.clientWidth;
            }"""), (width, height, name)
    page.press('#tab-advanced', 'ArrowRight')
    assert page.locator('#pane-comm').is_visible()
    page.press('#tab-comm', 'End')
    assert page.locator('#pane-advanced').is_visible()
    assert not page.locator('[data-cap]').count()


def presets(page):
    for key in ['power', 'standard', 'fast', 'dense', 'auto']:
        page.select_option('#camPreset', key)
        config = page.evaluate('CameraSettings.read()')
        assert config == page.evaluate('key => CameraSettings.defaults("send", key)', key)
    page.click('#tab-camera')
    page.select_option('#camResolution', 'custom')
    page.fill('#camWidth', '1536')
    page.fill('#camHeight', '900')
    page.select_option('#camFps', 'custom')
    page.fill('#customFps', '23.976')
    page.uncheck('#camPreview')
    assert page.locator('#previewFps').is_disabled()
    page.click('#tab-decode')
    page.select_option('#longEdge', '800')
    page.select_option('#decodeScale', '75')
    page.select_option('#manual', '70')
    page.select_option('#decoder', 'zxing')
    page.uncheck('#roi')
    assert page.locator('#recheck').is_disabled()
    page.click('#tab-performance')
    page.select_option('#workers', '1')
    page.uncheck('#autoTune')
    config = page.evaluate('CameraSettings.read()')
    assert config['role'] == 'send' and config['preset'] == 'custom'
    assert config['width'] == 1536 and config['height'] == 900 and config['fps'] == 23.976
    assert config['scale'] == 75 and config['manual'] == 70 and config['longEdge'] == 800
    assert config['workers'] == 1 and not config['preview'] and not config['adaptive']
    page.click('#settings [type=submit]')
    page.click('#toReceive')
    page.click('#settingsBtn')
    assert page.evaluate('CameraSettings.read()') == page.evaluate('CameraSettings.defaults("receive")')
    page.select_option('#camPreset', 'dense')
    page.click('#settings [type=submit]')
    page.click('#toSend')
    page.click('#settingsBtn')
    assert page.evaluate('CameraSettings.read()') == config
    page.click('#settings .close')
    page.click('#toReceive')
    page.click('#settingsBtn')
    assert page.evaluate('CameraSettings.read()') == page.evaluate('CameraSettings.defaults("receive", "dense")')


def hardware(page):
    page.evaluate("""() => {
        Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
            value: async () => [
                {kind:'audioinput', deviceId:'audio'},
                {kind:'videoinput', deviceId:'second', label:'Camera B'}
            ]
        });
        const track = {
            label: 'Camera A',
            getSettings: () => ({
                width:1280, height:720, frameRate:24, focusMode:'continuous',
                focusDistance:2, zoom:1, torch:false
            }),
            getCapabilities: () => ({
                width:{max:1920}, height:{max:1080}, frameRate:{max:60},
                focusMode:['manual','continuous'], focusDistance:{min:1, max:6, step:0.5},
                zoom:{min:1, max:4, step:0.5}, torch:true, iso:{min:80,max:80}
            }),
            applyConstraints: async () => {}
        };
        CameraSettings.open('receive', CameraSettings.defaults('receive','dense'),track);
    }""")
    page.click('#tab-camera')
    assert page.input_value('#camResolution') == '1920x1080'
    assert page.input_value('#camFps') == '30'
    actual = page.inner_text('#hardwareState')
    assert '1280 × 720' in actual and '24 FPS' in actual
    assert page.locator('#facing option').count() == 3
    page.click('#tab-advanced')
    assert page.locator('[data-cap]').count() == 4
    assert page.locator('#cam-focusDistance').is_disabled()
    page.select_option('#cam-focusMode', 'manual')
    page.fill('#cam-focusDistance', '2.5')
    page.select_option('#cam-torch', 'true')
    page.fill('#cam-zoom', '1.5')
    assert page.evaluate('CameraSettings.read().advanced') == dict(
        focusMode='manual', focusDistance=2.5, zoom=1.5, torch=True)
    page.fill('#cam-zoom', '5')
    page.click('#tab-decode')
    page.click('#settings [type=submit]')
    assert page.locator('#pane-advanced').is_visible()
    page.click('#tab-camera')
    page.select_option('#facing', 'second')
    assert page.evaluate('CameraSettings.read().advanced') == {}
    page.click('#tab-advanced')
    assert page.locator('#trackControls').is_hidden()


def run(browser):
    context = browser.new_context(offline=True)
    page = context.new_page()
    page.set_default_timeout(5000)
    errors = []
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    page.goto((ROOT / 'dist/Lumen.html').as_uri())
    page.click('#settingsBtn')
    responsive(page)
    presets(page)
    hardware(page)
    assert not errors, errors
    context.close()
    print('PASS offline settings, 5 viewports × 5 tabs, presets, role isolation, mock camera and validation')



def synthetic(browser):
    """Exercise Chromium's simulated MediaStreamTrack, including mixed Image Capture controls."""
    context = browser.new_context(offline=True)
    page = context.new_page()
    page.set_default_timeout(8000)
    page.goto((ROOT / 'dist/Lumen.html').as_uri() + '#receive')
    page.click('#readCamera')
    page.locator('#camFlag.active').wait_for()
    page.evaluate("""() => {
        window.track = document.getElementById('video').srcObject.getVideoTracks()[0];
    }""")
    supported = page.evaluate("""() => {
        const c = track.getCapabilities();
        return c.focusDistance?.max >= 70 && c.exposureTime?.min <= 25 &&
          c.focusMode?.includes('manual') && c.exposureMode?.includes('manual');
    }""")
    if not supported:
        context.close()
        print('SKIP Chromium synthetic track does not expose the expected manual controls')
        return
    page.click('#settingsBtn')
    page.select_option('#camPreset', 'power')
    page.click('#tab-advanced')
    for field in ('focusMode', 'exposureMode'):
        page.select_option('#cam-' + field, 'manual')
    page.fill('#cam-focusDistance', '70')
    page.fill('#cam-exposureTime', '25')
    page.click('#settings [type=submit]')
    page.wait_for_function("""() => {
        const s = track.getSettings();
        return s.width === 640 && s.height === 480 && s.frameRate === 15 &&
          s.focusDistance === 70 && s.exposureTime === 25;
    }""")
    page.click('#settingsBtn')
    page.select_option('#camPreset', 'fast')
    page.click('#settings [type=submit]')
    page.wait_for_function("""() => {
        const s = track.getSettings();
        return s.width === 1280 && s.height === 720 && s.focusDistance === 70 &&
          s.exposureTime === 25 && s.frameRate <= track.getCapabilities().frameRate.max;
    }""")
    fps = page.evaluate('track.getSettings().frameRate')
    context.close()
    print('PASS Chromium synthetic sensor, mixed format and exposure/focus changes, 60 FPS requested,',
          fps, 'FPS configured')


if __name__ == '__main__':
    use_sensor = '--synthetic' in sys.argv
    flags = ['--no-sandbox', '--disable-dev-shm-usage']
    if use_sensor:
        flags.extend(['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
    with sync_playwright() as playwright:
        chromium = playwright.chromium.launch(
            executable_path=os.environ.get('CHROMIUM') or None,
            args=flags)
        run(chromium)
        if use_sensor:
            synthetic(chromium)
        chromium.close()

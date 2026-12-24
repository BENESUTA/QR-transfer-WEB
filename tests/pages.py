"""Verify a project URL under a subdirectory without publishing anything."""
from browser import ROOT, launch, sync_playwright
from pathlib import Path
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import tempfile, threading, sys
from shutil import copyfile

def stage(folder):
    folder.mkdir()
    for name in ['index.html','manifest.webmanifest','icon.svg','sw.js','.nojekyll']:
        if name!='.nojekyll':
            assert (ROOT/name).read_bytes()==(ROOT/'dist'/name).read_bytes()
        copyfile(ROOT/name, folder/name)


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self,*args):
        pass

with tempfile.TemporaryDirectory() as root, sync_playwright() as p:
    folder=Path(root)/'QR-transfer-WEB'
    stage(folder)
    assert sorted(x.name for x in folder.iterdir())==['.nojekyll','icon.svg','index.html','manifest.webmanifest','sw.js']
    server=ThreadingHTTPServer(('127.0.0.1',0),partial(Quiet,directory=root))
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    browser=launch(p)
    try:
        ctx=browser.new_context()
        page=ctx.new_page()
        url=f'http://127.0.0.1:{server.server_port}/QR-transfer-WEB/'
        page.goto(url+'#receive')
        page.locator('#offlineStatus').get_by_text('保存しました', exact=False).wait_for(state='attached', timeout=9000)
        assert page.inner_text('#title')=='ファイルを受信'
        server.shutdown();ctx.set_offline(True);page.reload(timeout=9000)
        assert page.inner_text('#title')=='ファイルを受信'
        page.click('#toSend')
        page.reload(timeout=9000)
        assert page.inner_text('#title')=='ファイルを送信'
        page.goto(url+'index.html?offline=1#receive')
        assert page.inner_text('#title')=='ファイルを受信'
        page.click('#toSend')
        assert page.inner_text('#title')=='ファイルを送信'
        page.click('#testBtn');page.click('#runTest')
        page.locator('#runTest:enabled').wait_for(timeout=15000)
        assert 'テスト成功' in page.inner_text('#testMessage')
        page.keyboard.press('Escape')
        page.click('#settingsBtn')
        page.click('#tab-decode')
        page.select_option('#decoder','quirc')
        page.click('#settings [type=submit]')
        page.click('#testBtn');page.click('#runTest')
        page.locator('#runTest:enabled').wait_for(timeout=15000)
        assert 'テスト成功' in page.inner_text('#testMessage')
        assert 'quirc-WASM' in page.inner_text('#testMessage')
        print('PASS local project URL, static publish list, subpath service worker, offline reload, both routes, raster round trip')
    finally:
        browser.close();server.shutdown();server.server_close()

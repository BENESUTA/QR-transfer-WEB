"""Exercise the offline preview in the built standalone HTML.

CHROMIUM=/path/to/chromium python3 tests/preview.py
Optional audio/video fixtures use ffmpeg and installed sample files only.
"""
import hashlib
import io
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import zipfile

from playwright.sync_api import sync_playwright

HTML = Path(os.environ.get("LUMEN_HTML", Path(__file__).resolve().parents[1] / "dist/Lumen.html"))


def tiny_pdf():
    """Two vector pages, with an OpenAction that must never run."""
    commands = b"1 0 0 rg 0 0 80 80 re f\n"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R /OpenAction 6 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 80 80] /Resources <<>> /Contents 5 0 R >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 80] /Resources <<>> /Contents 5 0 R >>",
        b"<< /Length %d >>\nstream\n" % len(commands) + commands + b"endstream",
        b"<< /Type /Action /S /JavaScript /JS (globalThis.ran=true) >>",
    ]
    data = b"%PDF-1.4\n"
    xref = b"xref\n0 7\n0000000000 65535 f \n"
    for i, obj in enumerate(objects):
        xref += b"%010d 00000 n \n" % len(data)
        data += b"%d 0 obj\n" % (i + 1) + obj + b"\nendobj\n"
    return data + xref + b"trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n%d\n%%%%EOF\n" % len(data)


def media_samples(tmp):
    """No external downloads or audio synthesis. Override with local samples."""
    if not shutil.which("ffmpeg"):
        print("SKIP ffmpeg media fixtures")
        return
    for source, formats in (
        (os.environ.get("LUMEN_TEST_AUDIO", "/usr/share/sounds/freedesktop/stereo/audio-channel-front-left.oga"),
         ("wav", "mp3", "ogg", "m4a")),
        (os.environ.get("LUMEN_TEST_VIDEO", "/usr/share/texlive/texmf-dist/tex/latex/mwe/example-movie.mp4"),
         ("mp4", "webm")),
    ):
        if not Path(source).is_file():
            print("SKIP", formats, "sample unavailable")
            continue
        for ext in formats:
            out = tmp / ("sample." + ext)
            args = ["ffmpeg", "-loglevel", "error", "-i", source, "-t", "0.7"]
            video = ext in ("mp4", "webm")
            args += ["-an", "-vf", "scale=160:-2", "-c:v", "libvpx-vp9"] if video else ["-vn"]
            subprocess.run([*args, str(out)], check=True)
            yield out, "video" if video else "audio"


BOOT = """() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'sample';
    input.hidden = true;
    document.body.append(input);
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    window.liveURLs = new Set();
    URL.createObjectURL = f => {
      const url = create(f);
      if (f.type !== 'text/javascript' || f.size > 300000) liveURLs.add(url);
      return url;
    };
    URL.revokeObjectURL = url => { liveURLs.delete(url); revoke(url); };
    window.showFixture = async (file, name, mime) => {
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()));
      return FilePreview.show(file,{hash,name,mime,size:file.size});
    };
}"""

# End-to-end SHA gate with genuine QR images entering through the image picker.
IMPORT = """async mode => {
    const data = mode === 'unknown' ? Uint8Array.of(0,255,160) : new TextEncoder().encode('<script>window.ran=true</script>');
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',data));
    if (mode === 'wrong') hash[0] ^= 1;
    const m = Wire.settings({sid:133, name:'test.html',mime:'image/jpeg',size:data.length,
        hash,chunk:180,v:10,e:'M'});
    const packets = Wire.metaPackets(m), files=new DataTransfer();
    if (mode !== 'partial') packets.push(Wire.dataPacket(m,0,data));
    for (const bytes of packets) {
      const c = document.createElement('canvas');
      new QRScreen(c).draw(QRE.encode(bytes,10,'M'));
      const blob=await new Promise(resolve=>c.toBlob(resolve));
      files.items.add(new File([blob],files.items.length+'.png',{type:'image/png'}));
    }
    const input=document.getElementById('images');
    input.files=files.files;
    await input.onchange({target:input});
    return document.getElementById('verified').textContent;
}"""


def run(page, tmp):
    page.goto(HTML.resolve().as_uri() + "#receive")
    page.evaluate(BOOT)
    def until(fn):
        # Playwright wait_for_function uses eval, blocked by the production CSP.
        deadline = time.monotonic() + 7
        while not page.evaluate(fn):
            if time.monotonic() >= deadline:
                raise AssertionError(fn)
            page.wait_for_timeout(30)

    pv = page.locator("#preview")
    assert pv.is_hidden()
    for mode, expected in [("partial", "検証待ち"), ("wrong", "検証失敗"), ("valid", "SHA-256 一致"),
                           ("unknown", "SHA-256 一致")]:
        actual = page.evaluate(IMPORT, mode)
        assert actual == expected, (mode, actual)
        if mode in ("partial", "wrong"):
            assert pv.is_hidden() and not page.get_attribute("#download", "href")
        else:
            if mode == "valid":
                original = b"<script>window.ran=true</script>"
                until("document.querySelector('#preview pre')?.textContent")
                assert pv.locator("pre").text_content().encode() == original
            else:
                original = bytes([0, 255, 160])
                pv.locator("details[open]").wait_for()
                assert "ダウンロード" in pv.inner_text() and pv.locator("dd").count() == 5
            assert "完了通知" in page.inner_text("#feedbackLabel") and page.is_visible("#rxQR")
            assert not page.evaluate("window.ran")
            with page.expect_download() as dl:
                page.click("#download")
            assert dl.value.path().read_bytes() == original
        page.click("#resetRx")
        if page.is_visible("#confirm"):
            page.click("#discard")
        assert pv.is_hidden() and not page.get_attribute("#download", "href")
    print("PASS real QR import, incomplete/failed/verified SHA gate, COMPLETE, download, reset")

    def show(name, data, mime="application/octet-stream"):
        page.set_input_files("#sample", {"name": name, "buffer": data, "mimeType": mime})
        page.evaluate("([name,mime])=>showFixture(document.querySelector('#sample').files[0],name,mime)", [name,mime])
        assert pv.locator("dd").last.text_content() == hashlib.sha256(data).hexdigest()

    def unsupported():
        pv.locator("details[open]").wait_for()
        assert "ダウンロード" in pv.inner_text()

    for ext, data in [
        ("txt", "日本語🗒"), ("csv", "列1,列2\nあ,い"), ("json", '{"hello":"日本語"}'),
        ("html", '<img src="https://example.invalid/" onerror="window.ran=true">'),
        ("js", "globalThis.ran=true"),
        ("svg", '<svg onload="window.ran=true"><script>window.ran=true</script></svg>'),
        ("xml", '<a>sample</a>'),
    ]:
        show("file."+ext, data.encode(), "image/png")
        assert pv.locator("pre").text_content() == data
        assert not page.evaluate("window.ran")
        assert pv.locator("img,video,iframe,object,embed,script").count() == 0
    show("legacy.txt", "桜と日本語".encode("shift_jis"))
    pv.locator("select").select_option("shift_jis")
    until("document.querySelector('#preview pre').textContent === '桜と日本語'")
    show("wide.txt", "日本語".encode("utf-16"))
    assert pv.locator("pre").text_content() == "日本語"
    page.evaluate("""async () => {
      // Make a 100 MiB Blob without a 100 MiB JS string. A full read must fail.
      const block = new Blob(['a'.repeat(1048576)]);
      const file = new Blob(['b'.repeat(65535)+'猫', ...Array(100).fill(block)]);
      file.arrayBuffer = () => { throw Error('Unexpected whole-file read'); };
      const rawSlice = file.slice.bind(file);
      window.maxRead = 0;
      file.slice = (a,b) => { maxRead=Math.max(maxRead,b-a); return rawSlice(a,b); };
      await FilePreview.show(file,{name:'huge.txt',mime:'text/plain',size:file.size,hash:new Uint8Array(32)});
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:t=>window.copied=t}});
    }""")
    assert pv.locator("pre").text_content() == "b"*65535
    pv.get_by_text("次へ",exact=True).click()
    until("document.querySelector('#preview pre').textContent.startsWith('猫')")
    pv.get_by_text("表示部分をコピー",exact=True).click()
    assert page.evaluate("copied === document.querySelector('#preview pre').textContent && maxRead <= 65536")
    pv.get_by_text("前へ",exact=True).click()
    until("document.querySelector('#preview pre').textContent.length === 65535")
    print("PASS UTF-8, Shift_JIS, UTF-16, CSV, JSON, inert HTML/JS/SVG/XML, 100 MiB paged text + copy")

    page.set_viewport_size({"width": 375, "height": 812})
    for fmt in ["png","jpeg","webp"]:
        page.evaluate("""async fmt => {
          const c = document.createElement('canvas');
          c.width=30; c.height=20;
          const b=await new Promise(resolve=>c.toBlob(resolve,'image/'+fmt));
          if (b.type !== 'image/'+fmt) throw Error('fixture codec unavailable');
          await showFixture(b,'image.'+fmt,'text/html');
        }""", fmt)
        pv.get_by_text("30 × 20 px", exact=True).wait_for()
        pv.get_by_text("拡大", exact=True).click()
        assert pv.locator("img").evaluate("e=>e.getBoundingClientRect().width > e.parentElement.clientWidth")
        pv.get_by_text("縮小", exact=True).click()
        assert pv.evaluate("e=>e.scrollWidth <= e.clientWidth")
    if page.evaluate("document.fullscreenEnabled"):
        pv.get_by_text("全画面", exact=True).click()
        until("document.fullscreenElement === document.querySelector('#preview .pvBody')")
        pv.get_by_text("戻る", exact=True).click()
        until("!document.fullscreenElement")
    page.evaluate("document.querySelector('#preview .pvBody').requestFullscreen=undefined")
    pv.get_by_text("全画面", exact=True).click()
    pv.locator(".pvFull").wait_for()
    pv.get_by_text("戻る", exact=True).click()
    show("example.gif", b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;")
    pv.get_by_text("1 × 1 px", exact=True).wait_for()
    print("PASS PNG, JPEG, WebP, GIF, dimensions, zoom, mobile fullscreen fallback")

    image = Path(os.environ.get("LUMEN_TEST_IMAGE", "/usr/share/texlive/texmf-dist/tex/latex/mwe/example-image.jpg"))
    if (image.is_file() and shutil.which("ffmpeg") and "libaom-av1" in
            subprocess.check_output(["ffmpeg", "-hide_banner", "-encoders"], text=True)):
        avif = tmp / "sample.avif"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(image), "-frames:v", "1",
                        "-c:v", "libaom-av1", "-cpu-used", "8", "-still-picture", "1", str(avif)], check=True)
        show(avif.name, avif.read_bytes(), "image/avif")
        until("document.querySelector('#preview img')?.naturalWidth > 0")
        print("PASS AVIF")
    else:
        print("SKIP AVIF sample unavailable")

    for source, kind in media_samples(tmp):
        show(source.name, source.read_bytes())
        until("""() => {
          const media = document.querySelector('#preview :is(video,audio)');
          return !!document.querySelector('#preview details[open]') || media?.readyState >= 1;
        }""")
        item = pv.locator(kind)
        if not item.count():
            unsupported()
            assert source.suffix == ".m4a", source
            print("UNSUPPORTED", source.suffix)
            continue
        assert item.evaluate("m=>m.controls && m.paused && !m.autoplay && m.duration > 0")
        if kind == "video":
            pv.locator("select").select_option("1.5")
            assert item.evaluate("m=>m.playbackRate===1.5")
        assert item.evaluate("""async m=>{
          m.muted=true; m.volume=0.5; m.currentTime=0.1;
          await m.play(); m.pause(); return m.paused && m.volume===0.5;
        }""")
        print("PASS", source.suffix, "metadata, no autoplay, seek, muted playback/pause, volume")
    show("invalid.mp4", b"\x00\x00\x00\x1cftypisom\x00\x00\x00\x00")
    unsupported()
    show("example.pdf", tiny_pdf())
    assert not pv.locator("canvas").count()
    pv.get_by_text("PDF を表示",exact=True).click()
    pv.get_by_text("1 / 2 ページ",exact=True).wait_for()
    assert pv.locator("canvas").evaluate("c=>c.getContext('2d').getImageData(10,10,1,1).data[1]===0")
    pv.get_by_text("次へ",exact=True).click()
    pv.get_by_text("2 / 2 ページ",exact=True).wait_for()
    assert not page.evaluate("window.ran")
    assert not pv.locator("iframe,object,embed,script").count()
    page.evaluate("""async () => {
        const part = new Blob([new Uint8Array(1048576)]);
        const file = new Blob(['%PDF-1.7',...Array(16).fill(part)]);
        file.arrayBuffer=()=>{throw Error('Unexpected whole-file read');};
        await FilePreview.show(file,{size:file.size,hash:new Uint8Array(32),name:'large.pdf'});
    }""")
    unsupported()
    assert "16 MiB" in pv.inner_text()
    show("bad.pdf", b"%PDF-1.7\nbroken\n")
    pv.get_by_text("PDF を表示",exact=True).click()
    unsupported()
    print("PASS PDF offline canvas + page change, inert OpenAction, size limit, invalid PDF and video fallback")

    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("sample.txt", "OK")
    for name, data in [("archive.zip", archive.getvalue()), ("file.bin", bytes(range(256))),
                       ("empty", b""), ("big.png", b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"+b"\xff"*8)]:
        show(name, data, "image/png")
        unsupported()
        assert pv.evaluate("e=>e.scrollWidth<=e.clientWidth")
    page.evaluate("""async () => {
        const file = new Blob(['aborted']);
        const job = FilePreview.show(file,{size:file.size,hash:new Uint8Array(32),name:'abort.txt'});
        FilePreview.clear();
        await job;
    }""")
    assert pv.is_hidden() and not pv.locator("*").count()
    until("liveURLs.size===0")
    print("PASS ZIP, unknown, empty, oversized image, MIME mismatch, pending reset, object URL cleanup")


if __name__ == "__main__":
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as d:
        browser = playwright.chromium.launch(executable_path=os.environ.get("CHROMIUM") or None,
                                             args=["--no-sandbox", "--disable-dev-shm-usage"])
        page = browser.new_page(offline=True, accept_downloads=True)
        page.set_default_timeout(6500)
        errors, requests = [], []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda r: requests.append(r.url) if r.url.startswith(("http:", "https:")) else None)
        run(page, Path(d))
        assert not errors and not requests, (errors,requests)
        browser.close()
        print("PASS offline file://, no HTTP(S) requests or page errors")

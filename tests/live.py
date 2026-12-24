"""Real camera code and workers with controllable video tracks in a local test page.
The test harness never supplies decoded bytes or control messages.
"""
import argparse
from pathlib import Path
import browser as rig
from playwright.sync_api import sync_playwright

def wait(rx, expression):
    # Poll via Playwright without enabling eval in the app's CSP.
    for _ in range(100):
        if rx.evaluate(expression):
            return
        rx.page.wait_for_timeout(55)
    raise AssertionError((expression, rx.evaluate('[opened,applyCalls,methods,cam.config]'),
                          rx.inner_text('#warning')))

def hardware(page, tx, rx):
    # Simulate a device that rejects 1080p and has a second, unavailable lens.
    rx.evaluate("""()=>{
      const dev=navigator.mediaDevices;
      const open=dev.getUserMedia;
      window.opened=0;window.applyCalls=0;
      Object.defineProperty(dev,'getUserMedia',{configurable:true,value:async c=>{
        ++opened;
        if(opened===2)throw new DOMException('No camera','NotFoundError');
        const stream=await open(c);
        const track=stream.getVideoTracks()[0];
        Object.defineProperty(track,'applyConstraints',{value:async args=>{
          ++applyCalls;
          if(args.width.ideal===1920)throw new DOMException('Too large','OverconstrainedError');
        }});
        return stream;
      }});
      const orig=OpticCamera.prototype._result;
      window.methods={};
      OpticCamera.prototype._result=function(d,c){
        window.cam=this;
        if(d.bytes)methods[d.method]=(methods[d.method]||0)+1;
        return orig.call(this,d,c);
      };
      const accept=Optical.Receiver.prototype.input;
      window.identities=new Set();
      Optical.Receiver.prototype.input=function(a){
        const r=accept.call(this,a);
        if(this.m)identities.add(this);
        return r;
      };
    }""")

def apply(rx):
    rx.click('#settings [type=submit]')
    rx.locator('#settingsBtn:enabled').wait_for()
    assert rx.locator('#settings').is_hidden()
    assert rx.evaluate('identities.size===1 && cam.active && [...identities][0].received>=4')

def switching(page,tx,rx):
    page.wait_for_function("log.recv.length>=6",timeout=7500)
    rx.click('#settingsBtn')
    assert rx.locator('#duplex').is_disabled()
    rx.select_option('#camPreset','dense')
    apply(rx)
    assert '戻しました' in rx.inner_text('#warning')
    assert rx.evaluate('cam.config.preset==="auto" && applyCalls===2')
    rx.click('#settingsBtn')
    rx.click('#tab-camera')
    rx.select_option('#camFps','30')
    rx.select_option('#previewFps','5')
    rx.click('#tab-decode')
    rx.select_option('#decoder','zxing')
    rx.select_option('#longEdge','800')
    rx.click('#tab-performance')
    rx.select_option('#workers','1')
    apply(rx)
    wait(rx, "cam.config.decoder==='zxing' && cam.slots.length===1 && !monitor.hidden")
    assert rx.evaluate('cam.track.readyState==="live" && opened===1 && applyCalls===3')
    rx.click('#settingsBtn')
    rx.click('#tab-camera')
    rx.uncheck('#camPreview')
    rx.click('#tab-decode')
    rx.select_option('#decoder','quirc')
    rx.click('#tab-performance')
    rx.select_option('#workers','0')
    apply(rx)
    wait(rx, "methods.quirc>0 && cam.config.decoder==='quirc' && monitor.hidden && !monitorOff.hidden")
    assert rx.evaluate('opened===1 && applyCalls===3')
    rx.click('#flipSmall')
    wait(rx, "opened===3 && cam.active && cam.config.facing==='user'")
    assert '戻しました' in rx.inner_text('#warning')
    rx.click('#flipSmall')
    wait(rx, "opened===4 && cam.active && cam.config.facing==='environment'")
    rx.click('#settingsBtn')
    rx.click('#tab-decode')
    rx.select_option('#decoder','auto')
    apply(rx)
    wait(rx, 'methods.grid>=3 && cam.config.decoder==="auto"')
    assert rx.evaluate('identities.size===1')
    print("PASS live settings, preview toggle, rollback, device change, same receiver",rx.evaluate('methods'))

def damaged(page,tx,rx):
    rx.evaluate("""()=>{
        const make=globalThis.makeWorker;
        let serial=0;
        globalThis.makeWorker=name=>{
          if(name==='decode' && ++serial===2)throw Error('Worker startup failed');
          return make(name);
        };
        globalThis.alternateWasm=()=>new Uint8Array(8);
    }""")

def startup(browser):
    # A driver may reject the requested format even when it is only an ideal.
    page=browser.new_page(offline=True)
    page.goto((rig.ROOT/'dist/Lumen.html').as_uri()+'#receive')
    page.evaluate("""()=>{
      const source=document.createElement('canvas');
      source.width=640;source.height=480;
      const ctx=source.getContext('2d');
      setInterval(()=>ctx.fillRect(0,0,1,1),100);
      window.calls=[];
      const original=globalThis.makeWorker;
      window.breakPool=false;
      globalThis.makeWorker=name=>{
        if(breakPool)throw Error('blocked worker');
        return original(name);
      };
      Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async c=>{
        calls.push(c.video);
        if(c.video.width)throw new DOMException('driver failed','OverconstrainedError');
        window.stream=source.captureStream(15);
        return stream;
      }});
    }""")
    page.click('#settingsBtn')
    page.select_option('#camPreset','dense')
    page.click('#settings [type=submit]')
    page.click('#readCamera')
    page.locator('#camFlag.active').wait_for(timeout=6000)
    assert '標準設定' in page.inner_text('#warning')
    assert page.evaluate("calls.length===2 && calls[0].width.ideal===1920 && !calls[1].width")
    page.click('#toggleCamera')
    assert page.evaluate("stream.getTracks()[0].readyState==='ended'")
    page.evaluate('window.breakPool=true')
    page.click('#readCamera')
    page.locator('#warning').get_by_text('ワーカー',exact=False).wait_for(timeout=6000)
    assert page.evaluate("stream.getTracks()[0].readyState==='ended'")
    assert not page.locator('#camFlag.active').count()
    page.evaluate('window.breakPool=false')
    page.click('#readCamera')
    page.locator('#camFlag.active').wait_for(timeout=6000)
    page.click('#toggleCamera')
    page.close()
    print("PASS unsupported camera format fallback, all workers unavailable, clean stop and recovery")

def main():
    cli=argparse.ArgumentParser()
    cli.add_argument('--baseline',type=Path)
    args=cli.parse_args()
    with sync_playwright() as p:
        browser=rig.launch(p)
        try:
            startup(browser)
            rig.pair(browser,nbytes=89600,rate=15,before=hardware,during=switching,instrument=True)
            result=rig.pair(browser,nbytes=29440,rate=30,before=damaged,instrument=True)
            assert result['peak_workers']==1 and set(result['methods'])=={'zxing'}
            print('PASS partial worker failure and broken quirc WASM, failover to ZXing')
            if args.baseline:
                new=rig.HTML
                old=args.baseline.read_bytes()
                for sender,receiver in [(old,new),(new,old)]:
                    rig.HTML=sender
                    rig.pair(browser,nbytes=29440,rate=30,rx_html=receiver)
                rig.HTML=new
                print('PASS old to new, new to old')
        finally:
            browser.close()

if __name__=='__main__':main()

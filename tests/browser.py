"""Exercise the actual built UI in Chromium. The link is a pair of image streams.
No calls from one transport state machine to the other are used in this test.
Run CHROMIUM=/path/to/chromium python3 tests/browser.py.
"""
from pathlib import Path
import os, sys, time, json, hashlib, threading, shutil, argparse
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from serve import Local, ThreadingHTTPServer
BASE='http://localhost:8946/'
HTML=(ROOT/'dist/Lumen.html').read_bytes()

# A parent document emulates the space between two cameras and two displays.
# The only pixels consumed by the application are getUserMedia -> <video>.
OPTICS="""({half, losses})=>{
  const tx=frames[0],rx=frames[1];
  const make=()=>{
    const canvas=document.createElement('canvas');
    canvas.width=800;canvas.height=640;
    const ctx=canvas.getContext('2d',{alpha:false});
    ctx.imageSmoothingEnabled=false;
    return {canvas,ctx};
  };
  const forward=make(),reverse=make();
  let gap=false;
  window.log={sent:[],recv:[],acks:[],phases:[],start:0,done:0,crc:0,missing:0,paused:false,drops:[]};
  for(const [side,source] of [[tx,reverse],[rx,forward]]){
    Object.defineProperty(side.navigator.mediaDevices,'getUserMedia',{configurable:true,
      value:async()=>source.canvas.captureStream(60)});
  }
  const el=(side,id)=>side.document.getElementById(id);
  const display=tx.Optical.Sender.prototype.displayed;
  tx.Optical.Sender.prototype.displayed=function(i){
    log.sent.push([performance.now(),i,this.retry,this.round]);
    gap=!this.retry&&losses.includes(i);
    if(gap)log.drops.push(i);
    return display.call(this,i);
  };
  // Release a simulated loss only when a different QR is actually painted.
  const paint=tx.QRScreen.prototype.draw;
  tx.QRScreen.prototype.draw=function(...args){
    gap=false;
    return paint.apply(this,args);
  };
  const input=rx.Optical.Receiver.prototype.input;
  rx.Optical.Receiver.prototype.input=function(a){
    const before=this.received;
    const r=input.call(this,a);
    if(this.received>before)log.recv.push(performance.now());
    log.crc=this.corrupt;
    if(this.m)log.missing=this.missing;
    return r;
  };
  const control=tx.Optical.Sender.prototype.input;
  tx.Optical.Sender.prototype.input=function(a){
    const r=control.call(this,a);
    if(r)log.acks.push([performance.now(),r.kind]);
    if(r?.kind==='done')log.done=performance.now();
    return r;
  };
  const cut=(channel,canvas,hide)=>{
    const ctx=channel.ctx;
    ctx.fillStyle='#272840';ctx.fillRect(0,0,800,640);
    if(!hide&&!canvas.hidden){
      const w=canvas.width>0?Math.min(canvas.width,560):500;
      ctx.drawImage(canvas,400-w/2,320-w/2,w,w);
    }
  };
  let lastState='',end=0,blank=0;
  const render=()=>{
    const state=el(tx,'stateLabel').textContent;
    const waiting=state==='応答待ち'||state==='確認待ち'||state==='応答を読み取り中';
    if(state!==lastState){
      if(waiting)end=performance.now();
      log.phases.push(state);lastState=state;

    }
    // Half duplex shows END for a few frames before turning the devices around.
    const returnPhase=half&&waiting&&performance.now()-end>450;
    cut(forward,el(tx,'txQR'),returnPhase||gap);
    cut(reverse,el(rx,'rxQR'),(half&&!returnPhase));
    if(!log.done)requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
  el(tx,'start').addEventListener('click',()=>{if(!log.start)log.start=performance.now();},true);
}"""
def launch(p):
    exe=os.environ.get('CHROMIUM')
    return p.chromium.launch(executable_path=exe or None,headless=True,args=['--no-sandbox','--disable-dev-shm-usage'])

def pair(browser, nbytes=160000, half=False, pause=False, version=20, ecc='M', rate=60, window=512,
         *, before=None, during=None, rx_html=None, instrument=False, prepare_file=None, preview=None):
    ctx=browser.new_context(viewport={'width':1840,'height':1000},accept_downloads=True)
    page=ctx.new_page()
    errors=[];unexpected=[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    def route(r):
        url=r.request.url
        if url==BASE:
            return r.fulfill(content_type='text/html',body='<body style="margin:0;display:flex"><iframe width="900" height="990" name="tx" src="send"></iframe><iframe width="900" height="990" name="rx" src="receive#receive"></iframe></body>')
        if url in [BASE+'send',BASE+'receive']:
            body=rx_html if rx_html and url==BASE+'receive' else HTML
            return r.fulfill(content_type='text/html; charset=utf-8',body=body)
        unexpected.append(url);return r.abort()
    page.route('**/*',route)
    page.set_default_timeout(5500)
    page.goto(BASE)
    tx=page.frame(name='tx');rx=page.frame(name='rx')
    assert tx and rx
    page.evaluate(OPTICS,{'half':half,'losses':[1,8,15,21,30]})
    if instrument:
        page.evaluate("""() => {
          const p=frames[1].OpticCamera.prototype, run=p._result;
          log.readers={};log.elapsed=0;log.attempts=0;log.hits=0;log.pool=0;
          p._result=function(data,crop){
            const name=data.method||'zxing';
            log.readers[name]=(log.readers[name]||0)+1;
            log.elapsed+=data.ms;
            log.attempts++;
            log.pool=Math.max(log.pool,this.slots.length);
            if(data.bytes)log.hits++;
            return run.call(this,data,crop);
          };
        }""")
    if before:before(page,tx,rx)
    for side in [tx,rx]:
        side.click('#settingsBtn')
        if half:side.select_option('#duplex','half')
        if side==tx:
            tx.select_option('#version',str(version));tx.select_option('#level',ecc)
            tx.fill('#fps',str(rate));tx.select_option('#batch',str(window))
        side.click('#settings [type=submit]')
    rx.click('#readCamera')
    rx.locator('#camFlag.active').wait_for()
    if prepare_file:
        filename,raw=prepare_file(tx)
        nbytes=len(raw)
    else:
        raw=bytes((i+13*(i>>8))&255 for i in range(nbytes))
        filename='テスト データ.bin'
        tx.set_input_files('#file',dict(name=filename,mimeType='application/octet-stream',buffer=raw))
    tx.click('#start')
    if during:during(page,tx,rx)
    if half and nbytes:
        rx.locator('#rxQR:visible').wait_for()
        tx.click('#advance')
    if pause:
        tx.locator('#stateLabel').get_by_text('送信中',exact=True).wait_for()
        page.wait_for_timeout(270)
        tx.click('#start')
        sent=page.evaluate('log.sent.length')
        page.wait_for_timeout(400)
        assert page.evaluate('log.sent.length')==sent
        tx.click('#start')
    limit=time.monotonic()+float(os.getenv('TRANSFER_TIMEOUT','65'))
    shot=False
    while time.monotonic()<limit:
        if errors: raise AssertionError(errors)
        if page.evaluate('!!log.done'):break
        if half and tx.inner_text('#stateLabel')=='向きを戻してください':tx.click('#advance')
        if not shot and os.getenv('LUMEN_SCREEN') and page.evaluate('log.sent.length>5'):
            page.screenshot(path=os.getenv('LUMEN_SCREEN'));shot=True
        page.wait_for_timeout(120)
    log=page.evaluate('log')
    if not log['done']:
        print(json.dumps({k:v if k not in ('sent','recv','acks') else v[-10:] for k,v in log.items()},ensure_ascii=False))
        print(tx.inner_text('body')[:1000],rx.inner_text('body')[:1000])
        raise RuntimeError("transfer timeout")
    assert not errors and not unexpected,(errors,unexpected)
    assert tx.inner_text('#percent')=='100%'
    assert rx.inner_text('#verified')=='SHA-256 一致'
    assert rx.inner_text('#rxName')==filename
    if preview:
        rx.locator('#preview '+preview).wait_for()
    with page.expect_download() as d:rx.click('#download')
    assert d.value.suggested_filename==filename
    saved=d.value.path().read_bytes()
    assert saved==raw
    assert hashlib.sha256(saved).digest()==hashlib.sha256(raw).digest()
    first=[i for i in log['sent'] if not i[2]]
    burst=[i for i in first if i[3]==1]
    retry=[i for i in log['sent'] if i[2]]
    elapsed=(log['done']-log['start'])/1000
    result=dict(bytes=nbytes,duplex='half' if half else 'full',v=version,ecc=ecc,goal=rate,window=window,
                pause=pause,seconds=round(elapsed,3),effective_KiB_s=round(nbytes/1024/elapsed,2),
                initial=len(first),retransmit=len(retry),hidden=len(log['drops']),
                first_burst_fps=round(1000*(len(burst)-1)/(burst[-1][0]-burst[0][0]),2) if len(burst)>2 and not pause else None,
                unique_per_s=round(len(log['recv'])/elapsed,2),
                SHA256_OK=True,external_requests=len(unexpected),crc=log['crc'])
    if instrument:
        result.update(methods=log['readers'],peak_workers=log['pool'],
                      mean_worker_ms=round(log['elapsed']/log['attempts'],3),
                      recognized=log['hits'],attempts=log['attempts'])
    assert len(log['recv'])==len(first)
    assert set(log['drops']).issubset({i[1] for i in retry})
    ctx.close()
    print(json.dumps(result),flush=True)
    return result

def standalone(browser):
    ctx=browser.new_context(viewport={'width':390,'height':844},offline=True)
    p=ctx.new_page();errors=[];p.on('pageerror',lambda e:errors.append(str(e)))
    p.goto((ROOT/'dist/Lumen.html').as_uri())
    for label in ['#toReceive','#toSend']:
        p.click(label)
        for w in [320,390,768,1024,1440]:
            p.set_viewport_size({'width':w,'height':840})
            assert p.evaluate('document.documentElement.scrollWidth<=innerWidth')
    p.click('#testBtn');p.click('#runTest');p.locator('#runTest:enabled').wait_for(timeout=12000)
    assert 'テスト成功' in p.inner_text('#testMessage')
    p.keyboard.press('Escape')
    p.evaluate("""()=>Object.defineProperty(navigator.mediaDevices,'getUserMedia',{configurable:true,value:async()=>{throw new DOMException('Denied','NotAllowedError')}})""")
    p.click('#toggleCamera');p.locator('#alert:visible').wait_for()
    assert 'カメラを許可' in p.inner_text('#warning')
    p.click('#settingsBtn');p.select_option('#version','1');p.select_option('#level','H')
    assert p.get_attribute('#payload','max')=='1'
    p.fill('#payload','9');p.click('#settings [type=submit]')
    assert p.locator('#settings').is_visible()
    p.fill('#payload','1');p.click('#settings [type=submit]')
    p.set_input_files('#file',dict(name='x.dat',mimeType='application/octet-stream',buffer=b'ABC'))
    p.click('#start');p.locator('#txQR:visible').wait_for()
    p.click('#cancel');p.click('#discard');assert not p.locator('#txQR').is_visible()
    assert not errors, errors
    ctx.close()
    print('PASS file: offline single HTML, local raster test, NotAllowedError notice, capacity guard, cancel, responsive widths')

def offline(browser):
    class Quiet(Local):
        def log_message(self,*args):pass
    server=ThreadingHTTPServer(('127.0.0.1',0),Quiet)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    ctx=browser.new_context()
    p=ctx.new_page()
    try:
        p.goto(f'http://127.0.0.1:{server.server_port}/')
        p.locator('#offlineStatus').get_by_text('保存しました',exact=False).wait_for(state='attached',timeout=9000)
        server.shutdown()
        ctx.set_offline(True);p.reload(timeout=10000)
        p.click('#testBtn');p.click('#runTest')
        p.locator('#runTest:enabled').wait_for(timeout=10000)
        assert 'テスト成功' in p.inner_text('#testMessage')
        print('PASS PWA: service worker installed, local HTTP server stopped, offline reload and byte loopback')
    finally:
        server.shutdown();server.server_close();ctx.close()

def main():
    cli=argparse.ArgumentParser()
    cli.add_argument('--case',choices=['all','pair','half','single','pwa','empty','small','tiny','fast'],default='all')
    args=cli.parse_args()
    with sync_playwright() as p:
        b=launch(p)
        print('Chromium',b.version,flush=True)
        try:
            if args.case in ['single','all']:standalone(b)
            if args.case in ['pwa','all']:offline(b)
            if args.case in ['empty','all']:pair(b,nbytes=0)
            if args.case in ['tiny','all']:pair(b,nbytes=2,version=1,ecc='H',rate=10)
            if args.case in ['small','all']:pair(b,nbytes=24576,pause=True,rate=24,window=32)
            if args.case in ['half','all']:pair(b,nbytes=30000,half=True,rate=24,window=32)
            if args.case in ['pair','all']:pair(b)
            if args.case in ['fast','all']:pair(b,nbytes=192000,version=32,ecc='M')
        finally:
            b.close()

if __name__=='__main__':main()

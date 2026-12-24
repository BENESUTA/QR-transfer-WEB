"""Standalone sender benchmark. No receiver, camera or data connection."""
import json
from browser import ROOT, launch, sync_playwright
SCRIPT="""async ([v,e])=>{
 const opt=Wire.limits(v,e),n=192;
 const bytes=new Uint8Array(n*opt.max);let seed=56137;
 for(let i=0;i<bytes.length;i++){seed=(Math.imul(1664525,seed)+1013904223)>>>0;bytes[i]=seed>>>24;}
 const sample=bytes.subarray(0,opt.bytes), grids=[], stamp=document.createElement('canvas');
 const painter=new QRScreen(stamp);stamp.id='benchmark';
 for(let i=0;i<12;i++)painter.draw(QRE.encode(bytes.subarray(i,i+sample.length),v,e));
 const t0=performance.now();
 for(let i=0;i<80;i++)grids.push(QRE.encode(bytes.subarray(i,i+sample.length),v,e));
 const t1=performance.now();
 for(const grid of grids)painter.draw(grid);
 const t2=performance.now();
 const pixels=stamp.getContext('2d').getImageData(0,0,stamp.width,stamp.height);
 const reader=new ImageReader();await reader.ready;
 const speeds=[];
 for(let i=0;i<26;i++){
   painter.draw(grids[i]);const decoded=await reader.scan(stamp);
   if(!decoded.bytes||!Wire.equal(bytes.subarray(i,i+sample.length),decoded.bytes))throw Error('decode mismatch');
   if(i>=6)speeds.push(decoded.ms);
 }
 reader.stop();
 // Timed run uses the distributed worker, bounded queue, displayed canvas and real rAF.
 const $=id=>document.getElementById(id);
 $('settingsBtn').click();$('duplex').value='half';$('version').value=v;$('level').value=e;
 $('tuneForm').requestSubmit();
 const data=new DataTransfer();
 data.items.add(new File([bytes],'test.bin',{type:'application/octet-stream'}));
 $('file').files=data.files;$('file').dispatchEvent(new Event('change'));
 const times=[],orig=Optical.Sender.prototype.displayed;
 Optical.Sender.prototype.displayed=function(no){times.push(performance.now());return orig.call(this,no);};
 // Only the sender is running. There are no frames from the return channel.
 Object.defineProperty(navigator.mediaDevices,'getUserMedia',{configurable:true,value:async()=>{throw new DOMException('No camera','NotFoundError')}});
 $('start').click();
 await new Promise((resolve,reject)=>{
   let clicked=false;
   const wait=()=>{
     if(!clicked&&!$('txQR').hidden){$('advance').click();clicked=true;}
     if(times.length===n)return resolve();
     if(performance.now()-t2>30000)return reject(Error('timeout'));
     requestAnimationFrame(wait);
   };
   wait();
 });
 const elapsed=(times.at(-1)-times[0])/1000;
 $('cancel').click();$('discard').click();
 return {v,e,payload:opt.max,canvas:pixels.width,encode_ms:(t1-t0)/80,draw_submit_ms:(t2-t1)/80,
   wasm_ms:speeds.reduce((a,b)=>a+b)/speeds.length,frames:n,seconds:elapsed,display_fps:(n-1)/elapsed};
}"""

if __name__=='__main__':
    with sync_playwright() as p:
        b=launch(p)
        for v,e in [(10,'M'),(20,'M'),(32,'M'),(40,'L')]:
            page=b.new_page(viewport={'width':1280,'height':920},offline=True)
            page.goto((ROOT/'dist/Lumen.html').as_uri())
            row=page.evaluate(SCRIPT,[v,e])
            print(json.dumps({'chromium':b.version,**{k:round(x,4) if isinstance(x,float) else x for k,x in row.items()}}),flush=True)
            page.close()
        b.close()

"""Compare actual builds with exactly the same camera emulator (browser.py).
CHROMIUM=... python3 tests/matrix.py --baseline path/to/old/Lumen.html
"""
import argparse, json
from pathlib import Path
from playwright.sync_api import sync_playwright
import browser as rig
ORIGINAL = rig.OPTICS
NEW = rig.HTML

def setup(w, h, edge=0, workers=0, decoder="auto"):
    # Keep the scene centred with a dark surround. Rotate no pixels and
    # do not supply QR coordinates to the app. Test code is not shipped.
    rig.OPTICS = (ORIGINAL.replace('640', str(h)).replace('800', str(w))
                  .replace('400-w/2,320-w/2', f'{w//2}-w/2,{h//2}-w/2')
                  .replace(',560)', f',{int(.875*h)})'))
    if edge or workers or decoder != "auto":
        args = dict(longEdge=edge, workers=workers, decoder=decoder, adaptive=False, preset='custom')
        # Apply to receiver only. Older builds have fixed internal settings.
        rig.OPTICS = rig.OPTICS.replace('const make=()', """
        const start = rx.OpticCamera.prototype.start;
        if (rx.CameraSettings) rx.OpticCamera.prototype.start=function(c){
            return start.call(this, Object.assign({}, c, %s));
        };
        const make=()""" % json.dumps(args))

def trials():
    for v,e,payload in [(10,'M',196),(20,'M',649),(32,'M',1521),(40,'L',2936)]:
        for fps in (15,30,60):
            yield dict(version=v, ecc=e, nbytes=payload*48, rate=fps), (800,640)
    yield dict(half=True, nbytes=30000, rate=24, window=32), (800,640)
    for w,h,edge,workers in [(320,240,320,1),(640,480,480,1),(960,540,640,2),
                             (1280,720,960,2),(1920,1080,1280,4)]:
        yield dict(version=10,nbytes=196*48,rate=30), (w,h,edge,workers)

def main():
    cli=argparse.ArgumentParser()
    cli.add_argument('--baseline',type=Path)
    cli.add_argument('--file',type=Path)
    cli.add_argument('--repeat',type=int,default=1)
    cli.add_argument('--mode',choices=['matrix','primary','manual'],default='matrix')
    args=cli.parse_args()
    builds=[('new',NEW)]
    if args.baseline: builds=[('old',args.baseline.read_bytes())]
    if args.mode in ['primary','matrix'] and args.baseline: builds.append(('new',NEW))
    with sync_playwright() as p:
        b=rig.launch(p)
        try:
            for k in range(args.repeat):
                cases = list(trials())
                if args.mode == 'primary':
                    cases=[(dict(nbytes=160000), (800,640)),(dict(nbytes=192000,version=32), (800,640))]
                elif args.mode == 'manual':
                    cases=[(dict(nbytes=160000), (800,640,960,n,d)) for n in [1,2,4] for d in ['zxing','quirc','auto']]
                for opt,scene in cases:
                    setup(*scene)
                    for key,rig.HTML in builds[::(-1 if k%2 else 1)]:
                        result=rig.pair(b,instrument=True,**opt)
                        result.update(chromium=b.version, build=key, scene=scene, run=k+1)
                        if args.file:
                            with args.file.open('a') as out:
                                out.write(json.dumps(result)+'\n')
        finally:
            b.close()
if __name__=='__main__':main()

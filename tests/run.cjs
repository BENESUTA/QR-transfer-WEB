// Default test suite. Node 18+; runtime and tests have no npm dependencies.
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const root=path.join(__dirname,'..');
const quick=process.argv.includes('--quick');
const steps=[
 ['build.cjs'],
 ['tests/nack.cjs'],
 ['tests/settings.cjs'],
 ['tests/processing.cjs'],
 ['tests/protocol.cjs'],
 ['tests/encode.cjs','--no-bench'],
 ['tests/camera.cjs','--all'],
 ['tests/optical.cjs',...(quick?[]:['--mib'])],
 ...(quick?[]:['1','10','100'].map(n=>['tests/protocol.cjs','--large',n]))
];
for(const args of steps){
  console.log('> node '+args.join(' '));
  const r=spawnSync(process.execPath,args,{cwd:root,stdio:'inherit'});
  if(r.status!==0)process.exit(r.status||1);
}
console.log('PASS all '+steps.length+' steps on '+process.version);

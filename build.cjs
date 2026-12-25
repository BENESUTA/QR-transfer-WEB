'use strict';
// Build from local sources. No external packages or network access.
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
process.chdir(__dirname);
fs.mkdirSync('dist', { recursive: true });
const read = (f) => fs.readFileSync(f, 'utf8'),
  write = (f, data) => fs.writeFileSync(path.join('dist', f), data);
const code = (f) => f.map((x) => read(x + '.js')).join('\n;\n');
const html = read('src/index.html').replace('/*STYLE*/', () =>
  ['style', 'settings', 'preview'].map((n) => read('src/' + n + '.css')).join('\n')
);
const esc = (s) => s.replace(/<\/script/gi, '<\\/script');
const licenses = fs
  .readdirSync('vendor')
  .sort()
  .filter((n) => n.endsWith('.txt') || n.includes('LICENSE'))
  .map((n) => read('vendor/' + n))
  .join('\n');
// Only bundled dependencies use these local text nodes. They have no HTML
// delimiters and are unpacked on demand. User files are always binary.
function pack(file) {
  const data = fs.readFileSync('vendor/' + file);
  const chunks = [];
  for (let i = 0; i < data.length; i += 10240) {
    chunks.push(String.fromCharCode(...Uint16Array.from(data.subarray(i, i + 10240), (v) => 256 + v)));
  }
  return chunks.join('');
}
const encoder = code(['vendor/sha256', 'src/encode', 'src/wire', 'src/encode-worker']);
const decoder = code(['vendor/reader', 'src/secondary', 'src/decode-worker']);
const runtime = code([
  'vendor/sha256',
  'src/encode',
  'src/nack',
  'src/wire',
  'src/transport',
  'src/display',
  'src/settings',
  'src/camera',
  'src/appearance',
  'src/loopback',
  'src/preview',
  'src/record',
  'src/app'
]);
const bootstrap = `
;(() => {
 const urls={};
 const binary=id=>{
   let bytes;
   return ()=>{
     if(!bytes){
       const text=document.getElementById(id).textContent;
       bytes=new Uint8Array(text.length);
       for(let i=0;i<text.length;i++)bytes[i]=text.charCodeAt(i)-256;
     }
     return bytes;
   };
 };
 globalThis.readerWasm=binary('codec');
 globalThis.alternateWasm=binary('quirc-codec');
 globalThis.cameraDecoders=['auto','zxing','quirc'];
 globalThis.makeWorker=name=>{
   if(!urls[name]){
     const source=document.getElementById('worker-'+name).textContent;
     urls[name]=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
   }
   return new Worker(urls[name],{name:'lumen-'+name});
 };
})();
`;
const node = (id, text) => '<script type="application/x-lumen" id="' + id + '">' + esc(text) + '</script>\n';
const scripts =
  node('licenses', licenses) +
  node('worklet-record', read('src/record-pcm.js')) +
  node('worker-encode', encoder) +
  node('worker-decode', decoder) +
  node('codec', pack('reader.wasm')) +
  node('quirc-codec', pack('quirc.wasm')) +
  node('pdf-main', pack('pdf-main.gz')) +
  node('pdf-worker', pack('pdf-worker.gz')) +
  '<script>' +
  esc(bootstrap + runtime) +
  '</script>';
const output = html.replace('<!--SCRIPTS-->', () => scripts);
write('Lumen.html', output.replace('<!--MANIFEST-->', ''));
const manifest = read('src/manifest.webmanifest'),
  icon = read('src/icon.svg');
write('manifest.webmanifest', manifest);
write('icon.svg', icon);
const index = output.replace(
  '<!--MANIFEST-->',
  '<link rel="manifest" href="./manifest.webmanifest"><link rel="icon" href="./icon.svg" type="image/svg+xml">'
);
write('index.html', index);
const id = crypto
  .createHash('sha256')
  .update(index + manifest + icon + read('src/sw.js'))
  .digest('hex')
  .slice(0, 15);
write('sw.js', read('src/sw.js').replace('BUILD_ID', id));
console.log('Offline HTML & PWA built from local files, ' + fs.statSync('dist/Lumen.html').size + ' bytes');

// A GitHub Pages project site can point at the main branch root directly.
for (const file of ['index.html', 'icon.svg', 'manifest.webmanifest', 'sw.js']) {
  fs.copyFileSync(path.join('dist', file), file);
}
fs.writeFileSync('.nojekyll', '');

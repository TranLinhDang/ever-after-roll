import {mkdir, readFile, writeFile, copyFile} from 'node:fs/promises';

const inputs = [
  ['/', 'text/html; charset=utf-8', 'index.html'],
  ['/style.css', 'text/css; charset=utf-8', 'style.css'],
  ['/app.js', 'text/javascript; charset=utf-8', 'app.js'],
  ['/qrcode.js', 'text/javascript; charset=utf-8', 'vendor/qrcode.js'],
  ['/cover.jpg', 'image/jpeg', 'cover.jpg']
];
const assets = await Promise.all(inputs.map(async ([path, type, file]) => {
  const buffer = await readFile('src/' + file);
  const body = type.startsWith('image/') ? 'Uint8Array.from(atob(' + JSON.stringify(buffer.toString('base64')) +
    '), character => character.charCodeAt(0))' : JSON.stringify(buffer.toString('utf8'));
  return JSON.stringify(path) + ': [' + JSON.stringify(type) + ', ' + body + ']';
}));
await mkdir('dist/server', {recursive: true});
await mkdir('dist/.openai', {recursive: true});
await copyFile('.openai/hosting.json', 'dist/.openai/hosting.json');
await writeFile('dist/server/index.js', await readFile('src/worker.mjs', 'utf8') +
  '\nconst assets = {\n' + assets.join(',\n') + '\n};\n');

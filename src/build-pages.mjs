import { build } from 'vite';
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const version = JSON.parse(await readFile('version.json', 'utf8')).version;
const { output } = await build({
  configFile: false,
  css: { postcss: { plugins: [] } },
  publicDir: false,
  define: { __APP_VERSION__: JSON.stringify('v' + version) },
  build: {
    write: false,
    target: 'safari16',
    rolldownOptions: { input: { pages: 'src/main.tsx' } }
  }
});
await mkdir('assets', {recursive: true});
for (const item of output) {
  await writeFile(item.fileName, item.type === 'chunk' ? item.code : item.source);
}
for (const path of ['index.html', 'sw.js']) {
  let text = await readFile(path, 'utf8');
  for (const ext of ['js', 'css']) {
    const asset = output.find(item => item.fileName.endsWith('.' + ext));
    text = text.replace(new RegExp('assets/pages-[\\w-]+\\.' + ext, 'g'), asset.fileName);
  }
  await writeFile(path, text.replace(/const APP_VERSION = "v[\d.]+";/, 'const APP_VERSION = "v' + version + '";'));
}

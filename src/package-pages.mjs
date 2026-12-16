import { readFile, mkdir, copyFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const worker = await readFile('sw.js', 'utf8');
const list = JSON.parse(worker.match(/const PRECACHE = (\[[^;]+\]);/)[1]);
const version = JSON.parse(await readFile('version.json', 'utf8')).version;
const target = '../SnapCanvas-v' + version;
for (const path of [...list, 'sw.js']) {
  const destination = target + '/' + path;
  await mkdir(dirname(destination), {recursive: true});
  await copyFile(path, destination);
}
await writeFile(target + '/.nojekyll', '');

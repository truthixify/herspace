import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const dest = resolve(root, 'artifacts/demo-site');
const assets = join(dest, 'demo');
mkdirSync(assets, { recursive: true });
const copy = (src, name) => copyFileSync(resolve(here, src), join(assets, name));
execFileSync(
  'npm',
  [
    'exec',
    '--yes',
    '--package=esbuild@0.28.2',
    '--',
    'esbuild',
    'main.tsx',
    '--bundle',
    '--minify',
    '--legal-comments=eof',
    '--jsx=automatic',
    '--target=safari16,chrome110',
    '--outfile=' + join(assets, 'demo.js'),
  ],
  { cwd: here, stdio: 'inherit' },
);
for (const file of [
  'inter.woff2',
  'newsreader.woff2',
  'newsreader-italic.woff2',
  'inter-LICENSE.txt',
  'newsreader-LICENSE.txt',
])
  copy('../public/fonts/' + file, file);
copy('../public/petal.svg', 'icon.svg');
copy('style.css', 'demo.css');
copy('index.html', 'index.html');
copyFileSync(join(here, 'index.html'), join(dest, 'index.html'));
copyFileSync(join(here, 'vercel.json'), join(dest, 'vercel.json'));
const [video, poster, subtitles] = process.argv.slice(2);
if (video && poster && subtitles) {
  copy(resolve(video), 'film.mp4');
  copy(resolve(poster), 'cover.jpg');
  const text = readFileSync(resolve(subtitles), 'utf8').replace(
    /(\d\d:\d\d:\d\d),(\d{3})/g,
    '$1.$2',
  );
  writeFileSync(join(assets, 'film.vtt'), 'WEBVTT\n\n' + text);
}
for (const file of ['film.mp4', 'film.vtt', 'cover.jpg']) {
  if (!existsSync(join(assets, file)))
    throw Error('Supply the approved MP4, JPG and SRT paths on the first build.');
}
console.log('Static website at ' + dest);

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { urgentHelp, urgentHelpDetails } from '../src/domain/safety-rules.ts';

const ios = 'ios/App/App/Assets.xcassets/';
const android = 'android/app/src/main/res/';
const light = ['#f7f3ee', '#b85d43', '#3f6250'];
const dark = ['#161311', '#d97a5e', '#78a88e'];
const tinted = ['#121212', '#eeeeee', '#bcbcbc'];
const shapes = [
  [1, [32, 46], [19, 32, 22, 22, 32, 10], [42, 22, 45, 32, 32, 46]],
  [1, [28, 49], [13, 47, 8, 36, 8, 21], [18, 23, 21, 27, 22, 33], [23, 41, 28, 49]],
  [1, [36, 49], [51, 47, 56, 36, 56, 21], [46, 23, 43, 27, 42, 33], [41, 41, 36, 49]],
  [2, [15, 51], [32, 58, 49, 51], [32, 63, 15, 51]],
];
const paths = shapes.map(([color, start, ...edges]) => {
  const path =
    'M' + start + edges.map((edge) => (edge.length === 6 ? 'C' : 'Q') + edge).join('') + 'Z';
  const points = [start];
  for (const edge of edges) {
    const from = points.at(-1);
    for (let step = 1; step <= 80; step++) {
      const t = step / 80;
      let row = [...from, ...edge];
      while (row.length > 2) row = row.slice(2).map((next, i) => (1 - t) * row[i] + t * next);
      points.push(row);
    }
  }
  for (const [x, y] of points)
    assert(Math.hypot(x - 32, y - 34) < 33, 'Outside Android adaptive icon safe zone');
  return { color, path, points };
});

function save(name, content) {
  const file = resolve(name);
  if (process.argv.includes('--check')) {
    assert(
      readFileSync(file).equals(Buffer.from(content)),
      name + ' is out of date. Run make mobile-assets.',
    );
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function androidText(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');
}

save(
  android + 'values/urgent.xml',
  `<resources>
    <string name="urgent_summary" formatted="false">${androidText(urgentHelp)}</string>
    <string name="urgent_details" formatted="false">${androidText(urgentHelpDetails.join('\n\n'))}</string>
</resources>
`,
);

save(
  'ios/App/App/BundledUrgentHelp.swift',
  `enum BundledUrgentHelp {
    static let summary = ${JSON.stringify(urgentHelp)}
    static let details = [
${urgentHelpDetails.map((text) => '        ' + JSON.stringify(text) + ',').join('\n')}
    ]
}
`,
);

function word(n) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(n);
  return buffer;
}
function chunk(kind, bytes) {
  const contents = Buffer.concat([Buffer.from(kind), bytes]);
  return Buffer.concat([word(bytes.length), contents, word(crc32(contents))]);
}

// Use one sampled vector outline for all platforms. No host fonts or graphics libraries affect the pixels.
function pixels(size) {
  const scale = 4;
  const width = scale * size;
  const grid = Buffer.alloc(width * width);
  for (const { points, color } of paths) {
    for (let y = 0; y < width; y++) {
      const line = ((y + 0.5) * 64) / width;
      const cuts = [];
      for (let i = 1; i < points.length; i++) {
        const [x0, y0] = points[i - 1];
        const [x1, y1] = points[i];
        if (y0 > line !== y1 > line) {
          const x = x0 + ((x1 - x0) * (line - y0)) / (y1 - y0);
          cuts.push(Math.ceil((x * width) / 64 - 0.5));
        }
      }
      cuts.sort((a, b) => a - b);
      assert(cuts.length % 2 === 0);
      for (let index = 0; index < cuts.length; index += 2)
        grid.fill(color, y * width + cuts[index], y * width + cuts[index + 1]);
    }
  }
  return (colors, transparent = false) => {
    const palette = colors.map((color) => Buffer.from(color.slice(1), 'hex'));
    const stride = transparent ? 4 : 3;
    const header = Buffer.concat([
      word(size),
      word(size),
      Buffer.from([8, transparent ? 6 : 2, 0, 0, 0]),
    ]);
    const data = Buffer.alloc((size * stride + 1) * size);
    let offset = 0;
    for (let y = 0; y < size; y++) {
      offset++;
      for (let x = 0; x < size; x++) {
        let clay = 0,
          sage = 0;
        for (let j = 0; j < scale; j++) {
          let index = (y * scale + j) * width + x * scale;
          for (let i = 0; i < scale; i++) {
            const value = grid[index++];
            if (value === 1) clay++;
            if (value === 2) sage++;
          }
        }
        const painted = clay + sage;
        const background = transparent ? 0 : scale * scale - painted;
        for (let c = 0; c < 3; c++) {
          data[offset++] = Math.round(
            (palette[0][c] * background + palette[1][c] * clay + palette[2][c] * sage) /
              Math.max(1, background + painted),
          );
        }
        if (transparent) data[offset++] = Math.round((255 * painted) / (scale * scale));
      }
    }
    return Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(data, { level: 9 })),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  };
}

const icon = pixels(1024);
const images = [];
for (const [appearance, name, palette] of [
  ['', 'AppIcon-512@2x', light],
  ['dark', 'AppIcon-Dark', dark],
  ['tinted', 'AppIcon-Tinted', tinted],
]) {
  const filename = name + '.png';
  const item = { idiom: 'universal', platform: 'ios', size: '1024x1024', filename };
  if (appearance) item.appearances = [{ appearance: 'luminosity', value: appearance }];
  images.push(item);
  save(ios + 'AppIcon.appiconset/' + filename, icon(palette, appearance === 'dark'));
}
save(
  ios + 'AppIcon.appiconset/Contents.json',
  JSON.stringify({ images, info: { version: 1, author: 'xcode' } }, null, 2) + '\n',
);
for (const [palette, suffix] of [
  [light, ''],
  [dark, 'Dark'],
]) {
  save(
    ios + 'Splash.imageset/Petal' + suffix + '.svg',
    `<svg xmlns="http://www.w3.org/2000/svg" width="108" height="108" viewBox="0 0 64 64">
${paths.map(({ path, color }) => '  <path fill="' + palette[color] + '" d="' + path + '"/>').join('\n')}
</svg>
`,
  );
  save(
    android + 'values' + (suffix ? '-night' : '') + '/colors.xml',
    `<resources>
    <color name="canvas">${palette[0]}</color>
    <color name="clay">${palette[1]}</color>
    <color name="sage">${palette[2]}</color>
    <bool name="light_bars">${!suffix}</bool>
</resources>
`,
  );
}
for (const [density, size] of Object.entries({
  mdpi: 48,
  hdpi: 72,
  xhdpi: 96,
  xxhdpi: 144,
  xxxhdpi: 192,
})) {
  save(android + 'mipmap-' + density + '/ic_launcher.png', pixels(size)(light));
}
save(
  android + 'drawable/splash.xml',
  `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp" android:height="108dp"
    android:viewportWidth="108" android:viewportHeight="108">
    <group android:translateX="22" android:translateY="20">
${paths.map(({ color, path }) => '        <path android:fillColor="@color/' + (color === 1 ? 'clay' : 'sage') + '" android:pathData="' + path + '"/>').join('\n')}
    </group>
</vector>
`,
);
save(
  android + 'mipmap-anydpi-v26/ic_launcher.xml',
  `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/canvas"/>
    <foreground android:drawable="@drawable/splash"/>
    <monochrome android:drawable="@drawable/splash"/>
</adaptive-icon>
`,
);
console.log('HerSpace icons, appearances, launch artwork and adaptive safe zone verified.');

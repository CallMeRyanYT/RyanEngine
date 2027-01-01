// npm run icons regenerates the installed icons and the web mark from one vector.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import sharp from 'sharp';

const source = await readFile('assets/ryanengine-icon.svg', 'utf8');
const art = source.replace(/<rect id="backdrop"[^>]*\/>/, '');
const raster = (svg, size) => sharp(Buffer.from(svg)).resize(size).png().toBuffer();
await writeFile('public/favicon.svg', source);
await writeFile('app-icon.png', await raster(source, 1024));
for (const size of [16, 32, 48, 128]) {
  await writeFile('relay/extension/icon-' + size + '.png', await raster(source, size));
}
execSync('npm run tauri icon app-icon.png', { stdio: 'inherit' });

// Include native 24 and 64 px layers for Windows DPI scaling.
const sizes = [16, 24, 32, 48, 64, 256];
const layers = await Promise.all(sizes.map(n => raster(source, n)));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
layers.forEach((png, i) => {
  const p = 6 + 16 * i;
  header[p] = header[p + 1] = sizes[i] % 256;
  header.writeUInt16LE(1, p + 4);
  header.writeUInt16LE(32, p + 6);
  header.writeUInt32LE(png.length, p + 8);
  header.writeUInt32LE(offset, p + 12);
  offset += png.length;
});
await writeFile('src-tauri/icons/icon.ico', Buffer.concat([header, ...layers]));

const res = 'src-tauri/gen/android/app/src/main/res';
for (const [density, factor] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
  const folder = res + '/mipmap-' + density;
  await mkdir(folder, { recursive: true });
  const size = 48 * factor;
  const circle = Buffer.from(`<svg width="${size}" height="${size}"><circle cx="50%" cy="50%" r="50%" fill="white"/></svg>`);
  const round = await sharp(await raster(source, size)).composite([{ input: circle, blend: 'dest-in' }]).png().toBuffer();
  await writeFile(folder + '/ic_launcher.png', await raster(source, size));
  await writeFile(folder + '/ic_launcher_round.png', round);
  // Keep the aurora and star within the adaptive launcher mask.
  const pad = 18 * factor;
  await sharp(await raster(art, 72 * factor)).extend({
    top: pad, left: pad, right: pad, bottom: pad, background: '#00000000',
  }).png().toFile(folder + '/ic_launcher_foreground.png');
}
const adaptive = res + '/mipmap-anydpi-v26';
await mkdir(adaptive, { recursive: true });
for (const name of ['ic_launcher', 'ic_launcher_round']) {
  await writeFile(adaptive + '/' + name + '.xml', `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
`);
}
await writeFile(res + '/values/ic_launcher_background.xml', '<resources><color name="ic_launcher_background">#101D42</color></resources>\n');

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const iconDir = path.resolve(__dirname, '..', 'src-tauri', 'icons');
fs.mkdirSync(iconDir, { recursive: true });

// Pure-JS CRC32 & PNG encoder so Tauri icons are genuine valid RGBA PNG + ICO
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;
  const border = Math.max(1.5, size * 0.045);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const nx = x + 0.5;
      const ny = y + 0.5;

      // Signed distance to rounded rect
      const qx = Math.abs(nx - size / 2) - (size / 2 - radius);
      const qy = Math.abs(ny - size / 2) - (size / 2 - radius);
      const dist =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
        Math.min(Math.max(qx, qy), 0) -
        radius;

      if (dist > 0.5) {
        buf[idx] = 0;
        buf[idx + 1] = 0;
        buf[idx + 2] = 0;
        buf[idx + 3] = 0;
        continue;
      }

      // Background dark slate #0f172a
      let r = 15, g = 23, b = 42, a = 255;

      // Emerald inner rim
      if (dist > -border && dist <= 0) {
        r = 16; g = 185; b = 129;
      }

      // Stylized chess-board + lightning emerald emblem in normalized [0..1] coords
      const u = nx / size;
      const v = ny / size;

      // Subtle 2x2 chess check quadrant tint inside inner box
      if (u > 0.16 && u < 0.84 && v > 0.16 && v < 0.84) {
        const checker = ((u > 0.5 ? 1 : 0) + (v > 0.5 ? 1 : 0)) % 2 === 0;
        if (checker) {
          r = 24; g = 36; b = 60;
        }
      }

      // Crisp geometric knight/crown silhouette + base in emerald #10b981
      const inBase = u >= 0.27 && u <= 0.73 && v >= 0.70 && v <= 0.79;
      const inNeck = u >= 0.34 && u <= 0.65 && v >= 0.48 && v <= 0.70 && (u + (v - 0.48) * 0.25) >= 0.36;
      const inHead = u >= 0.30 && u <= 0.68 && v >= 0.25 && v <= 0.50 &&
        !((u < 0.44 && v > 0.41) || (u < 0.36 && v < 0.32));
      const inCrown = Math.hypot((u - 0.50) / 0.16, (v - 0.28) / 0.08) <= 1;

      if (inBase || inNeck || inHead || inCrown) {
        r = 16; g = 185; b = 129;
      }
      // Eye dot
      if (Math.hypot(u - 0.46, v - 0.35) < 0.032) {
        r = 15; g = 23; b = 42;
      }

      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
    }
  }
  return buf;
}

function encodeIco(pngBuffers, sizes) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(pngBuffers.length, 4);

  const dirEntries = [];
  let offset = 6 + pngBuffers.length * 16;
  for (let i = 0; i < pngBuffers.length; i++) {
    const entry = Buffer.alloc(16);
    const sz = sizes[i] >= 256 ? 0 : sizes[i];
    entry[0] = sz;
    entry[1] = sz;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(pngBuffers[i].length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += pngBuffers[i].length;
    dirEntries.push(entry);
  }
  return Buffer.concat([header, ...dirEntries, ...pngBuffers]);
}

const p32 = encodePng(32, 32, renderIconRgba(32));
const p128 = encodePng(128, 128, renderIconRgba(128));
const p256 = encodePng(256, 256, renderIconRgba(256));

fs.writeFileSync(path.join(iconDir, '32x32.png'), p32);
fs.writeFileSync(path.join(iconDir, '128x128.png'), p128);
fs.writeFileSync(path.join(iconDir, '128x128@2x.png'), p256);
fs.writeFileSync(path.join(iconDir, 'icon.png'), p256);
fs.writeFileSync(path.join(iconDir, 'icon.ico'), encodeIco([p32, p128, p256], [32, 128, 256]));
console.log('[generate-icons] Wrote Tauri RGBA PNG and ICO icons to src-tauri/icons/');

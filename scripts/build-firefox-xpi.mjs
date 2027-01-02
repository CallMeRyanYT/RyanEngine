/**
 * Build script for RyanEngine Firefox Live Sync Add-on (.xpi) and Userscript (.user.js)
 *
 * Packs `relay/firefox/manifest.json`, `background.js`, and `content.js` into a valid
 * ZIP archive (with `manifest.json` at the root) using Node built-in `zlib`, then copies
 * both `.xpi` and `.user.js` into `relay/firefox/dist/` and `public/connectors/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'relay', 'firefox');
const DIST_DIR = path.join(SRC_DIR, 'dist');
const PUBLIC_DIR = path.join(ROOT, 'public', 'connectors');

// Standard IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Create a clean, deterministic ZIP buffer (DEFLATE method 8) with entries at root.
 * @param {Array<{ name: string; data: Buffer }>} entries
 */
export function buildZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  // Fixed DOS timestamp (2027-01-02 00:00:00) for reproducible builds
  const dosTime = 0;
  const dosDate = ((2027 - 1980) << 9) | (1 << 5) | 2;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed, { level: 9 });
    const crc = crc32(uncompressed);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression method: DEFLATE
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localChunks.push(localHeader, nameBuf, compressed);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // DEFLATE
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk num
  eocd.writeUInt16LE(0, 6); // disk with CD
  eocd.writeUInt16LE(entries.length, 8); // entries on disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralDir.length, 12); // CD size
  eocd.writeUInt32LE(offset, 16); // CD offset
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

export function buildFirefoxConnectors() {
  const manifestPath = path.join(SRC_DIR, 'manifest.json');
  const bgPath = path.join(SRC_DIR, 'background.js');
  const contentPath = path.join(SRC_DIR, 'content.js');
  const userscriptPath = path.join(SRC_DIR, 'ryanengine-live-sync.user.js');

  const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  if (manifest.manifest_version !== 2) {
    throw new Error('Firefox connector manifest.json must be Manifest V2');
  }
  if (manifest?.browser_specific_settings?.gecko?.id !== 'sync@ryanengine.local') {
    throw new Error('Expected gecko.id = "sync@ryanengine.local"');
  }

  const entries = [
    { name: 'manifest.json', data: Buffer.from(manifestRaw, 'utf8') },
    { name: 'background.js', data: fs.readFileSync(bgPath) },
    { name: 'content.js', data: fs.readFileSync(contentPath) },
  ];

  const xpiBuffer = buildZipBuffer(entries);
  const userscriptBuffer = fs.readFileSync(userscriptPath);

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });

  const distXpi = path.join(DIST_DIR, 'ryanengine-firefox-sync.xpi');
  const distUserJs = path.join(DIST_DIR, 'ryanengine-live-sync.user.js');
  const publicXpi = path.join(PUBLIC_DIR, 'ryanengine-firefox-sync.xpi');
  const publicUserJs = path.join(PUBLIC_DIR, 'ryanengine-live-sync.user.js');

  fs.writeFileSync(distXpi, xpiBuffer);
  fs.writeFileSync(distUserJs, userscriptBuffer);
  fs.writeFileSync(publicXpi, xpiBuffer);
  fs.writeFileSync(publicUserJs, userscriptBuffer);

  return {
    distXpi,
    distUserJs,
    publicXpi,
    publicUserJs,
    xpiBytes: xpiBuffer.length,
    userJsBytes: userscriptBuffer.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const out = buildFirefoxConnectors();
  console.log(
    `Built Firefox XPI (${out.xpiBytes} B) -> ${out.distXpi}\n` +
      `Copied Userscript (${out.userJsBytes} B) -> ${out.publicUserJs}`
  );
}

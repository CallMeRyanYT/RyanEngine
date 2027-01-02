import fs from 'node:fs';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
// @ts-expect-error ESM build script without declaration file
import { buildFirefoxConnectors } from '../../../scripts/build-firefox-xpi.mjs';

interface ParsedZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Buffer;
}

function parseZipEntries(buf: Buffer): ParsedZipEntry[] {
  // Verify End of Central Directory (EOCD) signature
  const eocdOffset = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocdOffset).toBeGreaterThan(0);

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    expect(buf.readUInt32LE(cursor)).toBe(0x02014b50); // Central Directory File Header
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    // Read local header & extract payload
    expect(buf.readUInt32LE(localHeaderOffset)).toBe(0x04034b50);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compressedSize);
    const data =
      compressionMethod === 8 ? zlib.inflateRawSync(rawSlice) : Buffer.from(rawSlice);

    expect(data.length).toBe(uncompressedSize);
    entries.push({ name, compressionMethod, compressedSize, uncompressedSize, data });
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

describe('Firefox .xpi and Violentmonkey .user.js bundler', () => {
  it('builds a valid .xpi ZIP archive with manifest.json at the archive root', () => {
    const result = buildFirefoxConnectors();
    expect(fs.existsSync(result.distXpi)).toBe(true);
    expect(fs.existsSync(result.publicXpi)).toBe(true);
    expect(fs.existsSync(result.publicUserJs)).toBe(true);

    const xpiBuf = fs.readFileSync(result.distXpi);
    expect(xpiBuf.readUInt32LE(0)).toBe(0x04034b50); // Valid ZIP magic

    const entries = parseZipEntries(xpiBuf);
    const names = entries.map((e) => e.name);
    expect(names).toContain('manifest.json');
    expect(names).toContain('background.js');
    expect(names).toContain('content.js');
    // Ensure files are at root (no nested directory prefix)
    expect(names.every((n) => !n.includes('/'))).toBe(true);

    const manifestEntry = entries.find((e) => e.name === 'manifest.json')!;
    const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    expect(manifest.manifest_version).toBe(2);
    expect(manifest.browser_specific_settings.gecko.id).toBe('sync@ryanengine.local');
    expect(manifest.permissions).toContain('http://127.0.0.1:8765/*');

    const bgEntry = entries.find((e) => e.name === 'background.js')!;
    expect(bgEntry.data.toString('utf8')).toContain('http://127.0.0.1:8765/sync');

    const contentEntry = entries.find((e) => e.name === 'content.js')!;
    expect(contentEntry.data.toString('utf8')).toContain('wrappedJSObject');
    expect(contentEntry.data.toString('utf8')).toContain('getFEN');
  });

  it('bundles the Violentmonkey userscript with GM_xmlhttpRequest and 127.0.0.1:8765 sync', () => {
    const result = buildFirefoxConnectors();
    const scriptText = fs.readFileSync(result.publicUserJs, 'utf8');
    expect(scriptText).toContain('@grant        GM_xmlhttpRequest');
    expect(scriptText).toContain('@connect      127.0.0.1');
    expect(scriptText).toContain('http://127.0.0.1:8765/sync');
    expect(scriptText).toContain('RE: Live');
    expect(scriptText).toContain('RE: Offline');
  });
});

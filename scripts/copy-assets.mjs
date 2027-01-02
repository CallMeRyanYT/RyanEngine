import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFirefoxConnectors } from './build-firefox-xpi.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyFileSafe(src, dest) {
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function copyStockfishLiteSingle() {
  const sfPkgDir = path.join(rootDir, 'node_modules', 'stockfish');
  const outDir = path.join(rootDir, 'public', 'engines', 'stockfish');
  ensureDir(outDir);

  if (!fs.existsSync(sfPkgDir)) {
    console.warn('[copy-assets] node_modules/stockfish not found; skipping Stockfish copy.');
    return;
  }

  // Locate lite-single build in stockfish/bin or stockfish/src or root
  const candidateDirs = [
    path.join(sfPkgDir, 'bin'),
    path.join(sfPkgDir, 'src'),
    sfPkgDir,
  ].filter((d) => fs.existsSync(d));

  let jsSrc = null;
  let wasmSrc = null;

  for (const dir of candidateDirs) {
    const entries = fs.readdirSync(dir);
    for (const file of entries) {
      if (/lite-single.*\.js$/i.test(file) && !jsSrc) {
        jsSrc = path.join(dir, file);
      }
      if (/lite-single.*\.wasm$/i.test(file) && !wasmSrc) {
        wasmSrc = path.join(dir, file);
      }
    }
  }

  // Fallback: check any single-threaded wasm build if naming shifts
  if (!jsSrc || !wasmSrc) {
    for (const dir of candidateDirs) {
      const entries = fs.readdirSync(dir);
      for (const file of entries) {
        if (/single.*\.js$/i.test(file) && !jsSrc) {
          jsSrc = path.join(dir, file);
        }
        if (/single.*\.wasm$/i.test(file) && !wasmSrc) {
          wasmSrc = path.join(dir, file);
        }
      }
    }
  }

  if (!jsSrc || !wasmSrc) {
    console.warn('[copy-assets] Could not locate Stockfish lite-single JS/WASM files.');
    return;
  }

  // Copy with original basename (so relative wasm fetch inside Stockfish JS resolves)
  // AND write a small manifest so the worker knows the exact filename offline.
  const jsName = path.basename(jsSrc);
  const wasmName = path.basename(wasmSrc);
  copyFileSafe(jsSrc, path.join(outDir, jsName));
  copyFileSafe(wasmSrc, path.join(outDir, wasmName));

  // Also check if Stockfish ships any multi-part wasm chunks matching the same prefix
  const prefix = wasmName.replace(/\.wasm$/i, '');
  const srcDir = path.dirname(wasmSrc);
  for (const entry of fs.readdirSync(srcDir)) {
    if (entry.startsWith(prefix) && entry !== wasmName && entry !== jsName) {
      copyFileSafe(path.join(srcDir, entry), path.join(outDir, entry));
    }
  }

  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify({ js: jsName, wasm: wasmName }, null, 2) + '\n',
    'utf8'
  );
  console.log(`[copy-assets] Copied Stockfish lite-single: ${jsName}, ${wasmName}`);
}

function copyOnnxRuntimeWasm() {
  const ortDist = path.join(rootDir, 'node_modules', 'onnxruntime-web', 'dist');
  const outDir = path.join(rootDir, 'public', 'engines', 'ort');
  ensureDir(outDir);

  if (!fs.existsSync(ortDist)) {
    console.warn('[copy-assets] node_modules/onnxruntime-web/dist not found; skipping ORT copy.');
    return;
  }

  // Clear previous copied ORT files so unused JSEP/WebGPU artifacts don't linger in APK/EXE
  for (const existing of fs.readdirSync(outDir)) {
    fs.rmSync(path.join(outDir, existing), { force: true });
  }

  const entries = fs.readdirSync(ortDist);
  let copied = 0;
  for (const entry of entries) {
    // Copy only the pure single-threaded WASM + JS loader (skips ~29 MB WebGPU JSEP/JSPI variants)
    if (
      /^ort-wasm-simd-threaded\.(wasm|mjs|js)$/i.test(entry)
    ) {
      copyFileSafe(path.join(ortDist, entry), path.join(outDir, entry));
      copied += 1;
    }
  }
  console.log(`[copy-assets] Copied ${copied} ONNX Runtime WASM/loader asset(s) to public/engines/ort/`);
}

copyStockfishLiteSingle();
copyOnnxRuntimeWasm();
buildFirefoxConnectors();

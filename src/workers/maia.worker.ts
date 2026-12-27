/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/wasm';
import {
  Maia2OnnxPolicyModel,
  UnavailablePolicyModel,
  verifyBlackMirroringInvariants,
  type HumanPolicyResult,
  type IHumanPolicyModel,
  type ModelLoadDiagnostics,
} from '../engine';

type WorkerRequest =
  | { type: 'init'; modelUrls?: string[] }
  | { type: 'load_bytes'; bytes: ArrayBuffer; fileName: string }
  | { type: 'predict'; id: number; fen: string; selfElo: number; oppoElo: number }
  | { type: 'dispose' };

type WorkerResponse =
  | {
      type: 'ready';
      modelName: string;
      isFallback: boolean;
      warning?: string;
      diagnostics: ModelLoadDiagnostics;
    }
  | { type: 'result'; id: number; result: HumanPolicyResult }
  | { type: 'error'; id?: number; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

const DEFAULT_MODEL_CANDIDATES = [
  '/models/maia2_int8_fp16.onnx',
  '/models/maia2-rapid.fp16.onnx',
];

const ORT_WASM_URL = '/engines/ort/ort-wasm-simd-threaded.wasm';

let policyModel: IHumanPolicyModel | null = null;
let activeSession: ort.InferenceSession | undefined;
let initPromise: Promise<void> | null = null;
let cachedWasmBytes: ArrayBuffer | null = null;
let latestPredictId = 0;
let lastDiagnostics: ModelLoadDiagnostics = {
  status: 'loading',
  modelName: 'Loading Maia-2...',
  loadedFrom: null,
  modelBytes: null,
  wasmBytes: null,
  loadMs: null,
  errorDetail: null,
};

async function fetchBinaryAsset(
  relativeUrl: string,
  minBytes: number
): Promise<{ bytes: ArrayBuffer; resolvedUrl: string } | null> {
  try {
    const resolvedUrl = new URL(relativeUrl, self.location.origin).href;
    // Use default cache mode (avoid force-cache quota issues on Tauri WebView custom protocols)
    const res = await fetch(resolvedUrl);
    if (!res.ok) return null;

    // Tauri can label a valid .onnx response as text/html. Check the
    // payload itself so an HTML fallback is rejected without losing weights.
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength < minBytes) return null;
    if (new TextDecoder().decode(bytes.slice(0, 64)).trimStart().startsWith('<')) return null;

    return { bytes, resolvedUrl };
  } catch {
    return null;
  }
}

async function ensureOrtWasmConfigured(): Promise<number | null> {
  // Strictly single-threaded WASM (no SharedArrayBuffer / COOP required on WebView2 or Android WebView)
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  // IMPORTANT: Do NOT set string wasmPaths (that triggers dynamic import() of external .mjs
  // which can fail MIME checks on Tauri custom protocols). Supplying `wasmBinary` directly
  // lets onnxruntime-web/wasm use its inlined JS glue + our local offline WASM bytes!
  ort.env.wasm.wasmPaths = undefined;

  if (!cachedWasmBytes) {
    const wasmAsset = await fetchBinaryAsset(ORT_WASM_URL, 500_000);
    if (wasmAsset) {
      cachedWasmBytes = wasmAsset.bytes;
    }
  }

  if (cachedWasmBytes) {
    // Pass a fresh slice copy in case ORT transfers/detaches an ArrayBuffer internally
    ort.env.wasm.wasmBinary = cachedWasmBytes.slice(0);
    return cachedWasmBytes.byteLength;
  }
  return null;
}

async function createMaiaSessionFromBytes(
  modelBuffer: ArrayBuffer,
  sourceLabel: string
): Promise<void> {
  const startedAt = Date.now();
  const wasmBytes = await ensureOrtWasmConfigured();

  const modelBytes = new Uint8Array(modelBuffer);
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });

  const displayName = sourceLabel.includes('rapid')
    ? 'Maia-2 ONNX (rapid-fp16)'
    : sourceLabel.includes('int8')
    ? 'Maia-2 ONNX (int8-fp16)'
    : `Maia-2 ONNX (${sourceLabel})`;

  const maiaModel = new Maia2OnnxPolicyModel({
    session,
    Tensor: ort.Tensor as unknown as ConstructorParameters<typeof Maia2OnnxPolicyModel>[0]['Tensor'],
    modelName: displayName,
  });

  // Warmup White + verify Black-to-move mirroring invariant before reporting ready
  try {
    await maiaModel.warmup();
    const mirrorCheck = verifyBlackMirroringInvariants(
      'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
    );
    if (!mirrorCheck.mirrored || !mirrorCheck.allMovesRoundTrip) {
      throw new Error('Maia-2 Black-to-move mirroring self-check failed');
    }
  } catch (error) {
    await session.release().catch(() => undefined);
    throw error;
  }

  await activeSession?.release().catch(() => undefined);
  activeSession = session;
  policyModel = maiaModel;
  lastDiagnostics = {
    status: 'ready',
    modelName: maiaModel.name,
    loadedFrom: sourceLabel,
    modelBytes: modelBytes.byteLength,
    wasmBytes,
    loadMs: Date.now() - startedAt,
    errorDetail: null,
  };
}

async function initializeModel(modelUrls = DEFAULT_MODEL_CANDIDATES): Promise<void> {
  if (policyModel && !policyModel.isFallback && policyModel.isReady()) return;

  const startedAt = Date.now();
  const attempted: string[] = [];
  let lastErr: string | null = null;

  for (const candidateUrl of modelUrls) {
    attempted.push(candidateUrl);
    const fetched = await fetchBinaryAsset(candidateUrl, 1_000_000);
    if (!fetched) continue;

    try {
      await createMaiaSessionFromBytes(fetched.bytes, candidateUrl);
      return;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }

  const errorDetail = lastErr
    ? `Failed to initialize Maia-2 ONNX (${lastErr}).`
    : `No Maia-2 ONNX file found (checked ${attempted.join(', ')}).`;
  const warning = `Maia-2 ONNX missing — running Stockfish-only fallback. ${errorDetail}`;

  const fallback = new UnavailablePolicyModel(warning);
  await fallback.warmup();
  policyModel = fallback;
  lastDiagnostics = {
    status: 'fallback',
    modelName: fallback.name,
    loadedFrom: null,
    modelBytes: null,
    wasmBytes: cachedWasmBytes?.byteLength ?? null,
    loadMs: Date.now() - startedAt,
    errorDetail,
  };
}

function postReady(): void {
  const model = policyModel!;
  const response: WorkerResponse = {
    type: 'ready',
    modelName: model.name,
    isFallback: model.isFallback,
    warning:
      model.isFallback
        ? `Maia-2 ONNX missing — running Stockfish-only fallback${
            lastDiagnostics.errorDetail ? ` (${lastDiagnostics.errorDetail})` : ''
          }`
        : undefined,
    diagnostics: lastDiagnostics,
  };
  ctx.postMessage(response);
}

async function processRequest(event: MessageEvent<WorkerRequest>) {
  const msg = event.data;

  if (msg.type === 'init') {
    try {
      if (!initPromise) {
        initPromise = initializeModel(msg.modelUrls ?? DEFAULT_MODEL_CANDIDATES);
      }
      await initPromise;
      postReady();
    } catch (err) {
      initPromise = null;
      ctx.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponse);
    }
    return;
  }

  if (msg.type === 'load_bytes') {
    try {
      await createMaiaSessionFromBytes(msg.bytes, msg.fileName || 'local-file.onnx');
      initPromise = Promise.resolve();
      postReady();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // Keep the working model when the replacement cannot be opened.
      ctx.postMessage({ type: 'error', message: detail } satisfies WorkerResponse);
    }
    return;
  }

  if (msg.type === 'predict') {
    if (msg.id < latestPredictId) {
      // Drop superseded inference queued during rapid blitz moves without blocking WASM!
      ctx.postMessage({
        type: 'error',
        id: msg.id,
        message: 'Superseded',
      } satisfies WorkerResponse);
      return;
    }
    try {
      if (!policyModel) {
        if (!initPromise) initPromise = initializeModel();
        await initPromise;
      }
      if (msg.id < latestPredictId) {
        ctx.postMessage({
          type: 'error',
          id: msg.id,
          message: 'Superseded',
        } satisfies WorkerResponse);
        return;
      }
      const result = await policyModel!.predict(msg.fen, msg.selfElo, msg.oppoElo);
      ctx.postMessage({
        type: 'result',
        id: msg.id,
        result,
      } satisfies WorkerResponse);
    } catch (err) {
      ctx.postMessage({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponse);
    }
    return;
  }

  if (msg.type === 'dispose') {
    await activeSession?.release().catch(() => undefined);
    policyModel = null;
    initPromise = null;
    cachedWasmBytes = null;
    ctx.close();
  }
}

// Inference and model replacement must never overlap on the same WASM session.
let work = Promise.resolve();
ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  if (event.data?.type === 'predict' && event.data.id > latestPredictId) {
    latestPredictId = event.data.id;
  }
  work = work.then(() => processRequest(event)).catch(error => {
    ctx.postMessage({ type: 'error', message: String(error) } satisfies WorkerResponse);
  });
};

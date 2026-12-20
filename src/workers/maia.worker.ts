/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/wasm';
import {
  HeuristicFallbackPolicyModel,
  Maia2OnnxPolicyModel,
  type HumanPolicyResult,
  type IHumanPolicyModel,
} from '../engine';

type WorkerRequest =
  | { type: 'init'; modelUrl?: string }
  | { type: 'predict'; id: number; fen: string; selfElo: number; oppoElo: number }
  | { type: 'dispose' };

type WorkerResponse =
  | {
      type: 'ready';
      modelName: string;
      isFallback: boolean;
      warning?: string;
    }
  | { type: 'result'; id: number; result: HumanPolicyResult }
  | { type: 'error'; id?: number; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let policyModel: IHumanPolicyModel | null = null;
let initPromise: Promise<void> | null = null;
let warningMsg: string | undefined;

async function fetchOfflineModelBytes(modelUrl: string): Promise<Uint8Array | null> {
  try {
    const resolved = new URL(modelUrl, self.location.origin).href;
    const res = await fetch(resolved, { cache: 'force-cache' });
    if (!res.ok) return null;

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    // Vite dev server SPA fallback returns index.html with HTTP 200 when a file does not exist
    if (contentType.includes('text/html')) return null;

    const buffer = await res.arrayBuffer();
    // Real quantized Maia-2 int8-fp16 ONNX is ~27.4 MB; reject tiny placeholder/error payloads
    if (buffer.byteLength < 100_000) return null;

    return new Uint8Array(buffer);
  } catch {
    return null;
  }
}

async function initializeModel(modelUrl = '/models/maia2_int8_fp16.onnx'): Promise<void> {
  if (policyModel && policyModel.isReady()) return;

  // Strictly single-threaded WASM with 100% offline local paths (no SharedArrayBuffer / COOP)
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = new URL('/engines/ort/', self.location.origin).href;

  const modelBytes = await fetchOfflineModelBytes(modelUrl);
  if (modelBytes) {
    try {
      const session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
      });

      const maiaModel = new Maia2OnnxPolicyModel({
        session,
        Tensor: ort.Tensor as unknown as ConstructorParameters<typeof Maia2OnnxPolicyModel>[0]['Tensor'],
        modelName: 'Maia-2 ONNX (int8-fp16)',
      });
      await maiaModel.warmup();
      policyModel = maiaModel;
      warningMsg = undefined;
      return;
    } catch (err) {
      warningMsg = `Failed to load Maia-2 ONNX session (${err instanceof Error ? err.message : String(err)}). Using fallback policy.`;
    }
  } else {
    warningMsg =
      'maia2_int8_fp16.onnx not found in public/models/. Running Stockfish + fallback policy until model is added (see README).';
  }

  const fallback = new HeuristicFallbackPolicyModel();
  await fallback.warmup();
  policyModel = fallback;
}

ctx.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'init') {
    try {
      if (!initPromise) {
        initPromise = initializeModel(msg.modelUrl);
      }
      await initPromise;
      const model = policyModel!;
      const response: WorkerResponse = {
        type: 'ready',
        modelName: model.name,
        isFallback: model.isFallback,
        warning: warningMsg,
      };
      ctx.postMessage(response);
    } catch (err) {
      initPromise = null;
      ctx.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponse);
    }
    return;
  }

  if (msg.type === 'predict') {
    try {
      if (!policyModel) {
        if (!initPromise) initPromise = initializeModel();
        await initPromise;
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
    policyModel = null;
    initPromise = null;
    ctx.close();
  }
};

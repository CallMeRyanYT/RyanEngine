import { afterEach, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('onnxruntime-web/wasm', () => ({
  env: { wasm: {} },
  InferenceSession: { create },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  create.mockReset();
});

it.each([false, true])('checks Tauri response bytes even when the MIME type is text/html (HTML=%s)', async (html) => {
  const worker = {
    location: { origin: 'http://tauri.localhost' },
    postMessage: vi.fn(),
    onmessage: null as null | ((event: { data: unknown }) => Promise<void>),
  };
  const model = new Uint8Array(1_100_000);
  model.set(html ? new TextEncoder().encode(' <!doctype html>') : [8, 8, 18, 13]);
  vi.stubGlobal('self', worker);
  vi.stubGlobal('fetch', async (url: string) => new Response(
    url.endsWith('.onnx') ? model : new Uint8Array(600_000),
    { headers: { 'content-type': 'text/html' } }
  ));
  // Stop at the inference boundary. The engine suite tests the real weights.
  create.mockRejectedValue(new Error('Reached ONNX Runtime'));
  await import('../../workers/maia.worker');
  await worker.onmessage!({ data: { type: 'init', modelUrls: ['/models/test.onnx'] } });
  expect(create).toHaveBeenCalledTimes(html ? 0 : 1);
  expect(worker.postMessage).toHaveBeenCalledOnce();
});

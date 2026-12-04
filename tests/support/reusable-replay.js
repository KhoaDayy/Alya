import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after } from 'node:test';
import { Worker } from 'node:worker_threads';

let worker;
let running = false;

after(async () => { await worker?.terminate(); });

// One worker per test file. Only the loaded modules are reused: the worker
// receives a structured clone and runReplay opens a fresh SQLite DB each time.
export async function replayInTestWorker({ id, input, state, adapters }, signal, chatGuidance) {
  signal?.throwIfAborted();
  assert.equal(running, false, 'The reusable replay worker runs one fixture at a time');
  worker ??= new Worker(new URL('./reusable-replay-worker.js', import.meta.url), { env: {}, execArgv: [] });
  running = true;
  const listeners = new AbortController();
  const eventSignal = signal ? AbortSignal.any([signal, listeners.signal]) : listeners.signal;
  try {
    worker.postMessage({ id, input, state, adapters, chatGuidance });
    const response = Promise.race([
      once(worker, 'message', { signal: eventSignal }).then(([reply]) => reply),
      once(worker, 'exit', { signal: eventSignal }).then(([code]) => {
        throw new Error(`Replay ${id} worker exited with code ${code} before returning a result`);
      }),
    ]);
    const { result, error } = await response;
    if (error) throw error;
    return result;
  } catch (error) {
    if (signal?.aborted) {
      await worker.terminate();
      worker = undefined;
      throw signal.reason;
    }
    throw error;
  } finally {
    listeners.abort();
    running = false;
  }
}

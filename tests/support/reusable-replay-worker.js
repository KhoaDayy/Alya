import { parentPort } from 'node:worker_threads';
import { runReplay } from '../../dist/harness/replay-worker.js';

// The production worker exits after one replay. Restore its fixture-specific
// transport between calls here, and keep unexpected traffic offline.
const offlineFetch = async () => { throw new Error('No replay fixture is active'); };
globalThis.fetch = offlineFetch;

parentPort.on('message', async fixture => {
  let reply;
  try {
    reply = { result: await runReplay(fixture) };
  } catch (error) {
    reply = { error };
  } finally {
    globalThis.fetch = offlineFetch;
  }
  parentPort.postMessage(reply);
});

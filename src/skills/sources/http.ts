import { setTimeout as sleep } from 'node:timers/promises';
import { decodePackageText } from '../package-manifest.js';

export type SkillSourceOptions = {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
};

export class SkillSourceHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) {
    super(`Skill source returned HTTP ${status}`);
    this.name = 'SkillSourceHttpError';
  }
}

type RequestPolicy = {
  readonly hosts: readonly string[];
  readonly maxBytes: number;
  readonly accept: string;
};
const redirects = new Set([301, 302, 303, 307, 308]);
const retriable = new Set([429, 500, 502, 503, 504]);

function checkUrl(url: URL, hosts: readonly string[]): void {
  if (url.protocol !== 'https:' || !hosts.includes(url.hostname) ||
    url.port || url.username || url.password || url.hash) {
    throw new Error('Skill source URL violates HTTPS host policy');
  }
}

function retryDelay(value: string | null): number | undefined {
  if (value === null) return;
  if (/^[0-9]+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
}

function withDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function readBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (!response.body) throw new Error('Empty skill source response');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body.cancel().catch(() => {});
    throw new Error('Skill source response exceeds byte limit');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await withDeadline(reader.read(), signal);
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Skill source response exceeds byte limit');
      if (value.byteLength) chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function createSkillSourceClient(options: SkillSourceOptions = {}) {
  const fetchSource = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new Error('Invalid skill source timeout');
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);

  async function get(initialUrl: URL, policy: RequestPolicy): Promise<{ bytes: Buffer; headers: Headers }> {
    let url = initialUrl;
    let redirectCount = 0;
    let retries = 0;
    for (;;) {
      checkUrl(url, policy.hosts);
      signal.throwIfAborted();
      const response = await withDeadline(fetchSource(url, {
        signal,
        redirect: 'manual',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Accept: policy.accept },
      }), signal);
      if (response.url) checkUrl(new URL(response.url), policy.hosts);
      if (response.status === 200) {
        return { bytes: await readBody(response, policy.maxBytes, signal), headers: response.headers };
      }
      void response.body?.cancel().catch(() => {});

      if (redirects.has(response.status)) {
        const location = response.headers.get('location');
        if (!location || ++redirectCount > 3) throw new Error('Invalid or excessive skill source redirects');
        url = new URL(location, url);
        continue;
      }

      const retryAfterMs = retryDelay(response.headers.get('retry-after'));
      const delay = retryAfterMs ?? 100 * (retries + 1);
      if (!retriable.has(response.status) || retries >= 2 || Date.now() + delay >= deadline) {
        throw new SkillSourceHttpError(response.status, retryAfterMs);
      }
      retries++;
      if (delay) await sleep(delay, undefined, { signal });
    }
  }

  return {
    get,
    async request(url: URL, policy: RequestPolicy): Promise<Buffer> {
      return (await get(url, policy)).bytes;
    },
    async json(url: URL, policy: RequestPolicy): Promise<unknown> {
      return JSON.parse(decodePackageText((await get(url, policy)).bytes).replace(/^\uFEFF/, ''));
    },
  };
}

export type SkillSourceClient = ReturnType<typeof createSkillSourceClient>;

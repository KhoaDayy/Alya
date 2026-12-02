export class TurnInterrupted extends Error {
  constructor(readonly code: 'timeout' | 'cancelled') {
    super(code);
  }
}

export async function withinDeadline<T>(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent?.aborted) throw new TurnInterrupted('cancelled');
  if (timeoutMs <= 0) throw new TurnInterrupted('timeout');

  const deadline = new AbortController();
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), Math.ceil(timeoutMs));
  let onAbort: () => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new TurnInterrupted(parent?.aborted ? 'cancelled' : 'timeout'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([interrupted, run(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

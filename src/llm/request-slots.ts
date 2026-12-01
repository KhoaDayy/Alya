const waiting: Array<() => void> = [];
let activeRequests = 0;

async function acquireSlot(): Promise<void> {
  if (activeRequests < 2) {
    activeRequests++;
    return;
  }
  await new Promise<void>(resolve => waiting.push(resolve));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else activeRequests--;
}

export async function withAiSlot<T>(run: () => Promise<T>): Promise<T> {
  await acquireSlot();
  try {
    return await run();
  } finally {
    releaseSlot();
  }
}

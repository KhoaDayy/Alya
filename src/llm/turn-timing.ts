import { AsyncLocalStorage } from 'node:async_hooks';

export type TurnStage = {
  readonly stage: string;
  /** Milliseconds from the turn start (gateway receipt). */
  readonly startMs: number;
  readonly durationMs: number;
  readonly detail?: string;
};

export type TurnTimer = ReturnType<typeof createTurnTimer>;

/** Collects per-stage timings for one chat turn. Times are relative to when the gateway delivered the message. */
export function createTurnTimer(receivedAt = performance.now(), now = () => performance.now()) {
  const stages: TurnStage[] = [];
  const at = () => Math.round(now() - receivedAt);
  return {
    receivedAt,
    stages,
    elapsed: at,
    mark(stage: string, startedAt: number, endedAt = now(), detail?: string) {
      stages.push({ stage, startMs: Math.round(startedAt - receivedAt), durationMs: Math.max(0, Math.round(endedAt - startedAt)), detail });
    },
    async time<T>(stage: string, run: () => Promise<T> | T, detail?: string): Promise<T> {
      const started = now();
      try {
        return await run();
      } finally {
        this.mark(stage, started, now(), detail);
      }
    },
  };
}

const current = new AsyncLocalStorage<TurnTimer>();

/** Run work with a timer that nested AI calls report into. */
export function withTurnTimer<T>(timer: TurnTimer, run: () => T): T {
  return current.run(timer, run);
}

export function currentTurnTimer(): TurnTimer | undefined {
  return current.getStore();
}

// Event-loop stalls delay gateway events and every await. Sample them so a slow turn can be attributed.
const lagSamples: { at: number; lagMs: number }[] = [];
let sampler: NodeJS.Timeout | undefined;

export function startLoopLagSampler(intervalMs = 100) {
  if (sampler) return;
  let expected = performance.now() + intervalMs;
  sampler = setInterval(() => {
    const at = performance.now();
    const lagMs = Math.max(0, Math.round(at - expected));
    expected = at + intervalMs;
    if (lagMs >= 50) {
      lagSamples.push({ at, lagMs });
      if (lagSamples.length > 600) lagSamples.splice(0, lagSamples.length - 600);
    }
  }, intervalMs);
  sampler.unref();
}

export function stopLoopLagSampler() {
  clearInterval(sampler);
  sampler = undefined;
}

/** The longest event-loop stall seen between two performance.now() timestamps. */
export function maxLoopLag(from: number, to = performance.now()): number {
  return lagSamples.reduce((max, sample) => sample.at >= from && sample.at <= to + 1_000 ? Math.max(max, sample.lagMs) : max, 0);
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { currentTurnTimer } from './turn-timing.js';

type Priority = 'interactive' | 'background';
type Waiter = { priority: Priority; resolve: () => void };

const background = new AsyncLocalStorage<true>();
const waiting: Waiter[] = [];
const active = { interactive: 0, background: 0 };

function configuredLimit(): number {
  const value = Number(process.env.AI_MAX_CONCURRENT_REQUESTS);
  return Number.isInteger(value) && value >= 1 && value <= 32 ? value : 4;
}

/** Background work such as memory review and heartbeat reports never takes more than one slot. */
const backgroundLimit = 1;

function canStart(priority: Priority): boolean {
  const total = active.interactive + active.background;
  if (total >= configuredLimit()) return false;
  if (priority === 'interactive') return true;
  // Chat turns waiting for a slot go first.
  return active.background < backgroundLimit && !waiting.some(waiter => waiter.priority === 'interactive');
}

function drain(): void {
  for (const priority of ['interactive', 'background'] as const) {
    for (let index = 0; index < waiting.length;) {
      const waiter = waiting[index]!;
      if (waiter.priority !== priority || !canStart(priority === 'background' ? 'background' : 'interactive')) {
        index++;
        continue;
      }
      waiting.splice(index, 1);
      active[priority]++;
      waiter.resolve();
    }
  }
}

async function acquireSlot(priority: Priority): Promise<void> {
  if (canStart(priority) && !waiting.some(waiter => waiter.priority === priority)) {
    active[priority]++;
    return;
  }
  await new Promise<void>(resolve => waiting.push({ priority, resolve }));
}

function releaseSlot(priority: Priority): void {
  active[priority]--;
  drain();
}

/** Mark AI requests made by run as background work that yields to chat turns. */
export function runInBackground<T>(run: () => T): T {
  return background.run(true, run);
}

export async function withAiSlot<T>(run: () => Promise<T>, label = 'ai'): Promise<T> {
  const priority: Priority = background.getStore() ? 'background' : 'interactive';
  const started = performance.now();
  await acquireSlot(priority);
  const waited = performance.now() - started;
  if (waited >= 1) currentTurnTimer()?.mark(`slot_wait:${label}`, started);
  try {
    return await run();
  } finally {
    releaseSlot(priority);
  }
}

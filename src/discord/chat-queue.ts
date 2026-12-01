import { errorSummary } from '../logging.js';

const parallelLimit = 2;
const pendingLimit = 20;
const cooldownMs = 5_000;

type Task = () => Promise<void>;

export function createChatQueue(now = () => performance.now()) {
  const pending: Task[] = [];
  const active = new Set<Promise<void>>();
  const cooldowns = new Map<string, number>();
  let closed = false;

  function start(task: Task): void {
    const job = Promise.resolve().then(task).catch((error: unknown) => {
      console.error('Lỗi xử lý lượt chat Alya:', errorSummary(error));
    }).finally(() => {
      active.delete(job);
      const next = pending.shift();
      if (next) start(next);
    });
    active.add(job);
  }

  return {
    submit(userId: string, task: Task): boolean {
      if (closed || pending.length >= pendingLimit) return false;
      const timestamp = now();
      for (const [id, expiry] of cooldowns) {
        if (expiry > timestamp) break;
        cooldowns.delete(id);
      }
      if (cooldowns.has(userId)) return false;
      cooldowns.set(userId, timestamp + cooldownMs);
      if (active.size < parallelLimit) start(task);
      else pending.push(task);
      return true;
    },
    async close(): Promise<void> {
      closed = true;
      pending.length = 0;
      await Promise.all(active);
    },
  };
}

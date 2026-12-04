import { errorSummary } from '../logging.js';

const parallelLimit = 2;
const pendingLimit = 20;
const cooldownMs = 5_000;

type Task = () => Promise<void>;
type ChatTurn = {
  userId: string;
  channelId: string;
  messageId: string;
  replyToAlyaId?: string;
};
type Cooldown = Pick<ChatTurn, 'channelId' | 'messageId'> & { until: number };

export function createChatQueue(now = () => performance.now()) {
  const pending: { task: Task; onCancel?: () => void }[] = [];
  const active = new Set<Promise<void>>();
  const cooldowns = new Map<string, Cooldown>();
  let closed = false;

  function start(task: Task): void {
    const job = Promise.resolve().then(task).catch((error: unknown) => {
      console.error('Lỗi xử lý lượt chat Alya:', errorSummary(error));
    }).finally(() => {
      active.delete(job);
      const next = pending.shift();
      if (next) start(next.task);
    });
    active.add(job);
  }

  return {
    submit({ userId, channelId, messageId, replyToAlyaId }: ChatTurn, task: Task, onCancel?: () => void): boolean {
      if (closed || pending.length >= pendingLimit) return false;
      const timestamp = now();
      for (const [id, { until }] of cooldowns) {
        if (until > timestamp) break;
        cooldowns.delete(id);
      }
      const previous = cooldowns.get(userId);
      if (previous) {
        // Only a reply to a new Alya message in this conversation can advance the turn.
        if (channelId !== previous.channelId || !replyToAlyaId || BigInt(replyToAlyaId) <= BigInt(previous.messageId)) return false;
        cooldowns.delete(userId);
      }
      cooldowns.set(userId, { channelId, messageId, until: timestamp + cooldownMs });
      if (active.size < parallelLimit) start(task);
      else pending.push({ task, onCancel });
      return true;
    },
    async close(): Promise<void> {
      closed = true;
      for (const { onCancel } of pending.splice(0)) onCancel?.();
      await Promise.all(active);
    },
  };
}

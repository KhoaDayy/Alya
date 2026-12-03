import type Database from 'better-sqlite3';
import type { CompletionUsage } from 'openai/resources/completions';
import { createUsageRepository } from '../db/usage-ledger.js';
import { deepInfraChatRoute, monthlyLimitPicos, priceChatUsage, rateForRoute, reserveAtRate } from './pricing.js';
import { toolRate } from './tool-pricing.js';
import type { ToolKind } from './tool-pricing.js';

const monthFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
});
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short' });

export function createUsageLedger(db: Database.Database, now = () => new Date()) {
  const repository = createUsageRepository(db);
  function summary(timestamp = now()) {
    const month = monthFormat.format(timestamp);
    const totals = repository.totals(month);
    if (!totals) throw new Error('Usage totals missing');
    return { month, ...totals, limit: monthlyLimitPicos };
  }

  function reserveCost(timestamp: Date, guildId: string | null, userId: string | null, route: string, cost: number) {
    const { month, spent, reserved, unpriced } = summary(timestamp);
    if (unpriced > 0) return { status: 'unpriced' as const };
    if (spent + reserved + cost > monthlyLimitPicos) return { status: 'limit' as const };
    const id = repository.reserve(month, timestamp.getTime(), guildId, userId, route, cost);
    return { status: 'reserved' as const, id };
  }
  const reserveChat = repository.immediate((guildId: string | null, userId: string | null, route: string = deepInfraChatRoute,
    maxOutputTokens?: number) => {
    const rate = rateForRoute(route);
    if (!rate) return { status: 'unpriced' as const };
    const output = maxOutputTokens ?? rate.maxOutputTokens;
    if (!Number.isSafeInteger(output) || output < 0 || output > rate.maxOutputTokens) return { status: 'unpriced' as const };
    return reserveCost(now(), guildId, userId, route, reserveAtRate(rate, output));
  });
  const reserveTool = repository.immediate((guildId: string, userId: string, kind: ToolKind, model: string) => {
    const cost = toolRate(kind, model);
    if (cost === undefined) return { status: 'unpriced' as const };
    const timestamp = now();
    const day = dayFormat.format(timestamp);
    const bucket = kind === 'image' ? 'image' : 'web';
    if (repository.toolUses(day, userId, bucket) >= (bucket === 'image' ? 5 : 20)) return { status: 'limit' as const };
    const held = reserveCost(timestamp, guildId, userId, `${kind}:${model}`, cost);
    if (held.status === 'reserved') repository.useTool(day, userId, bucket);
    return held;
  });

  return {
    summary,
    reserveChat,
    reserveTool,
    settleTool(id: number | bigint, cost: number) {
      const pending = repository.reservation(id);
      if (!pending) return 'settled';
      if (!Number.isSafeInteger(cost) || cost < 0 || cost > pending.cost) {
        repository.markUnpriced(id, pending.model);
        return 'unpriced';
      }
      repository.settleTool(id, cost);
      return 'settled';
    },
    settleChat(id: number | bigint, model: string | undefined, usage: CompletionUsage | undefined) {
      const pending = repository.reservation(id);
      if (!pending) return 'settled';
      const rate = rateForRoute(pending.model ?? deepInfraChatRoute);
      if (!rate || typeof model !== 'string' || !rate.responses.includes(model.toLowerCase())) {
        repository.markUnpriced(id, typeof model === 'string' ? model : null);
        return 'unpriced';
      }
      const bill = priceChatUsage(usage, rate);
      if (bill === 'unpriced' || (bill && bill.cost > pending.cost)) {
        repository.markUnpriced(id, model);
        return 'unpriced';
      }
      if (!bill) {
        return 'reserved';
      }
      repository.settleChat(id, model, bill);
      return 'settled';
    },
  };
}

export type UsageLedger = ReturnType<typeof createUsageLedger>;

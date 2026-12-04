import type Database from 'better-sqlite3';
import type { CompletionUsage } from 'openai/resources/completions';
import { createUsageRepository } from '../db/usage-ledger.js';
import { chatTokens, deepInfraChatRoute, internalChatOutputTokens, priceChatUsage, rateForRoute, reserveAtRate } from './pricing.js';
import { toolReservationPicos } from './tool-pricing.js';
import type { ToolKind, WebRouteKind } from './tool-pricing.js';

function chatBill(route: string, model: string | undefined, usage: CompletionUsage | undefined) {
  const rate = rateForRoute(route);
  if (!rate || typeof model !== 'string' || !rate.responses.includes(model.toLowerCase())) return 'unpriced';
  const bill = priceChatUsage(usage, rate);
  return bill && bill !== 'unpriced' ? { ...bill, model } : bill;
}

const monthFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
});
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short' });

export function createUsageLedger(db: Database.Database, now = () => new Date(), limit: number | null = null) {
  const repository = createUsageRepository(db);
  function summary(timestamp = now()) {
    const month = monthFormat.format(timestamp);
    const totals = repository.totals(month);
    if (!totals) throw new Error('Usage totals missing');
    return { month, ...totals, limit };
  }

  function reserveCost(timestamp: Date, guildId: string | null, userId: string | null, route: string, cost?: number) {
    const month = monthFormat.format(timestamp);
    if (limit !== null && cost !== undefined) {
      const { spent, reserved } = summary(timestamp);
      if (cost > limit - spent - reserved) return { status: 'limit' as const };
    }
    const id = repository.reserve(month, timestamp.getTime(), guildId, userId, route, cost ?? 0);
    return { status: 'reserved' as const, id };
  }
  const reserveChat = repository.immediate((guildId: string | null, userId: string | null, route: string = deepInfraChatRoute,
    maxOutputTokens?: number) => {
    const rate = rateForRoute(route);
    const output = maxOutputTokens ?? rate?.maxOutputTokens ?? 0;
    const cost = rate && Number.isSafeInteger(output) && output >= 0 && output <= rate.maxOutputTokens
      ? reserveAtRate(rate, output) : undefined;
    return reserveCost(now(), guildId, userId, route, cost);
  });
  const reserveTool = repository.immediate((guildId: string, userId: string, kind: ToolKind, model: string, fallbackPicos?: number, routeKind?: WebRouteKind) => {
    const cost = toolReservationPicos(kind, model, fallbackPicos, routeKind);
    const timestamp = now();
    const day = dayFormat.format(timestamp);
    const bucket = kind === 'image' ? 'image' : 'web';
    if (repository.toolUses(day, userId, bucket) >= (bucket === 'image' ? 5 : 20)) return { status: 'limit' as const };
    const held = reserveCost(timestamp, guildId, userId, `${kind}:${model}`, cost);
    if (held.status !== 'reserved') return held;
    repository.useTool(day, userId, bucket);
    return { ...held, cost };
  });

  return {
    summary,
    reserveChat,
    settleChatEstimate: repository.settleEstimate,
    reserveTool,
    settleTool(id: number | bigint, cost: number | undefined) {
      const pending = repository.reservation(id);
      if (!pending) return 'settled';
      if (cost === undefined || !Number.isSafeInteger(cost) || cost < 0) {
        repository.markUnpriced(id, pending.model);
        return 'unpriced';
      }
      repository.settleTool(id, cost);
      return 'settled';
    },
    settleChat(id: number | bigint, model: string | undefined, usage: CompletionUsage | undefined) {
      const pending = repository.reservation(id);
      if (!pending) return 'settled';
      const bill = chatBill(pending.model ?? deepInfraChatRoute, model, usage);
      if (bill === 'unpriced') {
        repository.markUnpriced(id, typeof model === 'string' ? model : pending.model, chatTokens(usage));
        return 'unpriced';
      }
      if (!bill) {
        return 'reserved';
      }
      repository.settleChat(id, bill.model, bill);
      return 'settled';
    },
  };
}

export type UsageLedger = ReturnType<typeof createUsageLedger>;

const harnessRequestLimit = 344;
type HarnessUsageStatus = 'reserved' | 'settled' | 'missing-usage' | 'unpriced';
type HarnessTotals = { spent: number; reserved: number; requests: number; missingUsage: number; unpriced: number };

/** Open a single run's ledger on its dedicated lab database. Amounts are in pico-USD. */
export function createHarnessUsageLedger(db: Database.Database, limit: number | null, now = () => new Date()) {
  if (limit !== null && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error('Invalid harness budget cap');
  db.exec(`
    CREATE TABLE IF NOT EXISTS harness_budget (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      limit_picos INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS harness_usage (
      id INTEGER PRIMARY KEY,
      created_at INTEGER NOT NULL,
      route TEXT NOT NULL,
      model TEXT,
      status TEXT NOT NULL,
      cost_picos INTEGER NOT NULL,
      prompt_tokens INTEGER,
      cached_tokens INTEGER,
      completion_tokens INTEGER
    );
  `);
  // The original table requires an integer. Zero represents no dollar cap.
  const savedLimit = limit ?? 0;
  db.prepare('INSERT OR IGNORE INTO harness_budget VALUES (1, ?)').run(savedLimit);
  const config = db.prepare<[], { limit_picos: number }>('SELECT limit_picos FROM harness_budget WHERE id = 1').get();
  if (config?.limit_picos !== savedLimit) throw new Error('Harness budget cap differs from the saved run');

  const totals = db.prepare<[], HarnessTotals>(`
    SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN cost_picos END), 0) AS spent,
           COALESCE(SUM(CASE WHEN status != 'settled' THEN cost_picos END), 0) AS reserved,
           COUNT(*) AS requests,
           COUNT(CASE WHEN status = 'missing-usage' THEN 1 END) AS missingUsage,
           COUNT(CASE WHEN status = 'unpriced' THEN 1 END) AS unpriced
    FROM harness_usage
  `);
  const insert = db.prepare("INSERT INTO harness_usage (created_at, route, status, cost_picos) VALUES (?, ?, 'reserved', ?)");
  const get = db.prepare<[number | bigint], { route: string; status: HarnessUsageStatus }>(
    'SELECT route, status FROM harness_usage WHERE id = ?',
  );
  const fail = db.prepare('UPDATE harness_usage SET status = ?, model = ? WHERE id = ?');
  const settle = db.prepare(`
    UPDATE harness_usage SET status = 'settled', cost_picos = ?, model = ?,
                             prompt_tokens = ?, cached_tokens = ?, completion_tokens = ? WHERE id = ?
  `);

  function summary() {
    return { ...totals.get()!, limit, requestLimit: harnessRequestLimit };
  }

  return {
    summary,
    reserveChat: db.transaction((route: string) => {
      const rate = rateForRoute(route);
      const { spent, reserved, requests, missingUsage, unpriced } = summary();
      if (!rate || unpriced) return { status: 'unpriced' as const };
      if (missingUsage) return { status: 'missing-usage' as const };
      const cost = reserveAtRate(rate, internalChatOutputTokens);
      if ((limit !== null && cost > limit - spent - reserved) || requests >= harnessRequestLimit) return { status: 'limit' as const };
      const id = insert.run(now().getTime(), route, cost).lastInsertRowid;
      return { status: 'reserved' as const, id };
    }).immediate,
    settleChat: db.transaction((id: number | bigint, model: string | undefined, usage: CompletionUsage | undefined) => {
      const row = get.get(id);
      if (!row) throw new Error('Harness model reservation does not exist');
      if (row.status !== 'reserved') return row.status;
      const bill = chatBill(row.route, model, usage);
      if (!bill || bill === 'unpriced' || bill.output > internalChatOutputTokens) {
        const status = bill ? 'unpriced' : 'missing-usage';
        fail.run(status, typeof model === 'string' ? model : null, id);
        return status;
      }
      settle.run(bill.cost, bill.model, bill.input, bill.cached, bill.output, id);
      return 'settled';
    }).immediate,
  };
}

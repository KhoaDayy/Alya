import type Database from 'better-sqlite3';
import type { CompletionUsage } from 'openai/resources/completions';
import { deepInfraChatRoute, monthlyLimitPicos, priceChatUsage, rateForRoute, reserveAtRate } from './pricing.js';
import { toolRate } from './tool-pricing.js';
import type { ToolKind } from './tool-pricing.js';

const monthFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
});
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short' });

type MonthlyTotals = {
  spent: number;
  reserved: number;
  unpriced: number;
};

export function createUsageLedger(db: Database.Database, now = () => new Date()) {
  const sumMonth = db.prepare<[string], MonthlyTotals>(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'settled' THEN cost_picos ELSE 0 END), 0) AS spent,
      COALESCE(SUM(CASE WHEN status != 'settled' THEN cost_picos ELSE 0 END), 0) AS reserved,
      COUNT(CASE WHEN status = 'unpriced' THEN 1 END) AS unpriced
    FROM usage_ledger WHERE month = ?
  `);
  const reserve = db.prepare(`
    INSERT INTO usage_ledger (month, created_at, guild_id, user_id, model, status, cost_picos)
    VALUES (?, ?, ?, ?, ?, 'reserved', ?)
  `);
  const reservation = db.prepare<[number | bigint], { model: string | null; cost: number }>(`
    SELECT model, cost_picos AS cost FROM usage_ledger WHERE id = ? AND status = 'reserved'
  `);
  const settle = db.prepare(`
    UPDATE usage_ledger
    SET model = ?, prompt_tokens = ?, cached_prompt_tokens = ?, completion_tokens = ?,
        cost_picos = ?, status = 'settled'
    WHERE id = ? AND status = 'reserved'
  `);
  const setUnpriced = db.prepare(`
    UPDATE usage_ledger SET model = ?, status = 'unpriced' WHERE id = ? AND status = 'reserved'
  `);
  const toolUsage = db.prepare<[string, string, string], { used: number }>(`
    SELECT used FROM user_quotas_daily WHERE day=? AND user_id=? AND kind=?
  `);
  const takeUse = db.prepare(`
    INSERT INTO user_quotas_daily (day, user_id, kind, used) VALUES (?, ?, ?, 1)
    ON CONFLICT (day, user_id, kind) DO UPDATE SET used=used+1
  `);
  const settleToolCost = db.prepare("UPDATE usage_ledger SET cost_picos=?, status='settled' WHERE id=? AND status='reserved'");
  function summary(timestamp = now()) {
    const month = monthFormat.format(timestamp);
    const totals = sumMonth.get(month);
    if (!totals) throw new Error('Usage totals missing');
    return { month, ...totals, limit: monthlyLimitPicos };
  }

  function reserveCost(timestamp: Date, guildId: string | null, userId: string | null, route: string, cost: number) {
    const { month, spent, reserved, unpriced } = summary(timestamp);
    if (unpriced > 0) return { status: 'unpriced' as const };
    if (spent + reserved + cost > monthlyLimitPicos) return { status: 'limit' as const };
    const entry = reserve.run(month, timestamp.getTime(), guildId, userId, route, cost);
    return { status: 'reserved' as const, id: entry.lastInsertRowid };
  }
  const reserveChat = db.transaction((guildId: string | null, userId: string | null, route = deepInfraChatRoute) => {
    const rate = rateForRoute(route);
    return rate ? reserveCost(now(), guildId, userId, route, reserveAtRate(rate)) : { status: 'unpriced' as const };
  });
  const reserveTool = db.transaction((guildId: string, userId: string, kind: ToolKind, model: string) => {
    const cost = toolRate(kind, model);
    if (cost === undefined) return { status: 'unpriced' as const };
    const timestamp = now();
    const day = dayFormat.format(timestamp);
    const bucket = kind === 'image' ? 'image' : 'web';
    if ((toolUsage.get(day, userId, bucket)?.used ?? 0) >= (bucket === 'image' ? 5 : 20)) return { status: 'limit' as const };
    const held = reserveCost(timestamp, guildId, userId, `${kind}:${model}`, cost);
    if (held.status === 'reserved') takeUse.run(day, userId, bucket);
    return held;
  });

  return {
    summary,
    reserveChat: reserveChat.immediate,
    reserveTool: reserveTool.immediate,
    settleTool(id: number | bigint, cost: number) {
      const pending = reservation.get(id);
      if (!pending) return 'settled';
      if (!Number.isSafeInteger(cost) || cost < 0 || cost > pending.cost) {
        setUnpriced.run(pending.model, id);
        return 'unpriced';
      }
      settleToolCost.run(cost, id);
      return 'settled';
    },
    settleChat(id: number | bigint, model: string | undefined, usage: CompletionUsage | undefined) {
      const pending = reservation.get(id);
      if (!pending) return 'settled';
      const rate = rateForRoute(pending.model ?? deepInfraChatRoute);
      if (!rate || typeof model !== 'string' || !rate.responses.includes(model.toLowerCase())) {
        setUnpriced.run(typeof model === 'string' ? model : null, id);
        return 'unpriced';
      }
      const bill = priceChatUsage(usage, rate);
      if (bill === 'unpriced') {
        setUnpriced.run(model, id);
        return 'unpriced';
      }
      if (!bill) {
        return 'reserved';
      }
      settle.run(model, bill.input, bill.cached, bill.output, bill.cost, id);
      return 'settled';
    },
  };
}

export type UsageLedger = ReturnType<typeof createUsageLedger>;

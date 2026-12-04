import type Database from 'better-sqlite3';

type RowId = number | bigint;
type QuotaBucket = 'image' | 'web';
type ChatTokens = { input: number; cached: number; output: number };
type ChatBill = ChatTokens & { cost: number };

type MonthlyTotals = {
  spent: number;
  reserved: number;
  unpriced: number;
};

export function createUsageRepository(db: Database.Database) {
  const sumMonth = db.prepare<[string], MonthlyTotals>(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'settled' THEN cost_picos ELSE 0 END), 0) AS spent,
      COALESCE(SUM(CASE WHEN status = 'reserved' THEN cost_picos ELSE 0 END), 0) AS reserved,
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
    UPDATE usage_ledger SET model = ?, status = 'unpriced', cost_picos = 0,
      prompt_tokens = ?, cached_prompt_tokens = ?, completion_tokens = ? WHERE id = ? AND status = 'reserved'
  `);
  const toolUsage = db.prepare<[string, string, string], { used: number }>(`
    SELECT used FROM user_quotas_daily WHERE day=? AND user_id=? AND kind=?
  `);
  const takeUse = db.prepare(`
    INSERT INTO user_quotas_daily (day, user_id, kind, used) VALUES (?, ?, ?, 1)
    ON CONFLICT (day, user_id, kind) DO UPDATE SET used=used+1
  `);
  const settleToolCost = db.prepare("UPDATE usage_ledger SET cost_picos=?, status='settled' WHERE id=? AND status='reserved'");
  const settleEstimate = db.prepare(`UPDATE usage_ledger SET status = CASE WHEN cost_picos = 0 THEN 'unpriced' ELSE 'settled' END
    WHERE id = ? AND status = 'reserved'`);

  return {
    totals: (month: string) => sumMonth.get(month),
    reserve(month: string, timestamp: number, guildId: string | null, userId: string | null, route: string, cost: number) {
      return reserve.run(month, timestamp, guildId, userId, route, cost).lastInsertRowid;
    },
    reservation: (id: RowId) => reservation.get(id),
    markUnpriced(id: RowId, model: string | null, tokens?: ChatTokens | null) {
      setUnpriced.run(model, tokens?.input ?? null, tokens?.cached ?? null, tokens?.output ?? null, id);
    },
    settleChat(id: RowId, model: string, bill: ChatBill) {
      settle.run(model, bill.input, bill.cached, bill.output, bill.cost, id);
    },
    settleTool: (id: RowId, cost: number) => { settleToolCost.run(cost, id); },
    settleEstimate: (id: RowId) => { settleEstimate.run(id); },
    toolUses: (day: string, userId: string, bucket: QuotaBucket) => toolUsage.get(day, userId, bucket)?.used ?? 0,
    useTool: (day: string, userId: string, bucket: QuotaBucket) => { takeUse.run(day, userId, bucket); },
    immediate<Args extends unknown[], Result>(work: (...args: Args) => Result) {
      return db.transaction(work).immediate;
    },
  };
}

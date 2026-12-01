export default `
  CREATE TABLE usage_ledger (
    id INTEGER PRIMARY KEY,
    month TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    guild_id TEXT,
    user_id TEXT,
    model TEXT,
    status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'unpriced')),
    prompt_tokens INTEGER,
    cached_prompt_tokens INTEGER,
    completion_tokens INTEGER,
    cost_picos INTEGER NOT NULL
  );
  CREATE INDEX usage_ledger_month ON usage_ledger (month);
`;

export default `
  CREATE TABLE heartbeats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    cron TEXT NOT NULL,
    instruction TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    next_at INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_message_id TEXT NOT NULL UNIQUE
  );
  CREATE INDEX heartbeat_due ON heartbeats (next_at) WHERE paused = 0;
  CREATE INDEX heartbeat_guild ON heartbeats (guild_id, id);
  CREATE TABLE heartbeat_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    heartbeat_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    scheduled_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    status TEXT NOT NULL CHECK (status IN (
      'queued', 'running', 'sent', 'quiet', 'failed', 'blocked', 'limit', 'cancelled', 'interrupted'
    )),
    manual_key TEXT UNIQUE
  );
  CREATE UNIQUE INDEX heartbeat_one_run ON heartbeat_runs (heartbeat_id) WHERE status IN ('queued', 'running');
  CREATE INDEX heartbeat_runs_channel ON heartbeat_runs (guild_id, channel_id, finished_at);
  CREATE INDEX heartbeat_runs_history ON heartbeat_runs (heartbeat_id, channel_id, id);
  CREATE TABLE heartbeat_budget_alerts (
    month TEXT PRIMARY KEY
  ) WITHOUT ROWID;
  CREATE TABLE chat_errors (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL
  );
  CREATE INDEX chat_errors_channel ON chat_errors (guild_id, channel_id, occurred_at);
`;

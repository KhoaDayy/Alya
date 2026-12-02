export default `
  ALTER TABLE heartbeats ADD COLUMN schedule_kind TEXT NOT NULL DEFAULT 'cron'
    CHECK (schedule_kind IN ('cron', 'once', 'interval'));
  ALTER TABLE heartbeats ADD COLUMN schedule_value INTEGER;
  ALTER TABLE heartbeats ADD COLUMN completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1));
  ALTER TABLE heartbeats ADD COLUMN toolset TEXT NOT NULL DEFAULT 'default'
    CHECK (toolset IN ('default', 'history', 'activity', 'none'));
  ALTER TABLE heartbeat_runs ADD COLUMN failure TEXT CHECK (failure IN ('report_failed', 'delivery_failed'));
  DROP INDEX heartbeat_due;
  CREATE INDEX heartbeat_due ON heartbeats (next_at) WHERE paused = 0 AND completed = 0;
  CREATE INDEX heartbeat_run_cooldown ON heartbeat_runs (heartbeat_id, started_at) WHERE started_at IS NOT NULL;
`;

export default `
  ALTER TABLE tool_runs ADD COLUMN turn_id TEXT;
  ALTER TABLE tool_runs ADD COLUMN call_id TEXT;
  ALTER TABLE tool_runs ADD COLUMN call_index INTEGER;
  ALTER TABLE tool_runs ADD COLUMN result_code TEXT;
  ALTER TABLE tool_runs ADD COLUMN attempts INTEGER;
  ALTER TABLE tool_runs ADD COLUMN truncated INTEGER CHECK (truncated IN (0, 1));
`;

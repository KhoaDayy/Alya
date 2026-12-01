import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

const schemaVersion = 8;

export function openDatabase(path: string): Database.Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    db.transaction(() => {
      const version = db.pragma('user_version', { simple: true });
      if (typeof version !== 'number' || version < 0 || version > schemaVersion) {
        throw new Error(`Phiên bản SQLite không được hỗ trợ: ${version}`);
      }
      if (version < 1) {
        db.exec(`
          CREATE TABLE channel_whitelist (
            guild_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            PRIMARY KEY (guild_id, channel_id)
          ) WITHOUT ROWID
        `);
      }
      if (version < 2) {
        db.exec(`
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
        `);
      }
      if (version < 3) {
        db.exec(`
          CREATE TABLE image_captions (
            image_key TEXT PRIMARY KEY,
            caption TEXT NOT NULL,
            created_at INTEGER NOT NULL
          ) WITHOUT ROWID
        `);
      }
      if (version < 4) {
        db.exec(`
          CREATE TABLE message_archive (
            message_id TEXT PRIMARY KEY,
            guild_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            content TEXT NOT NULL,
            search_text TEXT NOT NULL
          );
          CREATE INDEX archive_channel ON message_archive (guild_id, channel_id, created_at);
          CREATE INDEX archive_author ON message_archive (guild_id, user_id);
          CREATE INDEX archive_age ON message_archive (created_at);
          CREATE VIRTUAL TABLE archive_search USING fts5(
            search_text, content='message_archive', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
          );
          INSERT INTO archive_search (archive_search, rank) VALUES ('secure-delete', 1);
          CREATE TRIGGER archive_insert AFTER INSERT ON message_archive BEGIN
            INSERT INTO archive_search (rowid, search_text) VALUES (new.rowid, new.search_text);
          END;
          CREATE TRIGGER archive_delete AFTER DELETE ON message_archive BEGIN
            INSERT INTO archive_search (archive_search, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
          END;
          CREATE TRIGGER archive_update AFTER UPDATE ON message_archive BEGIN
            INSERT INTO archive_search (archive_search, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
            INSERT INTO archive_search (rowid, search_text) VALUES (new.rowid, new.search_text);
          END;
          CREATE TABLE memory_members (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            disabled INTEGER NOT NULL DEFAULT 0,
            notified INTEGER NOT NULL DEFAULT 0,
            fresh_after INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (guild_id, user_id)
          ) WITHOUT ROWID;
          CREATE TABLE memory_reviews (
            guild_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            from_at INTEGER NOT NULL,
            last_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, channel_id)
          ) WITHOUT ROWID;
          CREATE TABLE memory_purges (
            kind TEXT NOT NULL CHECK (kind IN ('member', 'channel', 'message')),
            guild_id TEXT NOT NULL,
            target_id TEXT NOT NULL,
            PRIMARY KEY (kind, guild_id, target_id)
          ) WITHOUT ROWID;
        `);
      }
      if (version < 5) {
        db.exec(`
          CREATE TABLE moderation_events (
            guild_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            stage TEXT NOT NULL CHECK (stage IN ('input', 'attachment', 'tool', 'reply')),
            created_at INTEGER NOT NULL,
            PRIMARY KEY (guild_id, channel_id, message_id, stage)
          ) WITHOUT ROWID;
          CREATE INDEX moderation_time ON moderation_events (created_at);
        `);
      }
      if (version < 6) {
        db.exec(`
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
        `);
      }
      if (version < 7) {
        db.exec(`
          CREATE TABLE user_quotas_daily (
            day TEXT NOT NULL,
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('web', 'image')),
            used INTEGER NOT NULL,
            PRIMARY KEY (day, user_id, kind)
          ) WITHOUT ROWID;
        `);
      }
      if (version < 8) {
        db.exec(`
          CREATE TABLE tool_runs (
            id INTEGER PRIMARY KEY,
            guild_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            tool TEXT NOT NULL,
            outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'denied')),
            duration_ms INTEGER NOT NULL,
            occurred_at INTEGER NOT NULL
          );
          CREATE INDEX tool_runs_channel ON tool_runs (guild_id, channel_id, occurred_at, id);
          CREATE INDEX tool_runs_retention ON tool_runs (occurred_at);
        `);
        db.pragma(`user_version = ${schemaVersion}`);
      }
    }).immediate();
    db.pragma('secure_delete = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

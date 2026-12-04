import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createDiscordActionStore } from '../dist/db/discord-actions.js';
import migration11 from '../dist/db/migrations/011-discord-actions.js';
import { migrateDatabase } from '../dist/db/migrations/index.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';

test('the heartbeat confirmation migration preserves existing pin proposals and audit rows', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(migration11);
  db.pragma('user_version = 11');
  db.exec(`INSERT INTO discord_pending_actions
    (id, guild_id, channel_id, actor_id, source_id, card_message_id, message_id, action,
      before_pinned, policy_version, status, created_at, updated_at, expires_at)
    VALUES ('pin', 'guild', 'channel', 'actor', 'source', 'card', 'message', 'discord_pin_message', 0, 1, 'pending', 0, 0, 120000);
    INSERT INTO discord_action_audit (action_id, event, occurred_at) VALUES ('pin', 'pending', 0);`);
  migrateDatabase(db);
  const row = createDiscordActionStore(db, () => 1).get('pin');
  assert.equal(row.status, 'pending');
  assert.equal(row.action, 'discord_pin_message');
  assert.equal(row.beforePinned, 0);
  assert.equal(db.prepare('SELECT event FROM discord_action_audit WHERE action_id = ?').pluck().get('pin'), 'pending');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('SQLite migrates once and preserves a guild-scoped whitelist across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-test-'));
  const path = join(dir, 'test.sqlite');
  try {
    const previous = new Database(path);
    try {
      previous.exec(`
        CREATE TABLE channel_whitelist (
          guild_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          PRIMARY KEY (guild_id, channel_id)
        ) WITHOUT ROWID;
        INSERT INTO channel_whitelist VALUES ('guild-1', 'channel-from-m0');
        PRAGMA user_version = 1;
      `);
    } finally {
      previous.close();
    }

    let db = openDatabase(path);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), 12);
      db.exec('CREATE VIRTUAL TABLE temp.fts_probe USING fts5(content)');
      const channels = createChannelWhitelist(db);
      assert.equal(channels.add('guild-1', 'channel-a'), true);
      assert.equal(channels.add('guild-1', 'channel-a'), false);
      assert.equal(channels.add('guild-2', 'channel-a'), true);
      assert.deepEqual(channels.list('guild-3'), []);
      createCaptionCache(db).save('image-hash', 'Mô tả ảnh');
    } finally {
      db.close();
    }

    db = openDatabase(path);
    try {
      const channels = createChannelWhitelist(db);
      assert.deepEqual(channels.list('guild-1'), ['channel-a', 'channel-from-m0']);
      assert.equal(createCaptionCache(db).get('image-hash'), 'Mô tả ảnh');
      assert.equal(channels.remove('guild-1', 'channel-a'), true);
      assert.equal(channels.remove('guild-1', 'channel-a'), false);
      assert.equal(channels.has('guild-1', 'channel-a'), false);
      assert.equal(channels.has('guild-2', 'channel-a'), true);
    } finally {
      db.close();
    }
  } finally {
    rmSync(path, { force: true });
    rmdirSync(dir);
  }
});

import type Database from 'better-sqlite3';
import migration1 from './001-channel-whitelist.js';
import migration2 from './002-usage-ledger.js';
import migration3 from './003-image-captions.js';
import migration4 from './004-memory.js';
import migration5 from './005-moderation-events.js';
import migration6 from './006-heartbeats.js';
import migration7 from './007-user-quotas.js';
import migration8 from './008-tool-runs.js';
import migration9 from './009-tool-dispatch-trace.js';
import migration10 from './010-heartbeat-schedules.js';
import migration11 from './011-discord-actions.js';
import migration12 from './012-heartbeat-confirmations.js';
import migration13 from './013-turn-timings.js';

const migrations = [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration10, migration11, migration12, migration13];

export function migrateDatabase(db: Database.Database): void {
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true });
    if (typeof version !== 'number' || version < 0 || version > migrations.length) {
      throw new Error(`Phiên bản SQLite không được hỗ trợ: ${version}`);
    }
    for (const sql of migrations.slice(version)) db.exec(sql);
    if (version < migrations.length) db.pragma(`user_version = ${migrations.length}`);
  }).immediate();
}

import type Database from 'better-sqlite3';

const retentionMs = 90 * 24 * 60 * 60 * 1_000;

export function createCaptionCache(db: Database.Database) {
  const get = db.prepare<[string, number], { caption: string }>(`
    SELECT caption FROM image_captions WHERE image_key = ? AND created_at >= ?
  `);
  const save = db.prepare(`
    INSERT INTO image_captions (image_key, caption, created_at) VALUES (?, ?, ?)
    ON CONFLICT (image_key) DO UPDATE SET caption = excluded.caption, created_at = excluded.created_at
  `);
  db.prepare('DELETE FROM image_captions WHERE created_at < ?').run(Date.now() - retentionMs);
  return {
    get(key: string): string | undefined {
      return get.get(key, Date.now() - retentionMs)?.caption;
    },
    save(key: string, caption: string): void {
      save.run(key, caption, Date.now());
    },
  };
}

export type CaptionCache = ReturnType<typeof createCaptionCache>;

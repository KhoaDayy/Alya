import type Database from 'better-sqlite3';
import { looksSensitive } from './sensitive-text.js';

export const idleMs = 10 * 60_000;
const retentionMs = 90 * 24 * 60 * 60_000;

export type ChannelScope = { guildId: string; channelId: string };
export type MemberScope = ChannelScope & { userId: string };
export type ArchiveMessage = MemberScope & { messageId: string; createdAt: number; content: string };
type HistoryCursor = Pick<ArchiveMessage, 'createdAt' | 'messageId'>;
type HistoryScope = ChannelScope & { cutoff: number; before: number };
export type Review = ChannelScope & { fromAt: number; lastAt: number };
export type Purge = { kind: 'member' | 'channel' | 'message'; guildId: string; targetId: string };

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/giu, 'd');

const messages = `
  SELECT a.guild_id AS guildId, a.channel_id AS channelId, a.user_id AS userId,
    a.message_id AS messageId, a.created_at AS createdAt, a.content
  FROM message_archive a LEFT JOIN memory_members m USING (guild_id, user_id)
`;
const visible = 'COALESCE(m.disabled, 0) = 0';
const readableHistory = `
  a.guild_id = @guildId AND a.channel_id = @channelId
  AND a.created_at >= @cutoff AND a.created_at < @before
  AND ${visible} AND a.created_at > COALESCE(m.fresh_after, 0)
  AND NOT EXISTS (SELECT 1 FROM memory_purges WHERE kind = 'channel' AND guild_id = @guildId AND target_id = @channelId)
  AND NOT EXISTS (SELECT 1 FROM memory_purges WHERE kind = 'member' AND guild_id = a.guild_id AND target_id = a.user_id)
  AND NOT EXISTS (SELECT 1 FROM memory_purges WHERE kind = 'message' AND guild_id = '' AND target_id = a.message_id)
`;

export function createArchive(db: Database.Database, now = Date.now) {
  const state = db.prepare<{ guildId: string; userId: string }, { disabled: number; freshAfter: number; notified: number }>(`
    SELECT disabled, fresh_after AS freshAfter, notified FROM memory_members
    WHERE guild_id = @guildId AND user_id = @userId
  `);
  const save = db.prepare(`
    INSERT INTO message_archive (message_id, guild_id, channel_id, user_id, created_at, content, search_text)
    VALUES (@messageId, @guildId, @channelId, @userId, @createdAt, @content, @searchText)
    ON CONFLICT(message_id) DO UPDATE SET content=excluded.content, search_text=excluded.search_text
    WHERE content != excluded.content
  `);
  const erase = db.prepare('DELETE FROM message_archive WHERE message_id = ?');
  const eraseAuthor = db.prepare('DELETE FROM message_archive WHERE guild_id = ? AND user_id = ?');
  const eraseChannel = db.prepare('DELETE FROM message_archive WHERE guild_id = ? AND channel_id = ?');
  const trim = db.prepare('DELETE FROM message_archive WHERE created_at <= ?');
  const lookup = db.prepare<[string], ArchiveMessage>(`${messages} WHERE a.message_id = ? AND ${visible}`);
  const find = db.prepare<HistoryScope & { query: string }, ArchiveMessage>(`
    ${messages}
    JOIN archive_search f ON f.rowid = a.rowid
    WHERE archive_search MATCH @query AND ${readableHistory}
    ORDER BY f.rank, a.created_at DESC LIMIT 5
  `);
  const historyAnchor = db.prepare<HistoryScope & HistoryCursor, ArchiveMessage>(`
    ${messages}
    WHERE a.message_id = @messageId AND a.created_at = @createdAt AND ${readableHistory}
  `);
  const adjacent = (comparison: '<' | '>', order: 'ASC' | 'DESC') =>
    db.prepare<HistoryScope & HistoryCursor, ArchiveMessage>(`
      ${messages}
      WHERE ${readableHistory} AND (a.created_at, a.message_id) ${comparison} (@createdAt, @messageId)
      ORDER BY a.created_at ${order}, a.message_id ${order} LIMIT 3
    `);
  const preceding = adjacent('<', 'DESC');
  const following = adjacent('>', 'ASC');
  const readExcerpt = db.transaction((cursor: HistoryScope & HistoryCursor) => {
    const anchor = historyAnchor.get(cursor);
    if (!anchor) return;
    return [...preceding.all(cursor).reverse(), anchor, ...following.all(cursor)];
  });
  const readReview = db.prepare<Review, ArchiveMessage>(`
    ${messages}
    WHERE a.guild_id = @guildId AND a.channel_id = @channelId AND a.created_at BETWEEN @fromAt AND @lastAt
      AND ${visible} AND a.created_at > COALESCE(m.fresh_after, 0)
    ORDER BY a.created_at DESC LIMIT 24
  `);
  const recent = db.prepare<ChannelScope & { since: number; before: number }, ArchiveMessage>(`
    ${messages}
    WHERE a.guild_id = @guildId AND a.channel_id = @channelId AND a.created_at >= @since
      AND a.created_at <= @before AND ${visible}
    ORDER BY a.created_at DESC LIMIT 25
  `);
  const updateReview = db.prepare(`
    UPDATE memory_reviews SET last_at = MAX(last_at, @lastAt)
    WHERE guild_id = @guildId AND channel_id = @channelId
  `);
  const createReview = db.prepare(`
    INSERT INTO memory_reviews (guild_id, channel_id, from_at, last_at)
    VALUES (@guildId, @channelId, @fromAt, @lastAt)
    ON CONFLICT (guild_id, channel_id) DO UPDATE SET last_at = MAX(last_at, excluded.last_at)
  `);
  const due = db.prepare<[number], Review>(`
    SELECT guild_id AS guildId, channel_id AS channelId, from_at AS fromAt, last_at AS lastAt
    FROM memory_reviews WHERE last_at <= ? ORDER BY last_at LIMIT 4
  `);
  const reviewVersion = db.prepare<ChannelScope, Review>(`
    SELECT from_at AS fromAt, last_at AS lastAt, guild_id AS guildId, channel_id AS channelId FROM memory_reviews
    WHERE guild_id = @guildId AND channel_id = @channelId
  `);
  const finishReview = db.prepare(`
    DELETE FROM memory_reviews WHERE guild_id = @guildId AND channel_id = @channelId
      AND last_at = @lastAt AND from_at = @fromAt
  `);
  const eraseReview = db.prepare('DELETE FROM memory_reviews WHERE guild_id = ? AND channel_id = ?');
  const updateState = db.prepare(`
    INSERT INTO memory_members (guild_id, user_id, disabled, fresh_after)
    VALUES (@guildId, @userId, @disabled, @freshAfter)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET
      disabled=excluded.disabled, fresh_after=MAX(fresh_after, excluded.fresh_after)
  `);
  const markNotice = db.prepare(`
    INSERT INTO memory_members (guild_id, user_id, notified) VALUES (@guildId, @userId, 1)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET notified=1
  `);
  const requestPurge = db.prepare<Purge>('INSERT OR IGNORE INTO memory_purges VALUES (@kind, @guildId, @targetId)');
  const isPurging = db.prepare<Purge>(`
    SELECT 1 FROM memory_purges WHERE kind=@kind AND guild_id=@guildId AND target_id=@targetId
  `);
  const purgeJobs = db.prepare<[], Purge>(`
    SELECT kind, guild_id AS guildId, target_id AS targetId FROM memory_purges LIMIT 50
  `);
  const finishPurge = db.prepare<Purge>(`
    DELETE FROM memory_purges WHERE kind=@kind AND guild_id=@guildId AND target_id=@targetId
  `);

  return {
    state: (scope: { guildId: string; userId: string }) => state.get(scope) ?? { disabled: 0, freshAfter: 0, notified: 0 },
    setEnabled(scope: { guildId: string; userId: string }, enabled: boolean) {
      const current = state.get(scope);
      if (Boolean(current?.disabled) === !enabled) return;
      updateState.run({ ...scope, disabled: Number(!enabled), freshAfter: now() });
    },
    forget: db.transaction((scope: { guildId: string; userId: string }) => {
      updateState.run({ ...scope, disabled: state.get(scope)?.disabled ?? 0, freshAfter: now() });
      eraseAuthor.run(scope.guildId, scope.userId);
      requestPurge.run({ kind: 'member', guildId: scope.guildId, targetId: scope.userId });
    }),
    markNotice: (scope: { guildId: string; userId: string }) => markNotice.run(scope),
    touch: (scope: ChannelScope, lastAt: number) => updateReview.run({ ...scope, lastAt }),
    participated(scope: ChannelScope, fromAt: number, lastAt: number) {
      createReview.run({ ...scope, fromAt: Math.max(fromAt - idleMs, 0), lastAt });
    },
    due: () => due.all(now() - idleMs),
    reviewIsCurrent: (review: Review) => {
      const current = reviewVersion.get(review);
      return current?.lastAt === review.lastAt && current.fromAt === review.fromAt;
    },
    finishReview: (review: Review) => finishReview.run(review),
    reviewMessages: (review: Review) => readReview.all({ ...review, fromAt: Math.max(review.fromAt, now() - retentionMs) }).reverse(),
    upsert(message: ArchiveMessage) {
      const member = state.get(message);
      if (!message.content.trim() || looksSensitive(message.content) ||
          member?.disabled || message.createdAt <= Math.max(now() - retentionMs, member?.freshAfter ?? 0)) {
        erase.run(message.messageId);
        return;
      }
      save.run({ ...message, searchText: fold(message.content) });
    },
    lookup: (messageId: string) => lookup.get(messageId),
    erase: db.transaction((ids: Iterable<string>) => {
      for (const targetId of ids) {
        erase.run(targetId);
        requestPurge.run({ kind: 'message', guildId: '', targetId });
      }
    }),
    clearChannel: db.transaction(({ guildId, channelId }: ChannelScope) => {
      eraseChannel.run(guildId, channelId);
      eraseReview.run(guildId, channelId);
      requestPurge.run({ kind: 'channel', guildId, targetId: channelId });
    }),
    isPurging: (purge: Purge) => Boolean(isPurging.get(purge)),
    pendingPurges: () => purgeJobs.all(),
    finishPurge: (purge: Purge) => finishPurge.run(purge),
    trim: () => trim.run(now() - retentionMs),
    search(scope: ChannelScope, query: string, before: number, range: { since?: number; until?: number } = {}) {
      const terms = fold(query).match(/[\p{L}\p{N}]+/gu)?.slice(0, 12);
      if (!terms?.length || looksSensitive(query)) return [];
      return find.all({
        ...scope, query: terms.map(term => `"${term}"`).join(' AND '),
        before: Math.min(before, range.until ?? before), cutoff: Math.max(now() - retentionMs + 1, range.since ?? 0),
      });
    },
    historyMessage(scope: ChannelScope, anchor: HistoryCursor, before: number) {
      const { messageId, createdAt } = anchor;
      return historyAnchor.get({ ...scope, messageId, createdAt, before, cutoff: now() - retentionMs + 1 });
    },
    excerpt(scope: ChannelScope, anchor: HistoryCursor, before: number) {
      const { messageId, createdAt } = anchor;
      return readExcerpt({ ...scope, messageId, createdAt, before, cutoff: now() - retentionMs + 1 });
    },
    recent(scope: ChannelScope, since: number, before: number) {
      return recent.all({ ...scope, since: Math.max(since, now() - retentionMs), before }).reverse();
    },
  };
}

export type Archive = ReturnType<typeof createArchive>;

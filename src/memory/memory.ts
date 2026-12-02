import type OpenAI from 'openai';
import type { UsageLedger } from '../budget/ledger.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { Guard } from '../llm/guard.js';
import type { Archive, ArchiveMessage, ChannelScope, MemberScope, Purge } from './archive.js';
import { createMemoryExtractor } from './extract-facts.js';
import type { MemoryStore } from './mem0.js';
import { rememberRequest } from './remember-request.js';
import { looksSensitive } from './sensitive-text.js';

export function createMemoryService(options: {
  archive: Archive;
  store: MemoryStore;
  channels: ChannelWhitelist;
  allowedGuildIds: ReadonlySet<string>;
  router: OpenAI;
  ledger: UsageLedger;
  model: string;
  guard?: Guard;
}) {
  const { archive, store, channels, allowedGuildIds, router, ledger, model, guard } = options;
  const extract = createMemoryExtractor(router, ledger, model);
  let pending: Promise<unknown> = Promise.resolve();
  const remembering = new Map<string, Promise<boolean>>();
  const notifying = new Set<string>();
  const mutations = <T>(run: () => Promise<T>): Promise<T> => {
    const task = pending.then(run);
    pending = task.catch(() => {});
    return task;
  };
  const memberPurge = ({ guildId, userId }: Pick<MemberScope, 'guildId' | 'userId'>): Purge =>
    ({ kind: 'member', guildId, targetId: userId });
  const messagePurge = (targetId: string): Purge => ({ kind: 'message', guildId: '', targetId });
  const channelPurge = ({ guildId, channelId }: ChannelScope): Purge => ({ kind: 'channel', guildId, targetId: channelId });
  const canAccess = (scope: ChannelScope) => allowedGuildIds.has(scope.guildId) &&
    channels.has(scope.guildId, scope.channelId) && !archive.isPurging(channelPurge(scope));
  const isLive = (source: ArchiveMessage) => {
    const current = archive.lookup(source.messageId);
    return current?.guildId === source.guildId && current.channelId === source.channelId &&
      current.userId === source.userId && current.createdAt === source.createdAt && current.content === source.content &&
      canAccess(source) && !archive.isPurging(messagePurge(source.messageId)) &&
      !archive.isPurging(memberPurge(source)) && source.createdAt > archive.state(source).freshAfter;
  };

  async function purge(job: Purge) {
    if (!archive.isPurging(job)) return;
    switch (job.kind) {
      case 'message': await store.eraseMessage(job.targetId); break;
      case 'member': await store.forget({ guildId: job.guildId, userId: job.targetId }); break;
      case 'channel': await store.eraseChannel({ guildId: job.guildId, channelId: job.targetId }); break;
    }
    archive.finishPurge(job);
  }

  async function save(
    rows: ArchiveMessage[],
    isAllowed: () => boolean,
    savedUsers: Set<string>,
    explicit?: ReturnType<typeof rememberRequest>,
  ) {
    const facts = await extract(rows, () => isAllowed() && rows.every(isLive), explicit);
    const first = rows[0];
    if (facts.length === 0 || !first) return;
    const approved = await guard?.memoryCandidates(facts.map(fact => fact.quote), {
      guildId: first.guildId,
      userId: explicit ? first.userId : null,
      isAllowed: () => isAllowed() && rows.every(isLive),
    });
    const written = new Set<string>();
    for (const [index, fact] of facts.entries()) {
      if (approved && !approved.has(index)) continue;
      const source = rows[fact.row];
      if (!source) continue;
      const key = JSON.stringify([source.messageId, fact.scope, fact.quote]);
      if (written.has(key)) continue;
      const stillAllowed = () => isAllowed() && isLive(source);
      if (await mutations(async () => stillAllowed() && store.add(source, fact.scope, source.messageId, fact.quote, stillAllowed))) {
        written.add(key);
        savedUsers.add(source.userId);
      }
    }
  }

  async function notice(scope: MemberScope, send: () => Promise<void>) {
    const key = `${scope.guildId}:${scope.userId}`;
    const state = archive.state(scope);
    if (state.disabled || state.notified || notifying.has(key) || !canAccess(scope)) return;
    notifying.add(key);
    try {
      await send();
      archive.markNotice(scope);
    } finally {
      notifying.delete(key);
    }
  }

  return {
    archive,
    canAccess,
    canRemember: isLive,
    async remember(source: ArchiveMessage, canWrite: () => boolean) {
      const explicit = rememberRequest(source.content);
      const isAllowed = () => canWrite() && isLive(source);
      if (!explicit || looksSensitive(source.content) || !isAllowed()) return false;
      let attempt = remembering.get(source.messageId);
      if (!attempt) {
        const savedUsers = new Set<string>();
        attempt = save([source], isAllowed, savedUsers, explicit)
          .then(() => savedUsers.size > 0)
          .finally(() => { remembering.delete(source.messageId); });
        remembering.set(source.messageId, attempt);
      }
      return await attempt && isAllowed();
    },
    async review(review: ReturnType<Archive['due']>[number], notify: (userId: string) => Promise<void>, canRead = () => true) {
      const stillIdle = () => canRead() && canAccess(review) && archive.reviewIsCurrent(review);
      if (!stillIdle()) return;
      const rows = archive.reviewMessages(review).filter(row => !rememberRequest(row.content));
      if (!rows.length) return;
      if (guard && !await guard.worthReviewing(rows.map(row => row.content.slice(0, 400)), {
        guildId: review.guildId, userId: null, isAllowed: () => stillIdle() && rows.every(isLive),
      })) return;
      const savedUsers = new Set<string>();
      try {
        await save(rows, stillIdle, savedUsers);
      } finally {
        // New chat can end the review while previously committed facts still need a notice.
        for (const userId of savedUsers) {
          if (!canRead()) break;
          await notice({ ...review, userId }, () => notify(userId));
        }
      }
    },
    async search(scope: MemberScope, query: string, canRead = () => true) {
      if (!query.trim() || looksSensitive(query)) return;
      const state = archive.state(scope);
      const isAllowed = () => {
        const current = archive.state(scope);
        return canRead() && canAccess(scope) && !archive.isPurging(memberPurge(scope)) &&
          !current.disabled && current.freshAfter === state.freshAfter;
      };
      if (!isAllowed()) return;
      const found = await store.recall(scope, query.slice(0, 800), isAllowed);
      const relevant = (items: typeof found.personal) => items.filter(item => {
        const author = item.metadata?.sourceAuthor;
        const messageId = item.metadata?.sourceMessage;
        return typeof author === 'string' && typeof messageId === 'string' &&
          !archive.isPurging(messagePurge(messageId)) &&
          !archive.isPurging(memberPurge({ ...scope, userId: author })) &&
          !archive.state({ ...scope, userId: author }).disabled;
      }).map(item => item.memory);
      if (!isAllowed()) return;
      return { personal: relevant(found.personal), shared: relevant(found.shared) };
    },
    notice,
    list: (scope: Pick<MemberScope, 'guildId' | 'userId'>) => mutations(() => store.list(scope)),
    forget(scope: Pick<MemberScope, 'guildId' | 'userId'>) {
      archive.forget(scope);
      return mutations(() => purge(memberPurge(scope)));
    },
    eraseMessages(ids: Iterable<string>) {
      const list = [...ids];
      archive.erase(list);
      return mutations(async () => {
        for (const id of list) await purge(messagePurge(id));
      });
    },
    clearChannel(scope: ChannelScope) {
      archive.clearChannel(scope);
      return mutations(() => purge(channelPurge(scope)));
    },
    retryPurges: () => mutations(async () => {
      for (const job of archive.pendingPurges()) await purge(job);
    }),
    drained: () => pending,
  };
}

export type MemoryService = ReturnType<typeof createMemoryService>;

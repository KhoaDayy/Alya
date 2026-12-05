import { AsyncLocalStorage } from 'node:async_hooks';
import type { MemoryItem } from 'mem0ai/oss';
import { embeddingDimensions } from '../llm/embedding.js';
import type { MemberScope } from './archive.js';

type EmbedScope = Pick<MemberScope, 'guildId' | 'userId'> & { isAllowed: () => boolean };
type Embedding = (text: string, scope: EmbedScope) => Promise<number[]>;
type EmbedRequest = EmbedScope & { vectors: Map<string, Promise<number[]>> };
type Placement = 'personal' | 'shared';

const owner = ({ guildId, userId }: Pick<MemberScope, 'guildId' | 'userId'>) => `discord:${guildId}:${userId}`;
const placement = ({ guildId, channelId }: Pick<MemberScope, 'guildId' | 'channelId'>, kind: Placement) => `${kind}:${guildId}:${channelId}`;

export async function createMemoryStore(dbPath: string, embed: Embedding) {
  process.env.MEM0_TELEMETRY = 'false';
  const { Memory } = await import('mem0ai/oss');
  const request = new AsyncLocalStorage<EmbedRequest>();
  function embedQuery(text: string) {
    const scope = request.getStore();
    if (!scope?.isAllowed()) throw new Error('Memory operation cancelled');
    let vector = scope.vectors.get(text);
    if (!vector) {
      vector = embed(text, scope);
      scope.vectors.set(text, vector);
    }
    return vector;
  }
  const memory = new Memory({
    disableHistory: true,
    embedder: {
      provider: 'langchain',
      config: { model: { embedQuery, embedDocuments: (texts: string[]) => Promise.all(texts.map(embedQuery)) } },
    },
    // Screening and extraction run in the bot before calling add with infer:false.
    llm: {
      provider: 'langchain',
      config: { model: { invoke: () => { throw new Error('Unexpected Mem0 inference'); } } },
    },
    vectorStore: {
      provider: 'memory',
      config: { dbPath, dimension: embeddingDimensions },
    },
  });
  const inRequest = <T>(scope: EmbedScope, fn: () => Promise<T>) =>
    request.run({ ...scope, vectors: new Map() }, fn);

  return {
    async add(scope: MemberScope, kind: Placement, messageId: string, fact: string, isAllowed: () => boolean) {
      const userId = owner(scope);
      const agentId = placement(scope, kind);
      const matches = await memory.getAll({
        filters: { user_id: userId, agent_id: agentId, data: fact },
        topK: 1,
      });
      if (!isAllowed()) return false;
      if (matches.results.length) return true;
      const saved = await inRequest({ ...scope, isAllowed }, () => memory.add(fact, {
        userId, agentId, runId: messageId, infer: false,
        metadata: { sourceAuthor: scope.userId, sourceMessage: messageId, kind },
      }));
      if (!isAllowed()) {
        for (const item of saved.results) await memory.delete(item.id);
        return false;
      }
      return saved.results.length > 0;
    },
    async recall(scope: MemberScope, query: string, isAllowed: () => boolean) {
      const personalFilters = { user_id: owner(scope), agent_id: placement(scope, 'personal') };
      const sharedFilters = { agent_id: placement(scope, 'shared') };
      const [personal, shared] = await inRequest({ ...scope, isAllowed }, async () => {
        async function search(filters: typeof personalFilters | typeof sharedFilters) {
          const existing = await memory.getAll({ filters, topK: 1 });
          if (!isAllowed() || existing.results.length === 0) return [];
          return (await memory.search(query, { filters, topK: 5, threshold: 0.5 })).results;
        }
        return Promise.all([search(personalFilters), search(sharedFilters)]);
      });
      return { personal, shared };
    },
    async list(scope: Pick<MemberScope, 'guildId' | 'userId'>): Promise<MemoryItem[]> {
      let topK = 20;
      while (true) {
        const { results } = await memory.getAll({ filters: { user_id: owner(scope) }, topK, showExpired: true });
        if (results.length < topK) return results;
        topK *= 2;
      }
    },
    forget: (scope: Pick<MemberScope, 'guildId' | 'userId'>) => memory.deleteAll({ userId: owner(scope) }),
    /** Deletes one memory, only when it belongs to this member. Returns whether it was theirs and is now gone. */
    async remove(scope: Pick<MemberScope, 'guildId' | 'userId'>, id: string): Promise<boolean> {
      const { results } = await memory.getAll({ filters: { user_id: owner(scope) }, topK: 1_000, showExpired: true });
      if (!results.some(item => item.id === id)) return false;
      await memory.delete(id);
      return true;
    },
    eraseMessage: (messageId: string) => memory.deleteAll({ runId: messageId }),
    async eraseChannel(scope: Pick<MemberScope, 'guildId' | 'channelId'>) {
      await memory.deleteAll({ agentId: placement(scope, 'personal') });
      await memory.deleteAll({ agentId: placement(scope, 'shared') });
    },
  };
}

export type MemoryStore = Awaited<ReturnType<typeof createMemoryStore>>;

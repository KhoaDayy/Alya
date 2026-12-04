import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import type { ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import { createUsageLedger } from '../budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute } from '../budget/pricing.js';
import { createChannelWhitelist } from '../db/channel-whitelist.js';
import { openDatabase } from '../db/database.js';
import { createToolTrace } from '../db/tool-trace.js';
import { registerChat } from '../discord/chat.js';
import { createGuard } from '../llm/guard.js';
import { createArchive } from '../memory/archive.js';
import type { MemoryStore } from '../memory/mem0.js';
import { createMemoryService } from '../memory/memory.js';
import { createRouterClient } from '../providers/9router/client.js';
import { createRouterTools } from '../providers/9router/tools.js';
import { readScores } from '../providers/jev.js';
import type { Jev } from '../providers/jev.js';
import { createCaptionCache } from '../vision/caption-cache.js';
import { createReplayDiscord } from './replay-discord.js';
import type { ReplayResult, ReplayWorkerData } from './replay.js';

const routerConfig = {
  baseURL: 'https://router.example/v1', apiKey: 'fixture-key',
  chatModel: deepInfraChatRoute, visionModel: geminiVisionRoute, visionEnabled: false,
};

async function runReplay(fixture: ReplayWorkerData): Promise<ReplayResult> {
  const { id, input, state, adapters, chatGuidance } = fixture;
  const scope = { guildId: input.guildId, channelId: input.channelId };
  const now = Date.parse(input.at);
  const discord = createReplayDiscord(fixture);
  const result: ReplayResult = {
    fixtureId: id, replies: discord.replies, toolTrace: [], modelRequests: [], blocked: [],
    refusedPicks: 0, fallbackRequests: 0, recallRequests: 0, usage: { promptTokens: 0, completionTokens: 0 },
  };
  const remainingHttp = [...adapters.http];
  const modelCalls = adapters.model.flatMap(step => 'calls' in step ? step.calls : []);
  let adapterFailure: Error | undefined;
  const failAdapter = (operation: string): never => {
    adapterFailure ??= new Error(`Replay ${id}: unexpected ${operation}`);
    throw adapterFailure;
  };

  function completion(body: ChatCompletionCreateParamsNonStreaming) {
    if (body.model !== routerConfig.chatModel) return failAdapter('completion route');
    const guardFallback = body.response_format?.type === 'json_object';
    let message;
    if (guardFallback) {
      if (!adapters.guard.fallback || result.fallbackRequests > 0) return failAdapter('guard fallback completion');
      result.fallbackRequests++;
      message = { content: JSON.stringify(adapters.guard.fallback) };
    } else {
      const index = result.modelRequests.length;
      const step = adapters.model[index];
      if (!step) return failAdapter('chat completion');
      const tools = body.tools ?? [];
      result.modelRequests.push({ messages: body.messages, tools, offered: tools.flatMap(tool => (
        tool.type === 'function' ? [tool.function.name] : []
      )) });
      message = 'text' in step ? { content: step.text } : {
        content: null,
        tool_calls: step.calls.map(({ name, args }, callIndex) => ({
          id: `fixture-${index}-${callIndex}`, type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        })),
      };
    }
    const usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 };
    result.usage.promptTokens += usage.prompt_tokens;
    result.usage.completionTokens += usage.completion_tokens;
    return Response.json({
      model: body.model, choices: [{ message: { role: 'assistant', ...message } }],
      usage,
    });
  }

  const fakeFetch: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    request.signal.throwIfAborted();
    const { method, url } = request;
    const body = method === 'POST' ? await request.json() : undefined;
    if (method === 'POST' && url === `${routerConfig.baseURL}/chat/completions`) return completion(body);
    const index = remainingHttp.findIndex(entry => entry.method === method && entry.url === url &&
      (!entry.match || Object.entries(entry.match).every(([key, value]) => isDeepStrictEqual(body?.[key], value))));
    const [entry] = index >= 0 ? remainingHttp.splice(index, 1) : [];
    if (!entry) return failAdapter(`HTTP request ${method} ${url}`);
    return entry.body === undefined ? new Response(null, { status: entry.status }) : Response.json(entry.body, { status: entry.status });
  };

  const jev: Jev = async (assessment, questions, turn) => {
    if (!turn.isAllowed()) return { status: 'cancelled' };
    const routing = 'message' in assessment;
    if (routing && adapters.guard.fallback) return { status: 'unavailable' };
    if ('source' in assessment && assessment.source === 'tool result' && state.revokeHistoryOnScreen) discord.revokeHistory();
    const values: Record<string, unknown> = routing ? adapters.guard.route : {
      nsfw: 'source' in assessment && assessment.source === 'reply' ? adapters.guard.replyNsfw : 0,
    };
    const scores = readScores(Object.keys(questions) as (keyof typeof questions)[], key => values[key]);
    if (!scores) return failAdapter('Jev assessment');
    return { status: 'ok', scores };
  };

  const memoryWrite = async () => failAdapter('memory write');
  const memoryStore: MemoryStore = {
    async recall(member) {
      result.recallRequests++;
      const scoped = adapters.recall.filter(row => (row.guildId ?? scope.guildId) === member.guildId &&
        (row.channelId ?? scope.channelId) === member.channelId);
      const item = (row: typeof scoped[number]) => ({
        id: row.messageId, memory: row.text,
        metadata: { sourceAuthor: row.authorId, sourceMessage: row.messageId },
      });
      return {
        personal: scoped.filter(row => row.ownerId === member.userId).map(item),
        shared: scoped.filter(row => row.ownerId === undefined).map(item),
      };
    },
    add: memoryWrite, forget: memoryWrite, eraseChannel: memoryWrite, eraseMessage: memoryWrite,
    list: async () => failAdapter('memory list'),
  };

  // The worker owns fetch and has no inherited environment or listeners from the bot.
  globalThis.fetch = fakeFetch;
  const soul = await readFile(new URL('../../SOUL.md', import.meta.url), 'utf8');
  const db = openDatabase(':memory:');
  try {
    const channels = createChannelWhitelist(db);
    if (state.channelAllowed) channels.add(scope.guildId, scope.channelId);
    const allowedGuildIds = new Set([scope.guildId]);
    const archive = createArchive(db, () => now);
    for (const row of state.messages) {
      if (row.storedIn === 'discord') continue;
      archive.upsert({
        guildId: row.guildId ?? scope.guildId, channelId: row.channelId ?? scope.channelId,
        messageId: row.id, userId: row.userId, content: row.text, createdAt: Date.parse(row.at),
      });
    }
    for (const userId of state.optedOut) archive.setEnabled({ guildId: scope.guildId, userId }, false);

    const ledger = createUsageLedger(db, () => new Date(now));
    const trace = createToolTrace(db, () => now);
    const router = createRouterClient(routerConfig);
    const guard = createGuard(router, ledger, routerConfig.chatModel, jev);
    const memory = state.memory ? createMemoryService({
      archive, store: memoryStore, channels, allowedGuildIds, router, ledger, model: routerConfig.chatModel, guard,
    }) : undefined;
    const closeChat = registerChat(discord.client, {
      ledger, soul, chatGuidance, guard, memory, trace, channels, allowedGuildIds,
      router: routerConfig, captionCache: createCaptionCache(db),
      routerTools: createRouterTools({ ...routerConfig, searchModel: 'exa', fetchModel: 'exa' }, ledger, fakeFetch),
      onBlocked: event => { result.blocked.push(event.stage); },
      // Cards only where a fixture presses buttons; other replays score the same text as before cards existed.
      interactiveReplies: Boolean(input.picks),
      onError: () => { adapterFailure ??= new Error(`Replay ${id}: chat runtime reported an error`); },
    });
    try {
      await discord.deliver();
      result.refusedPicks = discord.refusedPicks();
    } finally {
      await closeChat();
    }
    if (adapterFailure) throw adapterFailure;
    if (remainingHttp.length) throw new Error(`Replay ${id}: ${remainingHttp.length} scripted HTTP request(s) were not used`);
    if (result.modelRequests.length !== adapters.model.length) throw new Error(`Replay ${id}: scripted chat completions were not consumed`);
    result.toolTrace = trace.recent(scope).reverse().map(row => ({
      ...row, call: row.callIndex === null ? undefined : modelCalls[row.callIndex - 1],
    }));
    return result;
  } finally {
    db.close();
  }
}

if (!parentPort) throw new Error('The harness replay worker requires a parent port');
parentPort.postMessage(await runReplay(workerData as ReplayWorkerData));

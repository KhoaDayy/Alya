import { createUsageLedger } from './budget/ledger.js';
import { ConfigurationError, readBudgetLimit, readDeploymentConfig, readDiscordConfig, readJevConfig, readRouterConfig, readToolConfig } from './config.js';
import { createChannelIncidents } from './db/channel-incidents.js';
import { createChannelWhitelist } from './db/channel-whitelist.js';
import { openDatabase } from './db/database.js';
import { createDiscordActionStore } from './db/discord-actions.js';
import { createToolTrace } from './db/tool-trace.js';
import { createDiscordActionExecutor, createDiscordActionTransport } from './discord/action-executor.js';
import { createDiscordActionInteractions, pinActionRoute } from './discord/action-interactions.js';
import { createDiscordActionPolicy, createDiscordActionReader } from './discord/action-policy.js';
import { registerChat } from './discord/chat.js';
import { registerGateway } from './discord/gateway.js';
import { startHeartbeat } from './discord/heartbeat-runtime.js';
import { registerMemoryEvents } from './discord/memory-events.js';
import { loadChatGuidance } from './harness/chat-guidance.js';
import { createHeartbeatManager } from './heartbeat/manage.js';
import { createHeartbeatReports } from './heartbeat/report.js';
import { createHeartbeatStore } from './heartbeat/store.js';
import { embedText } from './llm/embedding.js';
import { createGuard } from './llm/guard.js';
import { errorSummary } from './logging.js';
import { createArchive } from './memory/archive.js';
import { createMemoryStore } from './memory/mem0.js';
import { createMemoryService } from './memory/memory.js';
import { createRouterClient } from './providers/9router/client.js';
import { createRouterTools } from './providers/9router/tools.js';
import { createJev } from './providers/jev.js';
import { prepareSkills } from './skills/startup.js';
import { createCaptionCache } from './vision/caption-cache.js';
import { ActivityType, Client, Events, GatewayIntentBits, Partials, RESTEvents, Routes } from 'discord.js';
import { readFileSync } from 'node:fs';
import { createTurnTimings } from './db/turn-timings.js';
import { startLoopLagSampler } from './llm/turn-timing.js';
import { runningVersion } from './version.js';

async function main(): Promise<void> {
  const config = readDiscordConfig();
  const { stagingApplicationId } = readDeploymentConfig();
  const version = runningVersion();
  console.info(`Alya ${version.environment} · SHA ${version.commit ?? 'không rõ'} · build ${version.builtAt ?? 'không rõ'}`);
  const router = process.env.AI_API_KEY?.trim() ? readRouterConfig() : undefined;
  if (stagingApplicationId) {
    if (config.allowedGuildIds.size !== 1) {
      throw new ConfigurationError('Staging yêu cầu đúng một server thử trong ALLOWED_GUILD_IDS.');
    }
    const response = await fetch(`https://discord.com/api/v10${Routes.currentApplication()}`, {
      headers: { Authorization: `Bot ${config.token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new ConfigurationError(`Không xác minh được ứng dụng Discord staging (HTTP ${response.status}).`);
    const application = await response.json() as { id?: string };
    if (application.id !== stagingApplicationId) {
      throw new ConfigurationError('DISCORD_TOKEN không khớp DISCORD_APPLICATION_ID của staging.');
    }
  }
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message],
    ...(stagingApplicationId && { presence: { activities: [{ name: version.status, type: ActivityType.Playing }] } }),
  });
  const db = openDatabase(config.sqlitePath);
  let shutdown: Promise<void> | undefined;
  let stopChat: (() => Promise<void>) | undefined;
  let stopMemory: (() => Promise<void>) | undefined;
  let stopHeartbeat: (() => Promise<void>) | undefined;
  let stopActionInteractions: (() => Promise<void>) | undefined;

  function stop(): Promise<void> {
    shutdown ??= (async () => {
      try {
        await stopActionInteractions?.();
        await stopHeartbeat?.();
        await stopChat?.();
        await stopMemory?.();
        await client.destroy();
      } finally {
        db.close();
      }
    })();
    return shutdown;
  }

  function stopOnSignal(): void {
    void stop().then(() => {
      if (stagingApplicationId && process.connected) process.disconnect?.();
    }).catch((error: unknown) => {
      console.error('Không thể dừng Alya:', errorSummary(error));
      process.exitCode = 1;
    });
  }

  try {
    const channels = createChannelWhitelist(db);
    const ledger = createUsageLedger(db, undefined, readBudgetLimit());
    const trace = createToolTrace(db);
    const turnTimings = createTurnTimings(db);
    startLoopLagSampler();
    // discord.js waits out REST 429s silently. Log them so a slow turn's reply_context or send stage can be explained.
    client.rest.on(RESTEvents.RateLimited, info => {
      console.warn('Discord REST bị giới hạn tốc độ', {
        route: info.route, method: info.method, global: info.global, retryAfterMs: info.retryAfter, limit: info.limit,
      });
    });
    const ai = router && createRouterClient(router);
    const jevConfig = ai && readJevConfig();
    const guard = ai && router && createGuard(ai, ledger, router.chatModel, jevConfig && createJev(jevConfig, ledger));
    const memory = router && ai && await (async () => {
      const store = await createMemoryStore(
        config.sqlitePath === ':memory:' ? ':memory:' : `${config.sqlitePath}.mem0`,
        (text, scope) => embedText(ai, ledger, text, scope),
      );
      const archive = createArchive(db);
      archive.trim();
      const service = createMemoryService({
        archive, store, channels, ledger, allowedGuildIds: config.allowedGuildIds, router: ai, model: router.chatModel, guard,
      });
      stopMemory = registerMemoryEvents(client, service);
      return service;
    })();
    const actionRules = ai ? config.actionRules : [];
    const actionStore = createDiscordActionStore(db);
    const channelAllowed = (guildId: string, channelId: string) => channels.has(guildId, channelId);
    const actionPolicy = createDiscordActionPolicy({ reader: createDiscordActionReader(client), actionRules,
      allowedGuildIds: config.allowedGuildIds, isChannelAllowed: channelAllowed });
    const actionExecutor = createDiscordActionExecutor({ store: actionStore, policy: actionPolicy,
      transport: createDiscordActionTransport(config.token), routeFor: pinActionRoute });
    const heartbeatStore = createHeartbeatStore(db);
    const heartbeat = createHeartbeatManager(heartbeatStore, channels, config.botAdminIds, actionStore);
    const actionInteractions = createDiscordActionInteractions({ store: actionStore, policy: actionPolicy, executor: actionExecutor, channelAllowed,
      ai: ai && router ? { router: ai, model: router.chatModel } : undefined, ledger, trace, heartbeatButton: heartbeat.handleButton });
    stopActionInteractions = actionInteractions.close;
    client.once(Events.ClientReady, actionInteractions.startRecovery);
    registerGateway(client, config.allowedGuildIds, channels, ledger, memory, trace, actionRules, actionInteractions, !stagingApplicationId);
    if (router && ai && guard && memory) {
      const routerTools = createRouterTools({ ...router, ...readToolConfig() }, ledger);
      const incidents = createChannelIncidents(db);
      console.info(jevConfig ? 'Jev đã được cấu hình.' : 'Chưa cấu hình Jev. Alya đang dùng Hy4-flash để phân loại.');
      const soul = readFileSync(new URL('../SOUL.md', import.meta.url), 'utf8').trim();
      const { guidance: chatGuidance } = loadChatGuidance();
      if (config.botAdminIds.size) {
        stopHeartbeat = startHeartbeat(client, {
          store: heartbeatStore,
          report: createHeartbeatReports({
            incidents, archive: memory.archive, store: heartbeatStore, router: ai, ledger, guard, model: router.chatModel, soul, trace,
          }),
          canUse: ({ guildId, channelId, ownerId }) => config.allowedGuildIds.has(guildId) &&
            heartbeat.isAdmin(ownerId) && memory.canAccess({ guildId, channelId }),
        });
      } else {
        console.info('Heartbeat chờ cấu hình BOT_ADMIN_IDS.');
      }
      const skills = await prepareSkills();
      stopChat = registerChat(client, {
        chatGuidance,
        allowedGuildIds: config.allowedGuildIds, channels, ledger, router, soul, captionCache: createCaptionCache(db), memory,
        actionRules: config.actionRules,
        guard,
        heartbeat,
        routerTools,
        skills,
        trace,
        turnTimings,
        onBlocked: incidents.recordBlock,
        onUiOutcome: ({ kind, directive, rendered, dropped }) => console.info(
          `Generative UI: kind=${kind} directive=${directive} rendered=${rendered}${dropped?.length ? ` dropped=${dropped.join(',')}` : ''}`),
        onError: incidents.recordError,
      });
    } else {
      console.info('Chat chưa bật vì thiếu AI_API_KEY. Slash command vẫn hoạt động.');
    }
    process.once('SIGINT', stopOnSignal);
    process.once('SIGTERM', stopOnSignal);
    if (stagingApplicationId && process.send) {
      if (!process.connected) throw new ConfigurationError('Supervisor staging đã ngắt kết nối.');
      process.once('message', message => { if (message === 'stop') stopOnSignal(); });
      process.once('disconnect', () => {
        setTimeout(() => process.exit(1), 10_000).unref();
        stopOnSignal();
      });
      client.once(Events.ClientReady, (readyClient) => {
        if (!readyClient.guilds.cache.some(guild => config.allowedGuildIds.has(guild.id))) {
          console.error('Bot staging chưa được mời vào server thử trong ALLOWED_GUILD_IDS.');
          process.exitCode = 1;
          stopOnSignal();
          return;
        }
        if (process.connected) process.send?.({ ready: version.commit }, () => {});
      });
    }
    await client.login(config.token);
  } catch (error) {
    await stop();
    throw error;
  }
}

await main().catch((error: unknown) => {
  console.error('Không thể khởi động Alya:', errorSummary(error));
  process.exitCode = 1;
});

import { readFileSync } from 'node:fs';
import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { createUsageLedger } from './budget/ledger.js';
import { readDiscordConfig, readJevConfig, readRouterConfig, readToolConfig } from './config.js';
import { createChannelWhitelist } from './db/channel-whitelist.js';
import { openDatabase } from './db/database.js';
import { createToolTrace } from './db/tool-trace.js';
import { registerChat, splitDiscordReply } from './discord/chat.js';
import { registerGateway } from './discord/gateway.js';
import { registerMemoryEvents } from './discord/memory-events.js';
import { createGuard } from './llm/guard.js';
import { createJev } from './llm/jev.js';
import { getReportChannel } from './heartbeat/channel.js';
import { createHeartbeatManager } from './heartbeat/manage.js';
import { createHeartbeatReports } from './heartbeat/report.js';
import { createHeartbeatScheduler } from './heartbeat/scheduler.js';
import { createHeartbeatStore } from './heartbeat/store.js';
import { createRouterClient, embedText } from './llm/router.js';
import { createRouterTools } from './llm/router-tools.js';
import { errorSummary } from './logging.js';
import { createArchive } from './memory/archive.js';
import { createMemoryStore } from './memory/mem0.js';
import { createMemoryService } from './memory/memory.js';
import { createCaptionCache } from './vision/caption-cache.js';

async function main(): Promise<void> {
  const config = readDiscordConfig();
  const router = process.env.AI_API_KEY?.trim() ? readRouterConfig() : undefined;
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message],
  });
  const db = openDatabase(config.sqlitePath);
  let shutdown: Promise<void> | undefined;
  let stopChat: (() => Promise<void>) | undefined;
  let stopMemory: (() => Promise<void>) | undefined;
  let stopHeartbeat: (() => Promise<void>) | undefined;

  function stop(): Promise<void> {
    shutdown ??= (async () => {
      try {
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
    void stop().catch((error: unknown) => {
      console.error('Không thể dừng Alya:', errorSummary(error));
      process.exitCode = 1;
    });
  }

  try {
    const channels = createChannelWhitelist(db);
    const ledger = createUsageLedger(db);
    const trace = createToolTrace(db);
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
    registerGateway(client, config.allowedGuildIds, channels, ledger, memory, trace);
    if (router && ai && guard && memory) {
      const routerTools = createRouterTools({ ...router, ...readToolConfig() }, ledger);
      const recordBlock = db.prepare(`
        INSERT OR IGNORE INTO moderation_events (guild_id, channel_id, message_id, stage, created_at)
        VALUES (@guildId, @channelId, @messageId, @stage, @createdAt)
      `);
      console.info(jevConfig ? 'Jev đã được cấu hình.' : 'Chưa cấu hình Jev. Alya đang dùng Hy4-flash để phân loại.');
      const soul = readFileSync(new URL('../SOUL.md', import.meta.url), 'utf8').trim();
      const heartbeatStore = createHeartbeatStore(db);
      const heartbeat = createHeartbeatManager(heartbeatStore, channels, config.botAdminIds);
      const recordError = db.prepare('INSERT INTO chat_errors (guild_id, channel_id, occurred_at) VALUES (?, ?, ?)');
      if (config.botAdminIds.size) {
        const scheduler = createHeartbeatScheduler({
          store: heartbeatStore,
          report: createHeartbeatReports({
            db, archive: memory.archive, store: heartbeatStore, router: ai, ledger, guard, model: router.chatModel, soul, trace,
          }),
          canUse: ({ guildId, channelId, ownerId }) => config.allowedGuildIds.has(guildId) &&
            heartbeat.isAdmin(ownerId) && memory.canAccess({ guildId, channelId }),
          async resolve({ guildId, channelId, ownerId }) {
            const guild = client.guilds.cache.get(guildId);
            if (!guild?.available) return;
            const actor = await guild.members.fetch({ user: ownerId, force: true, cache: false }).catch(() => undefined);
            if (!actor) return;
            const channel = await getReportChannel(guild, channelId, actor);
            return channel && {
              send: (content, nonce) => channel.send({
                content, allowedMentions: { parse: [] }, nonce, enforceNonce: true,
              }),
            };
          },
          split: splitDiscordReply,
        });
        const timer = setInterval(() => {
          if (!client.isReady()) return;
          void scheduler.tick()?.catch(error => console.warn('Lỗi scheduler heartbeat:', errorSummary(error)));
        }, 5_000);
        timer.unref();
        stopHeartbeat = async () => {
          clearInterval(timer);
          await scheduler.close();
        };
      } else {
        console.info('Heartbeat chờ cấu hình BOT_ADMIN_IDS.');
      }
      stopChat = registerChat(client, {
        allowedGuildIds: config.allowedGuildIds, channels, ledger, router, soul, captionCache: createCaptionCache(db), memory,
        guard,
        heartbeat,
        routerTools,
        trace,
        onBlocked: event => { recordBlock.run({ ...event, createdAt: Date.now() }); },
        onError: ({ guildId, channelId }) => { recordError.run(guildId, channelId, Date.now()); },
      });
    } else {
      console.info('Chat chưa bật vì thiếu AI_API_KEY. Slash command vẫn hoạt động.');
    }
    process.once('SIGINT', stopOnSignal);
    process.once('SIGTERM', stopOnSignal);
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

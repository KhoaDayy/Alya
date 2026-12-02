import type { Client } from 'discord.js';
import { canAccessReportChannel, getReportChannel } from '../heartbeat/channel.js';
import { createHeartbeatScheduler } from '../heartbeat/scheduler.js';
import { heartbeatPollMs } from '../heartbeat/store.js';
import { errorSummary } from '../logging.js';
import { splitDiscordReply } from './reply-presentation.js';

type ScheduleOptions = Pick<Parameters<typeof createHeartbeatScheduler>[0], 'store' | 'report' | 'canUse'>;

export function startHeartbeat(client: Client, options: ScheduleOptions): () => Promise<void> {
  const scheduler = createHeartbeatScheduler({
    ...options,
    async resolve({ guildId, channelId, ownerId }) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild?.available) return;
      const actor = await guild.members.fetch({ user: ownerId, force: true }).catch(() => undefined);
      if (!actor) return;
      const channel = await getReportChannel(guild, channelId, actor);
      return channel && {
        isAllowed: () => {
          const member = guild.members.cache.get(ownerId);
          const current = guild.channels.cache.get(channelId);
          return Boolean(guild.available && member && current && canAccessReportChannel(current, member, guild.members.me));
        },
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
  }, heartbeatPollMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await scheduler.close();
  };
}

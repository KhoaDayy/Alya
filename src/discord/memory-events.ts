import { Events, PermissionFlagsBits } from 'discord.js';
import type { Client, Message, PartialMessage } from 'discord.js';
import { errorSummary } from '../logging.js';
import type { MemoryService } from '../memory/memory.js';

export const memoryNotice = 'Tớ sẽ nhớ vài điều về cậu. Dùng `/memory off` nếu cậu muốn tắt, hoặc `/memory forget` để xóa.';

export function memoryText(message: Message, alyaId: string): string {
  return message.content.replaceAll(`<@${alyaId}>`, '').replaceAll(`<@!${alyaId}>`, '').trim().normalize('NFC');
}

export function registerMemoryEvents(client: Client, memory: MemoryService) {
  const { archive } = memory;
  let reviewing: Promise<void> | undefined;
  function report(error: unknown) {
    console.warn('Lỗi bộ nhớ:', errorSummary(error));
  }

  function record(message: Message, newMessage: boolean) {
    if (!client.user || !message.inGuild() || message.author.bot || message.webhookId || message.system) return;
    const scope = { guildId: message.guildId, channelId: message.channelId };
    if (!memory.canAccess(scope)) return;
    if (newMessage) archive.touch(scope, message.createdTimestamp);
    archive.upsert({
      ...scope, messageId: message.id, userId: message.author.id, createdAt: message.createdTimestamp,
      content: memoryText(message, client.user.id),
    });
  }

  function onCreate(message: Message) {
    try {
      record(message, true);
    } catch (error) {
      report(error);
    }
  }

  function erase(ids: Iterable<string>) {
    try {
      void memory.eraseMessages(ids).catch(report);
    } catch (error) {
      report(error);
    }
  }

  function onUpdate(_old: Message | PartialMessage, message: Message | PartialMessage) {
    if (!message.guildId || !memory.canAccess({ guildId: message.guildId, channelId: message.channelId })) return;
    try {
      if (message.partial || archive.lookup(message.id)?.content !== memoryText(message, client.user?.id ?? '')) {
        erase([message.id]);
        if (!message.partial) record(message, false);
      }
    } catch (error) {
      report(error);
    }
  }

  const onDelete = (message: Message | PartialMessage) => {
    if (message.guildId && memory.canAccess({ guildId: message.guildId, channelId: message.channelId })) erase([message.id]);
  };
  const onBulkDelete = (messages: ReadonlyMap<string, Message | PartialMessage>) => {
    const ids = [...messages.values()]
      .filter(message => message.guildId && memory.canAccess({ guildId: message.guildId, channelId: message.channelId }))
      .map(message => message.id);
    if (ids.length) erase(ids);
  };
  client.on(Events.MessageCreate, onCreate);
  client.on(Events.MessageUpdate, onUpdate);
  client.on(Events.MessageDelete, onDelete);
  client.on(Events.MessageBulkDelete, onBulkDelete);

  async function reviewIdle() {
    archive.trim();
    await memory.retryPurges().catch(report);
    for (const review of archive.due()) {
      try {
        if (!memory.canAccess(review)) {
          archive.finishReview(review);
          continue;
        }
        const guild = client.guilds.cache.get(review.guildId);
        const channel = guild?.channels.cache.get(review.channelId);
        const canRead = () => {
          const current = guild?.channels.cache.get(review.channelId);
          const me = guild?.members.me;
          return !!current?.isSendable() && !!me && Boolean(
            current.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]),
          );
        };
        if (!channel?.isSendable() || !canRead()) {
          archive.finishReview(review);
          continue;
        }
        await memory.review(review, async userId => {
          if (!memory.canAccess(review)) return;
          await channel.send({
            content: `<@${userId}> ${memoryNotice}`,
            allowedMentions: { users: [userId], parse: [] },
          });
        }, canRead);
        archive.finishReview(review);
      } catch (error) {
        // Keep the idle conversation eligible if the router or database is temporarily unavailable.
        report(error);
      }
    }
  }
  const timer = setInterval(() => {
    if (!client.isReady() || reviewing) return;
    reviewing = reviewIdle().catch(report).finally(() => { reviewing = undefined; });
  }, 60_000);
  timer.unref();

  return async () => {
    clearInterval(timer);
    client.off(Events.MessageCreate, onCreate);
    client.off(Events.MessageUpdate, onUpdate);
    client.off(Events.MessageDelete, onDelete);
    client.off(Events.MessageBulkDelete, onBulkDelete);
    await reviewing;
    await memory.drained();
  };
}

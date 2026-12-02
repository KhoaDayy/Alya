import { Events, MessageType } from 'discord.js';
import type { Client, Message } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { errorSummary } from '../logging.js';
import { createChatQueue } from './chat-queue.js';
import { createChatResponder } from './chat-response.js';
import type { ChatResponseOptions } from './chat-response.js';
import { fetchParent } from './reply-context.js';

export function registerChat(
  client: Client,
  options: ChatResponseOptions & {
    allowedGuildIds: ReadonlySet<string>;
    channels: ChannelWhitelist;
  },
): () => Promise<void> {
  const { allowedGuildIds, channels, onError } = options;
  const respond = createChatResponder(options);
  const queue = createChatQueue();

  async function onMessage(message: Message): Promise<void> {
    const alyaId = client.user?.id;
    if (!alyaId || !message.inGuild() || message.author.bot || message.webhookId || message.system) return;
    if (!allowedGuildIds.has(message.guildId)) return;

    const channelAllowed = () => channels.has(message.guildId, message.channelId);
    try {
      if (!channelAllowed()) return;
      let parent: Message<true> | undefined;
      if (!message.mentions.users.has(alyaId)) {
        if (message.type !== MessageType.Reply) return;
        if (message.mentions.repliedUser && message.mentions.repliedUser.id !== alyaId) return;
        parent = await fetchParent(message);
        if (parent?.author.id !== alyaId) return;
      }

      queue.submit(message.author.id, async () => {
        try {
          await respond(message, alyaId, parent, channelAllowed);
        } catch (error) {
          onError?.({ guildId: message.guildId, channelId: message.channelId });
          throw error;
        }
      });
    } catch (error) {
      onError?.({ guildId: message.guildId, channelId: message.channelId });
      console.error('Lỗi đọc tin nhắn Discord:', errorSummary(error));
    }
  }

  client.on(Events.MessageCreate, onMessage);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    return queue.close();
  };
}

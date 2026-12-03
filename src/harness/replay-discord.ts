import { EventEmitter } from 'node:events';
import {
  ChannelType, Collection, DiscordAPIError, Events, MessageType, PermissionFlagsBits, PermissionsBitField, RESTJSONErrorCodes,
} from 'discord.js';
import type { Client, Message, MessageCreateOptions, MessageReplyOptions } from 'discord.js';
import type { ReplayInput } from './fixtures.js';
import type { ReplayResult } from './replay.js';

const alyaId = '100000000000000001';

export function createReplayDiscord({ input, state }: ReplayInput) {
  const { guildId, channelId } = input;
  const replies: ReplayResult['replies'] = [];
  const messages = new Collection<string, Message<true>>();
  const gateway = Object.assign(new EventEmitter(), { user: { id: alyaId } });
  const sender = { id: input.userId, displayName: input.name };
  const bot = { id: alyaId, displayName: 'Alya' };
  const cachedPermissions = new PermissionsBitField(state.historyAllowed
    ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] : []);
  const freshPermissions = new PermissionsBitField(cachedPermissions.bitfield);
  const channel = {
    id: channelId, guildId, type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: () => cachedPermissions,
    async send(options: MessageCreateOptions) {
      if (typeof options.content !== 'string' || options.files?.length) {
        throw new Error('Replay recorded an unexpected Discord follow-up');
      }
      replies.push({ targetId: null, content: options.content });
      return { createdTimestamp: Date.parse(input.at) + replies.length };
    },
    messages: {
      async fetch(options: { message: string } | { before: string; limit: number }) {
        if ('message' in options) {
          const message = messages.get(options.message);
          if (!message) {
            throw new DiscordAPIError({ code: RESTJSONErrorCodes.UnknownMessage, message: 'Unknown Message' },
              RESTJSONErrorCodes.UnknownMessage, 404, 'GET', 'https://discord.example', {});
          }
          return message;
        }
        return new Collection(messages.filter(message => BigInt(message.id) < BigInt(options.before))
          .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).first(options.limit).map(message => [message.id, message]));
      },
    },
  };
  const freshChannel = { ...channel, permissionsFor: () => freshPermissions };
  const guild = {
    id: guildId,
    members: { me: bot, fetch: async ({ user }: { user: string }) => user === sender.id ? sender : null },
    channels: { fetch: async (id: string) => id === channelId ? freshChannel : null },
  };

  function messageFor(row: ReplayInput['state']['messages'][number] | ReplayInput['input'], trigger: boolean) {
    const addressed = trigger && input.addressed === 'mention';
    const message = {
      id: row.id, guildId, channelId, guild, channel,
      author: { id: row.userId, bot: row.userId === alyaId, username: row.name },
      member: { id: row.userId, displayName: row.name },
      content: addressed ? `<@${alyaId}> ${row.text}` : row.text,
      createdTimestamp: Date.parse(row.at),
      type: row.replyTo ? MessageType.Reply : MessageType.Default,
      reference: row.replyTo ? {
        messageId: row.replyTo,
        channelId: trigger ? input.replyChannelId ?? channelId : channelId,
        guildId: trigger ? input.replyGuildId ?? guildId : guildId,
      } : null,
      mentions: { users: new Set(addressed ? [alyaId] : []) },
      attachments: new Map(),
      inGuild: () => true,
      async reply(options: MessageReplyOptions) {
        if (!trigger || typeof options.content !== 'string' || options.files?.length) {
          throw new Error('Replay recorded an unexpected Discord reply');
        }
        replies.push({ targetId: row.id, content: options.content });
        return { createdTimestamp: Date.parse(row.at) + replies.length };
      },
    };
    // The gateway and REST stand-ins implement only the Message surface used by chat.
    return message as unknown as Message<true>;
  }

  for (const row of state.messages) {
    if (row.storedIn !== 'archive' && (row.guildId ?? guildId) === guildId && (row.channelId ?? channelId) === channelId) {
      messages.set(row.id, messageFor(row, false));
    }
  }
  return {
    client: gateway as unknown as Client,
    replies,
    revokeHistory: () => { freshPermissions.remove(PermissionFlagsBits.ReadMessageHistory); },
    async deliver() {
      const message = messageFor(input, true);
      // Await the event listener so queue.close can drain the submitted turn, even after fetchParent awaits.
      for (const listener of gateway.listeners(Events.MessageCreate)) await listener(message);
    },
  };
}

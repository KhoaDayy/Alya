import { EventEmitter } from 'node:events';
import {
  ChannelType, Collection, ComponentType, DiscordAPIError, Events, MessageType, PermissionFlagsBits, PermissionsBitField, RESTJSONErrorCodes,
} from 'discord.js';
import type { APIMessageTopLevelComponent, Client, Message, MessageCreateOptions, MessageReplyOptions } from 'discord.js';
import { componentReplyText } from '../discord/reply-presentation.js';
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
  let card: (Message<true> & { customIds: string[] }) | undefined;
  let refusedPicks = 0;
  let replied!: () => void;
  const firstReply = new Promise<void>(resolve => { replied = resolve; });
  // Members can post; history access follows the fixture.
  const cachedPermissions = new PermissionsBitField([PermissionFlagsBits.SendMessages, ...state.historyAllowed
    ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] : []]);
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
    members: {
      me: bot,
      fetch: async (options: string | { user: string }) => (typeof options === 'string' ? options : options.user) === sender.id ? sender : null,
    },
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
        if (!trigger || options.files?.length) throw new Error('Replay recorded an unexpected Discord reply');
        // Signal after the sender has recorded the card's message ID, which happens once this reply resolves.
        setTimeout(replied, 0);
        if (typeof options.content !== 'string') return recordCard(row, options);
        replies.push({ targetId: row.id, content: options.content });
        return { createdTimestamp: Date.parse(row.at) + replies.length };
      },
    };
    // The gateway and REST stand-ins implement only the Message surface used by chat.
    return message as unknown as Message<true>;
  }

  /** Records a Components V2 card as its history text and button labels, and returns it as a message that can be replied to. */
  function recordCard(row: { id: string; at: string }, options: MessageReplyOptions) {
    if (card || !options.components?.length) throw new Error('Replay recorded an unexpected Discord reply');
    const raw = options.components.map(component =>
      ('toJSON' in component ? component.toJSON() : component) as APIMessageTopLevelComponent);
    const buttons = raw.flatMap((component): readonly object[] => 'components' in component ? component.components : [])
      .flatMap(item => {
        const { custom_id: customId, label } = item as { custom_id?: string; label?: string };
        return customId && label ? [{ id: customId, label }] : [];
      });
    const id = String(BigInt(row.id) + 1n);
    const createdTimestamp = Date.parse(row.at) + 1;
    replies.push({ targetId: row.id, content: componentReplyText(raw), cardId: id, choices: buttons.map(button => button.label),
      dividers: raw.filter(component => component.type === ComponentType.Separator).length });
    const sent = Object.assign(messageFor({ id, userId: alyaId, name: 'Alya', text: '', at: new Date(createdTimestamp).toISOString(),
      replyTo: row.id, storedIn: 'discord' }, false), {
      components: raw.map(component => ({ ...component, toJSON: () => component })),
      customIds: buttons.map(button => button.id),
      async reply(answer: MessageReplyOptions) {
        if (typeof answer.content !== 'string' || answer.files?.length) throw new Error('Replay recorded an unexpected Discord reply');
        replies.push({ targetId: id, content: answer.content });
        return { createdTimestamp: createdTimestamp + replies.length };
      },
    });
    card = sent;
    messages.set(id, sent);
    return sent;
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
    refusedPicks: () => refusedPicks,
    async deliver() {
      const message = messageFor(input, true);
      // Await the event listener so queue.close can drain the submitted turn, even after fetchParent awaits.
      for (const listener of gateway.listeners(Events.MessageCreate)) await listener(message);
      if (input.picks) {
        // The turn runs in the chat queue; press buttons only once Alya has answered the trigger.
        const timeout = new Promise<void>(resolve => { setTimeout(resolve, 5_000).unref(); });
        await Promise.race([firstReply, timeout]);
      }
      for (const { index, userId = input.userId } of input.picks ?? []) {
        const pressed = card;
        const customId = pressed?.customIds[index];
        if (!pressed || !customId) {
          throw new Error(`Replay pick ${index} has no matching button; first reply: ${JSON.stringify(replies[0]?.content.slice(0, 120))}`);
        }
        // The click happens just after the card, so it is the newest message ID in the channel.
        const interaction = {
          id: String(BigInt(pressed.id) + 1n), createdTimestamp: pressed.createdTimestamp + 1, customId, guildId, channelId, user: { id: userId }, message: pressed,
          memberPermissions: new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]),
          inGuild: () => true, isButton: () => true, isAutocomplete: () => false, isChatInputCommand: () => false,
          isUserContextMenuCommand: () => false,
          update: async () => {},
          reply: async () => { refusedPicks++; },
          followUp: async () => { refusedPicks++; },
        };
        for (const listener of gateway.listeners(Events.InteractionCreate)) await listener(interaction);
      }
    },
  };
}

import { ButtonInteraction, Message, MessageContextMenuCommandInteraction, MessageFlags, UserContextMenuCommandInteraction } from 'discord.js';
import type { DiscordAction } from '../tools/contracts.js';

export type DiscordMessageAction = 'discord_pin_message' | 'discord_unpin_message';

export type DiscordActionRequest =
  | { readonly action: 'discord_get_member_info'; readonly subject: 'self' | 'selected' }
  | { readonly action: Exclude<DiscordAction, 'discord_get_member_info'> };

type ActionScope = {
  readonly guildId: string;
  readonly channelId: string;
  readonly actorId: string;
  readonly sourceId: string;
};

export type DiscordActionConfirmationBinding = ActionScope & {
  readonly cardMessageId: string;
  readonly messageId: string;
  readonly action: DiscordMessageAction;
};

type ActionSource =
  | { readonly source: 'message' }
  | { readonly source: 'user_context_menu'; readonly selectedMemberId: string }
  | { readonly source: 'message_context_menu'; readonly messageId: string }
  | { readonly source: 'confirmation'; readonly messageId: string; readonly action: DiscordMessageAction;
      readonly confirmationId: string; readonly cardMessageId: string };

declare const contextBrand: unique symbol;
export type DiscordActionContext = ActionScope & ActionSource & { readonly [contextBrand]: true };

export type DiscordActionTarget = { readonly guildId: string } & (
  | { readonly kind: 'guild' }
  | { readonly kind: 'member'; readonly memberId: string }
  | { readonly kind: 'message'; readonly channelId: string; readonly messageId: string }
);

const contexts = new WeakSet<DiscordActionContext>();

function isSnowflake(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9]\d{16,19}$/.test(id);
}

function bind(scope: ActionScope, source: ActionSource): DiscordActionContext | undefined {
  if (![scope.guildId, scope.channelId, scope.actorId, scope.sourceId].every(isSnowflake)) return;
  const context = Object.freeze({ ...scope, ...source }) as DiscordActionContext;
  contexts.add(context);
  return context;
}

/** Call only with the current event from Alya's Discord gateway. */
export function createDiscordActionContext(
  event: Message | UserContextMenuCommandInteraction | MessageContextMenuCommandInteraction,
): DiscordActionContext | undefined {
  if (event instanceof Message) {
    if (!event.inGuild() || event.author?.bot !== false || event.author.system || event.webhookId || event.system) return;
    const { guildId, channelId, id: sourceId } = event;
    return bind({ guildId, channelId, sourceId, actorId: event.author.id }, { source: 'message' });
  }

  if (!(event instanceof UserContextMenuCommandInteraction || event instanceof MessageContextMenuCommandInteraction) ||
    !event.inGuild() || event.user.bot || event.user.system) return;
  const { guildId, channelId, id: sourceId, targetId } = event;
  const scope = { guildId, channelId, sourceId, actorId: event.user.id };
  if (!isSnowflake(targetId)) return;
  if (event instanceof UserContextMenuCommandInteraction) {
    if (event.targetUser?.id !== targetId) return;
    return bind(scope, { source: 'user_context_menu', selectedMemberId: targetId });
  }

  if (!matchesMessageTarget(event.targetMessage, targetId, channelId, guildId)) return;
  return bind(scope, { source: 'message_context_menu', messageId: targetId });
}

function matchesMessageTarget(
  target: Message | { id: string; channel_id: string; guild_id?: string } | null,
  id: string,
  channelId: string,
  guildId: string,
): boolean {
  if (target?.id !== id) return false;
  // discord.js may return a raw resolved message when the channel is uncached.
  const targetChannelId = target instanceof Message ? target.channelId : target.channel_id;
  const targetGuildId = target instanceof Message ? target.guildId : target.guild_id;
  return targetChannelId === channelId && (targetGuildId == null || targetGuildId === guildId);
}

/** The executor supplies the binding from server-side pending storage after identifying the confirm button. */
export function createDiscordActionConfirmationContext(
  event: ButtonInteraction,
  binding: DiscordActionConfirmationBinding,
): DiscordActionContext | undefined {
  if (!(event instanceof ButtonInteraction) || !event.inGuild() || event.user.bot || event.user.system ||
    event.user.id !== binding.actorId || event.guildId !== binding.guildId || event.channelId !== binding.channelId ||
    event.message.id !== binding.cardMessageId || event.message.channelId !== binding.channelId ||
    !event.message.flags.has(MessageFlags.Ephemeral) || event.id === binding.sourceId ||
    ![event.id, binding.messageId, binding.cardMessageId].every(isSnowflake) ||
    (binding.action !== 'discord_pin_message' && binding.action !== 'discord_unpin_message')) return;
  const { guildId, channelId, actorId, sourceId, messageId, action, cardMessageId } = binding;
  return bind({ guildId, channelId, actorId, sourceId }, {
    source: 'confirmation', messageId, action, cardMessageId, confirmationId: event.id,
  });
}

/** Resolve only server-bound targets. The caller still needs a fresh policy decision. */
export function resolveDiscordActionTarget(
  context: DiscordActionContext | undefined,
  request: DiscordActionRequest,
): DiscordActionTarget | undefined {
  if (!context || !contexts.has(context) || !request || typeof request !== 'object' || !Object.hasOwn(request, 'action')) return;
  const { guildId, channelId, source } = context;
  const keys = Object.keys(request);
  switch (request.action) {
    case 'discord_get_server_info':
      if (keys.length !== 1 || (source !== 'message' && source !== 'user_context_menu')) return;
      return { kind: 'guild', guildId };
    case 'discord_get_member_info':
      if (keys.length !== 2 || !Object.hasOwn(request, 'subject') ||
        (source !== 'message' && source !== 'user_context_menu')) return;
      if (request.subject === 'self') return { kind: 'member', guildId, memberId: context.actorId };
      if (request.subject === 'selected' && source === 'user_context_menu') {
        return { kind: 'member', guildId, memberId: context.selectedMemberId };
      }
      return;
    case 'discord_pin_message':
    case 'discord_unpin_message':
      if (keys.length !== 1 || (source !== 'message_context_menu' &&
        (source !== 'confirmation' || context.action !== request.action))) return;
      return { kind: 'message', guildId, channelId, messageId: context.messageId };
  }
}

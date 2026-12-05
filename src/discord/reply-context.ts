import { DiscordAPIError, MessageType, RESTJSONErrorCodes } from 'discord.js';
import type { Message } from 'discord.js';
import { componentReplyText } from './reply-presentation.js';

export const alyaMentionText = '@Alya (cậu)';

export async function fetchParent(
  message: Message<true>,
  known?: ReadonlyMap<string, Message<true>>,
): Promise<Message<true> | undefined> {
  const reference = message.reference;
  const id = reference?.messageId;
  if (
    message.type !== MessageType.Reply || !id ||
    reference.channelId !== message.channelId ||
    (reference.guildId && reference.guildId !== message.guildId) ||
    BigInt(id) >= BigInt(message.id)
  ) return;

  try {
    return known?.get(id) ?? await message.channel.messages.fetch({ message: id, cache: false });
  } catch (error) {
    if (
      error instanceof DiscordAPIError &&
      (error.code === RESTJSONErrorCodes.UnknownMessage ||
       error.code === RESTJSONErrorCodes.MissingAccess ||
       error.code === RESTJSONErrorCodes.MissingPermissions)
    ) return;
    throw error;
  }
}

export function rawReplyText(message: Message<true>, alyaId: string): string {
  return message.content || (message.author.id === alyaId ? componentReplyText(message.components ?? []) : '');
}

export function describeMessage(message: Message<true>, alyaId: string, rawContent = rawReplyText(message, alyaId)) {
  const isAlya = message.author.id === alyaId;
  let content = rawContent.replaceAll(`<@${alyaId}>`, alyaMentionText).replaceAll(`<@!${alyaId}>`, alyaMentionText);
  if (isAlya) {
    // A previous model reply may have guessed an ID. Keep numeric references in the transcript fields.
    content = content.replace(/\b(ID(?:[ \t]*[:：=#-][ \t]*|[ \t]+))[1-9]\d{16,19}\b/gi, '$1[đã ẩn]')
      .replace(/\b[1-9]\d{16,19}\b/g, id => id === alyaId ? '[đã ẩn]' : id);
  }
  return {
    messageId: message.id,
    senderId: isAlya ? undefined : message.author.id,
    name: isAlya ? 'Alya' : message.member?.displayName ?? message.author.globalName ?? message.author.username,
    // Omitted for other senders to keep the transcript short.
    isAlya: isAlya || undefined,
    replyTo: message.type === MessageType.Reply && message.reference?.channelId === message.channelId
      ? message.reference.messageId
      : undefined,
    content,
  };
}

export async function readReplyContext(
  trigger: Message<true>,
  parent?: Message<true>,
) {
  const recent = await trigger.channel.messages.fetch({ before: trigger.id, limit: 20, cache: false });
  const context = new Map(recent);
  const replyChain: Message<true>[] = [];
  let previous = parent ?? await fetchParent(trigger, context);
  while (previous) {
    replyChain.push(previous);
    context.set(previous.id, previous);
    previous = await fetchParent(previous, context);
  }

  const history = [...context.values()]
    .sort((left, right) => BigInt(left.id) < BigInt(right.id) ? -1 : 1);
  return { history, replyChain };
}

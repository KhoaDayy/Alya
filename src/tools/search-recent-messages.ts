import { RESTJSONErrorCodes } from 'discord.js';
import type { Message } from 'discord.js';
import { z } from 'zod';
import { describeMessage } from '../discord/reply-context.js';
import { defineTool } from './definition.js';
import { historyDenied } from './state-policy.js';

const searchArgs = z.strictObject({
  query: z.string().trim().min(2).max(100).describe('Từ hoặc cụm từ có thể xuất hiện nguyên văn trong tin cũ.'),
});

export function defineDiscordHistoryTool(
  trigger: Message<true>,
  alyaId: string,
  canRead = () => true,
  canReadAuthor = (_userId: string) => true,
) {
  return defineTool('search_recent_messages', 'Tìm một chi tiết trong tối đa 100 tin trước lượt gọi, cùng kênh Discord.', searchArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read'],
    resultLimitBytes: 16 * 1024,
  }, async ({ query }) => {
    if (!canRead()) return historyDenied();
    const messages = await trigger.channel.messages.fetch({ before: trigger.id, limit: 100, cache: false })
      .catch((error: unknown) => {
        if (!canRead() || (typeof error === 'object' && error && 'code' in error &&
          (error.code === RESTJSONErrorCodes.MissingAccess || error.code === RESTJSONErrorCodes.MissingPermissions))) return;
        throw error;
      });
    if (!messages || !canRead()) return historyDenied();
    const needle = query.normalize('NFC').toLocaleLowerCase('vi-VN');
    const matches = [];
    for (const message of messages.values()) {
      if (message.guildId !== trigger.guildId || message.channelId !== trigger.channelId ||
          BigInt(message.id) >= BigInt(trigger.id) || message.createdTimestamp > trigger.createdTimestamp ||
          !canReadAuthor(message.author.id)) continue;
      const item = describeMessage(message, alyaId);
      const content = item.content.normalize('NFC');
      const index = content.toLocaleLowerCase('vi-VN').indexOf(needle);
      if (index < 0) continue;
      const start = Math.max(0, index - 80);
      const end = start + 360;
      const excerpt = `${start > 0 ? '…' : ''}${content.slice(start, end)}${end < content.length ? '…' : ''}`;
      matches.push({ ...item, content: excerpt });
      if (matches.length === 5) break;
    }
    return { matches };
  });
}

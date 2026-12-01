import type { Message } from 'discord.js';
import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import { z } from 'zod';
import { errorSummary } from '../logging.js';
import { asksForCurrentTime, calendarDate, localTimeFacts } from './local-time.js';
import { describeMessage } from './reply-context.js';

export type ChatTool = {
  definition: ChatCompletionFunctionTool;
  execute: (args: string) => Promise<string>;
};

export function defineTool<Schema extends z.ZodType>(
  name: string,
  description: string,
  schema: Schema,
  run: (args: z.output<Schema>) => unknown,
): ChatTool {
  const parameters = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  delete parameters.$schema;
  return {
    definition: { type: 'function', function: { name, description, parameters } },
    async execute(args) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(args);
      } catch {
        return JSON.stringify({ error: 'Tham số phải là JSON hợp lệ.' });
      }
      const validated = schema.safeParse(parsed);
      if (!validated.success) return JSON.stringify({ error: 'Tham số không đúng schema.' });
      try {
        return JSON.stringify(await run(validated.data));
      } catch (error) {
        console.warn(`Lỗi công cụ ${name}:`, errorSummary(error));
        return JSON.stringify({ error: 'Công cụ không lấy được kết quả.' });
      }
    },
  };
}

const calendarArgs = z.strictObject({
  date: z.iso.date().optional().describe('Ngày cụ thể theo YYYY-MM-DD. Mặc định là ngày gửi tin theo giờ Việt Nam.'),
  day_offset: z.number().int().min(-366).max(366).optional().describe('Số ngày cộng vào mốc. Ví dụ: ngày mai là 1.'),
});
const searchArgs = z.strictObject({
  query: z.string().trim().min(2).max(100).describe('Từ hoặc cụm từ có thể xuất hiện nguyên văn trong tin cũ.'),
});
const historyArgs = searchArgs.extend({
  after: z.iso.date().optional().describe('Ngày bắt đầu tìm, tính cả ngày này theo giờ Việt Nam.'),
  before: z.iso.date().optional().describe('Ngày cuối tìm, tính cả ngày này theo giờ Việt Nam.'),
});
type HistoryRange = { since?: number; until?: number };

export function defineHistoryTool(search: (query: string, range: HistoryRange) => unknown): ChatTool {
  return defineTool('search_history', 'Tìm tin lưu trong 90 ngày của đúng kênh hiện tại, có thể giới hạn theo ngày.', historyArgs,
    ({ query, after, before }) => {
      if (after && before && after > before) return { error: 'Ngày bắt đầu cần sớm hơn hoặc bằng ngày kết thúc.' };
      return search(query, {
        since: after ? Date.parse(`${after}T00:00:00+07:00`) : undefined,
        until: before ? Date.parse(`${before}T00:00:00+07:00`) + 86_400_000 : undefined,
      });
    });
}

export function defineRecentHistoryTool(read: (since: number, before: number) => unknown, timestamp: number): ChatTool {
  return defineTool('recent_history', 'Đọc tối đa 25 tin trong kênh hiện tại. Mặc định lấy từ đầu ngày Việt Nam.', z.strictObject({
    date: z.iso.date().optional().describe('Một ngày cụ thể theo giờ Việt Nam.'),
    hours: z.number().int().min(1).max(168).optional().describe('Khoảng giờ lùi từ thời điểm hỏi.'),
  }), ({ date, hours }) => {
    const start = Date.parse(`${date ?? calendarDate(timestamp).date}T00:00:00+07:00`);
    if (date) return read(start, Math.min(start + 86_400_000 - 1, timestamp - 1));
    return read(hours ? timestamp - hours * 3_600_000 : start, timestamp - 1);
  });
}

export function createChatTools(
  trigger: Message<true>,
  alyaId: string,
  inspectImages?: (messageId: string) => unknown,
  memory?: { search: (query: string, range: HistoryRange) => unknown; remember?: () => unknown },
): ChatTool[] {
  const tools: ChatTool[] = [
    defineTool('get_calendar_date', 'Tính ngày và thứ theo lịch Việt Nam.', calendarArgs, ({ date, day_offset }) =>
      calendarDate(trigger.createdTimestamp, day_offset, date)),
  ];
  if (asksForCurrentTime(trigger.content)) {
    tools.push(defineTool('get_local_time', 'Lấy giờ, ngày, thứ và múi giờ Việt Nam tại lúc tin được gửi.', z.strictObject({}),
      () => localTimeFacts(trigger.createdTimestamp)));
  }
  if (memory) {
    tools.push(defineHistoryTool(memory.search));
    if (memory.remember) {
      tools.push(defineTool('remember', 'Ghi nhớ điều người gửi dặn trong chính tin hiện tại. Gọi một lần và dựa vào kết quả để xác nhận.', z.strictObject({}), memory.remember));
    }
  } else {
    tools.push(
    defineTool('search_recent_messages', 'Tìm một chi tiết trong tối đa 100 tin trước lượt gọi, cùng kênh Discord.', searchArgs, async ({ query }) => {
      const messages = await trigger.channel.messages.fetch({ before: trigger.id, limit: 100, cache: false });
      const needle = query.normalize('NFC').toLocaleLowerCase('vi-VN');
      const matches = [];
      for (const message of messages.values()) {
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
    }));
  }
  if (inspectImages) {
    tools.push(defineTool(
      'inspect_message_images',
      'Đọc ảnh trong một tin cũ có attachments trong ngữ cảnh hiện tại.',
      z.strictObject({ message_id: z.string().regex(/^[1-9]\d{0,19}$/) }),
      ({ message_id }) => inspectImages(message_id),
    ));
  }
  return tools;
}

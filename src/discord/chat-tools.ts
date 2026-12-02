import type { Message } from 'discord.js';
import type { ToolExecutionContext } from '../tools/contracts.js';
import type { ChatTool } from '../tools/definition.js';
import { defineCalendarDateTool } from '../tools/get-calendar-date.js';
import { defineLocalTimeTool } from '../tools/get-local-time.js';
import { defineInspectImagesTool } from '../tools/inspect-message-images.js';
import { defineRememberTool } from '../tools/remember.js';
import { defineHistoryTool } from '../tools/search-history.js';
import type { HistoryRange } from '../tools/search-history.js';
import { defineDiscordHistoryTool } from '../tools/search-recent-messages.js';
import { asksForCurrentTime } from './local-time.js';

export function createChatTools(
  trigger: Message<true>,
  alyaId: string,
  inspectImages?: { enabled: boolean; run: (messageId: string) => unknown },
  memory?: {
    search: (query: string, range: HistoryRange) => unknown;
    excerpt?: (anchor: string) => unknown;
    remember?: (execution?: ToolExecutionContext) => unknown;
    canRead?: () => boolean;
  },
  discordHistory?: { canRead: () => boolean; canReadAuthor: (userId: string) => boolean },
): ChatTool[] {
  const tools = [defineCalendarDateTool(trigger.createdTimestamp)];
  if (asksForCurrentTime(trigger.content)) tools.push(defineLocalTimeTool(trigger.createdTimestamp));
  if (memory) {
    tools.push(defineHistoryTool(memory.search, memory.canRead, memory.excerpt));
    if (memory.remember) tools.push(defineRememberTool(memory.remember));
  } else {
    tools.push(defineDiscordHistoryTool(trigger, alyaId, discordHistory?.canRead, discordHistory?.canReadAuthor));
  }
  if (inspectImages) tools.push(defineInspectImagesTool(inspectImages.run, inspectImages.enabled));
  return tools;
}

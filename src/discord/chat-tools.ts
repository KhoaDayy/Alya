import type { Message, UserContextMenuCommandInteraction } from 'discord.js';
import { toolError } from '../llm/tool-dispatch.js';
import type { ToolExecutionContext, ToolPermission } from '../tools/contracts.js';
import type { ChatTool } from '../tools/definition.js';
import { defineMemberInfoTool, memberInfoAction } from '../tools/discord/member-info.js';
import { defineServerInfoTool, serverInfoAction } from '../tools/discord/server-info.js';
import { defineCalendarDateTool } from '../tools/get-calendar-date.js';
import { defineLocalTimeTool } from '../tools/get-local-time.js';
import { defineInspectImagesTool } from '../tools/inspect-message-images.js';
import { defineRememberTool } from '../tools/remember.js';
import { defineHistoryTool } from '../tools/search-history.js';
import type { HistoryRange } from '../tools/search-history.js';
import { defineDiscordHistoryTool } from '../tools/search-recent-messages.js';
import type { DiscordActionPolicy } from './action-policy.js';
import { createDiscordActionContext } from './action-targets.js';
import { asksForCurrentTime } from './local-time.js';

export async function createDiscordReadTools(
  event: Message | UserContextMenuCommandInteraction,
  policy: DiscordActionPolicy,
  isActive: () => boolean,
) {
  const context = createDiscordActionContext(event);
  const tools: ChatTool[] = [];
  const permissions = new Set<ToolPermission>();
  const rechecks = new Map<string, (active?: () => boolean) => Promise<boolean>>();
  if (context?.source !== 'message' && context?.source !== 'user_context_menu') return { tools, permissions, rechecks };

  const audience = context.source === 'message' ? 'channel' : 'requester';
  const requests = audience === 'channel'
    ? [{ action: serverInfoAction }, { action: memberInfoAction, subject: 'self' }] as const
    : [{ action: memberInfoAction, subject: 'selected' }] as const;
  const candidates = await Promise.all(requests.map(async request => {
    const { action } = request;
    const verify = async (active = isActive) => {
      if (!active()) return;
      const decision = await policy.authorize(context, request, active);
      if (active() && decision.status === 'allowed' && decision.action === action && decision.audience === audience) {
        return decision.target;
      }
    };
    if (!await verify()) return;
    let used = false;
    const read = async (execution?: ToolExecutionContext) => {
      const active = () => isActive() && execution?.isAllowed() === true && !execution.signal.aborted;
      if (!active()) return toolError('denied');
      // Reserve before awaiting Discord so concurrent calls share the same per-turn quota.
      if (used) return toolError('rate_limited');
      used = true;
      const target = await verify(active);
      if (action === serverInfoAction && target?.kind === 'guild') return { name: target.name };
      if (action === memberInfoAction && target?.kind === 'member') return { display_name: target.displayName };
      return toolError('denied');
    };
    const tool = action === serverInfoAction ? defineServerInfoTool(read) : defineMemberInfoTool(request.subject, read);
    return { action, tool, recheck: async (active = isActive) => Boolean(await verify(active)) };
  }));
  for (const candidate of candidates) {
    if (!candidate || !isActive()) continue;
    tools.push(candidate.tool);
    permissions.add(candidate.action);
    rechecks.set(candidate.action, candidate.recheck);
  }
  return { tools, permissions, rechecks };
}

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

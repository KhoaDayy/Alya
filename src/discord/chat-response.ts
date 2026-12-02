import type { UsageLedger } from '../budget/ledger.js';
import type { ModerationEvent } from '../db/channel-incidents.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { heartbeatRequest } from '../heartbeat/manage.js';
import type { HeartbeatManager } from '../heartbeat/manage.js';
import { runChatTurn } from '../llm/agent-turn.js';
import type { Guard } from '../llm/guard.js';
import { errorSummary } from '../logging.js';
import type { MemoryService } from '../memory/memory.js';
import { rememberRequest } from '../memory/remember-request.js';
import { createRouterClient } from '../providers/9router/client.js';
import type { GeneratedImage, RouterTools, WebSource } from '../providers/9router/tools.js';
import type { ExternalSkills } from '../skills/external-catalog.js';
import type { ToolExecutionContext, ToolPermission } from '../tools/contracts.js';
import { defineRecentHistoryTool } from '../tools/recent-history.js';
import { createToolRegistry } from '../tools/registry.js';
import { historyDenied, stateToolError } from '../tools/state-policy.js';
import { imagesIn } from '../vision/attachments.js';
import type { DiscordImage } from '../vision/attachments.js';
import type { CaptionCache } from '../vision/caption-cache.js';
import { createVision } from '../vision/vision.js';
import { buildChatPrompt } from './chat-prompt.js';
import { createChatTools } from './chat-tools.js';
import { memoryNotice, memoryText } from './memory-events.js';
import { describeMessage, readReplyContext } from './reply-context.js';
import { buildDiscordReply, compactSourceLinks, splitDiscordReply } from './reply-presentation.js';
import { createResearchTools } from './research-tools.js';
import { asksForChannelRecap, createTurnSkills } from './turn-skills.js';
import { PermissionFlagsBits } from 'discord.js';
import type { Message } from 'discord.js';

const limitReply = 'Tớ chưa trả lời được lúc này.';
const blockedReply = 'Mấy nội dung 18+ thì tớ xin kiếu nhé.';

export type ChatResponseOptions = {
  ledger: UsageLedger;
  captionCache: CaptionCache;
  router: { baseURL: string; apiKey: string; chatModel: string; visionModel: string; visionEnabled: boolean };
  soul: string;
  memory?: MemoryService;
  guard?: Guard;
  onBlocked?: (event: ModerationEvent) => void;
  onError?: (scope: { guildId: string; channelId: string }) => void;
  heartbeat?: HeartbeatManager;
  routerTools?: RouterTools;
  trace?: ToolTrace;
  externalSkills?: ExternalSkills;
};

export function createChatResponder(options: ChatResponseOptions) {
  const { ledger, soul, guard, heartbeat, onError } = options;
  const router = createRouterClient(options.router);
  const vision = createVision(router, ledger, options.captionCache, options.router.visionModel, options.router.visionEnabled);

  return async function respond(
    message: Message<true>,
    alyaId: string,
    parent: Message<true> | undefined,
    channelAllowed: () => boolean,
  ): Promise<void> {
    const scope = { guildId: message.guildId, channelId: message.channelId, userId: message.author.id };
    const historyPermissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
    const canReadHistory = () => !!message.member &&
      !!message.channel.permissionsFor(message.member)?.has(historyPermissions);
    const canReadArchive = () => channelAllowed() && Boolean(options.memory?.canAccess(scope)) && canReadHistory();
    const canReadDiscordHistory = () => channelAllowed() && (options.memory?.canAccess(scope) ?? true) &&
      (typeof message.channel.permissionsFor !== 'function' || canReadHistory());
    const memory = options.memory && canReadArchive() ? options.memory : undefined;
    const text = memoryText(message, alyaId);
    const send = async (chunk: string, participated = true, image?: GeneratedImage) => {
      if (!channelAllowed()) return;
      const reply = await message.reply({
        ...buildDiscordReply(chunk, image),
        allowedMentions: { parse: [], repliedUser: false },
        failIfNotExists: true,
      });
      if (participated) memory?.archive.participated(scope, message.createdTimestamp, reply.createdTimestamp);
    };
    const refuse = async (stage: ModerationEvent['stage']) => {
      if (!channelAllowed()) return;
      options.onBlocked?.({ guildId: scope.guildId, channelId: scope.channelId, messageId: message.id, stage });
      await send(blockedReply, false);
    };
    const heartbeatAction = heartbeatRequest(text);
    if (heartbeatAction && !heartbeat?.isAdmin(message.author.id)) {
      return send('Lịch heartbeat chỉ admin của Alya mới quản lý được nhé.', false);
    }
    const heartbeatTool = heartbeatAction && heartbeat?.tool(message, heartbeatAction);
    const explicit = memory && rememberRequest(text);
    const currentSource = { ...scope, messageId: message.id, createdAt: message.createdTimestamp, content: text };
    const canRemember = () => canReadArchive() && Boolean(memory?.canRemember(currentSource));
    let saved = false;
    let rememberInterrupted = false;
    let attempt: Promise<boolean> | undefined;
    const remember = async (execution?: ToolExecutionContext) => {
      const canWrite = () => (execution?.isAllowed() ?? true) && canRemember();
      if (!memory || !canWrite()) return stateToolError('denied', 'Không có quyền ghi nhớ tin nhắn này.');
      attempt ??= memory.remember(currentSource, canWrite);
      const written = await attempt;
      if (!canWrite()) return stateToolError('denied', 'Không còn quyền ghi nhớ tin nhắn này.');
      saved = written;
      return { saved };
    };
    const triggerImages = imagesIn(message);
    let generated: GeneratedImage | undefined;
    let sources: WebSource[] = [];
    let content: string | undefined;
    const { history, replyChain } = await readReplyContext(message, parent);
    if (!channelAllowed()) return;
    const imagesByMessage = new Map<string, DiscordImage[]>();
    for (const entry of [...history, message]) {
      const images = entry === message ? triggerImages : imagesIn(entry);
      if (images.length > 0) imagesByMessage.set(entry.id, images);
    }
    const refersToImage = !text || /(?:^|[^\p{L}])(?:ảnh|hình(?!\s+như)|tấm này|tấm đó|cái này|cái đó|gì đây|gì vậy|image|picture|screenshot)(?=$|[^\p{L}])/iu.test(text);
    const source = imagesByMessage.has(message.id)
      ? message
      : (!guard || refersToImage) ? replyChain.find(entry => imagesByMessage.has(entry.id)) : undefined;
    let skillAllowed = () => true;
    const turn = { guildId: message.guildId, userId: message.author.id, isAllowed: () => channelAllowed() && skillAllowed() };
    const preparedImages = source && await vision.prepare(source.id, imagesByMessage.get(source.id) ?? [], turn, true, Boolean(guard));
    if (preparedImages?.blocked) return refuse('attachment');
    const route = await guard?.route({
      message: text,
      replyContext: (replyChain.length ? replyChain.slice(0, 3) : history.slice(-3))
        .map(entry => describeMessage(entry, alyaId).content.slice(0, 2_000)),
      imageDescriptions: preparedImages?.images.flatMap(image => image.caption ? [image.caption] : []) ?? [],
    }, turn);
    if (route?.status === 'blocked') return refuse('input');
    if (route?.status === 'limit') return send(limitReply, false);
    if (route && route.status !== 'ok') {
      if (route.status === 'unavailable') {
        onError?.(scope);
        console.warn('Không phân loại được tin Discord.');
      }
      return;
    }
    if (!channelAllowed()) return;
    const canSearchHistory = route?.canSearchHistory ?? true;
    const hasImagesToInspect = [...imagesByMessage.keys()].some(id => id !== message.id && id !== source?.id);
    const canInspectImages = vision.enabled && hasImagesToInspect;
    const recalled = !explicit && memory ? await memory.search(scope, text, canReadArchive).catch(error => {
      console.warn('Lỗi tìm ký ức:', errorSummary(error));
    }) : undefined;
    let blockedTool = false;
    const researchRouter = options.routerTools;
    const research = researchRouter && guard && route
      ? createResearchTools(researchRouter, guard, vision, turn, text, route, () => { blockedTool = true; })
      : undefined;
    const inspectImages = hasImagesToInspect ? {
      enabled: vision.enabled,
      async run(messageId: string) {
        const images = imagesByMessage.get(messageId);
        if (!images || messageId === message.id || messageId === source?.id) {
          return { error: 'Tin này không có ảnh khác trong ngữ cảnh hiện tại.' };
        }
        const inspected = await vision.prepare(messageId, images, turn, false, Boolean(guard));
        if (inspected.blocked) {
          blockedTool = true;
          return { error: 'Ảnh bị chặn.' };
        }
        return inspected;
      },
    } : undefined;
    const tools = createChatTools(message, alyaId, inspectImages, memory && {
      search: (query, range) => ({
        matches: memory.archive.search(scope, query, message.createdTimestamp, range)
          .map(({ messageId, userId, createdAt, content }) => ({ messageId, senderId: userId, createdAt, content: content.slice(0, 360) })),
      }),
      canRead: canReadArchive,
      remember: explicit ? remember : undefined,
    }, {
      canRead: canReadDiscordHistory,
      canReadAuthor: userId => !options.memory?.archive.state({ ...scope, userId }).disabled,
    }).filter(tool => canSearchHistory || !['search_history', 'search_recent_messages'].includes(tool.definition.function.name));
    if (heartbeatTool) tools.push(heartbeatTool);
    if (memory && asksForChannelRecap(text)) {
      tools.push(defineRecentHistoryTool((since, before) => ({
        messages: memory.archive.recent(scope, since, before)
          .map(({ messageId, createdAt, content }) => ({ messageId, createdAt, content: content.slice(0, 360) })),
      }), message.createdTimestamp, canReadArchive));
    }
    if (research) tools.push(...research.candidates);
    const permissions = new Set<ToolPermission>();
    if (memory) permissions.add('read_archive');
    if (explicit) permissions.add('remember_current_message');
    if (heartbeatTool) permissions.add('manage_heartbeat');
    const registry = createToolRegistry('discord', tools, permissions);
    const skills = createTurnSkills(registry.names(), undefined, !heartbeatAction && options.externalSkills ? {
      config: options.externalSkills, scope, text,
      toolAvailable(name) {
        if (registry.status(name) !== 'available') return false;
        switch (name) {
          case 'search_history':
          case 'recent_history': return canReadArchive();
          case 'search_recent_messages': return canReadDiscordHistory();
          case 'remember': return canRemember();
          case 'web_search': return options.routerTools === researchRouter && Boolean(researchRouter?.canSearch);
          case 'web_extract': return options.routerTools === researchRouter && Boolean(researchRouter?.canFetch);
          case 'image_generate': return options.routerTools === researchRouter && Boolean(researchRouter?.canGenerate);
          default: return true;
        }
      },
    } : undefined);
    const external = skills?.external;
    if (external) {
      let active = true;
      skillAllowed = () => (active &&= external.isActive());
    }
    if (skills) registry.register(skills.tool);
    const loadedSkill = skills?.loadFor(text);
    const canContinue = turn.isAllowed;
    const researchToolNames = research?.candidates.map(tool => tool.definition.function.name)
      .filter(name => registry.get(name) && (!external || external.allowsTool(name)));
    const promptRoute = route && external ? {
      ...route, canSearchHistory: external.allowsTool('search_history') || external.allowsTool('search_recent_messages'),
    } : route;
    const messages = buildChatPrompt(message, alyaId, soul, history, imagesByMessage, preparedImages, canInspectImages,
      !external && canReadArchive() && recalled ? recalled : undefined, Boolean(memory),
      Boolean(explicit && (!external || external.allowsTool('remember'))), promptRoute,
      heartbeatTool ? heartbeatAction : undefined, researchToolNames,
      skills && { index: skills.index, loadedSkill, externalAlias: external?.alias }, replyChain.map(entry => entry.id));
    const useVision = Boolean(preparedImages?.primaryUrl);
    const result = await runChatTurn(router, ledger, {
      model: useVision ? options.router.visionModel : options.router.chatModel,
      reasoningEffort: !useVision && route?.needsWeb ? 'low' : 'none',
      messages,
      guildId: message.guildId,
      userId: message.author.id,
    }, registry, () => canContinue() && !blockedTool, guard && (async (tool, output, execution) => {
      if (blockedTool || !['search_history', 'search_recent_messages', 'recent_history', 'inspect_message_images'].includes(tool)) return output;
      const canRead = tool === 'search_recent_messages' ? canReadDiscordHistory :
        tool === 'inspect_message_images' ? channelAllowed : canReadArchive;
      if (!canRead()) return historyDenied();
      const toolScope = { ...turn, signal: execution.signal, isAllowed: () => canRead() && execution.isAllowed() };
      const outcome = await guard.screen(output, 'tool result', toolScope);
      if (!canRead()) return historyDenied();
      if (outcome === 'safe') return output;
      if (outcome === 'blocked') blockedTool = true;
      const code = outcome === 'limit' ? 'rate_limited' : outcome;
      return { code, message: 'Không thể cung cấp nội dung từ công cụ này.' };
    }), undefined, {
      formatToolResult: external?.format,
      isToolAllowed: external?.isToolAllowed,
      hasClarification: () => Boolean(research?.question()),
      onDispatch: event => {
        external?.onDispatch(event);
        if (event.toolName === 'remember' && event.status === 'error' && event.code === 'execution_unknown') {
          rememberInterrupted = true;
        }
        options.trace?.record(scope, external && event.toolName === 'skill_view'
          ? { ...event, skillDigest: external.digest } : event);
      },
    });
    if (!canContinue()) return;
    if (blockedTool) return refuse('tool');
    if (result?.status === 'limit') return send(limitReply, false);
    content = result?.status === 'ok' ? result.content : undefined;
    if (research) {
      const question = research.question();
      generated = question ? undefined : research.image();
      content = question ?? content ?? (generated ? 'Ảnh của cậu đây.' : undefined);
      if (content) content = research.renderAnswer(content);
      sources = research.citations();
    }
    if (explicit && (result?.status === 'ok' || result?.status === 'clarified')) {
      if (!attempt && !external) {
        await remember().catch(error => console.warn('Lỗi ghi ký ức:', errorSummary(error)));
        if (saved && result.status === 'ok') content = 'Ừ, tớ nhớ rồi.';
      }
      if (rememberInterrupted || !saved) {
        const notice = rememberInterrupted
          ? 'Tớ chưa xác định được điều này đã được ghi vào bộ nhớ hay chưa.'
          : 'Tớ chưa ghi được điều này vào bộ nhớ.';
        content = result.status === 'clarified' && content ? `${content}\n\n${notice}` : notice;
      }
    }
    if (external && (result?.status === 'ok' || generated) && !research?.question() && !external.canAnswer()) {
      content = 'Tớ chưa mở được skill hoặc chưa xác minh được kết quả công cụ cho yêu cầu này.';
      generated = undefined;
      sources = [];
    }
    if (guard && content) {
      const outcome = await guard.screen(content, 'reply', turn);
      if (!canContinue()) return;
      if (outcome === 'blocked') return refuse('reply');
      if (outcome === 'limit') return send(limitReply, false);
      if (outcome !== 'safe') {
        if (outcome === 'unavailable') {
          onError?.(scope);
          console.warn('Không phân loại được phản hồi của Alya.');
        }
        return;
      }
    }
    if (!content) return;
    for (const [index, chunk] of splitDiscordReply(compactSourceLinks(content, sources)).entries()) {
      if (!canContinue()) return;
      await send(chunk, true, index === 0 ? generated : undefined);
    }
    if (saved) await memory?.notice(scope, () => canContinue() ? send(memoryNotice) : Promise.resolve());
  };
}

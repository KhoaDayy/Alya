import { randomUUID } from 'node:crypto';
import type { UsageLedger } from '../budget/ledger.js';
import type { ModerationEvent } from '../db/channel-incidents.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { loadChatGuidance } from '../harness/chat-guidance.js';
import type { ChatGuidance } from '../harness/chat-guidance.js';
import { heartbeatRequest } from '../heartbeat/manage.js';
import type { HeartbeatManager } from '../heartbeat/manage.js';
import { completeReplyPrefix, runChatTurn } from '../llm/agent-turn.js';
import type { TurnTimer } from '../llm/turn-timing.js';
import type { Guard } from '../llm/guard.js';
import { toolError } from '../llm/tool-dispatch.js';
import { errorSummary } from '../logging.js';
import type { Archive, ArchiveMessage, ChannelScope } from '../memory/archive.js';
import type { MemoryService } from '../memory/memory.js';
import { rememberRequest } from '../memory/remember-request.js';
import { createRouterClient } from '../providers/9router/client.js';
import type { GeneratedImage, RouterTools, WebSource } from '../providers/9router/tools.js';
import type { SkillLibrary } from '../skills/library.js';
import type { ToolExecutionContext, ToolPermission } from '../tools/contracts.js';
import { withToolDescription } from '../tools/definition.js';
import { defineRecentHistoryTool } from '../tools/recent-history.js';
import { createToolRegistry } from '../tools/registry.js';
import { formatToolResult } from '../tools/result-budget.js';
import { searchHistoryDescriptionPrefix } from '../tools/search-history.js';
import type { HistoryRange } from '../tools/search-history.js';
import { historyDenied, stateToolError } from '../tools/state-policy.js';
import { imagesIn } from '../vision/attachments.js';
import type { DiscordImage } from '../vision/attachments.js';
import type { CaptionCache } from '../vision/caption-cache.js';
import { createVision } from '../vision/vision.js';
import type { DiscordActionPolicy } from './action-policy.js';
import { buildChatPrompt } from './chat-prompt.js';
import { createChatTools, createDiscordReadTools } from './chat-tools.js';
import { memoryText } from './memory-events.js';
import { describeMessage, readReplyContext } from './reply-context.js';
import { buildDiscordReply, discordMessageLimit, isSourceList, splitDiscordReply } from './reply-presentation.js';
import { presentSourceParts, presentSources, stripUnresolvedCitations } from './research-evidence.js';
import { createResearchTools } from './research-tools.js';
import { asksForRawOutput, renderStructuredReply } from './structured-reply.js';
import { asksForChannelRecap, createTurnSkills, hasJsonSkillAction } from './turn-skills.js';
import { sendComposedCard, sendUiCard } from './ui-interactions.js';
import { deriveKind, hasCodeFence, inputMarkers, minStructuredLength, planReplyUi, reservedMarkers, stripReservedMarkers, takeReplyDirective } from '../ui/reply-directive.js';
import { composedLabels, composedSegments, extractComposed, hasContent, parseComposed, renderComposed, segmentBreak, validateComposed } from '../ui/composed.js';
import type { Composed, ComposedNode } from '../ui/composed.js';

/** A composed card ready to send: its renderer and the follow-up labels that need state. */
type ComposedCard = { render: (stateId?: string) => MessageReplyOptions; labels: readonly string[] };
import { clarifyUi } from '../ui/schema.js';
import type { UiMessage } from '../ui/schema.js';
import type { UiStateStore, UiTrust } from '../ui/state.js';
import type { PickedTurn } from './ui-interactions.js';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import type { Message, MessageReplyOptions } from 'discord.js';

const limitReply = 'Tớ chưa trả lời được lúc này.';
const incompleteReply = '(còn tiếp, hỏi thêm nếu cần)';
const maxReplyMessages = 10;
const lastReplyContentLimit = discordMessageLimit - incompleteReply.length - 2;
const blockedReply = 'Mấy nội dung 18+ thì tớ xin kiếu nhé.';
const isSnowflake = (id: string) => /^[1-9]\d{16,19}$/.test(id) && BigInt(id) <= 0xffff_ffff_ffff_ffffn;
const historyPreview = (content: string) => content.slice(0, 360);

function createArchiveHistory(archive: Archive, scope: ChannelScope, before: number, canRead: () => Promise<boolean>) {
  type Cursor = Pick<ArchiveMessage, 'messageId' | 'createdAt'>;
  const anchors = new Map<string, Cursor>();
  function describe({ guildId, channelId, messageId, userId, createdAt, content }: ArchiveMessage) {
    const url = [guildId, channelId, messageId].every(isSnowflake)
      ? `https://discord.com/channels/${guildId}/${channelId}/${messageId}` : undefined;
    return { messageId, senderId: userId, createdAt, content: historyPreview(content), url };
  }
  type HistoryRow = ReturnType<typeof describe>;
  type Match = HistoryRow & { anchor: string };

  return {
    async search(query: string, range: HistoryRange) {
      if (!await canRead()) return historyDenied();
      const matches = archive.search(scope, query, before, range)
        .map(row => ({ ...describe(row), anchor: randomUUID() }));
      return { matches };
    },
    async excerpt(anchor: string) {
      if (!await canRead()) return historyDenied();
      const cursor = anchors.get(anchor);
      if (!cursor) return stateToolError('invalid_args', 'Cần chọn mã anchor từ một kết quả đã nhận trong lượt này.');
      const rows = archive.excerpt(scope, cursor, before);
      if (!rows) return stateToolError('unavailable', 'Tin được chọn hiện không còn trong lịch sử có thể đọc.');
      return { anchorMessageId: cursor.messageId, messages: rows.map(describe) };
    },
    stillReadable(output: string) {
      const result = JSON.parse(output) as { matches: Match[] } | { messages: HistoryRow[] };
      const rows = 'matches' in result ? result.matches : result.messages;
      return rows.every(row => {
        const current = archive.historyMessage(scope, row, before);
        return current?.userId === row.senderId && historyPreview(current.content) === row.content;
      });
    },
    grantMatches(output: string) {
      // Only grant anchors that survived screening and the tool-result budget.
      const result = JSON.parse(output) as { data?: { matches?: Match[] } };
      for (const { anchor, messageId, createdAt } of result.data?.matches ?? []) {
        anchors.set(anchor, { messageId, createdAt });
      }
    },
  };
}

export type ChatResponseOptions = {
  ledger: UsageLedger;
  captionCache: CaptionCache;
  router: { baseURL: string; apiKey: string; chatModel: string; visionModel: string; visionEnabled: boolean };
  soul: string;
  chatGuidance?: ChatGuidance;
  memory?: MemoryService;
  guard?: Guard;
  onBlocked?: (event: ModerationEvent) => void;
  onError?: (scope: { guildId: string; channelId: string }) => void;
  /** Receives the UI outcome of each reply, without any content. */
  onUiOutcome?: (outcome: { kind: string; directive: string; rendered: string; dropped?: readonly string[] }) => void;
  /** Reads model-composed ```alya-ui cards. Off until the prompt asks for them, so nothing changes while it is off. */
  composedUi?: boolean;
  heartbeat?: HeartbeatManager;
  routerTools?: RouterTools;
  trace?: ToolTrace;
  discordActionPolicy?: DiscordActionPolicy;
  skills?: SkillLibrary;
  /** Backs reply cards with buttons. Without it, every reply is plain text. */
  uiState?: UiStateStore;
};

/** Extra context for one turn. */
export type ChatTurnRequest = {
  /** Skills the user loaded with /skill before the model starts. */
  readonly skills?: readonly string[];
  /** Collects stage timings; the caller stores them. */
  readonly timer?: TurnTimer;
  /** Set when the user picked an option on a reply card instead of typing. */
  readonly picked?: PickedTurn;
};

type RouteFlags = { needsWeb: boolean; wantsImage: boolean; uncertain: boolean; canSearchHistory: boolean };

export function createChatResponder(options: ChatResponseOptions) {
  const { ledger, soul, guard, heartbeat, onError, chatGuidance = loadChatGuidance().guidance } = options;
  const { sections, toolDescriptions } = chatGuidance;
  function describeTool(name: string) {
    switch (name) {
      case 'search_history':
        return `${searchHistoryDescriptionPrefix} ${toolDescriptions.search_history} Khi dẫn tin, dùng URL do công cụ trả.`;
      case 'search_recent_messages':
        return `${toolDescriptions.search_recent_messages}, cùng kênh Discord.`;
      case 'clarify':
        return `${toolDescriptions.clarify} Sau đó chờ người dùng trả lời.`;
      default:
        return Object.hasOwn(toolDescriptions, name) ? toolDescriptions[name as keyof typeof toolDescriptions] : undefined;
    }
  }
  const router = createRouterClient(options.router);
  const vision = createVision(router, ledger, options.captionCache, options.router.visionModel, options.router.visionEnabled);

  return async function respond(
    message: Message<true>,
    alyaId: string,
    parent: Message<true> | undefined,
    channelAllowed: () => boolean,
    request: ChatTurnRequest = {},
  ): Promise<void> {
    const { timer } = request;
    const timed = <T>(stage: string, run: () => Promise<T>): Promise<T> => timer ? timer.time(stage, run) : run();
    const scope = { guildId: message.guildId, channelId: message.channelId, userId: message.author.id };
    const historyPermissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
    const canReadHistory = () => !!message.member &&
      !!message.channel?.permissionsFor(message.member)?.has(historyPermissions);
    const canReadArchive = () => channelAllowed() && Boolean(options.memory?.canAccess(scope)) && canReadHistory();
    const canReadArchiveHistory = async () => {
      const guild = message.guild;
      if (guild?.id !== scope.guildId || !canReadArchive()) return false;
      const fetchChannel = (id: string) => guild.channels.fetch(id, { force: true, cache: false }).catch(() => null);
      const [member, channel] = await Promise.all([
        guild.members.fetch({ user: scope.userId, force: true, cache: false }).catch(() => null),
        fetchChannel(scope.channelId),
      ]);
      if (member?.id !== scope.userId || channel?.id !== scope.channelId || channel.guildId !== scope.guildId) return false;
      const permissionChannel = channel.isThread() ? channel.parentId && await fetchChannel(channel.parentId) : channel;
      const bot = guild.members.me;
      if (!bot || !permissionChannel || permissionChannel.guildId !== scope.guildId || !canReadArchive()) return false;
      const permissions = permissionChannel.permissionsFor(member);
      if (!permissions?.has(historyPermissions) || !permissionChannel.permissionsFor(bot)?.has(historyPermissions)) return false;
      if (channel.type === ChannelType.PrivateThread && !permissions.has(PermissionFlagsBits.ManageThreads)) {
        const membership = await channel.members.fetch({ member: scope.userId, force: true, cache: false }).catch(() => null);
        if (membership?.id !== scope.userId) return false;
      }
      return canReadArchive();
    };
    const canReadDiscordHistory = () => channelAllowed() && (options.memory?.canAccess(scope) ?? true) &&
      (typeof message.channel.permissionsFor !== 'function' || canReadHistory());
    const memory = options.memory && canReadArchive() ? options.memory : undefined;
    const archiveHistory = memory && createArchiveHistory(memory.archive, scope, message.createdTimestamp, canReadArchiveHistory);
    const text = memoryText(message, alyaId);
    const send = async (
      chunk: string, participated = true, image?: GeneratedImage, followup = false,
      card?: { ui: UiMessage; trust: UiTrust } | { composed: ComposedCard; trust: UiTrust },
    ) => {
      if (!channelAllowed()) return;
      const deliver = (body: MessageReplyOptions) => {
        const payload = { ...body, allowedMentions: { parse: [], repliedUser: false } } satisfies MessageReplyOptions;
        return followup ? message.channel.send(payload) : message.reply({ ...payload, failIfNotExists: true });
      };
      const sendStarted = performance.now();
      const reply = card && options.uiState
        ? 'composed' in card
          ? await sendComposedCard(options.uiState, card.composed.render, card.composed.labels, scope, card.trust, chunk, deliver)
          : await sendUiCard(options.uiState, card.ui, scope, card.trust, chunk, deliver)
        : await deliver(buildDiscordReply(chunk, image));
      timer?.mark('send', sendStarted);
      if (participated) memory?.archive.participated(scope, message.createdTimestamp, reply.createdTimestamp);
    };
    const refuse = async (stage: ModerationEvent['stage']) => {
      if (!channelAllowed()) return;
      options.onBlocked?.({ guildId: scope.guildId, channelId: scope.channelId, messageId: message.id, stage });
      await send(blockedReply, false);
    };
    if (!heartbeat?.isAdmin(message.author.id) && heartbeatRequest(text)) {
      return send('Lịch heartbeat chỉ admin của Alya mới quản lý được nhé.', false);
    }
    // A picked label is not a typed instruction, so it never asks Alya to remember.
    const explicit = memory && !request.picked && rememberRequest(text);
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
    // Discord read tools depend on neither the reply context nor the verdict, so they start now. A blocked turn discards them.
    // Memory recall waits for the verdict: blocked input must never reach the embedding provider.
    const needsRecall = Boolean(!explicit && memory);
    const discordReadsPromise = options.discordActionPolicy
      ? timed('discord_reads', () => createDiscordReadTools(message, options.discordActionPolicy!, channelAllowed))
      : undefined;
    discordReadsPromise?.catch(() => {});
    const { history, replyChain } = await timed('reply_context', () => readReplyContext(message, parent));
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
    const turn = { guildId: message.guildId, userId: message.author.id, isAllowed: channelAllowed };
    const preparedImages = source && await timed('vision', () => vision.prepare(source.id, imagesByMessage.get(source.id) ?? [], turn, true, Boolean(guard)));
    if (preparedImages?.blocked) return refuse('attachment');
    const routeInput = {
      message: text,
      replyContext: (replyChain.length ? replyChain.slice(0, 3) : history.slice(-3))
        .map(entry => describeMessage(entry, alyaId).content.slice(0, 2_000)),
      imageDescriptions: preparedImages?.images.flatMap(image => image.caption ? [image.caption] : []) ?? [],
    };
    const routePromise = guard && timed('guard_route', () => guard.route(routeInput, turn));
    routePromise?.catch(() => {});
    let recalled: Awaited<ReturnType<MemoryService['search']>> | undefined;
    const discordReads = await discordReadsPromise;
    if (!channelAllowed()) return;
    const hasImagesToInspect = [...imagesByMessage.keys()].some(id => id !== message.id && id !== source?.id);
    const canInspectImages = vision.enabled && hasImagesToInspect;
    // A pick from a card built on untrusted input stays untrusted.
    let hasUntrustedInput = history.some(entry => entry.author.id !== message.author.id) || Boolean(preparedImages) ||
      Boolean(request.picked?.untrusted);
    const heartbeatTool = heartbeat?.tool(message, () => hasUntrustedInput);
    let blockedTool = false;
    const researchRouter = options.routerTools;
    const replyText = replyChain[0]?.content;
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
    const disclosedMetadata = new Set<() => Promise<boolean>>();
    // Directive markers the model did not write itself never activate UI.
    const externalMarkers = new Set([text, ...history.map(entry => entry.content), ...replyChain.map(entry => entry.content)]
      .flatMap(reservedMarkers));
    const canContinue = turn.isAllowed;
    const useVision = Boolean(preparedImages?.primaryUrl);

    // Everything that depends on the routing verdict: offered tools, prompt hints and reasoning effort.
    function prepare(route: RouteFlags | undefined) {
      const canSearchHistory = route?.canSearchHistory ?? true;
      // A label picked on an untrusted card is data, not a request: it names no URL to read and asks for no image.
      const pickedData = Boolean(request.picked?.untrusted);
      const research = researchRouter && guard && route
        ? createResearchTools(researchRouter, guard, vision, turn, pickedData ? '' : text,
          pickedData ? { ...route, wantsImage: false } : route, () => { blockedTool = true; }, replyText)
        : undefined;
      const tools = createChatTools(message, alyaId, inspectImages, archiveHistory && {
        search: archiveHistory.search,
        excerpt: archiveHistory.excerpt,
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
      if (discordReads) {
        tools.push(...discordReads.tools);
        for (const permission of discordReads.permissions) permissions.add(permission);
      }
      const registry = createToolRegistry('discord', tools, permissions);
      const skills = options.skills ? createTurnSkills({
        library: options.skills,
        requestText: text,
        requestedSkills: request.skills,
        toolAvailable(name) {
          if (name === 'skills_list' || name === 'skill_view') return true;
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
      }) : undefined;
      for (const tool of skills?.tools ?? []) registry.register(tool);
      const promptTools = registry.definitions.map(tool => withToolDescription(tool, describeTool(tool.function.name)));
      const messages = buildChatPrompt(message, alyaId, soul, history, imagesByMessage, sections, preparedImages, canInspectImages,
        canReadArchive() && recalled ? recalled : undefined, Boolean(memory), Boolean(explicit), route,
        promptTools,
        skills?.index, replyChain.map(entry => entry.id), Boolean(options.uiState));
      return { route, research, registry, skills, messages };
    }
    type Prepared = ReturnType<typeof prepare>;

    const run = (prepared: Prepared) => {
      const { research, registry, skills } = prepared;
      return runChatTurn(router, ledger, {
        model: useVision ? options.router.visionModel : options.router.chatModel,
        userReply: true,
        reasoningEffort: !useVision && prepared.route?.needsWeb ? 'low' : 'none',
        messages: prepared.messages,
        guildId: message.guildId,
        userId: message.author.id,
      }, registry, () => canContinue() && !blockedTool, async (tool, output, execution) => {
        const recheckMetadata = discordReads?.rechecks.get(tool);
        if (blockedTool || (!recheckMetadata && !['search_history', 'search_recent_messages', 'recent_history', 'inspect_message_images'].includes(tool))) return output;
        const archiveSearch = tool === 'search_history' ? archiveHistory : undefined;
        if (!guard && !archiveSearch && !recheckMetadata) return output;
        const canRead = tool === 'search_recent_messages' ? canReadDiscordHistory :
          recheckMetadata || tool === 'inspect_message_images' ? channelAllowed : canReadArchive;
        const stillReadable = () => canRead() && (!archiveSearch || archiveSearch.stillReadable(output));
        if (!stillReadable()) return historyDenied();
        const toolScope = { ...turn, signal: execution.signal, isAllowed: () => canRead() && execution.isAllowed() };
        const outcome = guard ? await guard.screen(output, 'tool result', toolScope) : 'safe';
        if ((guard && archiveSearch && !await canReadArchiveHistory()) || !stillReadable()) return historyDenied();
        if (outcome === 'safe') {
          if (recheckMetadata) {
            if (!await recheckMetadata(toolScope.isAllowed)) return toolError('denied');
            disclosedMetadata.add(recheckMetadata);
          }
          return output;
        }
        if (outcome === 'blocked') blockedTool = true;
        const code = outcome === 'limit' ? 'rate_limited' : outcome;
        return { code, message: 'Không thể cung cấp nội dung từ công cụ này.' };
      }, undefined, {
        formatToolResult: input => {
          if (input.result.status !== 'error' && !['get_calendar_date', 'skills_list', 'skill_view'].includes(input.toolName)) {
            hasUntrustedInput = true;
          }
          if (skills?.tainted()) hasUntrustedInput = true;
          const formatted = formatToolResult(input);
          for (const found of inputMarkers(formatted.content)) externalMarkers.add(found);
          if (input.toolName === 'search_history' && input.result.status === 'ok') archiveHistory?.grantMatches(formatted.content);
          return formatted;
        },
        describeTool,
        hasClarification: () => Boolean(research?.question()),
        shouldStopContinuing: text => {
          const rendered = research?.renderAnswer(text) ?? text;
          if (research && isSourceList(rendered)) return true;
          const chunks = splitDiscordReply(presentSources(rendered.trim(), research?.citations() ?? [], text))
            .filter(chunk => chunk.trim());
          return chunks.length > maxReplyMessages ||
            (chunks.length === maxReplyMessages && chunks[maxReplyMessages - 1]!.length >= lastReplyContentLimit);
        },
        onDispatch: event => {
          if (event.toolName === 'remember' && event.status === 'error' && event.code === 'execution_unknown') {
            rememberInterrupted = true;
          }
          const skillDigest = event.toolName === 'skill_view' && event.status === 'ok' ? skills?.lastDigest : undefined;
          options.trace?.record(scope, skillDigest ? { ...event, skillDigest } : event);
          timer?.mark(`tool:${event.toolName ?? 'unregistered'}`, performance.now() - event.durationMs, performance.now(),
            event.status === 'error' ? event.code : event.status);
        },
      });
    };

    const route = routePromise && await routePromise;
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
    if (needsRecall && memory) {
      recalled = await timed('memory_search', () => memory.search(scope, text, canReadArchive)).catch(error => {
        console.warn('Lỗi tìm ký ức:', errorSummary(error));
        return undefined;
      });
      if (recalled?.personal.length || recalled?.shared.length) hasUntrustedInput = true;
    }
    const prepared = prepare(route);
    const { research, skills, messages } = prepared;
    if (request.skills?.length) {
      const preload = skills?.preload(request.skills);
      if (!preload) return send('Skill đã chọn không dùng được trong lượt này.', false);
      messages.push(...preload);
      for (const { content: loaded } of preload) {
        if (typeof loaded === 'string') for (const found of inputMarkers(loaded)) externalMarkers.add(found);
      }
      if (skills?.tainted()) hasUntrustedInput = true;
    }
    const result = await run(prepared);
    if (!canContinue()) return;
    if (blockedTool) return refuse('tool');
    if (result?.status === 'limit' || result?.status === 'timeout') return send(limitReply, false);
    let incomplete = result?.status === 'ok' && 'incomplete' in result && result.incomplete;
    content = result?.status === 'ok' ? result.content : undefined;
    // A composed card (```alya-ui) passes through the rest of the pipeline as plain text segments, so citations, sources,
    // marker stripping and screening treat it like any reply; the card is rebuilt from the final segments at the end.
    let composed: Composed | undefined;
    const block = options.composedUi && content ? extractComposed(content) : undefined;
    if (block) {
      const parsed = validateComposed(parseComposed(block.block), research?.sourcesById() ?? new Map());
      const nodes: ComposedNode[] = [...block.before ? [{ t: 'text' as const, md: block.before }] : [], ...parsed.nodes,
        ...block.after ? [{ t: 'text' as const, md: block.after }] : []];
      composed = hasContent(parsed) ? { ...parsed, nodes } : undefined;
      // A linked section cites its source, so the source is counted and listed like any citation.
      const segments = (composed ?? parsed).nodes.flatMap(node => node.t === 'text' ? [node.md]
        : node.t === 'section' ? [node.link ? `${node.md} [${node.link}]` : node.md] : []);
      content = composed ? segments.join(segmentBreak) : [block.before, ...segments, block.after].filter(Boolean).join('\n\n');
    }
    // The optional [[ui …]] line only describes the reply; it never reaches the user, valid or not.
    const taken = content ? takeReplyDirective(content, externalMarkers) : undefined;
    if (taken) content = taken.content;
    let directive = options.uiState ? taken?.directive : undefined;
    // A skill's output contract is working structure. Turns without a loaded skill keep the model's reply as written.
    if (content && skills?.loaded().size && !asksForRawOutput(text) &&
        !(skills.loaded().has('translate-agent') && hasJsonSkillAction(text))) content = renderStructuredReply(content);
    if (research) {
      const question = research.question();
      if (question) incomplete = false;
      generated = question ? undefined : research.image();
      content = question ?? content ?? (generated ? 'Ảnh của cậu đây.' : undefined);
      if (content || incomplete) {
        content = research.renderAnswer(content ?? '');
        if (isSourceList(content)) incomplete = false;
      }
      sources = research.citations();
    }
    if (explicit && (result?.status === 'ok' || result?.status === 'clarified')) {
      if (!attempt) {
        await remember().catch(error => console.warn('Lỗi ghi ký ức:', errorSummary(error)));
        if (saved && result.status === 'ok') {
          content = 'Ừ, tớ nhớ rồi.';
          incomplete = false;
          directive = undefined;
          composed = undefined;
        }
      }
      if (rememberInterrupted || !saved) {
        const notice = rememberInterrupted
          ? 'Tớ chưa xác định được điều này đã được ghi vào bộ nhớ hay chưa.'
          : 'Tớ chưa ghi được điều này vào bộ nhớ.';
        content = result.status === 'clarified' && content ? `${content}\n\n${notice}` : notice;
        incomplete = false;
        directive = undefined;
        composed = undefined;
      }
    }
    // Reply text can bypass research rendering. Resolved citations are already links at this point.
    if (content) content = stripUnresolvedCitations(stripReservedMarkers(content));
    if (guard && content) {
      // Follow-up labels are model output shown on buttons, so they are screened with the reply.
      const labels = [...directive?.next ?? [], ...composed ? composedLabels(composed) : []];
      const plain = content.split(segmentBreak).join('\n\n');
      const screened = labels.length ? `${plain}\n\n${labels.join('\n')}` : plain;
      const outcome = await timed('reply_guard', () => guard.screen(screened, 'reply', turn));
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
    if (incomplete) content = content ? `${content}\n\n${incompleteReply}` : incompleteReply;
    if (!content) return;
    const { body: composedBody, footer } = presentSourceParts(content, sources, text);
    // Without a card, the segments read as ordinary paragraphs.
    const body = composedBody.split(segmentBreak).join('\n\n');
    let chunks = splitDiscordReply(footer ? `${body}\n\n${footer}` : body).filter(chunk => chunk.trim());
    if (chunks.length > maxReplyMessages) {
      // Inline source links are gone by now, so the last message is kept for the sources.
      const room = footer ? maxReplyMessages - 1 : maxReplyMessages;
      chunks = splitDiscordReply(body).filter(chunk => chunk.trim());
      if (chunks.length > room) {
        chunks.length = room;
        const last = completeReplyPrefix(chunks[room - 1]!, lastReplyContentLimit);
        chunks[room - 1] = last ? `${last}\n\n${incompleteReply}` : incompleteReply;
      }
      if (footer) chunks.push(...splitDiscordReply(footer));
    }
    // A clarify question with options is shown as a card the user can tap. Otherwise the reply's kind, named by its
    // directive or derived from its own structure, may lay it out, and directive follow-ups go on the last message. The
    // screened text of the last message stays the card's fallback.
    let ui: UiMessage | undefined;
    let composedCard: ComposedCard | undefined;
    let rendered = 'plain';
    let kindSource = 'none';
    if (generated) rendered = 'plain:image';
    else if (research?.question()) {
      ui = chunks.length === 1 ? clarifyUi(chunks[0]!, research.clarifyOptions()?.map(stripReservedMarkers)) : undefined;
      rendered = ui ? 'card:clarify' : 'plain';
    } else if (incomplete) rendered = 'plain:incomplete';
    else if (composed && options.uiState) {
      // The same gates as every card: short replies, code and replies over one message stay plain.
      const segments = composedBody.split(segmentBreak);
      kindSource = 'composed';
      if (body.length < minStructuredLength) rendered = 'plain:short';
      else if (hasCodeFence(body)) rendered = 'plain:code';
      else if (chunks.length !== 1) rendered = 'plain:multi-message';
      else if (segments.length !== composedSegments(composed).length) rendered = 'plain:layout';
      else {
        const card = composed;
        composedCard = { render: id => renderComposed(card, segments, footer, research?.sourcesById() ?? new Map(), id),
          labels: composedLabels(card) };
        rendered = 'card:composed';
      }
    } else if (options.uiState) {
      // Classify and gate the answer itself; the source footer is laid out with it but never makes it qualify.
      const derived = chunks.length === 1 ? deriveKind(body, text, sources.length > 0) : undefined;
      ({ ui, rendered, kindSource } = planReplyUi(chunks, directive, derived, body));
    }
    options.onUiOutcome?.({ kind: kindSource, directive: taken?.status ?? 'none', rendered,
      ...composed?.dropped.length ? { dropped: composed.dropped } : {} });
    const trust = hasUntrustedInput ? 'untrusted' as const : 'user' as const;
    const card = composedCard ? { composed: composedCard, trust } : ui && { ui, trust };
    for (const [index, chunk] of chunks.entries()) {
      if (disclosedMetadata.size && !(await Promise.all([...disclosedMetadata].map(check => check()))).every(Boolean)) return;
      if (!canContinue()) return;
      await send(chunk, true, index === 0 ? generated : undefined, index > 0, index === chunks.length - 1 ? card : undefined);
    }
  };
}

import { Events, MessageType, PermissionFlagsBits } from 'discord.js';
import type { Client, Message } from 'discord.js';
import type { UsageLedger } from '../budget/ledger.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { heartbeatRequest } from '../heartbeat/manage.js';
import type { HeartbeatManager } from '../heartbeat/manage.js';
import { createRouterClient } from '../llm/router.js';
import type { Guard } from '../llm/guard.js';
import type { GeneratedImage, RouterTools, WebSource } from '../llm/router-tools.js';
import { errorSummary } from '../logging.js';
import { imagesIn } from '../vision/attachments.js';
import type { DiscordImage } from '../vision/attachments.js';
import type { CaptionCache } from '../vision/caption-cache.js';
import { createVision } from '../vision/vision.js';
import { createChatQueue } from './chat-queue.js';
import { runChatTurn } from './agent-turn.js';
import { defineRecentHistoryTool } from '../tools/recent-history.js';
import { createChatTools } from './chat-tools.js';
import { createResearchTools } from './research-tools.js';
import { buildChatPrompt, describeMessage, fetchParent, readReplyContext } from './reply-context.js';
import { buildDiscordReply, compactSourceLinks } from './reply-presentation.js';
import { asksForChannelRecap, createTurnSkills } from './turn-skills.js';
import { memoryNotice, memoryText } from './memory-events.js';
import { rememberRequest } from '../memory/memory.js';
import type { MemoryService } from '../memory/memory.js';

const limitReply = 'Tớ chưa trả lời được lúc này.';
const blockedReply = 'Mấy nội dung 18+ thì tớ xin kiếu nhé.';
type ModerationEvent = {
  guildId: string;
  channelId: string;
  messageId: string;
  stage: 'input' | 'attachment' | 'tool' | 'reply';
};

export function splitDiscordReply(content: string): string[] {
  const chunks: string[] = [];
  let remaining = content;
  while (remaining.length > 2_000) {
    const whitespace = Math.max(remaining.lastIndexOf('\n', 1_999), remaining.lastIndexOf(' ', 1_999));
    let end = whitespace >= 1_000 ? whitespace + 1 : 2_000;
    const last = remaining.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function registerChat(
  client: Client,
  options: {
    allowedGuildIds: ReadonlySet<string>;
    channels: ChannelWhitelist;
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
  },
): () => Promise<void> {
  const { allowedGuildIds, channels, ledger, soul, guard, heartbeat, onError } = options;
  const router = createRouterClient(options.router);
  const vision = createVision(router, ledger, options.captionCache, options.router.visionModel, options.router.visionEnabled);
  const queue = createChatQueue();

  async function onMessage(message: Message): Promise<void> {
    const alyaId = client.user?.id;
    if (!alyaId || !message.inGuild() || message.author.bot || message.webhookId || message.system) return;
    if (!allowedGuildIds.has(message.guildId)) return;

    const channelAllowed = () => channels.has(message.guildId, message.channelId);
    try {
      if (!channelAllowed()) return;
      let parent: Message<true> | undefined;
      if (!message.mentions.users.has(alyaId)) {
        if (message.type !== MessageType.Reply) return;
        if (message.mentions.repliedUser && message.mentions.repliedUser.id !== alyaId) return;
        parent = await fetchParent(message);
        if (parent?.author.id !== alyaId) return;
      }

      const respond = async () => {
        if (!channelAllowed()) return;
        const scope = { guildId: message.guildId, channelId: message.channelId, userId: message.author.id };
        const canReadHistory = () => !!message.member &&
          !!message.channel.permissionsFor(message.member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
        const memory = options.memory && canReadHistory() ? options.memory : undefined;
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
        let saved = false;
        let attempt: Promise<boolean> | undefined;
        const remember = async () => {
          if (!memory || !canReadHistory()) return { saved: false };
          attempt ??= memory.remember(message.id, text);
          saved = await attempt;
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
        const turn = { guildId: message.guildId, userId: message.author.id, isAllowed: channelAllowed };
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
        const canInspectImages = vision.enabled && [...imagesByMessage.keys()].some(id => id !== message.id && id !== source?.id);
        const recalled = !explicit && memory ? await memory.search(scope, text, canReadHistory).catch(error => {
          console.warn('Lỗi tìm ký ức:', errorSummary(error));
        }) : undefined;
        let blockedTool = false;
        const research = options.routerTools && guard && route
          ? createResearchTools(options.routerTools, guard, vision, turn, text, route, () => { blockedTool = true; })
          : undefined;
        const tools = createChatTools(message, alyaId, canInspectImages ? async (messageId) => {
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
        } : undefined, memory && {
          search: (query, range) => ({
            matches: channelAllowed() && canReadHistory() ? memory.archive.search(scope, query, message.createdTimestamp, range)
              .map(({ messageId, userId, createdAt, content }) => ({ messageId, senderId: userId, createdAt, content: content.slice(0, 360) })) : [],
          }),
          remember: explicit ? remember : undefined,
        }).filter(tool => canSearchHistory || !['search_history', 'search_recent_messages'].includes(tool.definition.function.name));
        if (heartbeatTool) tools.push(heartbeatTool);
        if (memory && asksForChannelRecap(text)) {
          tools.push(defineRecentHistoryTool((since, before) => ({
            messages: channelAllowed() && canReadHistory() ? memory.archive.recent(scope, since, before)
              .map(({ messageId, createdAt, content }) => ({ messageId, createdAt, content: content.slice(0, 360) })) : [],
          }), message.createdTimestamp));
        }
        if (research) tools.push(...research.tools);
        const skills = createTurnSkills(new Set(tools.map(tool => tool.definition.function.name)));
        if (skills) tools.push(skills.tool);
        const messages = buildChatPrompt(message, alyaId, soul, history, imagesByMessage, preparedImages, canInspectImages,
          recalled || undefined, Boolean(memory), Boolean(explicit), route, heartbeatTool ? heartbeatAction : undefined,
          research?.tools.map(tool => tool.definition.function.name), skills?.index, replyChain.map(entry => entry.id));
        const useVision = Boolean(preparedImages?.primaryUrl);
        const result = await runChatTurn(router, ledger, {
          model: useVision ? options.router.visionModel : options.router.chatModel,
          reasoningEffort: !useVision && route?.needsWeb ? 'low' : 'none',
          messages,
          guildId: message.guildId,
          userId: message.author.id,
        }, tools, () => channelAllowed() && !blockedTool && !research?.question(), guard && (async (tool, output) => {
          if (blockedTool || !['search_history', 'search_recent_messages', 'recent_history', 'inspect_message_images'].includes(tool)) return output;
          const outcome = await guard.screen(output, 'tool result', turn);
          if (outcome === 'safe') return output;
          if (outcome === 'blocked') blockedTool = true;
          return JSON.stringify({ error: 'Không thể cung cấp nội dung từ công cụ này.' });
        }), item => options.trace?.record(scope, item));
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
        if (explicit && result?.status === 'ok') {
          if (!attempt) {
            await remember().catch(error => console.warn('Lỗi ghi ký ức:', errorSummary(error)));
            if (saved) content = 'Ừ, tớ nhớ rồi.';
          }
          if (!saved) content = 'Tớ chưa ghi được điều này vào bộ nhớ.';
        }
        if (guard && content) {
          const outcome = await guard.screen(content, 'reply', turn);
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
          await send(chunk, true, index === 0 ? generated : undefined);
        }
        if (saved) await memory?.notice(scope, () => send(memoryNotice));
      };
      queue.submit(message.author.id, async () => {
        try {
          await respond();
        } catch (error) {
          onError?.({ guildId: message.guildId, channelId: message.channelId });
          throw error;
        }
      });
    } catch (error) {
      onError?.({ guildId: message.guildId, channelId: message.channelId });
      console.error('Lỗi đọc tin nhắn Discord:', errorSummary(error));
    }
  }

  client.on(Events.MessageCreate, onMessage);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    return queue.close();
  };
}

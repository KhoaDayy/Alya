import { Events, MessageType } from 'discord.js';
import type { ChatInputCommandInteraction, Client, Interaction, Message } from 'discord.js';
import { privateReply } from '../commands/private-reply.js';
import type { DiscordActionRule } from '../config.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { TurnTimings } from '../db/turn-timings.js';
import { createTurnTimer, maxLoopLag, withTurnTimer } from '../llm/turn-timing.js';
import { errorSummary } from '../logging.js';
import { createDiscordActionPolicy, createDiscordActionReader } from './action-policy.js';
import { createChatQueue } from './chat-queue.js';
import { createChatResponder } from './chat-response.js';
import type { ChatResponseOptions } from './chat-response.js';
import { memberInfoCommand, replyWithSelectedMemberInfo } from './member-info-interaction.js';
import { fetchParent } from './reply-context.js';
import { answerSkillAutocomplete, skillCommand } from './skill-command.js';
import { createUiInteractions } from './ui-interactions.js';
import { createUiStateStore } from '../ui/state.js';

export function registerChat(
  client: Client,
  options: ChatResponseOptions & {
    allowedGuildIds: ReadonlySet<string>;
    channels: ChannelWhitelist;
    actionRules?: readonly DiscordActionRule[];
    turnTimings?: TurnTimings;
    /** Offer reply cards with buttons. Replays turn this off because they score the reply text. */
    interactiveReplies?: boolean;
  },
): () => Promise<void> {
  const { allowedGuildIds, channels, onError, actionRules = [] } = options;
  const discordActionPolicy = actionRules.length ? createDiscordActionPolicy({
    reader: createDiscordActionReader(client), allowedGuildIds, actionRules,
    isChannelAllowed: (guildId, channelId) => channels.has(guildId, channelId),
  }) : undefined;
  const uiState = options.interactiveReplies === false ? undefined : options.uiState ?? createUiStateStore();
  const respond = createChatResponder({ ...options, discordActionPolicy, uiState });
  /** Tools this deployment can offer, used to apply metadata.hermes conditions to /skill choices. */
  const configuredTool = (name: string): boolean => {
    switch (name) {
      case 'web_search': return Boolean(options.routerTools?.canSearch);
      case 'web_extract': return Boolean(options.routerTools?.canFetch);
      case 'image_generate': return Boolean(options.routerTools?.canGenerate);
      case 'inspect_message_images': return options.router.visionEnabled;
      case 'remember': case 'search_history': case 'recent_history': return Boolean(options.memory);
      case 'heartbeat_manage': return Boolean(options.heartbeat);
      case 'discord_get_server_info': case 'discord_get_member_info': return Boolean(discordActionPolicy);
      case 'search_recent_messages': case 'clarify': case 'get_calendar_date': case 'weather_forecast':
      case 'skills_list': case 'skill_view': return true;
      default: return false;
    }
  };
  const queue = createChatQueue();
  const typingIntervalMs = 8_000;

  /** Show "Alya is typing" right away and keep it up until the turn ends. Discord clears it after about 10 seconds. */
  function startTyping(message: Message<true>): () => void {
    const channel = message.channel as { sendTyping?: () => Promise<unknown> };
    if (typeof channel.sendTyping !== 'function') return () => {};
    const send = () => { channel.sendTyping?.().catch(() => {}); };
    send();
    const interval = setInterval(send, typingIntervalMs);
    interval.unref?.();
    return () => clearInterval(interval);
  }

  const uiInteractions = uiState && createUiInteractions({
    store: uiState, submit: (turn, task) => queue.submit(turn, task), onError,
    // A pick starts a turn like a typed reply, so it shows the same typing indicator.
    async respond(trigger, alyaId, parent, channelAllowed, request) {
      const stopTyping = startTyping(trigger);
      try {
        await respond(trigger, alyaId, parent, channelAllowed, request);
      } finally {
        stopTyping();
      }
    },
    isAllowed: (guildId, channelId) => allowedGuildIds.has(guildId) && channels.has(guildId, channelId),
  });

  async function onMessage(message: Message): Promise<void> {
    const receivedAt = performance.now();
    const receivedWallClock = Date.now();
    const alyaId = client.user?.id;
    if (!alyaId || !message.inGuild() || message.author.bot || message.webhookId || message.system) return;
    if (!allowedGuildIds.has(message.guildId)) return;

    const channelAllowed = () => channels.has(message.guildId, message.channelId);
    try {
      if (!channelAllowed()) return;
      const timer = createTurnTimer(receivedAt);
      const submit = (parent?: Message<true>) => {
        const queuedAt = performance.now();
        let stopTyping = () => {};
        const accepted = queue.submit({
          userId: message.author.id, channelId: message.channelId, messageId: message.id, replyToAlyaId: parent?.id,
        }, async () => {
          timer.mark('queue_wait', queuedAt);
          let outcome = 'error';
          try {
            await withTurnTimer(timer, () => respond(message, alyaId, parent, channelAllowed, { timer }));
            outcome = timer.stages.some(stage => stage.stage === 'send') ? 'replied' : 'silent';
          } catch (error) {
            onError?.({ guildId: message.guildId, channelId: message.channelId });
            throw error;
          } finally {
            stopTyping();
            recordTiming(message, timer, receivedWallClock, outcome);
          }
        }, () => stopTyping());
        if (accepted) stopTyping = startTyping(message);
        return accepted;
      };

      if (message.mentions.users.has(alyaId) && submit()) return;
      if (message.type !== MessageType.Reply) return;
      const repliedUser = message.mentions.repliedUser;
      if (repliedUser && repliedUser.id !== alyaId) return;
      const parent = await timer.time('fetch_parent', () => fetchParent(message));
      if (parent?.author?.id === alyaId) submit(parent);
    } catch (error) {
      onError?.({ guildId: message.guildId, channelId: message.channelId });
      console.error('Lỗi đọc tin nhắn Discord:', errorSummary(error));
    }
  }

  /** /skill loads a named skill like Hermes' /skill-name command, with the rest of the input as the instruction. */
  async function onSkillCommand(interaction: ChatInputCommandInteraction, alyaId: string): Promise<void> {
    if (!interaction.inGuild()) return;
    const { guildId, channelId } = interaction;
    const channelAllowed = () => allowedGuildIds.has(guildId) && channels.has(guildId, channelId);
    if (!channelAllowed()) {
      await interaction.reply({ ...privateReply, content: 'Kênh này chưa bật Alya.' });
      return;
    }
    const name = interaction.options.getString('name', true);
    const request = interaction.options.getString('request')?.trim() ?? '';
    await interaction.deferReply();
    const accepted = queue.submit({ userId: interaction.user.id, channelId, messageId: interaction.id }, async () => {
      try {
        if (!channelAllowed()) return;
        const anchor = await interaction.editReply({ content: '/skill', allowedMentions: { parse: [] } });
        if (!anchor.inGuild() || !channelAllowed()) return;
        const member = await anchor.guild.members.fetch(interaction.user.id).catch(() => null);
        if (!member) return;
        // The responder screens the request and checks skill eligibility against the turn's available tools.
        const trigger: Message<true> = Object.create(anchor, {
          author: { value: interaction.user }, member: { value: member }, content: { value: request },
        });
        await respond(trigger, alyaId, undefined, channelAllowed, { skills: [name] });
      } catch (error) {
        onError?.({ guildId, channelId });
        throw error;
      }
    });
    if (!accepted) await interaction.editReply('Tớ đang bận một chút, cậu thử lại sau vài giây nhé.');
  }

  function recordTiming(message: Message<true>, timer: ReturnType<typeof createTurnTimer>, receivedWallClock: number, outcome: string) {
    try {
      const first = (stage: string) => timer.stages.find(entry => entry.stage === stage)?.startMs ?? null;
      options.turnTimings?.record({
        guildId: message.guildId, channelId: message.channelId, messageId: message.id,
        messageAt: message.createdTimestamp, receivedAt: receivedWallClock, totalMs: timer.elapsed(),
        firstModelMs: first('model_dispatch'), replyMs: first('send'), loopLagMs: maxLoopLag(timer.receivedAt), outcome, stages: timer.stages,
      });
    } catch (error) {
      console.warn('Không ghi được thời gian lượt chat:', errorSummary(error));
    }
  }

  async function onInteraction(interaction: Interaction): Promise<void> {
    const alyaId = client.user?.id;
    if (alyaId && interaction.inGuild() && allowedGuildIds.has(interaction.guildId)) {
      try {
        if (interaction.isAutocomplete() && interaction.commandName === skillCommand.name) {
          await answerSkillAutocomplete(interaction, options.skills, { toolAvailable: configuredTool });
          return;
        }
        if (interaction.isChatInputCommand() && interaction.commandName === skillCommand.name) {
          await onSkillCommand(interaction, alyaId);
          return;
        }
      } catch (error) {
        if (interaction.channelId) onError?.({ guildId: interaction.guildId, channelId: interaction.channelId });
        console.error('Lỗi lệnh /skill:', errorSummary(error));
        return;
      }
    }
    if (alyaId && uiInteractions && interaction.isButton() && uiInteractions.owns(interaction)) {
      await uiInteractions.handle(interaction, alyaId);
      return;
    }
    if (!discordActionPolicy || !interaction.isUserContextMenuCommand() || interaction.commandName !== memberInfoCommand.name ||
      !interaction.inGuild()) return;
    const { guildId, channelId } = interaction;
    try {
      await replyWithSelectedMemberInfo(interaction, discordActionPolicy,
        () => allowedGuildIds.has(guildId) && channels.has(guildId, channelId));
    } catch (error) {
      onError?.({ guildId, channelId });
      console.error('Lỗi đọc tên hiển thị Discord:', errorSummary(error));
    }
  }

  client.on(Events.MessageCreate, onMessage);
  client.on(Events.InteractionCreate, onInteraction);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    client.off(Events.InteractionCreate, onInteraction);
    return queue.close();
  };
}

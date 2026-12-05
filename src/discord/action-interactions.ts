import { randomUUID } from 'node:crypto';
import { ApplicationCommandType, ButtonStyle, ComponentType, MessageFlags, RequestMethod } from 'discord.js';
import type { ButtonInteraction, Interaction, InteractionEditReplyOptions, MessageContextMenuCommandInteraction } from 'discord.js';
import type OpenAI from 'openai';
import type { UsageLedger } from '../budget/ledger.js';
import type { DiscordActionStore, StoredDiscordAction } from '../db/discord-actions.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { completeChat } from '../llm/completion.js';
import { dispatchTool, toolError } from '../llm/tool-dispatch.js';
import { withinDeadline } from '../llm/turn-deadline.js';
import { errorSummary } from '../logging.js';
import type { ToolDispatchEvent, ToolExecutionContext } from '../tools/contracts.js';
import { definePinMessageTool, pinMessageAction } from '../tools/discord/pin-message.js';
import { defineUnpinMessageTool, unpinMessageAction } from '../tools/discord/unpin-message.js';
import { createToolRegistry } from '../tools/registry.js';
import type { createDiscordActionExecutor } from './action-executor.js';
import type { DiscordActionPolicy } from './action-policy.js';
import { createDiscordActionConfirmationContext, createDiscordActionContext } from './action-targets.js';
import { approvalCard, approvalOutcome, isComponentsV2, rejectedPayload } from './approval-card.js';
import type { DiscordMessageAction } from './action-targets.js';

export const pinPilotCommand = { name: 'Alya · Ghim hoặc bỏ ghim', type: ApplicationCommandType.Message } as const;
export const pinActionNames = [pinMessageAction, unpinMessageAction] as const;

export function pinActionRoute(row: StoredDiscordAction) {
  return {
    fullRoute: `/channels/${row.channelId}/messages/pins/${row.messageId}` as const,
    method: row.action === pinMessageAction ? RequestMethod.Put as const : RequestMethod.Delete as const,
  };
}

type Executor = ReturnType<typeof createDiscordActionExecutor>;
type Preview = Awaited<ReturnType<Executor['propose']>>;
type Outcome = Awaited<ReturnType<Executor['confirm']>>;
const buttonPrefix = 'alya:pin:';
const actionButton = /^alya:pin:(confirm|cancel):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
const unavailable = 'Yêu cầu này không còn khả dụng cho bạn.';
const denied = 'Không thể đề xuất ở đây. Hãy kiểm tra quyền, kênh và tin nhắn đã chọn.';
const expired = 'Yêu cầu đã hết hạn. Hãy chọn lại tin nhắn để tạo đề xuất mới.';
const reviewState = (pinned: boolean) => pinned ? 'Đã ghim' : 'Chưa ghim';

export function actionConfirmationButtons(prefix: string, id: string) {
  return [{ type: ComponentType.ActionRow, components: [
    { type: ComponentType.Button, style: ButtonStyle.Primary, label: 'Xác nhận', custom_id: `${prefix}confirm:${id}` },
    { type: ComponentType.Button, style: ButtonStyle.Secondary, label: 'Hủy', custom_id: `${prefix}cancel:${id}` },
  ] }] as const;
}

function response(content: string) {
  return { content, allowedMentions: { parse: [] }, components: [], flags: MessageFlags.SuppressEmbeds } satisfies InteractionEditReplyOptions;
}

function outcomeText(result: Outcome, action: DiscordMessageAction): string {
  const pinned = action === pinMessageAction;
  switch (result.status) {
    case 'succeeded': return pinned ? 'Đã ghim tin nhắn.' : 'Đã bỏ ghim tin nhắn.';
    case 'no_op': return pinned ? 'Tin nhắn đã được ghim.' : 'Tin nhắn chưa được ghim.';
    case 'denied': return 'Quyền, cấu hình hoặc tin nhắn đã thay đổi. Hãy kiểm tra và tạo đề xuất mới.';
    case 'expired': return expired;
    case 'cancelled': return 'Đã hủy yêu cầu.';
    case 'unavailable': return unavailable;
    case 'rate_limited': return 'Đã chạm giới hạn thao tác. Hãy thử lại sau.';
    case 'target_busy': return 'Một yêu cầu khác đang xử lý tin nhắn này.';
    case 'execution_failed': return 'Discord chưa thực hiện được thao tác.';
    case 'execution_unknown': {
      const observed = result.observation === 'desired_state' ? reviewState(pinned)
        : result.observation === 'different_state' ? reviewState(!pinned) : undefined;
      return observed ? `Chưa xác định được kết quả thao tác. Trạng thái đọc lại là **${observed}**.`
        : 'Chưa xác định được kết quả thao tác. Hãy kiểm tra trạng thái ghim trước khi tạo yêu cầu mới.';
    }
  }
}

export function createDiscordActionInteractions({ executor, store, policy, channelAllowed, ledger, ai, trace, heartbeatButton, now = Date.now }: {
  executor: Executor;
  store: DiscordActionStore;
  policy: DiscordActionPolicy;
  channelAllowed: (guildId: string, channelId: string) => boolean;
  ledger: UsageLedger;
  ai?: { router: OpenAI; model: string };
  trace?: ToolTrace;
  heartbeatButton?: (event: ButtonInteraction, signal: AbortSignal) => Promise<void> | undefined;
  now?: () => number;
}) {
  const stopped = new AbortController();
  const operations = new Set<Promise<void>>();
  const expirations = new Map<string, NodeJS.Timeout>();
  /** Proposal IDs whose ephemeral card was sent as the shared V2 approval card. */
  const v2Cards = new Set<string>();
  let maintenance: NodeJS.Timeout | undefined;
  let recovering = false;

  function track(operation: Promise<void>): Promise<void> {
    const pending = operation.finally(() => operations.delete(pending));
    operations.add(pending);
    return pending;
  }

  function clearExpiration(id: string): void {
    const timer = expirations.get(id);
    if (timer) clearTimeout(timer);
    expirations.delete(id);
  }

  async function expireCard(interaction: MessageContextMenuCommandInteraction, id: string): Promise<void> {
    expirations.delete(id);
    try {
      const row = store.get(id);
      if ((row?.status === 'pending' || row?.status === 'expired') &&
        store.finish(id, 'pending', 'expired') === 'expired') {
        await interaction.editReply(v2Cards.has(id) ? approvalOutcome(expired) : response(expired));
      }
      v2Cards.delete(id);
    } catch (error) {
      console.warn('Không thể đóng thẻ ghim đã hết hạn:', errorSummary(error));
    }
  }

  async function preview(interaction: MessageContextMenuCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (interaction.ephemeral !== true) return;
    const context = createDiscordActionContext(interaction);
    if (context?.source !== 'message_context_menu' || !ai) {
      await interaction.editReply(response(denied));
      return;
    }

    const timeoutMs = 35_000;
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]);
    const scope = { guildId: context.guildId, channelId: context.channelId };
    const turnId = randomUUID();
    const toolTrace = { turnId, callId: `${turnId}:1` };
    const recordTrace = (event: ToolDispatchEvent) => {
      try {
        trace?.record(scope, event);
      } catch {
        console.warn('Không ghi được nhật ký công cụ Discord.');
      }
    };
    const isActive = () => !signal.aborted && interaction.ephemeral === true && channelAllowed(scope.guildId, scope.channelId);
    const attempt: { proposal?: Preview } = {};
    let published = false;
    try {
      const policyStarted = performance.now();
      const decisions = await withinDeadline(signal, timeoutMs, activeSignal => Promise.all(pinActionNames.map(action =>
        policy.authorize(context, { action }, () => isActive() && !activeSignal.aborted))));
      const allowed = decisions.flatMap(decision => decision.status === 'allowed' && decision.target.kind === 'message'
        ? [{ action: decision.action, pinned: decision.target.pinned }] : []);
      const target = allowed[0];
      if (!target || allowed.some(item => item.pinned !== target.pinned)) {
        const durationMs = Math.round(performance.now() - policyStarted);
        decisions.forEach((decision, index) => {
          if (decision.status === 'denied' && (decision.reason === 'outside_scope' || decision.reason === 'cancelled')) return;
          const callIndex = index + 1;
          recordTrace({ turnId, callId: `${turnId}:${callIndex}`, turnKind: 'discord', callIndex,
            toolName: pinActionNames[index], status: 'error', code: 'denied', attempts: 0, truncated: false, durationMs });
        });
        await interaction.editReply(response(denied));
        return;
      }

      const propose = async (action: DiscordMessageAction, execution: ToolExecutionContext) => {
        const card = await interaction.fetchReply();
        if (!card.flags.has(MessageFlags.Ephemeral) || card.channelId !== context.channelId) return toolError('denied');
        const proposal = await executor.propose(context, action, card.id, execution, toolTrace);
        attempt.proposal = proposal;
        switch (proposal.status) {
          case 'pending':
          case 'no_op': return { proposal: proposal.status };
          case 'rate_limited': return toolError('rate_limited');
          case 'execution_failed': return toolError('execution_failed');
          default: return toolError('denied');
        }
      };
      const registry = createToolRegistry('discord', [
        definePinMessageTool(execution => propose(pinMessageAction, execution)),
        defineUnpinMessageTool(execution => propose(unpinMessageAction, execution)),
      ], new Set(allowed.map(item => item.action)));
      const offered = registry.names();
      const model = await withinDeadline(signal, timeoutMs, modelSignal => completeChat(ai.router, ledger, {
        ...scope, userId: context.actorId, model: ai.model, isAllowed: isActive, signal: modelSignal,
        tools: registry.definitions,
        messages: [
          { role: 'system', content: 'Đề xuất thay đổi trạng thái ghim cho đúng một tin nhắn đã chọn. '
            + 'Gọi đúng một tool được cấp với {}. Nếu có cả hai tool, chọn thao tác đảo trạng thái hiện tại. '
            + 'Người dùng sẽ xem và xác nhận đề xuất trong Discord.' },
          { role: 'user', content: JSON.stringify({ pinned: target.pinned }) },
        ],
      }));
      const call = model.status === 'ok' && Array.isArray(model.toolCalls) && model.toolCalls.length === 1 ? model.toolCalls[0] : undefined;
      if (call?.type !== 'function' || typeof call.function?.name !== 'string' || typeof call.function.arguments !== 'string') {
        await interaction.editReply(response('Alya chưa tạo được đề xuất ghim hoặc bỏ ghim.'));
        return;
      }
      const action = call.function.name;
      const entry = registry.entry(action);
      const started = performance.now();
      const dispatch = await dispatchTool({ registry, offered, invokedEffects: new Set(), name: action,
        args: call.function.arguments, isAllowed: isActive, signal, timeoutMs });
      recordTrace({ ...toolTrace, turnKind: 'discord', callIndex: 1, ...(entry && { toolName: action }),
        attempts: dispatch.attempts, durationMs: Math.round(performance.now() - started), truncated: false,
        ...(dispatch.result.status === 'error' ? { status: 'error', code: dispatch.result.code } : { status: dispatch.result.status }),
      });
      if (action !== pinMessageAction && action !== unpinMessageAction) {
        await interaction.editReply(response(denied));
        return;
      }
      const { proposal } = attempt;
      if (proposal?.status !== 'pending' || dispatch.result.status !== 'ok' || !isActive()) {
        const content = proposal && proposal.status !== 'pending' ? outcomeText(proposal, action) : denied;
        await interaction.editReply(response(content));
        return;
      }

      const { beforePinned, expiresAt, id } = proposal;
      if (expiresAt <= now()) {
        await interaction.editReply(response(expired));
        return;
      }
      const pinning = action === pinMessageAction;
      const link = `https://discord.com/channels/${context.guildId}/${context.channelId}/${context.messageId}`;
      const details = [
        `[Mở tin nhắn](${link}) trong <#${context.channelId}>`,
        `**${reviewState(beforePinned)} → ${reviewState(pinning)}**`,
        pinning ? 'Bạn có thể bỏ ghim qua cùng menu. Discord có thể tạo thông báo ghim.'
          : 'Bạn có thể ghim lại qua cùng menu.',
      ];
      try {
        await interaction.editReply(approvalCard({
          title: pinning ? 'Ghim tin nhắn' : 'Bỏ ghim tin nhắn', body: details.join('\n'), requesterId: context.actorId,
          expiresAt, buttons: { prefix: buttonPrefix, id },
        }));
        v2Cards.add(id);
      } catch (error) {
        if (!rejectedPayload(error)) throw error;
        await interaction.editReply({
          ...response([pinning ? '**Ghim tin nhắn**' : '**Bỏ ghim tin nhắn**', ...details,
            `Xác nhận trước <t:${Math.floor(expiresAt / 1_000)}:t>.`].join('\n')),
          components: actionConfirmationButtons(buttonPrefix, id),
        });
      }
      published = true;
      if (!stopped.signal.aborted) {
        const timer = setTimeout(() => { void track(expireCard(interaction, id)); }, Math.max(0, expiresAt - now()));
        expirations.set(id, timer.unref());
      }
    } finally {
      if (!published && attempt.proposal?.status === 'pending') store.finish(attempt.proposal.id, 'pending', 'cancelled');
    }
  }

  async function press(event: ButtonInteraction): Promise<void> {
    const match = actionButton.exec(event.customId);
    const row = match && store.get(match[2]!);
    if (!match || !row || event.message.interactionMetadata?.id !== row.sourceId ||
      !createDiscordActionConfirmationContext(event, row)) {
      await event.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
      return;
    }
    await event.deferUpdate();
    const result = match[1] === 'cancel' ? executor.cancel(row.id, event) : await executor.confirm(row.id, event, stopped.signal);
    if (result.status === 'unavailable') {
      await event.followUp({ content: unavailable, flags: MessageFlags.Ephemeral });
      return;
    }
    clearExpiration(row.id);
    // Cards made before this change are text cards and keep the text outcome.
    const outcome = outcomeText(result, row.action);
    await event.editReply(isComponentsV2(event.message) ? approvalOutcome(outcome) : response(outcome));
    v2Cards.delete(row.id);
    // The proposal stayed private; the change itself is public, so the channel sees who pinned or unpinned what.
    if (result.status === 'succeeded') {
      const link = `https://discord.com/channels/${row.guildId}/${row.channelId}/${row.messageId}`;
      const done = row.action === pinMessageAction ? 'đã ghim' : 'đã bỏ ghim';
      const channel = event.channel;
      if (channel?.isSendable()) {
        await channel.send({ content: `<@${row.actorId}> ${done} [một tin nhắn](${link}).`, allowedMentions: { parse: [] },
          flags: MessageFlags.SuppressEmbeds }).catch(error => console.warn('Không đăng được kết quả ghim:', errorSummary(error)));
      }
    }
  }

  function recover(): void {
    if (recovering || stopped.signal.aborted) return;
    recovering = true;
    void track(executor.recoverInterrupted().catch(error => {
      console.error('Không thể đối chiếu thao tác ghim Discord:', errorSummary(error));
    }).finally(() => { recovering = false; }));
  }

  return {
    enabled: Boolean(ai),
    handle(interaction: Interaction): Promise<void> | undefined {
      if (stopped.signal.aborted) return;
      if (interaction.isMessageContextMenuCommand() && interaction.commandName === pinPilotCommand.name) {
        return track(preview(interaction).catch(async error => {
          console.warn('Không thể chuẩn bị đề xuất ghim:', errorSummary(error));
          if (interaction.ephemeral === true) await interaction.editReply(response('Alya chưa tạo được đề xuất ghim hoặc bỏ ghim.'));
        }));
      }
      if (interaction.isButton()) {
        if (interaction.customId.startsWith(buttonPrefix)) return track(press(interaction));
        const heartbeat = heartbeatButton?.(interaction, stopped.signal);
        if (heartbeat) return track(heartbeat);
      }
    },
    startRecovery(): void {
      if (maintenance || stopped.signal.aborted) return;
      recover();
      maintenance = setInterval(recover, 30_000).unref();
    },
    async close(): Promise<void> {
      stopped.abort();
      clearInterval(maintenance);
      for (const id of expirations.keys()) clearExpiration(id);
      await Promise.allSettled(operations);
    },
  };
}

export type DiscordActionInteractions = ReturnType<typeof createDiscordActionInteractions>;

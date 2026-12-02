import { PermissionFlagsBits } from 'discord.js';
import type { Message } from 'discord.js';
import { z } from 'zod';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { formatMessageTime } from '../discord/local-time.js';
import { canAccessReportChannel, getReportChannel } from '../heartbeat/channel.js';
import { nextOccurrence } from '../heartbeat/cron.js';
import type { Heartbeat, HeartbeatStore } from '../heartbeat/store.js';
import { defineTool } from './definition.js';
import { stateToolError } from './state-policy.js';

const actions = ['create', 'list', 'update', 'pause', 'resume', 'delete', 'run_now'] as const;
export type Action = typeof actions[number];
const args = z.strictObject({
  action: z.enum(actions),
  id: z.number().int().positive().optional().describe('ID của lịch cần thao tác.'),
  cron: z.string().trim().min(1).max(100).optional().describe('Cron 5 trường theo giờ Việt Nam. Ví dụ */2 * * * * là mỗi 2 phút.'),
  instruction: z.string().trim().min(1).max(1_200).optional().describe('Việc Alya cần làm trong mỗi lần chạy.'),
  channel_id: z.string().regex(/^[1-9]\d{16,19}$/).optional().describe('ID kênh mà admin nêu rõ. Mặc định là kênh hiện tại.'),
  after_id: z.number().int().positive().optional().describe('Con trỏ cho trang tiếp theo của list.'),
});

const describe = (item: Heartbeat, includeInstruction: boolean) => ({
  id: item.id,
  channel_id: item.channelId,
  cron: item.cron,
  paused: Boolean(item.paused),
  next: item.paused ? null : formatMessageTime(item.nextAt),
  ...(includeInstruction ? { instruction: item.instruction } : {}),
});

export function defineHeartbeatManageTool(
  store: HeartbeatStore,
  channels: ChannelWhitelist,
  isAdmin: (id: string) => boolean,
  message: Message<true>,
  requested: Action,
) {
  const { guildId, channelId, guild, author } = message;
  const useOrigin = () => {
    const member = message.member;
    return !!member && (typeof message.channel?.permissionsFor !== 'function' ||
      Boolean(message.channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])));
  };
  const hasAccess = () => isAdmin(author.id) && channels.has(guildId, channelId) && useOrigin();
  if (!hasAccess()) return;
  let changed = false;
  const resolve = async (target: string) => {
    if (!channels.has(guildId, target) || !message.member) return;
    const channel = await getReportChannel(guild, target, message.member);
    if (!channel) return;
    const allowed = () => hasAccess() && channels.has(guildId, target) && !!message.member &&
      canAccessReportChannel(guild.channels.cache?.get(target) ?? channel, message.member, guild.members.me);
    return allowed() ? allowed : undefined;
  };
  return defineTool('heartbeat_manage',
    'Quản lý lịch báo cáo định kỳ. Dùng action đúng với lời nhắn hiện tại, theo giờ Việt Nam. create cần cron và instruction; update chỉ gửi trường thay đổi. list xem lịch ở kênh hiện tại. Các thao tác khác cần ID.',
    args, {
      turns: ['discord'],
      permissions: ['manage_heartbeat'],
      effects: ['read', 'write'],
      effectsForArgs: input => (input as z.output<typeof args>).action === 'list' ? ['read'] : ['read', 'write'],
      resultLimitBytes: 48 * 1024,
    }, async (input, execution) => {
      const canRun = () => (execution?.isAllowed() ?? true) && hasAccess();
      if (!canRun()) return stateToolError('denied', 'Cậu không có quyền quản lý heartbeat.');
      const { action, id, cron, instruction, channel_id: destination, after_id: after } = input;
      if (action === 'list') {
        const allowed = await resolve(channelId);
        if (!canRun() || !allowed?.()) return stateToolError('denied', 'Kênh này chưa đủ quyền để xem lịch.');
        const visible = store.list(guildId).filter(item => item.channelId === channelId && item.id > (after ?? 0));
        const page = visible.slice(0, 10);
        return { schedules: page.map(item => describe(item, true)), next_after_id: visible.length > page.length ? page.at(-1)?.id : null };
      }
      if (action !== requested || changed) {
        return stateToolError('denied', 'Mỗi tin chỉ thực hiện đúng một thao tác thay đổi đã được yêu cầu.');
      }
      if (destination && destination !== channelId &&
        !message.content.match(/(?<!\d)[1-9]\d{16,19}(?!\d)/g)?.includes(destination)) {
        return stateToolError('denied', 'Cần nêu rõ kênh nhận báo cáo trong tin nhắn.');
      }
      if (cron) {
        try {
          nextOccurrence(cron, Date.now());
        } catch {
          return stateToolError('invalid_args', 'Lịch cron 5 trường không hợp lệ.');
        }
      }
      if (action === 'create') {
        if (!cron || !instruction) return stateToolError('invalid_args', 'Cần biết chu kỳ và việc cần làm.');
        const target = destination ?? channelId;
        const allowed = await resolve(target);
        if (!canRun() || !allowed?.() || changed) {
          return stateToolError('denied', 'Kênh báo cáo cần có trong whitelist và đủ quyền xem, đọc, gửi.');
        }
        const created = store.create({ guildId, channelId: target, ownerId: author.id, cron, instruction }, message.id);
        changed = Boolean(created);
        if (!created) return stateToolError('execution_failed', 'Chưa tạo được lịch.');
        if (created.channelId !== target) return stateToolError('denied', 'Lịch đã được chuyển sang kênh khác.');
        return { action, schedule: describe(created, target === channelId) };
      }
      const current = id && store.get(guildId, id);
      if (!current) return stateToolError('invalid_args', 'Cần ID của lịch trong máy chủ này.');
      // The current channel is the authority for inspecting its own schedules.
      const canEdit = current.channelId === channelId ? hasAccess : await resolve(current.channelId);
      const canMutate = () => canRun() && !changed && canEdit?.();
      if (!canMutate()) return stateToolError('denied', 'Cậu chưa có quyền thay đổi lịch này.');
      if (action === 'delete') {
        changed = store.delete(current);
        return changed ? { action, id } : stateToolError('execution_failed', 'Lịch đã thay đổi. Hãy xem lại ID.');
      }
      if (action === 'run_now') {
        const allowed = await resolve(current.channelId);
        if (!allowed?.() || !canMutate()) return stateToolError('denied', 'Kênh báo cáo hiện chưa đủ quyền.');
        changed = store.enqueue(current, message.id);
        return changed ? { action, id, queued: true } : stateToolError('execution_failed', 'Lịch đang chạy hoặc đã có lượt chờ.');
      }
      if (action === 'update' && !cron && !instruction && !destination) {
        return stateToolError('invalid_args', 'Cần cho biết phần muốn sửa.');
      }
      const target = action === 'update' ? destination ?? current.channelId : current.channelId;
      if (action !== 'pause') {
        const allowed = await resolve(target);
        if (!allowed?.() || !canMutate()) return stateToolError('denied', 'Kênh báo cáo hiện chưa đủ quyền.');
      }
      const edited = store.update(current, {
        channelId: target,
        ownerId: action === 'pause' ? current.ownerId : author.id,
        cron: action === 'update' ? cron ?? current.cron : current.cron,
        instruction: action === 'update' ? instruction ?? current.instruction : current.instruction,
      }, action === 'pause' || (action === 'update' && Boolean(current.paused)));
      changed = Boolean(edited);
      return edited ? { action, schedule: describe(edited, target === channelId) }
        : stateToolError('execution_failed', 'Lịch đã thay đổi. Hãy thử lại.');
    });
}

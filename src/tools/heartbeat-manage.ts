import type { Message } from 'discord.js';
import { z } from 'zod';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { formatMessageTime } from '../discord/local-time.js';
import { getReportChannel } from '../heartbeat/channel.js';
import { nextOccurrence } from '../heartbeat/cron.js';
import type { Heartbeat, HeartbeatStore } from '../heartbeat/store.js';
import { defineTool } from './definition.js';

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
  const hasAccess = () => isAdmin(author.id) && channels.has(guildId, channelId);
  if (!hasAccess()) return;
  let changed = false;
  const resolve = async (target: string) => {
    if (!channels.has(guildId, target) || !message.member) return;
    return getReportChannel(guild, target, message.member);
  };
  return defineTool('heartbeat_manage',
    'Quản lý lịch báo cáo định kỳ. Dùng action đúng với lời nhắn hiện tại, theo giờ Việt Nam. create cần cron và instruction; update chỉ gửi trường thay đổi. list xem lịch ở kênh hiện tại. Các thao tác khác cần ID.',
    args, {
      turns: ['discord'],
      permissions: ['manage_heartbeat'],
      effects: ['read', 'write'],
      resultLimitBytes: 48 * 1024,
    }, async input => {
      if (!hasAccess()) return { error: 'Cậu không có quyền quản lý heartbeat.' };
      const { action, id, cron, instruction, channel_id: destination, after_id: after } = input;
      if (action === 'list') {
        if (!message.member || !await resolve(channelId) || !hasAccess()) return { error: 'Kênh này chưa đủ quyền để xem lịch.' };
        const visible = store.list(guildId).filter(item => item.channelId === channelId && item.id > (after ?? 0));
        const page = visible.slice(0, 10);
        return { schedules: page.map(item => describe(item, true)), next_after_id: visible.length > page.length ? page.at(-1)?.id : null };
      }
      if (action !== requested || changed) return { error: 'Mỗi tin chỉ thực hiện đúng một thao tác thay đổi đã được yêu cầu.' };
      if (destination && destination !== channelId &&
        !message.content.match(/(?<!\d)[1-9]\d{16,19}(?!\d)/g)?.includes(destination)) {
        return { error: 'Cần nêu rõ kênh nhận báo cáo trong tin nhắn.' };
      }
      if (cron) {
        try {
          nextOccurrence(cron, Date.now());
        } catch {
          return { error: 'Lịch cron 5 trường không hợp lệ.' };
        }
      }
      if (action === 'create') {
        if (!cron || !instruction) return { error: 'Cần biết chu kỳ và việc cần làm.' };
        const target = destination ?? channelId;
        if (!await resolve(target) || !hasAccess()) return { error: 'Kênh báo cáo cần có trong whitelist và đủ quyền xem, đọc, gửi.' };
        const created = store.create({ guildId, channelId: target, ownerId: author.id, cron, instruction }, message.id);
        changed = Boolean(created);
        return created ? { action, schedule: describe(created, target === channelId) } : { error: 'Chưa tạo được lịch.' };
      }
      const current = id && store.get(guildId, id);
      if (!current) return { error: 'Cần ID của lịch trong máy chủ này.' };
      // The current channel is the authority for inspecting its own schedules.
      if (current.channelId !== channelId && !await resolve(current.channelId)) return { error: 'Cậu chưa có quyền trên kênh của lịch này.' };
      if (!hasAccess()) return { error: 'Quyền quản lý đã thay đổi.' };
      if (action === 'delete') {
        changed = store.delete(current);
        return changed ? { action, id } : { error: 'Lịch đã thay đổi. Hãy xem lại ID.' };
      }
      if (action === 'run_now') {
        if (!await resolve(current.channelId) || !hasAccess()) return { error: 'Kênh báo cáo hiện chưa đủ quyền.' };
        changed = store.enqueue(current, message.id);
        return changed ? { action, id, queued: true } : { error: 'Lịch đang chạy hoặc đã có lượt chờ.' };
      }
      if (action === 'update' && !cron && !instruction && !destination) return { error: 'Cần cho biết phần muốn sửa.' };
      const target = action === 'update' ? destination ?? current.channelId : current.channelId;
      if (action !== 'pause' && (!await resolve(target) || !hasAccess())) return { error: 'Kênh báo cáo hiện chưa đủ quyền.' };
      const edited = store.update(current, {
        channelId: target,
        ownerId: action === 'pause' ? current.ownerId : author.id,
        cron: action === 'update' ? cron ?? current.cron : current.cron,
        instruction: action === 'update' ? instruction ?? current.instruction : current.instruction,
      }, action === 'pause' || (action === 'update' && Boolean(current.paused)));
      changed = Boolean(edited);
      return edited ? { action, schedule: describe(edited, target === channelId) } : { error: 'Lịch đã thay đổi. Hãy thử lại.' };
    });
}

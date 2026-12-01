import { ChannelType, PermissionFlagsBits } from 'discord.js';
import type { Guild, GuildMember, Message } from 'discord.js';
import { z } from 'zod';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { defineTool } from '../discord/chat-tools.js';
import { formatMessageTime } from '../discord/local-time.js';
import { nextOccurrence } from './store.js';
import type { Heartbeat, HeartbeatStore } from './store.js';

const actions = ['create', 'list', 'update', 'pause', 'resume', 'delete', 'run_now'] as const;
type Action = typeof actions[number];
const args = z.strictObject({
  action: z.enum(actions),
  id: z.number().int().positive().optional().describe('ID của lịch cần thao tác.'),
  cron: z.string().trim().min(1).max(100).optional().describe('Cron 5 trường theo giờ Việt Nam. Ví dụ */2 * * * * là mỗi 2 phút.'),
  instruction: z.string().trim().min(1).max(1_200).optional().describe('Việc Alya cần làm trong mỗi lần chạy.'),
  channel_id: z.string().regex(/^[1-9]\d{16,19}$/).optional().describe('ID kênh mà admin nêu rõ. Mặc định là kênh hiện tại.'),
  after_id: z.number().int().positive().optional().describe('Con trỏ cho trang tiếp theo của list.'),
});
const management: Array<[Action, RegExp]> = [
  ['delete', /\bdelete\b|xóa|xoá|gỡ|hủy lịch/iu],
  ['pause', /\bpause\b|tạm dừng|tạm ngưng|tắt lịch/iu],
  ['resume', /\bresume\b|bật lại|tiếp tục lịch|khôi phục lịch/iu],
  ['run_now', /\brun_now\b|chạy(?:\s+(?:lịch|heartbeat))?(?:\s+#?\d+)?\s+(?:ngay|thử|bây giờ)/iu],
  ['update', /\bupdate\b|sửa|đổi|cập nhật|dời lịch/iu],
  ['list', /\blist\b|(?:xem|liệt kê|danh sách).*(?:lịch|heartbeat)|(?:lịch|heartbeat).*(?:nào|đang có|hiện tại)/iu],
];

export function heartbeatRequest(text: string): Action | undefined {
  const standing = /\bheartbeat\b|lịch|định kỳ/iu.test(text);
  if (standing) {
    const edit = management.find(([, pattern]) => pattern.test(text));
    if (edit) return edit[0];
    if (/(?:tạo|thêm|đặt) (?:cho \S+ )?(?:lịch|heartbeat)|\bcreate\s+heartbeat\b/iu.test(text)) return 'create';
  }
  const recurring = /định kỳ|(?:^|\s)(?:mỗi|cứ|hàng|hằng)\s+(?:\d+\s*)?(?:ngày|tuần|tháng|sáng|trưa|chiều|tối|giờ|phút|thứ)|\d+\s+(?:phút|giờ|ngày)\s+(?:một|1) lần/iu.test(text);
  if (recurring && /tóm tắt|báo cáo|nhắc|gửi|\bheartbeat\b|lập lịch/iu.test(text)) return 'create';
}

const readPermissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

export async function getReportChannel(guild: Guild, channelId: string, actor: GuildMember) {
  const channel = await guild.channels.fetch(channelId, { force: true }).catch(() => null);
  const me = guild.members.me;
  if (!channel?.isSendable() || !me || !channel.permissionsFor(actor)?.has(readPermissions)) return;
  const send = channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  if ((channel.isThread() && channel.archived) || !channel.permissionsFor(me)?.has([...readPermissions, send])) return;
  if (channel.type === ChannelType.PrivateThread && !channel.permissionsFor(actor)?.has(PermissionFlagsBits.ManageThreads) &&
    !await channel.members.fetch({ member: actor.id, force: true, cache: false }).catch(() => undefined)) return;
  return channel;
}

const describe = (item: Heartbeat, includeInstruction: boolean) => ({
  id: item.id,
  channel_id: item.channelId,
  cron: item.cron,
  paused: Boolean(item.paused),
  next: item.paused ? null : formatMessageTime(item.nextAt),
  ...(includeInstruction ? { instruction: item.instruction } : {}),
});

export function createHeartbeatManager(store: HeartbeatStore, channels: ChannelWhitelist, adminIds: ReadonlySet<string>) {
  const isAdmin = (id: string) => adminIds.has(id);
  return {
    isAdmin,
    tool(message: Message<true>, requested: Action) {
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
        args, async input => {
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
    },
  };
}

export type HeartbeatManager = ReturnType<typeof createHeartbeatManager>;

import { PermissionFlagsBits } from 'discord.js';
import type { Message } from 'discord.js';
import { z } from 'zod';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { formatMessageTime } from '../discord/local-time.js';
import { canAccessReportChannel, getReportChannel } from '../heartbeat/channel.js';
import { firstCronOccurrence, minimumMinutes } from '../heartbeat/cron.js';
import { InvalidScheduleError, maximumIntervalMinutes, parseOnce } from '../heartbeat/schedule.js';
import type { Schedule } from '../heartbeat/schedule.js';
import { HeartbeatJobLimitError, heartbeatJobLimitMessage, reportToolsets } from '../heartbeat/store.js';
import type { Heartbeat, HeartbeatStore } from '../heartbeat/store.js';
import { defineTool } from './definition.js';
import { stateToolError } from './state-policy.js';

const actions = ['create', 'list', 'update', 'pause', 'resume', 'delete', 'run_now'] as const;
export type Action = typeof actions[number];
const args = z.strictObject({
  action: z.enum(actions),
  id: z.number().int().positive().optional().describe('ID của lịch cần thao tác.'),
  cron: z.string().trim().min(1).max(100).optional().describe('Cron 5 trường theo giờ Việt Nam. Ví dụ 0 21 * * * là mỗi ngày lúc 21:00.'),
  run_at: z.string().trim().min(1).max(25).optional().describe('Mốc một lần dạng YYYY-MM-DDTHH:mm, mặc định giờ Việt Nam. Có thể kèm giây và offset.'),
  interval_minutes: z.number().int().min(minimumMinutes).max(maximumIntervalMinutes).optional().describe('Khoảng lặp tính bằng phút, lần đầu sau một khoảng lặp.'),
  toolset: z.enum(reportToolsets).optional().describe('Nhóm đọc đã được Alya cho phép: default (lịch sử và số liệu hoạt động), history, activity hoặc none.'),
  instruction: z.string().trim().min(1).max(1_200).optional().describe('Việc Alya cần làm trong mỗi lần chạy.'),
  channel_id: z.string().regex(/^[1-9]\d{16,19}$/).optional().describe('ID kênh tạo lịch, nếu được nêu rõ. Mặc định là kênh hiện tại.'),
  after_id: z.number().int().positive().optional().describe('Con trỏ cho trang tiếp theo của list.'),
});

const describe = (item: Heartbeat) => ({
  id: item.id,
  channel_id: item.channelId,
  kind: item.schedule.kind,
  ...(item.schedule.kind === 'cron' ? { cron: item.schedule.cron } : {}),
  ...(item.schedule.kind === 'once' ? { run_at: formatMessageTime(item.schedule.at) } : {}),
  ...(item.schedule.kind === 'interval' ? { interval_minutes: item.schedule.minutes } : {}),
  toolset: item.toolset,
  paused: Boolean(item.paused),
  completed: Boolean(item.completed),
  next: item.paused || item.completed ? null : formatMessageTime(item.nextAt),
  instruction: item.instruction,
});

export type HeartbeatOrigin = Pick<Message<true>, 'guildId' | 'channelId' | 'guild' | 'author' | 'member' | 'id'> & {
  channel: Message<true>['channel'] | null;
};
export type HeartbeatChange = { input: z.output<typeof args>; current?: Heartbeat };
type ChangeResult = { action: Action; schedule?: ReturnType<typeof describe>; id?: number; queued?: boolean }
  | { confirmation_required: true } | ReturnType<typeof stateToolError>;
export type AuthorizeHeartbeatChange = (
  change: HeartbeatChange, apply: () => ChangeResult, canCommit: () => boolean,
) => ChangeResult | Promise<ChangeResult>;

function describeRun(run: ReturnType<HeartbeatStore['runHistory']>['runs'][number]) {
  const { status, scheduledAt, finishedAt, manual, failure } = run;
  return {
    status: status === 'limit' || status === 'quiet' ? 'skipped' : status,
    scheduled_at: formatMessageTime(scheduledAt),
    finished_at: finishedAt === null ? null : formatMessageTime(finishedAt),
    manual: Boolean(manual),
    ...(status === 'failed' ? { error: failure ?? 'report_failed' } : {}),
    ...(status === 'interrupted' ? { error: 'interrupted' } : {}),
  };
}

export function defineHeartbeatManageTool(
  store: HeartbeatStore,
  channels: ChannelWhitelist,
  isAdmin: (id: string) => boolean,
  message: HeartbeatOrigin,
  authorize?: AuthorizeHeartbeatChange,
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
  const resolve = async () => {
    if (!channels.has(guildId, channelId) || !message.member) return;
    const channel = await getReportChannel(guild, channelId, message.member);
    if (!channel) return;
    const allowed = () => hasAccess() && !!message.member &&
      canAccessReportChannel(guild.channels.cache?.get(channelId) ?? channel, message.member, guild.members.me);
    return allowed() ? allowed : undefined;
  };
  return defineTool('heartbeat_manage',
    'Quản lý lịch Heartbeat của kênh hiện tại theo giờ Việt Nam. create cần instruction và đúng một trong run_at, interval_minutes, cron. update chỉ gửi trường thay đổi. list gồm lịch sử chạy và lỗi gần nhất. Các thao tác còn lại cần ID.',
    args, {
      turns: ['discord'],
      permissions: ['manage_heartbeat'],
      effects: ['read', 'write'],
      effectsForArgs: input => (input as z.output<typeof args>).action === 'list' ? ['read'] : ['read', 'write'],
      resultLimitBytes: 48 * 1024,
    }, async (input, execution) => {
      const canRun = () => (execution?.isAllowed() ?? true) && hasAccess();
      if (!canRun()) return stateToolError('denied', 'Cậu không có quyền quản lý heartbeat.');
      const { action, id, cron, run_at, interval_minutes, toolset, instruction, channel_id: destination, after_id: after } = input;
      if (action === 'list') {
        const allowed = await resolve();
        if (!canRun() || !allowed?.()) return stateToolError('denied', 'Kênh này chưa đủ quyền để xem lịch.');
        const visible = store.list(guildId).filter(item => item.channelId === channelId && item.id > (after ?? 0));
        const page = visible.slice(0, 10);
        const schedules = page.map(item => {
          const { runs, lastError } = store.runHistory(item);
          return { ...describe(item), recent_runs: runs.map(describeRun), last_error: lastError ? describeRun(lastError) : null };
        });
        return { schedules, next_after_id: visible.length > page.length ? page.at(-1)?.id : null };
      }
      if (changed) {
        return stateToolError('denied', 'Mỗi tin chỉ thực hiện đúng một thao tác thay đổi.');
      }
      if (destination && destination !== channelId) {
        return stateToolError('denied', 'Hãy quản lý lịch trong chính kênh nhận báo cáo.');
      }
      if ([cron, run_at, interval_minutes].filter(value => value !== undefined).length > 1) {
        return stateToolError('invalid_args', 'Chỉ chọn một kiểu lịch.');
      }
      let schedule: Schedule | undefined;
      if (cron) {
        try {
          firstCronOccurrence(cron, Date.now());
        } catch {
          return stateToolError('invalid_args', `Cần cron 5 trường hợp lệ, cách ít nhất ${minimumMinutes} phút giữa các lượt.`);
        }
        schedule = { kind: 'cron', cron };
      } else if (run_at) {
        const at = parseOnce(run_at);
        if (!Number.isFinite(at)) return stateToolError('invalid_args', 'Giờ chạy cần có dạng YYYY-MM-DDTHH:mm và là ngày giờ hợp lệ.');
        schedule = { kind: 'once', at };
      } else if (interval_minutes !== undefined) {
        schedule = { kind: 'interval', minutes: interval_minutes };
      }
      const save = (persist: () => Heartbeat | undefined, failure: string) => {
        try {
          const saved = persist();
          if (!saved) return stateToolError('execution_failed', failure);
          if (saved.channelId !== channelId) return stateToolError('denied', 'Lịch thuộc một kênh khác.');
          return { action, schedule: describe(saved) };
        } catch (error) {
          if (error instanceof InvalidScheduleError) return stateToolError('invalid_args', error.message);
          if (error instanceof HeartbeatJobLimitError) return stateToolError('execution_failed', error.message);
          throw error;
        }
      };
      const commit = async (current: Heartbeat | undefined, apply: () => ChangeResult, allowed = canRun) => {
        const canCommit = () => !changed && canRun() && allowed();
        if (!canCommit()) return stateToolError('denied', 'Cậu chưa có quyền thay đổi lịch này.');
        const persist = () => canCommit() ? apply() : stateToolError('denied', 'Cậu chưa có quyền thay đổi lịch này.');
        const result = authorize ? await authorize({ input, current }, persist, canCommit) : action === 'create'
          ? persist() : stateToolError('denied', 'Cần xác nhận thay đổi lịch trong Discord.');
        changed = !('error' in result);
        return result;
      };
      if (action === 'create') {
        if (!schedule || !instruction) return stateToolError('invalid_args', 'Cần biết thời điểm hoặc chu kỳ và việc cần làm.');
        const newSchedule = schedule;
        const allowed = await resolve();
        if (!canRun() || !allowed?.() || changed) {
          return stateToolError('denied', 'Kênh báo cáo cần có trong whitelist và đủ quyền xem, đọc, gửi.');
        }
        return commit(undefined, () => save(
          () => store.create({ guildId, channelId, ownerId: author.id, schedule: newSchedule, instruction, toolset }, message.id),
          heartbeatJobLimitMessage,
        ), allowed);
      }
      const current = id && store.get(guildId, id);
      if (!current || current.channelId !== channelId) return stateToolError('invalid_args', 'Cần ID của lịch trong kênh này.');
      const canMutate = () => canRun() && !changed;
      if (!canMutate()) return stateToolError('denied', 'Cậu chưa có quyền thay đổi lịch này.');
      if (action === 'delete') {
        return commit(current, () => store.delete(current)
          ? { action, id } : stateToolError('execution_failed', 'Lịch đã thay đổi. Hãy xem lại ID.'));
      }
      if (action === 'run_now') {
        const allowed = await resolve();
        if (!allowed?.() || !canMutate()) return stateToolError('denied', 'Kênh báo cáo hiện chưa đủ quyền.');
        return commit(current, () => store.enqueue(current, message.id) ? { action, id, queued: true }
          : stateToolError('execution_failed', `Lịch đang chạy, đã có lượt chờ hoặc chưa đủ ${minimumMinutes} phút từ lượt trước.`), allowed);
      }
      if (action === 'update' && !schedule && !instruction && !toolset) {
        return stateToolError('invalid_args', 'Cần cho biết phần muốn sửa.');
      }
      if (action === 'resume' && current.completed) {
        return stateToolError('invalid_args', 'Lịch một lần đã chạy. Hãy sửa thời điểm để đặt lịch lại.');
      }
      const allowed = action === 'pause' ? canMutate : await resolve();
      if (!allowed?.() || !canMutate()) return stateToolError('denied', 'Kênh báo cáo hiện chưa đủ quyền.');
      return commit(current, () => save(() => store.update(current, {
        ownerId: action === 'pause' ? current.ownerId : author.id,
        schedule: action === 'update' ? schedule : undefined,
        toolset: action === 'update' ? toolset : undefined,
        instruction: action === 'update' ? instruction ?? current.instruction : current.instruction,
      }, action === 'pause' || (action === 'update' && Boolean(current.paused))), 'Lịch đã thay đổi. Hãy thử lại.'), allowed);
    });
}

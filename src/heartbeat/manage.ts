import type { Message } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { DiscordActionStore } from '../db/discord-actions.js';
import { createHeartbeatConfirmations } from '../discord/heartbeat-confirmations.js';
import { defineHeartbeatManageTool } from '../tools/heartbeat-manage.js';
import type { Action } from '../tools/heartbeat-manage.js';
import { stateToolError } from '../tools/state-policy.js';
import type { HeartbeatStore } from './store.js';

const management: Array<[Action, RegExp]> = [
  ['create', /(?:tạo|thêm|đặt) (?:cho \S+ )?(?:lịch|heartbeat|cron)|\bcreate\s+(?:heartbeat|cron)\b/iu],
  ['delete', /\bdelete\b|xóa|xoá|gỡ|hủy lịch/iu],
  ['pause', /\bpause\b|tạm dừng|tạm ngưng|tắt lịch/iu],
  ['resume', /\bresume\b|bật lại|tiếp tục lịch|khôi phục lịch/iu],
  ['run_now', /\brun(?:_now| now)\b|chạy(?:\s+(?:lịch|heartbeat|cron))?(?:\s+#?\d+)?\s+(?:ngay|thử|bây giờ)/iu],
  ['update', /\bupdate\b|sửa|đổi|cập nhật|dời lịch/iu],
];
const listRequest = /\blist\b|(?:xem|liệt kê|danh sách).*(?:lịch|heartbeat|cron)|(?:lịch|heartbeat|cron).*(?:nào|đang có|hiện tại|lần chạy)/iu;
const botAddress = /^[\s,]*(?:@?alya(?:\s+(?:ơi|à))?(?:\s*[,!:]\s*|\s+))?/iu;
const reminderCommand = /^(?:hãy\s+)?nhắc\s+(?:tớ|mình|tôi|em|cả\s+nhóm|mọi\s+người)(?![\p{L}\p{M}\p{N}_])/iu;
const reminderTime = /(?:lúc|vào)\s+(?:\d{1,2}(?::\d{2}|\s*h|\s+giờ)|ngày\s+\d|(?:sáng|trưa|chiều|tối)\s+mai)|sau\s+\d+\s*(?:phút|giờ|ngày)/iu;
const recurringTime = /định kỳ|(?:^|\s)(?:mỗi|cứ|hàng|hằng)\s+(?:\d+\s*)?(?:ngày|tuần|tháng|sáng|trưa|chiều|tối|giờ|phút|thứ)|\d+\s+(?:phút|giờ|ngày)\s+(?:một|1) lần/iu;

function stripLeadingTime(text: string, match: RegExpExecArray | null) {
  return match?.index === 0 ? text.slice(match[0].length).replace(/^[\s,]+/u, '') : text;
}

export function heartbeatRequest(text: string): Action | undefined {
  const addressedText = text.replace(botAddress, '');
  const recurring = recurringTime.exec(addressedText);
  const afterCadence = stripLeadingTime(addressedText, recurring);
  const time = reminderTime.exec(afterCadence);
  if ((time || recurring) && reminderCommand.test(stripLeadingTime(afterCadence, time))) return 'create';
  const standing = /\b(?:heartbeat|cron)\b|lịch|định kỳ/iu.test(text);
  if (standing) {
    let firstAction: Action | undefined;
    let firstIndex = Infinity;
    for (const [action, pattern] of management) {
      const index = text.search(pattern);
      if (index < 0 || index >= firstIndex) continue;
      firstAction = action;
      firstIndex = index;
    }
    if (firstAction) return firstAction;
    if (listRequest.test(text)) return 'list';
  }
  if (recurring && /tóm tắt|báo cáo|gửi|\bheartbeat\b|lập lịch/iu.test(text)) return 'create';
}

export function createHeartbeatManager(
  store: HeartbeatStore, channels: ChannelWhitelist, adminIds: ReadonlySet<string>, actions?: DiscordActionStore,
) {
  const isAdmin = (id: string) => adminIds.has(id);
  const confirmations = actions && createHeartbeatConfirmations(actions, store, channels, isAdmin);
  return {
    isAdmin,
    handleButton: confirmations?.handle,
    tool: (message: Message<true>, hasUntrustedInput = () => false) => defineHeartbeatManageTool(store, channels, isAdmin, message,
      (change, apply, canCommit) => {
        if (change.input.action === 'create' && !hasUntrustedInput()) return apply();
        return confirmations?.propose(message, change, canCommit) ?? stateToolError('denied', 'Cần xác nhận thay đổi lịch trong Discord.');
      }),
  };
}

export type HeartbeatManager = ReturnType<typeof createHeartbeatManager>;

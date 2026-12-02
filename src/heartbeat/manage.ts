import type { Message } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { defineHeartbeatManageTool } from '../tools/heartbeat-manage.js';
import type { Action } from '../tools/heartbeat-manage.js';
import type { HeartbeatStore } from './store.js';

const management: Array<[Action, RegExp]> = [
  ['create', /(?:tạo|thêm|đặt) (?:cho \S+ )?(?:lịch|heartbeat|cron)|\bcreate\s+(?:heartbeat|cron)\b/iu],
  ['delete', /\bdelete\b|xóa|xoá|gỡ|hủy lịch/iu],
  ['pause', /\bpause\b|tạm dừng|tạm ngưng|tắt lịch/iu],
  ['resume', /\bresume\b|bật lại|tiếp tục lịch|khôi phục lịch/iu],
  ['run_now', /\brun(?:_now| now)\b|chạy(?:\s+(?:lịch|heartbeat|cron))?(?:\s+#?\d+)?\s+(?:ngay|thử|bây giờ)/iu],
  ['update', /\bupdate\b|sửa|đổi|cập nhật|dời lịch/iu],
  ['list', /\blist\b|(?:xem|liệt kê|danh sách).*(?:lịch|heartbeat|cron)|(?:lịch|heartbeat|cron).*(?:nào|đang có|hiện tại|lần chạy)/iu],
];
const reminderTime = /(?:lúc|vào)\s+(?:\d{1,2}(?::\d{2}|\s*h|\s+giờ)|ngày\s+\d|(?:sáng|trưa|chiều|tối)\s+mai)|sau\s+\d+\s*(?:phút|giờ|ngày)/iu;

export function heartbeatRequest(text: string): Action | undefined {
  const timedReminder = /nhắc/iu.test(text) && reminderTime.test(text);
  if (timedReminder && /^\s*nhắc\s/iu.test(text)) return 'create';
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
  }
  const recurring = /định kỳ|(?:^|\s)(?:mỗi|cứ|hàng|hằng)\s+(?:\d+\s*)?(?:ngày|tuần|tháng|sáng|trưa|chiều|tối|giờ|phút|thứ)|\d+\s+(?:phút|giờ|ngày)\s+(?:một|1) lần/iu.test(text);
  if (recurring && /tóm tắt|báo cáo|nhắc|gửi|\bheartbeat\b|lập lịch/iu.test(text)) return 'create';
  if (timedReminder) return 'create';
}

export function createHeartbeatManager(store: HeartbeatStore, channels: ChannelWhitelist, adminIds: ReadonlySet<string>) {
  const isAdmin = (id: string) => adminIds.has(id);
  return {
    isAdmin,
    tool: (message: Message<true>, requested: Action) => defineHeartbeatManageTool(store, channels, isAdmin, message, requested),
  };
}

export type HeartbeatManager = ReturnType<typeof createHeartbeatManager>;

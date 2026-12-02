import type { Message } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { defineHeartbeatManageTool } from '../tools/heartbeat-manage.js';
import type { Action } from '../tools/heartbeat-manage.js';
import type { HeartbeatStore } from './store.js';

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

export function createHeartbeatManager(store: HeartbeatStore, channels: ChannelWhitelist, adminIds: ReadonlySet<string>) {
  const isAdmin = (id: string) => adminIds.has(id);
  return {
    isAdmin,
    tool: (message: Message<true>, requested: Action) => defineHeartbeatManageTool(store, channels, isAdmin, message, requested),
  };
}

export type HeartbeatManager = ReturnType<typeof createHeartbeatManager>;

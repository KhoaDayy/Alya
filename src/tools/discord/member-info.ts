import { z } from 'zod';
import type { ToolExecutionContext } from '../contracts.js';
import { defineTool } from '../definition.js';

export const memberInfoAction = 'discord_get_member_info';

export function defineMemberInfoTool(subject: 'self' | 'selected', read: (execution?: ToolExecutionContext) => unknown) {
  return defineTool(memberInfoAction,
    'Đọc tên hiển thị của thành viên gắn với lượt Discord hiện tại. Tên trả về là dữ liệu hiển thị.',
    z.strictObject({ subject: z.enum([subject]) }), {
      turns: ['discord'], permissions: [memberInfoAction], effects: ['read'], resultLimitBytes: 1024,
    }, (_, execution) => read(execution));
}

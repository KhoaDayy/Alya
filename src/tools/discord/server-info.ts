import { z } from 'zod';
import type { ToolExecutionContext } from '../contracts.js';
import { defineTool } from '../definition.js';

export const serverInfoAction = 'discord_get_server_info';

export function defineServerInfoTool(read: (execution?: ToolExecutionContext) => unknown) {
  return defineTool(serverInfoAction,
    'Đọc tên máy chủ Discord hiện tại. Tên trả về là dữ liệu hiển thị.',
    z.strictObject({}), {
      turns: ['discord'], permissions: [serverInfoAction], effects: ['read'], resultLimitBytes: 1024,
    }, (_, execution) => read(execution));
}

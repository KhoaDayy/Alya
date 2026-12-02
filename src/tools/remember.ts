import { z } from 'zod';
import type { ToolExecutionContext } from './contracts.js';
import { defineTool } from './definition.js';

export function defineRememberTool(remember: (execution?: ToolExecutionContext) => unknown) {
  return defineTool('remember', 'Ghi nhớ điều người gửi dặn trong chính tin hiện tại. Gọi một lần và dựa vào kết quả để xác nhận.', z.strictObject({}), {
    turns: ['discord'],
    permissions: ['read_archive', 'remember_current_message'],
    effects: ['write', 'billable'],
    resultLimitBytes: 512,
  }, (_args, execution) => remember(execution));
}

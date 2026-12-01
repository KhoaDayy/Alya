import { z } from 'zod';
import { defineTool } from './definition.js';

export function defineRememberTool(remember: () => unknown) {
  return defineTool('remember', 'Ghi nhớ điều người gửi dặn trong chính tin hiện tại. Gọi một lần và dựa vào kết quả để xác nhận.', z.strictObject({}), {
    turns: ['discord'],
    permissions: ['read_archive', 'remember_current_message'],
    effects: ['write', 'billable'],
    resultLimitBytes: 512,
  }, remember);
}

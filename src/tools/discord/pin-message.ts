import { z } from 'zod';
import { toolError } from '../../llm/tool-dispatch.js';
import type { ToolExecutionContext } from '../contracts.js';
import { defineTool } from '../definition.js';

export const pinMessageAction = 'discord_pin_message';

export function definePinMessageTool(propose: (execution: ToolExecutionContext) => unknown) {
  return defineTool(pinMessageAction, 'Đề xuất ghim tin nhắn đã chọn để người yêu cầu xác nhận.', z.strictObject({}), {
    turns: ['discord'], permissions: [pinMessageAction], effects: ['write'], resultLimitBytes: 1024,
  }, (_, execution) => execution?.isAllowed() && !execution.signal.aborted ? propose(execution) : toolError('denied'));
}

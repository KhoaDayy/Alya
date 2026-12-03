import { z } from 'zod';
import { toolError } from '../../llm/tool-dispatch.js';
import type { ToolExecutionContext } from '../contracts.js';
import { defineTool } from '../definition.js';

export const unpinMessageAction = 'discord_unpin_message';

export function defineUnpinMessageTool(propose: (execution: ToolExecutionContext) => unknown) {
  return defineTool(unpinMessageAction, 'Đề xuất bỏ ghim tin nhắn đã chọn để người yêu cầu xác nhận.', z.strictObject({}), {
    turns: ['discord'], permissions: [unpinMessageAction], effects: ['write'], resultLimitBytes: 1024,
  }, (_, execution) => execution?.isAllowed() && !execution.signal.aborted ? propose(execution) : toolError('denied'));
}

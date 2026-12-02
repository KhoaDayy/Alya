import type { ToolErrorCode, ToolResult } from './contracts.js';

export function stateToolError(code: ToolErrorCode, message: string): Extract<ToolResult, { status: 'error' }> & { error: string } {
  // Keep the error field for the existing transcript and trace readers.
  return { status: 'error', code, message, error: message };
}

export function historyDenied() {
  return stateToolError('denied', 'Không có quyền đọc lịch sử của kênh này.');
}

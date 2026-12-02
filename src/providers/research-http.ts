import type { ToolFailure } from '../tools/contracts.js';

export const missingResearchData: ToolFailure = {
  code: 'unavailable', message: 'Nguồn chưa trả đủ dữ liệu hợp lệ.',
};

export const cancelledResearch: ToolFailure = {
  code: 'cancelled', message: 'Lượt tra cứu đã dừng.',
};

export function researchHttpFailure(status: number): ToolFailure {
  if (status === 429) return { code: 'rate_limited', message: 'Nguồn đang tạm giới hạn lượt tra cứu.' };
  if (status === 408 || status === 504) return { code: 'timeout', message: 'Nguồn phản hồi quá thời gian chờ.' };
  if (status === 401 || status === 403) return { code: 'denied', message: 'Nguồn từ chối quyền truy cập.' };
  if (status < 500) return { code: 'unavailable', message: 'Nguồn từ chối yêu cầu tra cứu.' };
  return { code: 'unavailable', message: 'Nguồn đang gặp lỗi máy chủ.' };
}

export function researchRequestFailure(error: unknown, timeout: AbortSignal): ToolFailure {
  if (timeout.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
    return { code: 'timeout', message: 'Nguồn phản hồi quá thời gian chờ.' };
  }
  if (error instanceof SyntaxError) return missingResearchData;
  return { code: 'unavailable', message: 'Chưa kết nối được với nguồn.' };
}

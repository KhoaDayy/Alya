import { z } from 'zod';
import { defineTool } from './definition.js';

const clarifyArgs = z.strictObject({
  question: z.string().trim().min(3).max(300),
  options: z.array(z.string().trim().min(1).max(100)).min(2).max(4).optional(),
});

export const defineClarifyTool = (save: (question: string) => void) => defineTool(
  'clarify', 'Hỏi một câu khi thiếu dữ kiện thiết yếu để thực hiện yêu cầu. Có thể kèm 2 đến 4 lựa chọn. Sau đó chờ người dùng trả lời.',
  clarifyArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['write'],
    resultLimitBytes: 1024,
  }, ({ question, options }) => {
    save([question, ...((options ?? []).map((opt, index) => `${index + 1}. ${opt}`))].join('\n'));
    return { asked: true };
  },
);

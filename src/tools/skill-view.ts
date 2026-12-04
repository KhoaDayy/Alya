import { z } from 'zod';
import type { ToolResult } from './contracts.js';
import { defineTool } from './definition.js';

const metadata = { turns: ['discord'], permissions: [], effects: ['read'] } as const;

export function defineSkillsListTool(categories: readonly string[], list: (category?: string, includeDescriptions?: boolean) => ToolResult) {
  return defineTool('skills_list', 'Liệt kê skill đã cài. Lọc theo category nếu cần. Dùng include_descriptions=true để tìm skill theo mô tả.',
    z.strictObject({ category: z.enum(categories).optional(), include_descriptions: z.boolean().optional() }),
    { ...metadata, resultLimitBytes: 8 * 1024 },
    ({ category, include_descriptions }) => list(category, include_descriptions));
}

export function defineSkillViewTool(names: readonly string[], open: (name: string, filePath?: string) => ToolResult) {
  const description = 'Nạp toàn văn SKILL.md của một skill. Truyền thêm file_path để đọc một tệp đi kèm trong linked_files.';
  return defineTool('skill_view', description,
    z.strictObject({ name: z.enum(names), file_path: z.string().min(1).max(1024).optional() }),
    { ...metadata, resultLimitBytes: 24 * 1024 },
    ({ name, file_path }) => open(name, file_path));
}

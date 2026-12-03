import { z } from 'zod';
import type { ToolResult } from './contracts.js';
import { defineTool } from './definition.js';

type ExternalView = {
  name: string;
  open: (filePath?: string) => ToolResult;
};

export function defineSkillViewTool(external: ExternalView) {
  const metadata = { turns: ['discord'], permissions: [], effects: ['read'], resultLimitBytes: 16 * 1024 } as const;
  const description = 'Nạp hướng dẫn của một skill trong danh mục cho lượt hiện tại.';
  return defineTool('skill_view', `${description} Bỏ file_path để nạp SKILL.md, sau đó dùng file_path cho tài liệu được cấp.`,
    z.strictObject({ name: z.literal(external.name), file_path: z.string().min(1).max(1024).optional() }), metadata,
    ({ file_path }) => external.open(file_path));
}

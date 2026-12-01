import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { defineTool } from './chat-tools.js';

export function asksForChannelRecap(text: string): boolean {
  return /(?:tóm tắt|tổng kết|điểm lại|recap|summarize).{0,45}(?:kênh|server|channel|chat gần đây|tin nhắn (?:gần đây|hôm nay|hôm qua))/iu.test(text);
}

const root = new URL('../../skills/', import.meta.url);
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
type Skill = { name: string; description: string; body: string; requires?: string };
const catalog = new Map<string, Skill>();

for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!entry.isDirectory() || !slug.test(entry.name)) continue;
  const file = new URL(`${entry.name}/SKILL.md`, root);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
  const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(readFileSync(file, 'utf8'));
  const [, frontmatter, content] = parsed ?? [];
  if (!frontmatter || !content) continue;
  const name = /^name: (.+)$/m.exec(frontmatter)?.[1]?.trim();
  const description = /^description: (.+)$/m.exec(frontmatter)?.[1]?.trim();
  const requires = /^requires_tool: (.+)$/m.exec(frontmatter)?.[1]?.trim();
  const body = content.trim();
  if (name !== entry.name || !description || !body) continue;
  catalog.set(name, { name, description, body, requires });
}

export function createTurnSkills(availableTools: ReadonlySet<string>) {
  const skills = [...catalog.values()].filter(skill => !skill.requires || availableTools.has(skill.requires));
  if (!skills.length) return;
  const names = skills.map(skill => skill.name);
  const index = [
    '## Skills',
    'Dựa trên yêu cầu trong tin hiện tại, gọi skill_view bằng tên của skill phù hợp trước khi thực hiện quy trình đó. Với chat thường hoặc khi không có skill phù hợp, trả lời trực tiếp.',
    ...skills.map(skill => `- ${skill.name}: ${skill.description}`),
  ].join('\n');
  const tool = defineTool('skill_view', 'Nạp hướng dẫn của một skill trong danh mục cho lượt hiện tại.',
    z.strictObject({ name: z.enum(names) }),
    ({ name }) => {
      const skill = catalog.get(name)!;
      return { name: skill.name, description: skill.description, content: skill.body };
    });
  return { index, tool };
}

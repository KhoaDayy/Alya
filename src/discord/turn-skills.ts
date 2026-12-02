import { catalog } from '../skills/catalog.js';
import { defineSkillViewTool } from '../tools/skill-view.js';

export function asksForChannelRecap(text: string): boolean {
  return /(?:tóm tắt|tổng kết|điểm lại|recap|summarize).{0,45}(?:kênh|server|channel|chat gần đây|tin nhắn (?:gần đây|hôm nay|hôm qua))/iu.test(text);
}

export function createTurnSkills(availableTools: ReadonlySet<string>) {
  const skills = [...catalog.values()].filter(skill => !skill.requires || availableTools.has(skill.requires));
  if (!skills.length) return;
  const index = [
    '## Skills',
    'Dựa trên yêu cầu trong tin hiện tại, gọi skill_view bằng tên của skill phù hợp trước khi thực hiện quy trình đó. Với chat thường hoặc khi không có skill phù hợp, trả lời trực tiếp.',
    ...skills.map(skill => `- ${skill.name}: ${skill.description}`),
  ].join('\n');
  return { index, tool: defineSkillViewTool(skills) };
}

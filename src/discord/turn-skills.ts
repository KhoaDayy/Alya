import { catalog, type Skill } from '../skills/catalog.js';
import { defineSkillViewTool } from '../tools/skill-view.js';

export function asksForChannelRecap(text: string): boolean {
  return /(?:tóm tắt|tổng kết|điểm lại|recap|summarize).{0,45}(?:kênh|server|channel|chat gần đây|tin nhắn (?:gần đây|hôm nay|hôm qua))/iu.test(text);
}

export function createTurnSkills(availableTools: ReadonlySet<string>, skillCatalog: ReadonlyMap<string, Skill> = catalog) {
  const skills = [...skillCatalog.values()].filter(({ requiresAll, requiresAny }) =>
    requiresAll.every(name => availableTools.has(name)) &&
    (requiresAny.length === 0 || requiresAny.some(name => availableTools.has(name))));
  if (!skills.length) return;
  const index = [
    '## Skills',
    'Khi tin hiện tại khớp một quy trình dưới đây, chọn tên skill phù hợp nhất trong danh mục và gọi skill_view trước khi làm. Với lời chào, chat thường hoặc yêu cầu ngoài danh mục, trả lời trực tiếp.',
    ...skills.map(skill => `- ${skill.name}: ${skill.description}`),
  ].join('\n');
  return { index, tool: defineSkillViewTool(skills) };
}

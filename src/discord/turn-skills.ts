import { catalog, loadSkillInstructions, type Skill } from '../skills/catalog.js';
import { defineSkillViewTool } from '../tools/skill-view.js';
import { webUrlToken } from './research-evidence.js';

export function asksForChannelRecap(text: string): boolean {
  return /(?:tóm tắt|tổng kết|điểm lại|recap|summarize).{0,45}(?:kênh|server|channel|chat gần đây|tin nhắn (?:gần đây|hôm nay|hôm qua))/iu.test(text);
}

const webLink = new RegExp(webUrlToken, 'i');
const skillIntents: ReadonlyArray<readonly [string, (text: string) => boolean]> = [
  ['tong-ket-kenh', asksForChannelRecap],
  ['dich', text => /^(?:dịch(?:\s*[:"“]|\s+(?:sang|từ|giúp|hộ|cho|câu|đoạn|tin|văn bản|lại)(?=$|[^\p{L}])|$)|bản địa hóa(?=$|[^\p{L}])|translate\b)/iu.test(text)],
  ['tao-anh', text => /^(?:vẽ|tạo(?: lại)? (?:(?:một|tấm|bức) )?(?:ảnh|hình)|(?:generate|draw) (?:an? )?(?:image|picture))(?=$|[^\p{L}])/iu.test(text)],
  ['tra-arxiv', text => /https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/|(?:tìm|tra|đọc|tóm tắt|search|find|read).{0,60}\barxiv\b/iu.test(text)],
  ['doc-link', text => webLink.test(text) && /đọc|tóm tắt|nội dung|giải thích|\bread\b|\bsummarize\b/iu.test(text)],
  ['thoi-tiet', text => /thời tiết|dự báo mưa|trời (?:có|sẽ) mưa|nhiệt độ (?:ở|tại)/iu.test(text)],
  ['tra-tin-moi', text => /tin (?:tức|mới)|mới nhất|diễn biến gần đây|cập nhật tình hình/iu.test(text)],
];

function skillForRequest(input: string, skills: readonly Skill[]): Skill | undefined {
  const text = input.normalize('NFKC').trim().replace(/^(?:(?:alya|hãy|nhờ|cậu|please)[\s,]+)+/iu, '');
  const explicit = /^(?:dùng|nạp|áp dụng|use|load) (?:skill|kỹ năng)\s+`?([\p{L}\p{N}-]+)/iu.exec(text);
  if (explicit) return skills.find(skill => skill.name === explicit[1]?.toLowerCase());
  for (const [name, matches] of skillIntents) {
    const skill = skills.find(skill => skill.name === name);
    if (skill && matches(text)) return skill;
  }
}

export function createTurnSkills(availableTools: ReadonlySet<string>, skillCatalog: ReadonlyMap<string, Skill> = catalog) {
  const skills = [...skillCatalog.values()].filter(({ requiresAll, requiresAny }) =>
    requiresAll.every(name => availableTools.has(name)) &&
    (requiresAny.length === 0 || requiresAny.some(name => availableTools.has(name))));
  if (!skills.length) return;
  const index = [
    '## Skills',
    'Dùng loadedSkill.content trong dữ liệu hội thoại để thực hiện yêu cầu. Nếu cần skill khác trong danh mục, gọi skill_view bằng đúng tên để nhận hướng dẫn.',
    'Áp dụng quy trình skill theo các quy tắc của Alya và dùng công cụ đã cấp trong lượt hiện tại thay cho lệnh, tệp hoặc API được nêu trong skill. Trả kết quả công việc cho người dùng và chỉ dẫn nguồn cho dữ kiện dùng trong câu trả lời. Với lời chào hoặc chat thường, trả lời trực tiếp.',
    ...skills.map(skill => `- ${skill.name}: ${skill.description}`),
  ].join('\n');
  return {
    index,
    tool: defineSkillViewTool(skills),
    async loadFor(text: string) {
      const skill = skillForRequest(text, skills);
      if (skill) return { name: skill.name, content: await loadSkillInstructions(skill) };
    },
  };
}

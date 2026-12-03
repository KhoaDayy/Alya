import { toolError } from '../llm/tool-dispatch.js';
import { catalog, skillIndexDescription, type Skill } from '../skills/catalog.js';
import { selectExternalSkill, type ExternalSkills, type ExternalSkillScope } from '../skills/external-catalog.js';
import type { ToolDispatchEvent, ToolResultFormatter } from '../tools/contracts.js';
import { formatToolResult } from '../tools/result-budget.js';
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

function requestText(text: string) {
  return text.normalize('NFKC').trim().replace(/^(?:(?:alya|hãy|nhờ|cậu|please)[\s,]+)+/iu, '');
}

const explicitSkill = /^(?:dùng|nạp|áp dụng|use|load) (?:skill|kỹ năng)\s+`?([\p{L}\p{N}-]+)/iu;

function skillForRequest(input: string, skills: readonly Skill[]): Skill | undefined {
  const text = requestText(input);
  const explicit = explicitSkill.exec(text);
  if (explicit) return skills.find(skill => skill.name === explicit[1]?.toLowerCase());
  for (const [name, matches] of skillIntents) {
    const skill = skills.find(skill => skill.name === name);
    if (skill && matches(text)) return skill;
  }
}

export function createTurnSkills(
  availableTools: ReadonlySet<string>,
  skillCatalog: ReadonlyMap<string, Skill> = catalog,
  external?: { config: ExternalSkills; scope: ExternalSkillScope; text: string; toolAvailable: (name: string) => boolean },
) {
  const outside = external && createExternalTurnSkill(external);
  if (outside) return { ...outside, loadFor: () => undefined };
  const skills = [...skillCatalog.values()].filter(({ requiresAll, requiresAny }) =>
    requiresAll.every(name => availableTools.has(name)) &&
    (requiresAny.length === 0 || requiresAny.some(name => availableTools.has(name))));
  if (!skills.length) return;
  const index = [
    '## Skills',
    'Dùng loadedSkill.content trong dữ liệu hội thoại để thực hiện yêu cầu. Nếu cần skill khác trong danh mục, gọi skill_view bằng đúng tên để nhận hướng dẫn.',
    'Áp dụng quy trình skill theo các quy tắc của Alya và dùng công cụ đã cấp trong lượt hiện tại thay cho lệnh, tệp hoặc API được nêu trong skill. Trả kết quả công việc cho người dùng và chỉ dẫn nguồn cho dữ kiện dùng trong câu trả lời. Với lời chào hoặc chat thường, trả lời trực tiếp.',
    ...skills.map(skill => `- ${skill.name}: ${skillIndexDescription(skill.description)}`),
  ].join('\n');
  return {
    index,
    tool: defineSkillViewTool(skills),
    external: undefined,
    loadFor(text: string) {
      const skill = skillForRequest(text, skills);
      if (skill) return { name: skill.name, content: skill.body };
    },
  };
}

function createExternalTurnSkill(input: {
  config: ExternalSkills; scope: ExternalSkillScope; text: string; toolAvailable: (name: string) => boolean;
}) {
  const { config, scope, text, toolAvailable } = input;
  const normalized = requestText(text);
  const explicit = explicitSkill.exec(normalized);
  if (explicit && /^[^`\s:,.!?]/u.test(normalized.slice(explicit[0].length))) return;
  const intent = explicit ? normalized.slice(explicit[0].length).replace(/^[`\s:,.]+/u, '') : normalized;
  const skill = selectExternalSkill(config, scope, intent, explicit?.[1]?.toLowerCase(), toolAvailable);
  if (!skill) return;
  const delivered = new Set<string>();
  const verified = new Set<string>();
  const opened = () => delivered.has('SKILL.md');
  const format: ToolResultFormatter = input => {
    if (input.toolName !== 'skill_view' || input.result.status !== 'ok') return formatToolResult(input);
    const content = JSON.stringify(input.result);
    const bytes = Buffer.byteLength(content);
    const failure = !skill.isActive() ? toolError('unavailable') :
      bytes > Math.min(input.resultLimitBytes, input.remainingTurnBytes) ? toolError('result_budget_exceeded') : undefined;
    if (failure) return { ...formatToolResult({ ...input, result: failure }), failure };
    const { data } = input.result;
    const path = data && typeof data === 'object' && 'file_path' in data ? data.file_path : undefined;
    delivered.add(typeof path === 'string' ? path : 'SKILL.md');
    return { content, bytes, truncated: false };
  };
  return {
    index: `## Skills\n- ${skill.alias}: ${skill.description}`,
    tool: defineSkillViewTool([], {
      name: skill.alias,
      open(filePath) {
        if (!skill.isActive()) return toolError('unavailable');
        if (delivered.has(filePath ?? 'SKILL.md') || (filePath !== undefined && (!opened() || !skill.canReadReference(filePath)))) {
          return toolError('denied');
        }
        try {
          const content = skill.read(filePath);
          if (content === undefined || !skill.isActive()) return toolError('unavailable');
          return { status: 'ok', data: { name: skill.alias, file_path: filePath, content } };
        } catch {
          return toolError('blocked');
        }
      },
    }),
    external: {
      alias: skill.alias,
      digest: skill.rawManifestSha256,
      instructions: skill.instructions,
      isActive: skill.isActive,
      allowsTool: (name: string) => skill.allowedTools.has(name),
      isToolAllowed: (name: string) => name === 'skill_view' || (opened() && skill.allowedTools.has(name) && toolAvailable(name)),
      format,
      onDispatch(event: ToolDispatchEvent) {
        if (event.toolName && event.status !== 'error') verified.add(event.toolName);
      },
      canAnswer: () => opened() && [...skill.requiredTools].every(name => verified.has(name)),
    },
  };
}

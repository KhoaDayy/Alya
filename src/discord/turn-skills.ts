import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { skillIndexDescription } from '../skills/catalog.js';
import { currentSkillPlatform, isSkillVisible, linkedFiles, skillConditions } from '../skills/library.js';
import type { LibrarySkill, SkillLibrary } from '../skills/library.js';
import type { ToolResult } from '../tools/contracts.js';
import { formatToolResult } from '../tools/result-budget.js';
import { defineSkillsListTool, defineSkillViewTool } from '../tools/skill-view.js';
import { stateToolError } from '../tools/state-policy.js';

export function asksForChannelRecap(text: string): boolean {
  return /(?:tóm tắt|tổng kết|điểm lại|recap|summarize).{0,45}(?:kênh|server|channel|chat gần đây|tin nhắn (?:gần đây|hôm nay|hôm qua))/iu.test(text);
}

const explicitTranslation = /^(?:(?:vui lòng|xin|hãy|(?:bạn|cậu)(?: có thể)?|(?:giúp|nhờ) (?:tôi|mình|tớ|em|cậu)|please|(?:can|could|would) you)\s+)*(?:dịch(?!\s+(?:vụ|bệnh)(?![\p{L}\p{N}]))|translate)(?=$|[\s:：])/iu;

const vietnameseLanguage = '(?:Anh|Việt|Trung(?: Quốc)?|Hoa|Nhật|Hàn(?: Quốc)?|Pháp|Đức|Nga|Thái|Lào|Khmer|Tây Ban Nha|Bồ Đào Nha|Ý|Ả Rập|Hindi|Indonesia|Mã Lai)';
const englishLanguage = '(?:English|Vietnamese|Chinese|Mandarin|Cantonese|Japanese|Korean|French|German|Russian|Thai|Lao|Khmer|Spanish|Portuguese|Italian|Arabic|Hindi|Indonesian|Malay|Dutch|Greek|Hebrew|Polish|Swedish|Tagalog|Turkish|Ukrainian)';
const targetTranslation = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:dịch\s+(?:(?:sang|qua)\s+(?:tiếng\s+\p{L}+|${vietnameseLanguage}|${englishLanguage})|ra\s+tiếng\s+\p{L}+)|translate\s+(?:to|into)\s+${englishLanguage})(?![\p{L}\p{N}])`, 'iu');
const translatedPhrase = new RegExp(String.raw`^[ \t]*\S[^\r\n]*?\s+tiếng\s+${vietnameseLanguage}\s+là\s+gì(?![\p{L}\p{N}])`, 'imu');
const jsonFence = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i;

function asksForTranslation(text: string): boolean {
  return explicitTranslation.test(text) || targetTranslation.test(text) || translatedPhrase.test(text);
}

export function hasJsonSkillAction(text: string): boolean {
  const input = text.trim();
  const payload = jsonFence.exec(input)?.[1]?.trim() ?? input;
  if (!payload.startsWith('{')) return false;
  try {
    const value: unknown = JSON.parse(payload);
    return value !== null && typeof value === 'object' && Object.hasOwn(value, 'action');
  } catch {
    return false;
  }
}

/** Skills visible on this host with the current turn's tools, following the Hermes conditional activation rules. */
export function visibleSkills(
  library: SkillLibrary,
  toolAvailable: (name: string) => boolean = () => true,
  platform = currentSkillPlatform(),
  fallbackToolAvailable = toolAvailable,
): LibrarySkill[] {
  let skills: readonly LibrarySkill[];
  try {
    skills = library.list();
  } catch {
    console.warn('Không đọc được danh mục skill.');
    return [];
  }
  return skills.filter(skill => {
    const entry = skill.read('SKILL.md');
    return entry !== undefined && isSkillVisible(skillConditions(entry), toolAvailable, platform, fallbackToolAvailable);
  }).sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}

/**
 * Progressive disclosure for one Discord turn: the prompt lists every visible skill, skills_list returns the
 * metadata, and skill_view loads SKILL.md or a linked file. Loading a skill never changes which tools are offered.
 */
export function createTurnSkills(input: {
  library: SkillLibrary; toolAvailable: (name: string) => boolean; platform?: string;
  requestText?: string; requestedSkills?: readonly string[];
}) {
  const skills = visibleSkills(input.library, input.toolAvailable, input.platform).filter(skill =>
    skill.source !== 'bundled' || skill.name !== 'translate-agent' || input.requestText === undefined ||
    input.requestedSkills?.includes(skill.name) || asksForTranslation(input.requestText) || hasJsonSkillAction(input.requestText));
  if (!skills.length) return;
  const byName = new Map(skills.map(skill => [skill.name, skill]));
  function metadata({ category, name, description, source }: LibrarySkill, includeDescriptions = false) {
    return { category, name, description: source === 'hub'
      ? includeDescriptions ? skillIndexDescription(description, 240) : 'Skill cài từ hub.'
      : description };
  }
  const categories = new Map<string, string[]>();
  for (const skill of skills) {
    const { category, name, description } = metadata(skill);
    const entries = categories.get(category) ?? [];
    entries.push(`- ${name}: ${skillIndexDescription(description, 160)}`);
    categories.set(category, entries);
  }
  const index = ['<available_skills>', ...[...categories].flatMap(([category, entries]) => [`${category}:`, ...entries]),
    '</available_skills>'].join('\n');
  const loaded = new Set<string>();
  let lastDigest: string | undefined;
  let tainted = false;

  function open(name: string, filePath?: string): ToolResult {
    const skill = byName.get(name);
    if (!skill) return stateToolError('invalid_args', 'Không có skill này trong danh mục.');
    const path = filePath ?? 'SKILL.md';
    if (path !== 'SKILL.md' && !skill.files.includes(path)) {
      return stateToolError('invalid_args', 'file_path phải là một tệp trong linked_files của skill.');
    }
    let content: string | undefined;
    try {
      content = skill.read(path);
    } catch {
      content = undefined;
    }
    if (content === undefined) return stateToolError('unavailable', 'Không đọc được tệp này dưới dạng văn bản.');
    loaded.add(name);
    lastDigest = skill.digest;
    if (skill.source === 'hub') tainted = true;
    if (filePath !== undefined) return { status: 'ok', data: { name, file_path: filePath, content } };
    const files = linkedFiles(skill.files);
    return {
      status: 'ok',
      data: {
        name, category: skill.category, description: skill.description, content,
        linked_files: Object.keys(files).length ? files : undefined,
      },
    };
  }

  const names = [...byName.keys()];
  const tools = [
    defineSkillsListTool([...categories.keys()], (category, includeDescriptions) => {
      const listed = skills.filter(skill => !category || skill.category === category);
      if (includeDescriptions && listed.some(skill => skill.source === 'hub')) tainted = true;
      return { status: 'ok', data: { skills: listed.map(skill => metadata(skill, includeDescriptions)) } };
    }),
    defineSkillViewTool(names, open),
  ];

  return {
    index,
    tools,
    names,
    has: (name: string) => byName.has(name),
    loaded: (): ReadonlySet<string> => loaded,
    /** True once hub-installed skill content entered the turn. */
    tainted: () => tainted,
    /** Digest of the skill opened by the latest successful skill_view call. */
    get lastDigest() { return lastDigest; },
    /** Messages that record skill_view calls the user asked for before the model starts, as /skill does. */
    preload(requested: readonly string[]): ChatCompletionMessageParam[] | undefined {
      const messages: ChatCompletionMessageParam[] = [];
      for (const [position, name] of requested.entries()) {
        const id = `skill-preload-${position + 1}`;
        const result = open(name);
        if (result.status !== 'ok') return;
        const { content } = formatToolResult({
          toolName: 'skill_view', result, resultLimitBytes: 24 * 1024, remainingTurnBytes: 24 * 1024,
        });
        messages.push(
          { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'skill_view', arguments: JSON.stringify({ name }) } }] },
          { role: 'tool', tool_call_id: id, content },
        );
      }
      return messages;
    },
  };
}

export type TurnSkills = NonNullable<ReturnType<typeof createTurnSkills>>;

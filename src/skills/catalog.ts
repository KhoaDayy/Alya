import { lstatSync, readdirSync, readFileSync } from 'node:fs';

const root = new URL('../../skills/', import.meta.url);
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const toolName = /^[a-zA-Z0-9_-]{1,64}$/;
const metadataKeys = new Set(['name', 'description', 'requires_tool', 'requires_all', 'requires_any', 'source', 'source_version']);

export type Skill = {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly requiresAll: readonly string[];
  readonly requiresAny: readonly string[];
};

// Requirements use inline lists such as [web_extract, web_search].
function parseToolList(value: string | undefined): string[] | undefined {
  if (value === undefined) return [];
  if (!value.startsWith('[') || !value.endsWith(']')) return;
  const names = value.slice(1, -1).split(',').map(name => name.trim());
  if (names.every(name => toolName.test(name))) return names;
}

function parseSkill(directoryName: string, text: string): Skill | undefined {
  const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  const [, frontmatter, content] = parsed ?? [];
  const body = content?.trim();
  if (!frontmatter || !body) return;

  const fields = new Map<string, string>();
  for (const line of frontmatter.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [, key, value] = /^([a-z_]+):[ \t]+(.+)$/.exec(line) ?? [];
    const field = value?.trim();
    if (!key || !metadataKeys.has(key) || fields.has(key) || !field) return;
    fields.set(key, field);
  }

  const name = fields.get('name');
  const description = fields.get('description');
  const requiresAll = parseToolList(fields.get('requires_all'));
  const requiresAny = parseToolList(fields.get('requires_any'));
  const requiredTool = fields.get('requires_tool');
  if (name !== directoryName || !description || !requiresAll || !requiresAny) return;
  if (requiredTool) {
    if (!toolName.test(requiredTool)) return;
    requiresAll.push(requiredTool);
  }
  return { name, description, body, requiresAll, requiresAny };
}

function readSkillFile(file: URL): string | undefined {
  try {
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) return readFileSync(file, 'utf8');
  } catch {
    // An unreadable skill should leave the rest of the catalog available.
  }
}

export function loadSkillCatalog(directory: URL = root): ReadonlyMap<string, Skill> {
  const skills = new Map<string, Skill>();
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || !slug.test(entry.name)) continue;
    const text = readSkillFile(new URL(`${entry.name}/SKILL.md`, directory));
    if (!text) continue;
    const skill = parseSkill(entry.name, text);
    if (skill) skills.set(skill.name, skill);
  }
  return skills;
}

export const catalog = loadSkillCatalog();

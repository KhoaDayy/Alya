import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';

const root = new URL('../../skills/', import.meta.url);
const legacyKeys = new Set(['name', 'description', 'requires_tool', 'requires_all', 'requires_any', 'source', 'source_version']);

function isSkillName(name: string): boolean {
  return /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(name) && name === name.toLowerCase() && [...name].length <= 64;
}

function boundedText(max: number) {
  return z.string().trim().min(1).refine(value => [...value].length <= max, `Must contain at most ${max} characters`);
}

const nonEmptyText = z.string().trim().min(1);
const skillFrontmatter = z.strictObject({
  name: z.string().trim().transform(name => name.normalize('NFKC')).refine(isSkillName, 'Invalid Agent Skills name'),
  description: boundedText(1024),
  license: nonEmptyText.optional(),
  compatibility: boundedText(500).optional(),
  metadata: z.map(z.string(), z.string()).optional(),
  'allowed-tools': nonEmptyText.optional(),
});

const toolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const toolList = z.array(toolName).min(1);
// Agent Skills metadata values are strings, so lists are quoted, e.g. '[web_extract, web_search]'.
const metadataToolList = z.string().transform(value => {
  if (!value.startsWith('[') || !value.endsWith(']')) return [];
  return value.slice(1, -1).split(',').map(name => name.trim());
}).pipe(toolList);

const toolRequirements = z.object({
  requires_tool: toolName.optional(),
  requires_all: metadataToolList.optional(),
  requires_any: metadataToolList.optional(),
});

const catalogFrontmatter = skillFrontmatter.extend({
  requires_tool: toolName.optional(),
  requires_all: toolList.optional(),
  requires_any: toolList.optional(),
  source: nonEmptyText.optional(),
  source_version: z.union([nonEmptyText, z.number()]).optional(),
});

export type Skill = {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly requiresAll: readonly string[];
  readonly requiresAny: readonly string[];
};

function readSkillMarkdown(text: string) {
  const [, frontmatter, content] = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(text) ?? [];
  const body = content?.trim();
  if (!frontmatter || !body) throw new Error('SKILL.md must contain YAML frontmatter and a Markdown body');
  return { frontmatter, body };
}

function parseYamlFrontmatter(frontmatter: string) {
  const yaml = parseDocument(frontmatter);
  const problem = yaml.errors[0] ?? yaml.warnings[0];
  if (problem) throw problem;
  const fields: unknown = yaml.toJS({ mapAsMap: true });
  if (!(fields instanceof Map) || [...fields.keys()].some(key => typeof key !== 'string')) {
    throw new Error('Skill frontmatter must be a YAML map with string keys');
  }
  return Object.fromEntries(fields);
}

const externalFrontmatter = z.object({
  name: z.string().regex(/^[\p{L}\p{N}]+(?:[ -][\p{L}\p{N}]+)*$/u).max(128),
  description: boundedText(1024),
});

export function validateExternalSkillFrontmatter(text: string): void {
  const { frontmatter } = readSkillMarkdown(text);
  externalFrontmatter.parse(parseYamlFrontmatter(frontmatter));
}

const graphemes = new Intl.Segmenter('vi', { granularity: 'grapheme' });

export function skillIndexDescription(description: string): string {
  const plain = description.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
    .replace(/[<>`*_~\[\]\\]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if ([...plain].length <= 60) return plain;
  let prefix = '';
  let length = 0;
  for (const { segment } of graphemes.segment(plain)) {
    length += [...segment].length;
    if (length >= 60) break;
    prefix += segment;
  }
  const boundary = plain[prefix.length] === ' ' ? prefix.length : prefix.lastIndexOf(' ');
  return `${(boundary > 0 ? prefix.slice(0, boundary) : prefix).trimEnd()}…`;
}

function parseCatalogFrontmatter(frontmatter: string) {
  try {
    return catalogFrontmatter.parse(parseYamlFrontmatter(frontmatter));
  } catch {
    // Legacy skills used one line per field and treated text after the first colon literally.
    const fields = new Map<string, string | string[]>();
    for (const line of frontmatter.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [, key, value] = /^([a-z_]+):[ \t]+(.+)$/.exec(line) ?? [];
      const field = value?.trim();
      if (!key || !legacyKeys.has(key) || fields.has(key) || !field) throw new Error('Invalid legacy skill frontmatter');
      fields.set(key, key === 'requires_all' || key === 'requires_any' ? metadataToolList.parse(field) : field);
    }
    return catalogFrontmatter.parse(Object.fromEntries(fields));
  }
}

export function validateSkillFrontmatter(directoryName: string, text: string): void {
  const { frontmatter } = readSkillMarkdown(text);
  const { name } = skillFrontmatter.parse(parseYamlFrontmatter(frontmatter));
  if (name !== directoryName.normalize('NFKC')) throw new Error(`Skill name "${name}" must match directory "${directoryName}"`);
}

function parseSkill(directoryName: string, text: string): Skill | undefined {
  try {
    const { frontmatter, body } = readSkillMarkdown(text);
    const skill = parseCatalogFrontmatter(frontmatter);
    if (skill.name !== directoryName) return;
    const requirements = toolRequirements.parse(Object.fromEntries(skill.metadata ?? []));

    // During migration, each metadata requirement takes precedence over its legacy field.
    const requiresAll = requirements.requires_all ?? skill.requires_all ?? [];
    const requiresAny = requirements.requires_any ?? skill.requires_any ?? [];
    const requiredTool = requirements.requires_tool ?? skill.requires_tool;
    if (requiredTool) requiresAll.push(requiredTool);
    const description = skill.description.replace(/\s*[\r\n]+\s*/gu, ' ');
    return { name: skill.name, description, body, requiresAll, requiresAny };
  } catch {
    // An invalid skill should leave the rest of the catalog available.
  }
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
    const directoryName = entry.name.normalize('NFKC');
    if (!entry.isDirectory() || !isSkillName(directoryName)) continue;
    const text = readSkillFile(new URL(`${entry.name}/SKILL.md`, directory));
    if (!text) continue;
    const skill = parseSkill(directoryName, text);
    if (skill) skills.set(skill.name, skill);
  }
  return skills;
}

export const catalog = loadSkillCatalog();

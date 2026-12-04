import { isAlias, isMap, isNode, isScalar, parseDocument, visit } from 'yaml';

export function validateExternalSkillFrontmatter(text: string, directoryName?: string): void {
  const [, frontmatter, body] = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(text) ?? [];
  if (!frontmatter || !body?.trim()) throw new Error('SKILL.md must contain YAML frontmatter and a Markdown body');

  const yaml = parseDocument(frontmatter, { uniqueKeys: true, merge: false });
  if (yaml.errors.length || yaml.warnings.length || !isMap(yaml.contents)) {
    throw new Error('Invalid SKILL.md frontmatter');
  }
  visit(yaml, (_, node) => {
    if (isAlias(node) || (isNode(node) && (node.tag || node.anchor))) {
      throw new Error('Invalid SKILL.md frontmatter');
    }
    if (isMap(node) && node.items.some(({ key }) => !isScalar(key) || typeof key.value !== 'string' || key.value === '<<')) {
      throw new Error('Invalid SKILL.md frontmatter');
    }
  });
  const name: unknown = yaml.contents.get('name');
  if (typeof name !== 'string' || !/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(name) ||
      name !== name.toLowerCase() || [...name].length > 64 || (directoryName !== undefined && name !== directoryName)) {
    throw new Error('Invalid Agent Skills name');
  }
  const description: unknown = yaml.contents.get('description');
  if (typeof description !== 'string' || !description.trim() || [...description].length > 1024) {
    throw new Error('Invalid Agent Skills description');
  }
}

const graphemes = new Intl.Segmenter('vi', { granularity: 'grapheme' });

export function skillIndexDescription(description: string, maxLength = 60): string {
  const plain = description.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
    .replace(/[<>\x60*_~\[\]\\]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if ([...plain].length <= maxLength) return plain;
  let prefix = '';
  let length = 0;
  for (const { segment } of graphemes.segment(plain)) {
    length += [...segment].length;
    if (length >= maxLength) break;
    prefix += segment;
  }
  const boundary = plain[prefix.length] === ' ' ? prefix.length : prefix.lastIndexOf(' ');
  return `${(boundary > 0 ? prefix.slice(0, boundary) : prefix).trimEnd()}…`;
}

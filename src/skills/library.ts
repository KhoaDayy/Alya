import { isMap, parseDocument } from 'yaml';
import { validateExternalSkillFrontmatter } from './catalog.js';

/** One installed skill. Skills are guidance for the model and never grant or restrict tools. */
export type LibrarySkill = {
  readonly name: string;
  readonly description: string;
  readonly category: string;
  /** Digest of the installed bundle, recorded in the tool trace. */
  readonly digest?: string;
  /**
   * Where the skill came from. Content installed from a hub is third-party text, so loading it marks the turn as having
   * untrusted input. Skills shipped with Alya and skills the operator wrote do not.
   */
  readonly source: 'hub' | 'bundled' | 'local';
  /** Relative POSIX paths of the files next to SKILL.md. */
  readonly files: readonly string[];
  /** Read SKILL.md or a listed file as UTF-8. Returns undefined for a missing or binary file. */
  readonly read: (path: string) => string | undefined;
};

export type SkillLibrary = {
  /** A snapshot of every enabled skill. */
  readonly list: () => readonly LibrarySkill[];
};

export type SkillConditions = {
  readonly platforms: readonly string[];
  readonly requiresTools: readonly string[];
  readonly requiresToolsets: readonly string[];
  readonly fallbackForTools: readonly string[];
  readonly fallbackForToolsets: readonly string[];
};

const noConditions: SkillConditions = {
  platforms: [], requiresTools: [], requiresToolsets: [], fallbackForTools: [], fallbackForToolsets: [],
};

/** Hermes toolset names mapped to the Alya tools that provide them. Toolsets Alya lacks, such as terminal, stay unavailable. */
export const skillToolsets: Readonly<Record<string, readonly string[]>> = {
  web: ['web_search', 'web_extract'],
  search: ['web_search'],
  vision: ['inspect_message_images'],
  image_gen: ['image_generate'],
  memory: ['remember'],
  session_search: ['search_history', 'search_recent_messages', 'recent_history'],
  clarify: ['clarify'],
  cronjob: ['heartbeat_manage'],
  skills: ['skills_list', 'skill_view'],
  discord: ['discord_get_server_info', 'discord_get_member_info'],
  terminal: [],
  file: [],
  code_execution: [],
  browser: [],
  delegation: [],
};

const frontmatterPattern = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function stringList(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/[\s,]+/).filter(Boolean);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map(item => item.trim()) : [];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Read the optional Hermes conditions from SKILL.md frontmatter. Invalid YAML yields no conditions. */
export function skillConditions(markdown: string): SkillConditions {
  const [, frontmatter] = frontmatterPattern.exec(markdown) ?? [];
  if (frontmatter === undefined) return noConditions;
  const yaml = parseDocument(frontmatter, { uniqueKeys: false });
  if (yaml.errors.length || !isMap(yaml.contents)) return noConditions;
  const data = record(yaml.toJS({ maxAliasCount: 0 })) ?? {};
  const metadata = record(data.metadata);
  const hermes = { ...record(data.hermes), ...record(metadata?.hermes) };
  const field = (key: string) => stringList(hermes[key]);
  return {
    platforms: stringList(data.platforms ?? metadata?.platforms).map(name => name.toLowerCase()),
    requiresTools: field('requires_tools'),
    requiresToolsets: field('requires_toolsets'),
    fallbackForTools: field('fallback_for_tools'),
    fallbackForToolsets: field('fallback_for_toolsets'),
  };
}

function normalizeSkillPlatform(platform: string): string {
  const name = platform.trim().toLowerCase();
  if (name === 'win32') return 'windows';
  if (name === 'darwin' || name === 'mac') return 'macos';
  return name;
}

export function currentSkillPlatform(platform: NodeJS.Platform = process.platform): string {
  return normalizeSkillPlatform(platform);
}

/** Apply the Hermes rules: platforms, requires_* hide when missing, fallback_for_* hide when present. */
export function isSkillVisible(
  conditions: SkillConditions,
  toolAvailable: (name: string) => boolean,
  platform = currentSkillPlatform(),
  fallbackToolAvailable = toolAvailable,
): boolean {
  const toolsetAvailable = (name: string, available: (tool: string) => boolean) =>
    Object.hasOwn(skillToolsets, name) && skillToolsets[name]!.some(available);
  const host = normalizeSkillPlatform(platform);
  if (conditions.platforms.length && !conditions.platforms.some(name => normalizeSkillPlatform(name) === host)) return false;
  if (!conditions.requiresTools.every(toolAvailable)) return false;
  if (!conditions.requiresToolsets.every(name => toolsetAvailable(name, toolAvailable))) return false;
  if (conditions.fallbackForTools.some(fallbackToolAvailable)) return false;
  return !conditions.fallbackForToolsets.some(name => toolsetAvailable(name, fallbackToolAvailable));
}

/** Files a skill may expose through skill_view, grouped like the Hermes linked_files result. */
export function linkedFiles(files: readonly string[]) {
  const groups: Record<string, string[]> = {};
  for (const path of files) {
    if (path === 'SKILL.md') continue;
    const group = /^(references|templates|scripts|assets)\//.exec(path)?.[1] ?? 'other';
    (groups[group] ??= []).push(path);
  }
  return groups;
}

/** Parse and validate the name and description of a SKILL.md. */
export function describeSkill(markdown: string): { name: string; description: string } {
  validateExternalSkillFrontmatter(markdown);
  const [, frontmatter = ''] = frontmatterPattern.exec(markdown) ?? [];
  const yaml = parseDocument(frontmatter);
  return { name: String(yaml.get('name')), description: String(yaml.get('description')).trim() };
}

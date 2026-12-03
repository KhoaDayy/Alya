import { createHash } from 'node:crypto';
import { skillIndexDescription, validateExternalSkillFrontmatter } from './catalog.js';

export type ExternalSkillScope = { readonly guildId: string; readonly channelId: string; readonly userId: string };

type FileEntry = { readonly path: string; readonly byteLength: number; readonly sha256: string };

// The runtime consumes these fields of P1's PackageLock. Source adapters supply active, verified locks.
export type ExternalSkillLock = {
  readonly canonicalId: string;
  readonly rawManifestSha256: string;
  readonly skillSha256: string;
  readonly files: readonly FileEntry[];
  readonly verdict: 'clean' | 'suspicious' | 'blocked' | 'failed';
  readonly allowedCapabilities: readonly string[];
  readonly intentProfile: string;
  readonly alias?: string | null;
  readonly category?: string;
};

export type ExternalSkillSource = {
  readonly snapshot: (scope: ExternalSkillScope) => readonly ExternalSkillLock[];
  readonly isActive: (scope: ExternalSkillScope, lock: ExternalSkillLock) => boolean;
  readonly readFile: (scope: ExternalSkillScope, lock: ExternalSkillLock, path: string) => Uint8Array | undefined;
};

// Profiles map upstream needs to existing Alya adapters. Names in package metadata never grant access.
const runtimeTools = [
  'web_search', 'web_extract', 'inspect_message_images', 'image_generate', 'weather_forecast',
  'search_history', 'search_recent_messages', 'recent_history', 'remember', 'clarify',
] as const;
type RuntimeTool = typeof runtimeTools[number];

export type ExternalSkillProfile = {
  readonly id: string;
  readonly canonicalId: string;
  readonly rawManifestSha256: string;
  readonly alias: string;
  readonly description: string;
  /** A required adapter must be available for the index and provide verified results after loading. */
  readonly requiredTools: readonly RuntimeTool[] | ((input: { text: string; replyText?: string }) => readonly RuntimeTool[]);
  readonly optionalTools?: readonly RuntimeTool[];
  readonly references?: readonly string[];
  readonly instructions?: string;
};

export type ExternalSkills = { readonly source: ExternalSkillSource; readonly profiles: readonly ExternalSkillProfile[] };

const sha256Hex = /^[a-f0-9]{64}$/;
const safeAlias = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u;
const categoryName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const referenceText = /\.(?:md|markdown|txt|json|ya?ml|csv|tsv)$/iu;

function warnUnverifiedSkill(): void {
  console.warn('Không xác minh được dữ liệu skill ngoài.');
}

function isReferencePath(path: string): boolean {
  return path !== 'SKILL.md' && path.normalize('NFC') === path &&
    path.split('/').every(segment => segment && !/[<>:"\\|?*\p{Cc}\p{Cf}\p{Cs}]/u.test(segment) &&
      !/[. ]$/.test(segment) && !/[. ]$/.test(segment.normalize('NFKC')) && !/[/:\\]/.test(segment.normalize('NFKC')));
}

export function listExternalSkills(
  config: ExternalSkills,
  scope: ExternalSkillScope,
  input: { text: string; replyText?: string },
  toolAvailable: (name: string) => boolean,
) {
  const { source, profiles } = config;
  try {
    if (!profiles.length) return [];
    const locks = source.snapshot(scope);
    const candidates = profiles.flatMap(profile => {
      const { alias, id, canonicalId, rawManifestSha256, optionalTools = [], instructions } = profile;
      if (!safeAlias.test(alias) || alias.normalize('NFKC').toLowerCase() !== alias || [...alias].length > 64 ||
          !sha256Hex.test(rawManifestSha256)) return [];
      const description = skillIndexDescription(profile.description);
      if (!description) return [];
      const matches = locks.filter(lock => lock.canonicalId === canonicalId && lock.rawManifestSha256 === rawManifestSha256 &&
        lock.intentProfile === id && lock.verdict === 'clean' && (lock.alias === undefined || lock.alias === alias));
      const [lock] = matches;
      if (matches.length !== 1 || !lock || !source.isActive(scope, lock)) return [];
      const requiredTools = typeof profile.requiredTools === 'function' ? profile.requiredTools(input) : profile.requiredTools;
      const allowedTools = new Set([...requiredTools, ...optionalTools].filter(name =>
        runtimeTools.includes(name) &&
        lock.allowedCapabilities.includes(name === 'search_recent_messages' ? 'search_history' : name) && toolAvailable(name)));
      if (!requiredTools.every(name => allowedTools.has(name))) return [];
      const files = new Map(lock.files.map(file => [file.path, file]));
      const entry = files.get('SKILL.md');
      if (!entry || !sha256Hex.test(entry.sha256) || entry.sha256 !== lock.skillSha256) {
        warnUnverifiedSkill();
        return [];
      }
      const references = [...files.keys()].filter(path => isReferencePath(path) && referenceText.test(path) &&
        (/^(?:references|assets)\//u.test(path) ||
          (lock.allowedCapabilities.includes('skill_view') && profile.references?.includes(path))));
      const category = lock.category && categoryName.test(lock.category) ? lock.category : 'external';
      const isActive = () => {
        try {
          return source.isActive(scope, lock) && requiredTools.every(toolAvailable);
        } catch {
          warnUnverifiedSkill();
          return false;
        }
      };
      return [{ alias, category, description, rawManifestSha256, instructions, references,
        requiredTools: new Set<string>(requiredTools), allowedTools: new Set<string>(allowedTools),
        isActive,
        read(filePath?: string) {
          if (filePath !== undefined && !references.includes(filePath)) return;
          const path = filePath ?? 'SKILL.md';
          const file = files.get(path);
          try {
            const bytes = source.readFile(scope, lock, path);
            if (!bytes) return;
            if (!file || bytes.byteLength !== file.byteLength || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
              warnUnverifiedSkill();
              return;
            }
            const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
            if (filePath === undefined) validateExternalSkillFrontmatter(content);
            return content;
          } catch (error) {
            warnUnverifiedSkill();
            throw error;
          }
        },
      }];
    });
    const aliases = new Map<string, number>();
    for (const { alias } of candidates) aliases.set(alias, (aliases.get(alias) ?? 0) + 1);
    return candidates.filter(({ alias }) => aliases.get(alias) === 1);
  } catch {
    warnUnverifiedSkill();
    return [];
  }
}

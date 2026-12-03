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
  /** A required adapter must be available at selection and provide verified results before a final answer. */
  readonly requiredTools: readonly RuntimeTool[] | ((text: string) => readonly RuntimeTool[]);
  readonly optionalTools?: readonly RuntimeTool[];
  readonly references?: readonly string[];
  readonly instructions?: string;
  /** Match the current user's request within the approved intent. Omit for explicit-only skills. */
  readonly matches?: (text: string, scope: ExternalSkillScope, explicit: boolean) => boolean;
};

export type ExternalSkills = { readonly source: ExternalSkillSource; readonly profiles: readonly ExternalSkillProfile[] };

const sha256Hex = /^[a-f0-9]{64}$/;
const safeAlias = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u;

function warnUnverifiedSkill(): void {
  console.warn('Không xác minh được dữ liệu skill ngoài.');
}

function isReferencePath(path: string): boolean {
  return path !== 'SKILL.md' && path.normalize('NFC') === path &&
    path.split('/').every(segment => segment && !/[<>:"\\|?*\p{Cc}\p{Cf}\p{Cs}]/u.test(segment) &&
      !/[. ]$/.test(segment) && !/[. ]$/.test(segment.normalize('NFKC')) && !/[/:\\]/.test(segment.normalize('NFKC')));
}

export function selectExternalSkill(
  config: ExternalSkills,
  scope: ExternalSkillScope,
  text: string,
  explicitAlias: string | undefined,
  toolAvailable: (name: string) => boolean,
) {
  const { source, profiles } = config;
  try {
    const matchedProfiles = profiles.filter(profile =>
      (explicitAlias === undefined || profile.alias === explicitAlias) &&
      (profile.matches?.(text, scope, explicitAlias !== undefined) ?? (explicitAlias !== undefined)));
    if (!matchedProfiles.length) return;
    const locks = source.snapshot(scope);
    const candidates = matchedProfiles.flatMap(profile => {
      const { alias, id, canonicalId, rawManifestSha256, optionalTools = [], instructions } = profile;
      if (!safeAlias.test(alias) || alias.normalize('NFKC').toLowerCase() !== alias || [...alias].length > 64 ||
          !sha256Hex.test(rawManifestSha256)) return [];
      const description = skillIndexDescription(profile.description);
      if (!description) return [];
      const matches = locks.filter(lock => lock.canonicalId === canonicalId && lock.rawManifestSha256 === rawManifestSha256 &&
        lock.intentProfile === id && lock.verdict === 'clean' && (lock.alias === undefined || lock.alias === alias));
      const [lock] = matches;
      if (matches.length !== 1 || !lock || !source.isActive(scope, lock)) return [];
      const requiredTools = typeof profile.requiredTools === 'function' ? profile.requiredTools(text) : profile.requiredTools;
      const allowedTools = new Set([...requiredTools, ...optionalTools].filter(name =>
        runtimeTools.includes(name) &&
        lock.allowedCapabilities.includes(name === 'search_recent_messages' ? 'search_history' : name) && toolAvailable(name)));
      if (!requiredTools.every(name => allowedTools.has(name))) return [];
      const references = new Set((profile.references ?? []).filter(isReferencePath));
      const files = new Map(lock.files.map(file => [file.path, file]));
      const entry = files.get('SKILL.md');
      if (!entry || !sha256Hex.test(entry.sha256) || entry.sha256 !== lock.skillSha256) {
        warnUnverifiedSkill();
        return [];
      }
      const canReadReference = (path: string) =>
        lock.allowedCapabilities.includes('skill_view') && references.has(path) && files.has(path);
      const isActive = () => {
        try {
          return source.isActive(scope, lock) && requiredTools.every(toolAvailable);
        } catch {
          warnUnverifiedSkill();
          return false;
        }
      };
      return [{ alias, description, rawManifestSha256, instructions,
        requiredTools: new Set<string>(requiredTools), allowedTools: new Set<string>(allowedTools),
        isActive, canReadReference,
        read(filePath?: string) {
          if (filePath !== undefined && !canReadReference(filePath)) return;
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
    if (candidates.length === 1) return candidates[0];
  } catch {
    warnUnverifiedSkill();
  }
}

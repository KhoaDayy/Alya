import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { validateExternalSkillFrontmatter } from './catalog.js';
import type { LibrarySkill, SkillLibrary } from './library.js';

type StoredLock = {
  readonly canonicalId: string;
  readonly rawManifestSha256: string;
  readonly verdict: string;
  readonly alias: string | null;
  readonly category?: string;
};
type ActiveSkill = { lock: StoredLock; files: ReadonlyMap<string, Uint8Array> };
type ReadonlySkillStore = {
  listActive(): readonly ActiveSkill[];
  readActiveLock(id: string): StoredLock | undefined;
  close(): void;
};
type OpenSkillStore = (path: string, options: { readonly: true }) => ReadonlySkillStore;

const categoryName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function decode(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes) return;
  try {
    const text = decoder.decode(bytes);
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Parse the name and description of a stored SKILL.md. */
export function describeSkill(markdown: string): { name: string; description: string } {
  validateExternalSkillFrontmatter(markdown);
  const [, frontmatter = ''] = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(markdown) ?? [];
  const yaml = parseDocument(frontmatter);
  return { name: String(yaml.get('name')), description: String(yaml.get('description')).trim() };
}

export function storedSkillLibrary(store: ReadonlySkillStore): SkillLibrary {
  return {
    list() {
      const skills: { skill: LibrarySkill; alias: string | null }[] = [];
      // listActive verifies every bundle byte against its approved lock before returning it.
      for (const { lock, files } of store.listActive()) {
        if (lock.verdict !== 'clean') continue;
        const entry = decode(files.get('SKILL.md'));
        if (!entry) continue;
        let described: ReturnType<typeof describeSkill>;
        try {
          described = describeSkill(entry);
        } catch {
          continue;
        }
        const category = lock.category && categoryName.test(lock.category) ? lock.category : 'external';
        const skill: LibrarySkill = {
          name: lock.alias ?? described.name,
          description: described.description,
          category,
          digest: lock.rawManifestSha256,
          source: 'hub',
          files: [...files.keys()].filter(path => path !== 'SKILL.md').sort(),
          read(path) {
            try {
              const current = store.readActiveLock(lock.canonicalId);
              if (current?.rawManifestSha256 !== lock.rawManifestSha256 || current.alias !== lock.alias) return;
              return path === 'SKILL.md' ? entry : decode(files.get(path));
            } catch {
              return undefined;
            }
          },
        };
        skills.push({ skill, alias: lock.alias });
      }
      const aliases = new Set(skills.flatMap(({ alias }) => alias === null ? [] : [alias]));
      const unaliasedCounts = new Map<string, number>();
      for (const { skill: { name }, alias } of skills) {
        if (alias === null) unaliasedCounts.set(name, (unaliasedCounts.get(name) ?? 0) + 1);
      }
      return skills.filter(({ skill: { name }, alias }) => alias !== null ||
        (!aliases.has(name) && unaliasedCounts.get(name) === 1)).map(({ skill }) => skill);
    },
  };
}

async function loadStore(): Promise<OpenSkillStore> {
  const { openSkillStore } = await import('./store.js') as { openSkillStore: OpenSkillStore };
  return openSkillStore;
}

export async function openStoredSkills(
  { path = process.env.ALYA_SKILLS_STORE?.trim() || 'data/skills-store.sqlite', openStore }: {
    path?: string; openStore?: OpenSkillStore;
  } = {},
): Promise<(SkillLibrary & { close(): void }) | undefined> {
  if (!openStore && !existsSync(resolve(path))) return;
  try {
    const store = (openStore ?? await loadStore())(resolve(path), { readonly: true });
    return { ...storedSkillLibrary(store), close: () => store.close() };
  } catch {
    console.warn('Không mở được kho skill ở chế độ chỉ đọc.');
  }
}

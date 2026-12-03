import { resolve } from 'node:path';
import type { ExternalSkillLock, ExternalSkillProfile, ExternalSkillSource, ExternalSkills } from './external-catalog.js';

type ActiveSkill = { lock: ExternalSkillLock; files: ReadonlyMap<string, Uint8Array> };
type ReadonlySkillStore = {
  listActive(): readonly ActiveSkill[];
  readActiveLock(id: string): ExternalSkillLock | undefined;
  close(): void;
};
type OpenSkillStore = (path: string, options: { readonly: true }) => ReadonlySkillStore;

function createStoredSkillSource(store: ReadonlySkillStore): ExternalSkillSource {
  return {
    snapshot: () => store.listActive().map(({ lock, files }) => {
      // listActive already verified the bundle bytes. Check the live lock for policy changes.
      function isActive(): boolean {
        const current = store.readActiveLock(lock.canonicalId);
        return current?.rawManifestSha256 === lock.rawManifestSha256 && current.canonicalId === lock.canonicalId &&
          current.verdict === 'clean' && current.alias === lock.alias && current.category === lock.category &&
          current.intentProfile === lock.intentProfile &&
          current.allowedCapabilities.length === lock.allowedCapabilities.length &&
          current.allowedCapabilities.every(name => lock.allowedCapabilities.includes(name));
      }

      return { lock, isActive, readFile: path => isActive() ? files.get(path) : undefined };
    }),
  };
}

async function loadStore(): Promise<OpenSkillStore> {
  // P2 ships the store separately. Resolve it only when this deploy has approved profiles.
  const modulePath = './store.js';
  const { openSkillStore } = await import(modulePath) as { openSkillStore: OpenSkillStore };
  return openSkillStore;
}

export async function openExternalSkills(
  profiles: readonly ExternalSkillProfile[],
  { path = process.env.ALYA_SKILLS_STORE?.trim() || 'data/skills-store.sqlite', openStore }: {
    path?: string; openStore?: OpenSkillStore;
  } = {},
): Promise<(ExternalSkills & { close(): void }) | undefined> {
  if (!profiles.length) return;
  try {
    const store = (openStore ?? await loadStore())(resolve(path), { readonly: true });
    return { profiles, source: createStoredSkillSource(store), close: () => store.close() };
  } catch {
    console.warn('Không mở được kho skill ngoài ở chế độ chỉ đọc.');
  }
}

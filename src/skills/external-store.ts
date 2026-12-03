import { resolve } from 'node:path';
import type { ExternalSkillLock, ExternalSkillProfile, ExternalSkillSource, ExternalSkills } from './external-catalog.js';

type ActiveSkill = { lock: ExternalSkillLock; files: ReadonlyMap<string, Uint8Array> };
type ReadonlySkillStore = {
  listActive(): readonly ActiveSkill[];
  readActive(id: string): ActiveSkill | undefined;
  isRevoked(digest: string): boolean;
  close(): void;
};
type OpenSkillStore = (path: string, options: { readonly: true }) => ReadonlySkillStore;

function createStoredSkillSource(store: ReadonlySkillStore): ExternalSkillSource {
  function current(expected: ExternalSkillLock): ActiveSkill | undefined {
    if (store.isRevoked(expected.rawManifestSha256)) return;
    const active = store.readActive(expected.canonicalId);
    const lock = active?.lock;
    if (lock?.rawManifestSha256 === expected.rawManifestSha256 && lock.canonicalId === expected.canonicalId &&
        lock.verdict === 'clean' && lock.alias === expected.alias && lock.category === expected.category &&
        lock.intentProfile === expected.intentProfile &&
        lock.allowedCapabilities.length === expected.allowedCapabilities.length &&
        lock.allowedCapabilities.every(name => expected.allowedCapabilities.includes(name))) return active;
  }

  return {
    snapshot: () => store.listActive().map(({ lock }) => lock),
    isActive: (_scope, lock) => current(lock) !== undefined,
    readFile: (_scope, lock, path) => current(lock)?.files.get(path),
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

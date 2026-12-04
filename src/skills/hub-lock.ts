import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export const hubName = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const hubCategory = z.string().max(64).regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const entrySchema = z.object({
  source: z.string().min(1),
  identifier: z.string().min(1),
  pin: z.string().nullable(),
  category: hubCategory,
  install_path: z.string().min(1),
  upstream_name: z.string().min(1).optional(),
  content_hash: digest,
  scan_verdict: z.literal('clean'),
  scanner: z.string(),
  license: z.string().nullable(),
  author: z.string().nullable(),
  installed_at: z.string(),
  updated_at: z.string(),
  migrated_from: z.string().optional(),
  files: z.array(z.object({ path: z.string(), byteLength: z.number().int().min(0), sha256: digest })),
  /** The verified upstream manifest, absent for official skills copied from this repository. */
  manifest: z.unknown().optional(),
});
const lockSchema = z.object({
  version: z.literal(1),
  revision: z.string().optional(),
  installed: z.record(hubName, entrySchema),
  migrated: z.array(z.string()).default([]),
  uninstalled: z.array(z.string().min(1)).default([]),
  publishing: z.record(z.string(), z.object({ identifier: z.string(), content_hash: digest })).default({}),
});

export type HubLockEntry = z.infer<typeof entrySchema>;
export type HubLock = z.infer<typeof lockSchema>;

export const hubLockPath = (dir: string) => join(dir, '.hub', 'lock.json');

/** An absent lock is valid for an unmanaged directory. Other read errors must fail closed. */
export function readHubLockText(dir: string): string | undefined {
  try {
    return readFileSync(hubLockPath(dir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function parseHubLock(text: string | undefined): HubLock {
  return lockSchema.parse(text === undefined ? { version: 1, installed: {} } : JSON.parse(text));
}

export function writeHubLock(dir: string, lock: HubLock): void {
  const path = hubLockPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const installed = Object.fromEntries(Object.entries(lock.installed).sort(([a], [b]) => a.localeCompare(b)));
  const updated: HubLock = {
    ...lock, revision: randomUUID(), installed,
    migrated: [...new Set(lock.migrated)].sort(), uninstalled: [...new Set(lock.uninstalled)].sort(),
  };
  try {
    writeFileSync(temporary, `${JSON.stringify(updated, null, 2)}\n`, { flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

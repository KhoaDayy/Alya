import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { validateExternalSkillFrontmatter } from './catalog.js';
import { decodePackageText, normalizePackagePath, parsePackageManifest, sha256, verifyPackageManifest } from './package-manifest.js';
import type { PackageLock, PackageManifest, SkillPackage } from './package-manifest.js';
import { scanSkillPackage, scannerVersion, skillCapabilities } from './static-scan.js';

const digestSchema = z.string().length(64).regex(/^[a-f0-9]{64}$/);
const name = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/);
const capability = z.enum(skillCapabilities);
export const skillProfileSchema = z.strictObject({
  alias: name.nullable().default(null),
  category: name.default('external'),
  intentProfile: name.default('general'),
  allowedCapabilities: z.array(capability).max(skillCapabilities.length)
    .transform(list => [...new Set(list)].sort()).default([]),
});
export type SkillProfile = z.input<typeof skillProfileSchema>;
type SkillGenerationLock = PackageLock & { alias: string | null; category: string };
type Operation = 'install' | 'update';
type Change = { operation: Operation; id: string; base: number | null };
type Revision = { key: string; digest: string; lock: string; scan: string };
type Audit = { seq: number; id: string; at: string; action: string; key: string; revokedDigest: string | null; checksum: string };
type FileRow = { path: string; bytes: Buffer };
type VerifiedSkill = { lock: SkillGenerationLock; files: ReadonlyMap<string, Buffer> };
type SkillStatus = {
  lock: SkillGenerationLock;
  requiredCapabilities: readonly string[];
  status: 'active' | 'staged' | 'quarantined' | 'removed' | 'revoked';
};

const revisionPolicy = skillProfileSchema.required().extend({
  scannerVersion: z.string().regex(/^alya-static-v[1-9]\d*$/),
  verdict: z.enum(['clean', 'suspicious', 'blocked', 'failed']),
});
const currentScanner = `alya-static-v${scannerVersion}`;

function validateEntrypoint(manifest: PackageManifest, files: ReadonlyMap<string, Uint8Array>): void {
  const directory = manifest.subdir && manifest.subdir !== '.' ? manifest.subdir : manifest.canonicalId;
  const entrypoint = files.get('SKILL.md');
  try {
    if (!entrypoint) throw new Error('Missing SKILL.md');
    validateExternalSkillFrontmatter(decodePackageText(entrypoint), directory.split('/').at(-1));
  } catch {
    throw new SkillStoreError('Invalid Agent Skills frontmatter. SKILL.md needs a valid name matching the skill directory and a description.');
  }
}
const scanSchema = z.strictObject({
  verdict: z.enum(['passed', 'quarantined']),
  requiredCapabilities: z.array(capability),
  findings: z.array(z.strictObject({ path: z.string(), code: z.string().regex(/^[a-z_]+$/), severity: z.enum(['block', 'review']) })),
});

const schema = `
  CREATE TABLE IF NOT EXISTS bundle_files (
    digest TEXT NOT NULL, path TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (digest, path)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS revisions (
    key TEXT PRIMARY KEY, digest TEXT NOT NULL, lock TEXT NOT NULL, scan TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS stages (
    id TEXT NOT NULL, pin TEXT NOT NULL, digest TEXT NOT NULL, profile TEXT NOT NULL,
    revision TEXT NOT NULL REFERENCES revisions(key),
    operation TEXT NOT NULL CHECK(operation IN ('install', 'update')), base INTEGER,
    PRIMARY KEY (id, pin, digest, profile)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL, at TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('staged', 'quarantined', 'install', 'update', 'rollback', 'remove', 'revoke')),
    revision TEXT NOT NULL REFERENCES revisions(key), revoked_digest TEXT, checksum TEXT NOT NULL,
    CHECK ((action = 'revoke') = (revoked_digest IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS audit_head ON audit(id, seq DESC)
    WHERE action IN ('install', 'update', 'rollback', 'remove', 'revoke');
  CREATE INDEX IF NOT EXISTS audit_revoked ON audit(revoked_digest) WHERE revoked_digest IS NOT NULL;
`;
const headActions = "'install', 'update', 'rollback', 'remove', 'revoke'";
const auditColumns = 'a.seq, a.id, a.at, a.action, a.revision AS key, a.revoked_digest AS revokedDigest, a.checksum';

export class SkillStoreError extends Error {}

export function skillStorePath(configured = process.env.ALYA_SKILLS_STORE): string {
  return resolve(configured ?? 'data/skills-store.sqlite');
}

function manifestPin(manifest: PackageManifest): string {
  return (manifest.source === 'clawhub' ? manifest.resolvedVersion : manifest.commit)!;
}

function revisionKey(lock: string, scan: string): string {
  return sha256(Buffer.from(JSON.stringify([lock, scan])));
}

function profileKey(policy: z.output<typeof skillProfileSchema>): string {
  return sha256(Buffer.from(JSON.stringify(policy)));
}

function auditChecksum({ id, at, action, key, revokedDigest }: Omit<Audit, 'seq' | 'checksum'>): string {
  return sha256(Buffer.from(JSON.stringify([id, at, action, key, revokedDigest])));
}

function verifyAudit(entry: Audit): Audit {
  if (auditChecksum(entry) !== entry.checksum) throw new SkillStoreError('Stored skill audit checksum is invalid.');
  return entry;
}

function decodeRevision(row: Revision) {
  try {
    if (revisionKey(row.lock, row.scan) !== row.key) throw new Error('checksum');
    const { alias, category, scannerVersion, verdict, allowedCapabilities, intentProfile, ...fields } = JSON.parse(row.lock);
    const manifest = parsePackageManifest(fields);
    const policy = revisionPolicy.parse({ alias, category, scannerVersion, verdict, allowedCapabilities, intentProfile });
    const scan = scanSchema.parse(JSON.parse(row.scan));
    if (manifest.rawManifestSha256 !== row.digest || (verdict === 'clean') !== (scan.verdict === 'passed')) throw new Error('lock');
    return { manifest, lock: { ...manifest, ...policy }, scan };
  } catch {
    throw new SkillStoreError('Stored skill lock checksum or format is invalid.');
  }
}

export function openSkillStore(path: string, options: { readonly?: boolean } = {}) {
  const readOnly = options.readonly ?? false;
  if (!readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
  const db = new Database(path, { readonly: readOnly, fileMustExist: readOnly, timeout: 5000 });
  try {
    if (!readOnly) {
      db.pragma('foreign_keys = ON');
      db.pragma('synchronous = FULL');
      db.transaction(() => db.exec(schema)).immediate();
    }

    const getHead = db.prepare<[string], Audit>(`SELECT ${auditColumns} FROM audit a
      WHERE a.id = ? AND a.action IN (${headActions}) ORDER BY a.seq DESC LIMIT 1`);
    const getHeads = db.prepare<[], Audit>(`SELECT ${auditColumns} FROM audit a
      JOIN (SELECT MAX(seq) AS seq FROM audit WHERE action IN (${headActions}) GROUP BY id) h USING (seq)
      ORDER BY a.id`);
    const revoked = db.prepare<[string, string], Audit>(`SELECT ${auditColumns} FROM audit a
      JOIN revisions r ON r.key = a.revision WHERE a.action = 'revoke' AND (a.revoked_digest = ? OR r.digest = ?) LIMIT 1`);
    const getRevision = db.prepare<[string], Revision>('SELECT key, digest, lock, scan FROM revisions WHERE key = ?');
    const fileInfo = db.prepare<[string, number], { path: string; size: number }>(
      'SELECT path, length(bytes) AS size FROM bundle_files WHERE digest = ? ORDER BY path LIMIT ?');
    const getFiles = db.prepare<[string], FileRow>('SELECT path, bytes FROM bundle_files WHERE digest = ? ORDER BY path');
    const getStage = db.prepare<[string, string, string, string], { revision: string; operation: Operation; base: number | null }>(
      'SELECT revision, operation, base FROM stages WHERE id = ? AND pin = ? AND digest = ? AND profile = ?');
    const getStages = db.prepare<[], { id: string; digest: string; revision: string }>(
      'SELECT id, digest, revision FROM stages ORDER BY id, pin, digest');
    const latestRollback = db.prepare<[string, number, string], Audit>(`SELECT ${auditColumns} FROM audit a
      JOIN revisions r ON r.key = a.revision WHERE a.id = ? AND a.seq < ? AND r.digest = ?
      AND a.action IN ('install', 'update', 'rollback') ORDER BY a.seq DESC LIMIT 1`);

    function getCheckedRevision(id: string, key: string) {
      const row = getRevision.get(key);
      if (!row) throw new SkillStoreError('Stored skill revision is missing.');
      const checked = decodeRevision(row);
      if (checked.lock.canonicalId !== id) throw new SkillStoreError('Stored skill pointer does not match its lock.');
      return checked;
    }

    function headFor(id: string) {
      const entry = getHead.get(id);
      return entry && verifyAudit(entry);
    }

    function isRevoked(digest: string): boolean {
      const entry = revoked.get(digest, digest);
      if (!entry) return false;
      verifyAudit(entry);
      if (entry.revokedDigest !== digest || getCheckedRevision(entry.id, entry.key).lock.rawManifestSha256 !== digest) {
        throw new SkillStoreError('Stored revocation does not match its lock.');
      }
      return true;
    }

    function verifyFiles(manifest: PackageManifest): ReadonlyMap<string, Buffer> {
      const digest = manifest.rawManifestSha256;
      const info = fileInfo.all(digest, manifest.files.length + 1);
      const expected = new Map(manifest.files.map(file => [file.path, file.byteLength]));
      if (info.length !== expected.size || info.some(file => expected.get(file.path) !== file.size)) {
        throw new SkillStoreError('Stored skill bundle is missing or has unexpected files.');
      }
      const rows = getFiles.all(digest);
      try {
        verifyPackageManifest(manifest, rows);
      } catch {
        throw new SkillStoreError('Stored skill bundle checksum is invalid.');
      }
      return new Map(rows.map(({ path, bytes }) => [path, bytes]));
    }

    function verifyGeneration({ lock, manifest }: ReturnType<typeof getCheckedRevision>): VerifiedSkill {
      if (lock.verdict !== 'clean' || lock.scannerVersion !== currentScanner || isRevoked(lock.rawManifestSha256)) {
        throw new SkillStoreError('Stored skill generation is quarantined, revoked, or needs a new scan.');
      }
      return { lock, files: verifyFiles(manifest) };
    }

    function checkAlias(lock: SkillGenerationLock) {
      if (lock.alias === null) return;
      for (const head of getHeads.all()) {
        if (head.id === lock.canonicalId || head.action === 'remove' || head.action === 'revoke') continue;
        verifyAudit(head);
        const active = getCheckedRevision(head.id, head.key).lock;
        if (active.alias === lock.alias && !isRevoked(active.rawManifestSha256)) {
          throw new SkillStoreError('Another active skill already uses this alias.');
        }
      }
    }

    function activeRevision(id: string) {
      const current = headFor(id);
      if (!current || current.action === 'remove' || current.action === 'revoke') return;
      const revision = getCheckedRevision(id, current.key);
      if (isRevoked(revision.lock.rawManifestSha256)) return;
      return revision;
    }

    const readActive = db.transaction((id: string): VerifiedSkill | undefined => {
      const revision = activeRevision(id);
      if (revision) return verifyGeneration(revision);
    });
    const readActiveLock = db.transaction((id: string): SkillGenerationLock | undefined => {
      const lock = activeRevision(id)?.lock;
      if (lock?.verdict === 'clean' && lock.scannerVersion === currentScanner) return lock;
    });

    const reader = {
      readActive: (id: string) => readActive.deferred(id),
      readActiveLock: (id: string) => readActiveLock.deferred(id),
      listActive: (): VerifiedSkill[] => db.transaction(() => getHeads.all().flatMap(({ id }) => readActive(id) ?? [])).deferred(),
      isRevoked: (digest: string) => db.transaction(() => isRevoked(digestSchema.parse(digest))).deferred(),
      close: () => db.close(),
    };

    if (readOnly) db.pragma('query_only = ON');

    function clearStages(id: string) {
      db.prepare('DELETE FROM stages WHERE id = ?').run(id);
    }

    function audit(id: string, action: string, key: string, revokedDigest: string | null = null) {
      const at = new Date().toISOString();
      const checksum = auditChecksum({ id, at, action, key, revokedDigest });
      db.prepare('INSERT INTO audit (id, at, action, revision, revoked_digest, checksum) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, at, action, key, revokedDigest, checksum);
    }

    function beginChange(operation: Operation, id: string): Change {
      const head = headFor(id);
      const active = head && head.action !== 'remove' && head.action !== 'revoke';
      if (operation === 'install' && active) throw new SkillStoreError('Skill is already installed. Use update.');
      if (operation === 'update' && !active) throw new SkillStoreError('Skill is not installed. Use install.');
      return { operation, id, base: head?.seq ?? null };
    }

    function checkBase(change: Change) {
      if (beginChange(change.operation, change.id).base !== change.base) {
        throw new SkillStoreError('Skill changed since staging. Preview again.');
      }
    }

    const stage = db.transaction((change: Change, pkg: SkillPackage, profile: SkillProfile = {}) => {
      checkBase(change);
      const manifest = verifyPackageManifest(pkg.manifest, pkg.files);
      if (manifest.canonicalId !== change.id) throw new SkillStoreError('Resolved skill ID does not match the request.');
      const files = new Map(pkg.files.map(({ path, bytes }) => [normalizePackagePath(path), Buffer.from(bytes)]));
      const policy = skillProfileSchema.parse(profile);
      const scan = scanSkillPackage(files, { ...policy, registryVerdict: manifest.registryVerdict ?? undefined });
      if (scan.verdict === 'passed') validateEntrypoint(manifest, files);
      const lock: SkillGenerationLock = {
        ...manifest, ...policy, scannerVersion: currentScanner,
        verdict: scan.verdict === 'passed' ? 'clean' : 'blocked',
      };
      const digest = manifest.rawManifestSha256;
      const pin = manifestPin(manifest);
      const lockText = JSON.stringify(lock);
      const scanText = JSON.stringify(scan);
      const key = revisionKey(lockText, scanText);
      const policyKey = profileKey(policy);
      // A new registry warning invalidates any outstanding review of this source pin.
      if (scan.findings.some(finding => finding.code === 'registry_flag')) {
        db.prepare('DELETE FROM stages WHERE id = ? AND pin = ?').run(change.id, pin);
      }
      const previous = getStage.get(change.id, pin, digest, policyKey);
      if (previous && previous.revision !== key) {
        throw new SkillStoreError('A conflicting review exists for this pin and digest.');
      }
      if (fileInfo.get(digest, 1)) verifyFiles(manifest);
      else {
        const insert = db.prepare('INSERT INTO bundle_files (digest, path, bytes) VALUES (?, ?, ?)');
        for (const [path, bytes] of files) insert.run(digest, path, bytes);
      }
      db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(key, digest, lockText, scanText);
      db.prepare(`INSERT INTO stages VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id, pin, digest, profile) DO UPDATE SET operation=excluded.operation, base=excluded.base`)
        .run(change.id, pin, digest, policyKey, key, change.operation, change.base);
      audit(change.id, scan.verdict === 'passed' ? 'staged' : 'quarantined', key);
      const current = headFor(change.id);
      const oldFiles = change.operation === 'update' && current ? getCheckedRevision(change.id, current.key).manifest.files : [];
      const old = new Map(oldFiles.map(file => [file.path, file.sha256]));
      const changes = manifest.files.flatMap(file => {
        const previous = old.get(file.path);
        old.delete(file.path);
        return previous === file.sha256 ? [] : [{ path: file.path, change: previous ? 'changed' : 'added' }];
      });
      for (const path of old.keys()) changes.push({ path, change: 'removed' });
      return { lock, scan, changes, status: isRevoked(digest) ? 'revoked' : scan.verdict === 'passed' ? 'staged' : 'quarantined' };
    });

    const activate = db.transaction((operation: Operation, id: string, pin: string, digest: string, profile: SkillProfile = {}) => {
      const policyKey = profileKey(skillProfileSchema.parse(profile));
      const entry = getStage.get(id, pin, digestSchema.parse(digest), policyKey);
      if (!entry || entry.operation !== operation) throw new SkillStoreError('Expected digest has no matching preview.');
      checkBase({ operation, id, base: entry.base });
      const { lock, files } = verifyGeneration(getCheckedRevision(id, entry.revision));
      validateEntrypoint(lock, files);
      if (lock.rawManifestSha256 !== digest || manifestPin(lock) !== pin) throw new SkillStoreError('Staged skill pointer is invalid.');
      if (profileKey(skillProfileSchema.parse({ alias: lock.alias, category: lock.category, intentProfile: lock.intentProfile,
        allowedCapabilities: lock.allowedCapabilities })) !== policyKey) throw new SkillStoreError('Staged skill profile is invalid.');
      checkAlias(lock);
      audit(id, operation, entry.revision);
      clearStages(id);
      return lock;
    });

    const remove = db.transaction((id: string, revoke: boolean) => {
      const head = headFor(id);
      if (!head || head.action === 'revoke' || (head.action === 'remove' && !revoke)) {
        throw new SkillStoreError('Skill has no generation to remove or revoke.');
      }
      const { lock } = getCheckedRevision(id, head.key);
      audit(id, revoke ? 'revoke' : 'remove', head.key, revoke ? lock.rawManifestSha256 : null);
      clearStages(id);
      return lock;
    });

    const rollback = db.transaction((id: string, digest: string) => {
      const head = headFor(id);
      const previous = head && latestRollback.get(id, head.seq, digestSchema.parse(digest));
      if (!previous || previous.key === head?.key) throw new SkillStoreError('Expected digest has no previous approved generation.');
      verifyAudit(previous);
      const { lock, files } = verifyGeneration(getCheckedRevision(id, previous.key));
      validateEntrypoint(lock, files);
      if (lock.rawManifestSha256 !== digest) throw new SkillStoreError('Rollback digest does not match its lock.');
      checkAlias(lock);
      audit(id, 'rollback', previous.key);
      clearStages(id);
      return lock;
    });

    const list = db.transaction((): SkillStatus[] => {
      const heads = getHeads.all().map((entry): SkillStatus => {
        const { id, action, key } = verifyAudit(entry);
        const revision = getCheckedRevision(id, key);
        const metadata = { lock: revision.lock, requiredCapabilities: revision.scan.requiredCapabilities };
        if (isRevoked(revision.lock.rawManifestSha256)) return { ...metadata, status: 'revoked' };
        if (action === 'remove' || action === 'revoke') return { ...metadata, status: 'removed' };
        verifyGeneration(revision);
        return { ...metadata, status: 'active' };
      });
      const stages = getStages.all().map(({ id, digest, revision }): SkillStatus => {
        const { lock, scan } = getCheckedRevision(id, revision);
        if (lock.rawManifestSha256 !== digest) throw new SkillStoreError('Stored preview digest does not match its lock.');
        const status = isRevoked(digest) ? 'revoked' : lock.verdict === 'clean' ? 'staged' : 'quarantined';
        return { lock, status, requiredCapabilities: scan.requiredCapabilities };
      });
      return [...heads, ...stages];
    });

    return {
      ...reader, beginChange, list: () => list.deferred(),
      stage: (...args: Parameters<typeof stage>) => stage.immediate(...args),
      activate: (...args: Parameters<typeof activate>) => activate.immediate(...args),
      remove: (...args: Parameters<typeof remove>) => remove.immediate(...args),
      rollback: (...args: Parameters<typeof rollback>) => rollback.immediate(...args),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

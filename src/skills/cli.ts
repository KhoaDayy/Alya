import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isPackageVersion } from './package-manifest.js';
import type { PackageLock, SkillPackage } from './package-manifest.js';
import { openSkillStore, skillProfileSchema, skillStorePath, SkillStoreError } from './store.js';

const sourceIds = {
  clawhub: /^clawhub:[a-z\d][a-z\d-]*\/[a-z\d][a-z\d-]*$/,
  'skills-sh': /^skills-sh:[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*\/[a-z\d][a-z\d_-]*$/,
  hermes: /^hermes:(?:optional\/)?[a-z\d][a-z\d_-]*\/[a-z\d][a-z\d_-]*$/,
};
const sha1 = /^[a-f\d]{40}(?![\s\S])/;
const sha256 = /^[a-f\d]{64}(?![\s\S])/;
const options = {
  version: { type: 'string' }, commit: { type: 'string' }, activate: { type: 'boolean' },
  'expect-sha256': { type: 'string' }, profile: { type: 'string' }, json: { type: 'boolean' },
  revoke: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const;
const usage = `Usage: npm run skills -- <command>
  install <id> (--version <semver> | --commit <40-hex>) [--profile <file>] [--activate --expect-sha256 <digest>]
  update  <id> (--version <semver> | --commit <40-hex>) [--profile <file>] [--activate --expect-sha256 <digest>]
  list [--json]
  remove <id> [--revoke]
  rollback <id> --expect-sha256 <digest>

Sources: clawhub:<owner>/<slug>, skills-sh:<owner>/<repo>/<slug>, hermes:[optional/]<category>/<slug>
Store: ALYA_SKILLS_STORE (default data/skills-store.sqlite)
`;

type SkillSourceRequest = { id: string } & (
  { version: string; commit?: never } | { version?: never; commit: string }
);
type SkillPackageResolver = (request: SkillSourceRequest) => Promise<SkillPackage>;
type CliDependencies = {
  resolveSkillPackage?: SkillPackageResolver;
  storePath?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
};

class UsageError extends Error {}

async function loadSourceResolver(): Promise<SkillPackageResolver> {
  const entry = new URL('./sources/index.js', import.meta.url);
  try {
    const adapter: { resolveSkillPackage: SkillPackageResolver } = await import(entry.href);
    return adapter.resolveSkillPackage;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND' &&
        'url' in error && error.url === entry.href) {
      throw new SkillStoreError('Skill source adapters are unavailable in this build.');
    }
    throw error;
  }
}

function parseCommand(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, tokens: true });
  } catch {
    throw new UsageError('Invalid command arguments. Use --help for usage.');
  }
}

function skillId(id: string) {
  const source = id.split(':', 1)[0];
  if (id.length > 256 || id.trim() !== id || !source || !Object.hasOwn(sourceIds, source) ||
      !sourceIds[source as keyof typeof sourceIds].test(id)) {
    throw new UsageError('Invalid canonical skill ID. Use --help for source formats.');
  }
  return source as keyof typeof sourceIds;
}

function storeExists(path: string): boolean {
  try {
    if (!statSync(path).isFile()) throw new SkillStoreError('The configured skill store is not a file.');
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function readProfile(path: string | undefined) {
  try {
    if (path === undefined) return skillProfileSchema.parse({});
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 16 * 1024) throw new Error('profile');
    return skillProfileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new UsageError('Invalid operator profile. Check the JSON file and allowed fields.');
  }
}

function summary(lock: PackageLock & { alias: string | null; category: string }, status: string) {
  return {
    id: lock.canonicalId, alias: lock.alias, category: lock.category, source: lock.source,
    version: lock.resolvedVersion, commit: lock.commit, sha256: lock.rawManifestSha256, author: lock.author,
    license: lock.checkedLicense, allowedCapabilities: lock.allowedCapabilities, intentProfile: lock.intentProfile,
    scannerVersion: lock.scannerVersion, verdict: lock.verdict, status,
  };
}

function safeJson(value: unknown, indent?: number): string {
  // JSON escapes ASCII control characters. Escape the remaining invisible and direction-changing characters too.
  return JSON.stringify(value, null, indent).replace(/[\p{Cf}\p{Cc}\u2028\u2029]/gu, char => {
    if (char === '\n') return char;
    return char.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  });
}

export async function runSkillsCli(args: readonly string[], dependencies: CliDependencies = {}): Promise<number> {
  const out = dependencies.stdout ?? (line => process.stdout.write(line));
  const err = dependencies.stderr ?? (line => process.stderr.write(line));
  const path = dependencies.storePath ?? skillStorePath();
  let store: ReturnType<typeof openSkillStore> | undefined;
  try {
    const { values, positionals, tokens } = parseCommand(args);
    const [command, id] = positionals;
    const flags = tokens.flatMap(token => token.kind === 'option' ? [token.name] : []);
    if (args.length === 0 || (values.help && flags.length === 1 && positionals.length <= 1)) {
      out(usage);
      return 0;
    }
    const allowed = command === 'install' || command === 'update' ? ['version', 'commit', 'activate', 'expect-sha256', 'profile']
      : command === 'list' ? ['json'] : command === 'remove' ? ['revoke'] : command === 'rollback' ? ['expect-sha256'] : [];
    if (!allowed.length || new Set(flags).size !== flags.length || flags.some(flag => !allowed.includes(flag)) ||
        positionals.length !== (command === 'list' ? 1 : 2)) throw new UsageError('Invalid command arguments. Use --help for usage.');
    if (command === 'list') {
      if (storeExists(path)) store = openSkillStore(path, { readonly: true });
      const items = (store?.list() ?? []).map(({ lock, status, requiredCapabilities }) => ({
        ...summary(lock, status), requiredCapabilities,
      }));
      out(values.json ? `${safeJson(items)}\n` : items.length ? `${items.map(item => safeJson(item)).join('\n')}\n` : 'No skill generations.\n');
      return 0;
    }

    const source = skillId(id!);
    const expected = values['expect-sha256'];
    if (expected !== undefined && !sha256.test(expected)) throw new UsageError('Expected digest must be a lowercase SHA-256.');
    if (command === 'remove' || command === 'rollback') {
      if (command === 'rollback' && !expected) throw new UsageError('Rollback requires --expect-sha256.');
      if (!storeExists(path)) throw new SkillStoreError('No skill store exists.');
      store = openSkillStore(path);
      const lock = command === 'remove' ? store.remove(id!, values.revoke ?? false) : store.rollback(id!, expected!);
      out(`${safeJson(summary(lock, command === 'rollback' ? 'active' : values.revoke ? 'revoked' : 'removed'))}\n`);
      return 0;
    }

    let request: SkillSourceRequest;
    if (source === 'clawhub') {
      if (!values.version || !isPackageVersion(values.version) || values.commit !== undefined) {
        throw new UsageError('ClawHub requires --version with an exact semver.');
      }
      request = { id: id!, version: values.version };
    } else {
      if (!values.commit || !sha1.test(values.commit) || values.version !== undefined) {
        throw new UsageError('Git sources require --commit with a full lowercase commit SHA.');
      }
      request = { id: id!, commit: values.commit };
    }
    if (Boolean(values.activate) !== Boolean(expected)) throw new UsageError('--activate and --expect-sha256 must be supplied together.');
    const profile = readProfile(values.profile);
    const operation = command as 'install' | 'update';
    const pin = request.version ?? request.commit;
    if (expected) {
      store = openSkillStore(path);
      const lock = store.activate(operation, request.id, pin, expected, profile);
      out(`${safeJson(summary(lock, 'active'))}\n`);
      return 0;
    }

    const resolvePackage = dependencies.resolveSkillPackage ?? await loadSourceResolver();
    store = openSkillStore(path);
    const change = store.beginChange(operation, request.id);
    let pkg: SkillPackage;
    try {
      pkg = await resolvePackage(request);
    } catch {
      throw new SkillStoreError('Could not fetch or verify the pinned skill from its source.');
    }
    const manifest = pkg.manifest;
    if (manifest.source !== source || manifest.canonicalId !== request.id ||
        (source === 'clawhub' ? manifest.resolvedVersion : manifest.commit) !== pin) {
      throw new SkillStoreError('Resolved skill source or pin does not match the request.');
    }
    const { lock, scan, changes, status } = store.stage(change, pkg, profile);
    const bytes = lock.files.reduce((total, file) => total + file.byteLength, 0);
    out(`${safeJson({ ...summary(lock, status), bytes, sizeKiB: Number((bytes / 1024).toFixed(1)),
      requiredCapabilities: scan.requiredCapabilities, files: lock.files, changes, findings: scan.findings }, 2)}\n`);
    return status === 'staged' ? 0 : 1;
  } catch (error) {
    err(`${error instanceof UsageError || error instanceof SkillStoreError ? error.message : 'Skill operation failed.'}\n`);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    store?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runSkillsCli(process.argv.slice(2));
}

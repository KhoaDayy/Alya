import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { optionalSkillsRoot, syncBundledSkills } from './bundled.js';
import { openFileSkills, skillsDir } from './fs-library.js';
import { checkHubSkills, installOfficialSkill, installSkillPackage, readHubLock, SkillHubError, uninstallSkill } from './hub.js';
import { legacyStorePath, migrateSkillStore } from './migrate.js';
import { isPackageVersion } from './package-manifest.js';
import type { SkillPackage } from './package-manifest.js';
import { resolveSkillPackage } from './sources/index.js';
import type { SkillPackageRequest } from './sources/index.js';

const sourceIds = {
  clawhub: /^clawhub:[a-z\d][a-z\d-]*\/[a-z\d][a-z\d-]*$/,
  'skills-sh': /^skills-sh:[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*\/[a-z\d][a-z\d_-]*$/,
  hermes: /^hermes:(?:optional\/)?[a-z\d][a-z\d_-]*\/[a-z\d][a-z\d_-]*$/,
};
const sha1 = /^[a-f\d]{40}(?![\s\S])/;
const sha256 = /^[a-f\d]{64}(?![\s\S])/;
const options = {
  version: { type: 'string' }, commit: { type: 'string' }, category: { type: 'string' },
  'expect-sha256': { type: 'string' }, store: { type: 'string' }, json: { type: 'boolean' }, force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;
const usage = `Usage: pnpm run skills <command>
  list [--json]
  install <id> (--version <semver> | --commit <40-hex>) [--category <name>] [--expect-sha256 <digest>]
  install official/<category>/<name>
  update  <id> (--version <semver> | --commit <40-hex>) [--expect-sha256 <digest>] [--force]
  uninstall <name>
  check [--json]
  migrate [--store <path>]
  sync-bundled

Sources: clawhub:<owner>/<slug>, skills-sh:<owner>/<repo>/<slug>, hermes:[optional/]<category>/<slug>, official/<category>/<name>
Skills: ALYA_SKILLS_DIR (default data/skills), lock in <dir>/.hub/lock.json
`;

type CliDependencies = {
  resolveSkillPackage?: typeof resolveSkillPackage;
  dir?: string;
  storePath?: string;
  optionalRoot?: string;
  bundledRoot?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
};

class UsageError extends Error {}

function parseCommand(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, tokens: true });
  } catch {
    throw new UsageError('Invalid command arguments. Use --help for usage.');
  }
}

function skillSource(id: string) {
  const source = id.split(':', 1)[0];
  if (id.length > 256 || id.trim() !== id || !source || !Object.hasOwn(sourceIds, source) ||
      !sourceIds[source as keyof typeof sourceIds].test(id)) {
    throw new UsageError('Invalid canonical skill ID. Use --help for source formats.');
  }
  return source as keyof typeof sourceIds;
}

function safeJson(value: unknown, indent?: number): string {
  // JSON escapes ASCII control characters. Escape the remaining invisible and direction-changing characters too.
  return JSON.stringify(value, null, indent).replace(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu, char => {
    if (char === '\n') return char;
    return char.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  });
}

const commandFlags: Record<string, readonly string[]> = {
  list: ['json'], install: ['version', 'commit', 'category', 'expect-sha256', 'force'], update: ['version', 'commit', 'expect-sha256', 'force'],
  uninstall: [], check: ['json'], migrate: ['store'], 'sync-bundled': [],
};
const positionalCount: Record<string, number> = { list: 1, install: 2, update: 2, uninstall: 2, check: 1, migrate: 1, 'sync-bundled': 1 };

export async function runSkillsCli(args: readonly string[], dependencies: CliDependencies = {}): Promise<number> {
  const out = dependencies.stdout ?? (line => process.stdout.write(line));
  const err = dependencies.stderr ?? (line => process.stderr.write(line));
  const dir = dependencies.dir ?? skillsDir();
  try {
    const { values, positionals, tokens } = parseCommand(args);
    const [command, id] = positionals;
    const flags = tokens.flatMap(token => token.kind === 'option' ? [token.name] : []);
    if (args.length === 0 || (values.help && flags.length === 1 && positionals.length <= 1)) {
      out(usage);
      return 0;
    }
    const allowed = command ? commandFlags[command] : undefined;
    if (!command || !allowed || new Set(flags).size !== flags.length || flags.some(flag => !allowed.includes(flag)) ||
        positionals.length !== positionalCount[command]) throw new UsageError('Invalid command arguments. Use --help for usage.');

    if (command === 'list') {
      const lock = readHubLock(dir).installed;
      const items = openFileSkills({ dir }).list().map(skill => ({
        name: skill.name, category: skill.category, description: skill.description,
        source: lock[skill.name]?.identifier ?? 'local', pin: lock[skill.name]?.pin ?? null,
      }));
      out(values.json ? `${safeJson(items)}\n` : items.length ? `${items.map(item => safeJson(item)).join('\n')}\n` : 'No skills installed.\n');
      return 0;
    }
    if (command === 'check') {
      const items = checkHubSkills(dir);
      out(values.json ? `${safeJson(items)}\n` : items.length ? `${items.map(item => safeJson(item)).join('\n')}\n` : 'No hub-installed skills.\n');
      return items.every(item => item.status === 'ok') ? 0 : 1;
    }
    if (command === 'migrate') {
      const result = await migrateSkillStore({ dir, storePath: values.store ? resolve(values.store) : dependencies.storePath ?? legacyStorePath(), force: true });
      out(`${safeJson(result, 2)}\n`);
      return result.status === 'incomplete' ? 1 : 0;
    }
    if (command === 'sync-bundled') {
      out(`${safeJson(syncBundledSkills(dir, dependencies.bundledRoot), 2)}\n`);
      return 0;
    }
    if (command === 'uninstall') {
      const entry = uninstallSkill(dir, id!);
      out(`${safeJson({ name: id, identifier: entry.identifier, status: 'removed' })}\n`);
      return 0;
    }

    if (command === 'install' && id!.startsWith('official/')) {
      if (flags.length) throw new UsageError('Official skills take no flags.');
      const { name, entry } = installOfficialSkill(dir, dependencies.optionalRoot ?? optionalSkillsRoot, id!);
      out(`${safeJson({ name, ...entry }, 2)}\n`);
      return 0;
    }
    const source = skillSource(id!);
    const expected = values['expect-sha256'];
    if (expected !== undefined && !sha256.test(expected)) throw new UsageError('Expected digest must be a lowercase SHA-256.');
    let request: SkillPackageRequest;
    let pin: string;
    if (source === 'clawhub') {
      if (!values.version || !isPackageVersion(values.version) || values.commit !== undefined) {
        throw new UsageError('ClawHub requires --version with an exact semver.');
      }
      pin = values.version;
      request = { id: id!, version: pin };
    } else {
      if (!values.commit || !sha1.test(values.commit) || values.version !== undefined) {
        throw new UsageError('Git sources require --commit with a full lowercase commit SHA.');
      }
      pin = values.commit;
      request = { id: id!, commit: pin };
    }
    const installed = Object.entries(readHubLock(dir).installed).find(([, entry]) => entry.identifier === id);
    if (command === 'update' && !installed) throw new SkillHubError(`${id} is not installed. Use install first.`);
    if (command === 'install' && installed) throw new SkillHubError(`${id} is already installed as ${installed[0]}. Use update to change its pin.`);

    let pkg: SkillPackage;
    try {
      pkg = await (dependencies.resolveSkillPackage ?? resolveSkillPackage)(request);
    } catch {
      throw new SkillHubError('Could not fetch or verify the pinned skill from its source.');
    }
    const { manifest } = pkg;
    if (manifest.source !== source || manifest.canonicalId !== request.id ||
        (source === 'clawhub' ? manifest.resolvedVersion : manifest.commit) !== pin) {
      throw new SkillHubError('Resolved skill source or pin does not match the request.');
    }
    const { name, entry, changed } = installSkillPackage(dir, pkg, {
      operation: command === 'update' ? 'update' : 'install',
      installedName: installed?.[0], category: values.category ?? installed?.[1].category,
      expectSha256: expected, force: values.force,
    });
    const { manifest: _manifest, ...summary } = entry;
    out(`${safeJson({ name, ...summary, changed }, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof SkillHubError && error.findings.length) err(`${safeJson({ findings: error.findings }, 2)}\n`);
    err(`${error instanceof UsageError || error instanceof SkillHubError ? error.message : 'Skill operation failed.'}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runSkillsCli(process.argv.slice(2));
}

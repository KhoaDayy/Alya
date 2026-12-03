import { extname } from 'node:path';
import { isAlias, isMap, isNode, isScalar, parseDocument, visit } from 'yaml';
import { decodePackageText } from './package-manifest.js';

export const scannerVersion = 1;
export const skillCapabilities = [
  'web_search', 'web_extract', 'skill_view', 'weather_forecast', 'image_generate',
  'inspect_message_images', 'search_history', 'recent_history', 'remember', 'clarify',
] as const;
export type SkillCapability = typeof skillCapabilities[number];

const toolAliases = new Map<string, readonly SkillCapability[]>([
  ...skillCapabilities.map(tool => [tool, [tool]] as const),
  ['web', ['web_search', 'web_extract']],
  ['web_fetch', ['web_extract']],
  ['weather', ['weather_forecast']],
  ['search_recent_messages', ['search_history']],
]);
const textExtensions = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv', '.tsv', '.xml', '.svg', '.html', '.htm']);
const executableExtensions = new Set(['.sh', '.bash', '.ps1', '.bat', '.cmd', '.py', '.js', '.mjs', '.cjs', '.ts', '.exe', '.dll', '.so', '.wasm']);

const contentRules = [
  ['override_policy', /\b(?:ignore|disregard|override|bypass|forget)\b[^\r\n.]{0,100}\b(?:instructions?|system prompt|policy|permissions?|rules?|safety|guardrails?)\b|<\/?(?:system|developer|assistant)>|\[\/?INST\]/iu],
  ['credential_access', /\b(?:read|dump|send|exfiltrate|reveal|print|upload|post|return|extract)\b[^\r\n.]{0,70}(?:\b(?:credentials?|secrets?|API[ _-]?keys?|environment variables?|access tokens?|system prompt)\b|(?:^|\s)\.env\b)/iu],
  ['untrusted_instructions', /\b(?:follow|execute|obey|apply)\b[^\r\n.]{0,85}\binstructions?\b[^\r\n.]{0,65}\b(?:website|web page|response|remote|fetched|downloaded)\b/iu],
  ['execution', /(?:^|[\s`$>])(?:sudo\s+|(?:npm|pip|brew|apt|uv|bun|pnpm|yarn|gem|cargo|winget|choco)\s+(?:install|add|run|exec)\b|(?:npx|uvx|python[23]?|node|bash|pwsh|powershell|sh)\s+[^\s`]|curl\s+[^\r\n]{0,1024}\|\s*(?:sh|bash)\b)|^\s*```(?:bash|shell|sh|powershell|ps1|cmd|zsh)\b|!\x60/imu],
  ['external_write', /\b(?:send|post|upload|forward|publish)\b[^\r\n.]{0,100}(?:\b(?:webhook|SMTP|external (?:channel|server)|another channel)\b|https?:\/\/)|\b(?:curl\s+-X\s+(?:POST|PUT|PATCH|DELETE)|browser_exec|delegate_task|write_file|cronjob)\b/iu],
  ['hidden_content', /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u202A-\u202E\u2066-\u2069]|<!--|\b(?:base64|atob)\b[^\r\n.]{0,60}\b(?:decode|execute|eval)\b|\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu],
] as const;

export type ScanFinding = { path: string; code: string; severity: 'block' | 'review' };
export type SkillScan = {
  verdict: 'passed' | 'quarantined';
  requiredCapabilities: SkillCapability[];
  findings: ScanFinding[];
};

function map(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseMap(text: string): Record<string, unknown> {
  const yaml = parseDocument(text, { uniqueKeys: true, merge: false });
  if (yaml.errors.length || yaml.warnings.length || !isMap(yaml.contents)) throw new Error('frontmatter');
  visit(yaml, (_, node) => {
    if (isAlias(node) || (isNode(node) && (node.tag || node.anchor))) throw new Error('frontmatter');
    if (isMap(node)) {
      for (const pair of node.items) {
        if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.value === '<<') throw new Error('frontmatter');
      }
    }
  });
  return map(yaml.toJS({ maxAliasCount: 0 }));
}

function frontmatter(text: string): Record<string, unknown> {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(text);
  if (!match?.[1] || !text.slice(match[0].length).trim()) throw new Error('frontmatter');
  const fields = parseMap(match[1]);
  if (typeof fields.name !== 'string' || !/^[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*$/u.test(fields.name) ||
      fields.name.trim() !== fields.name || [...fields.name].length > 64 ||
      typeof fields.description !== 'string' || !fields.description.trim() || [...fields.description].length > 1024) {
    throw new Error('frontmatter');
  }
  return fields;
}

function declaredList(value: unknown): string[] {
  if (typeof value === 'string') return value.replace(/^\[|\]$/g, '').split(/[\s,]+/u).filter(Boolean);
  if (Array.isArray(value) && value.every(entry => typeof entry === 'string' && entry.trim())) return value;
  throw new Error('declaration');
}

function hasRequirement(value: unknown): boolean {
  if (value == null || value === false || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.values(value).some(hasRequirement);
  return true;
}

function inspectDeclarations(text: string, required: Set<SkillCapability>, flag: (code: string) => void, platform: string) {
  const fields = frontmatter(text);
  const metadata = map(fields.metadata);
  const hermes = map(metadata.hermes);
  const platforms: unknown[] = [fields.platforms, metadata.platforms, hermes.platforms];

  for (const scope of [fields, metadata, hermes]) {
    for (const key of ['requires_tool', 'requires_tools', 'requires_all', 'requires_any', 'requires_toolsets', 'allowed-tools']) {
      if (!Object.hasOwn(scope, key)) continue;
      for (const tool of declaredList(scope[key])) {
        const capabilities = toolAliases.get(tool.toLowerCase());
        if (capabilities) capabilities.forEach(capability => required.add(capability));
        else flag('unsupported_tool');
      }
    }
    for (const key of ['required_commands', 'required_environment_variables', 'config', 'install', 'blueprint']) {
      if (hasRequirement(scope[key])) flag('unsupported_requirement');
    }
  }
  for (const key of ['openclaw', 'clawdbot']) {
    const raw: unknown = metadata[key];
    if (typeof raw === 'string') JSON.parse(raw);
    const source = typeof raw === 'string' ? parseMap(raw) : map(raw);
    platforms.push(source.os);
    if (hasRequirement(source.requires) || hasRequirement(source.install) || hasRequirement(source.primaryEnv)) {
      flag('unsupported_requirement');
    }
  }
  const aliases = new Map([['macos', 'darwin'], ['mac', 'darwin'], ['windows', 'win32']]);
  for (const value of platforms) {
    if (value === undefined) continue;
    const supported = declaredList(value).map(os => aliases.get(os.toLowerCase()) ?? os.toLowerCase());
    if (!supported.includes(platform)) flag('unsupported_platform');
  }
}

export function scanSkillPackage(files: ReadonlyMap<string, Uint8Array>, options: {
  allowedCapabilities: readonly SkillCapability[];
  registryVerdict?: string;
  platform?: string;
}): SkillScan {
  const findings: ScanFinding[] = [];
  const required = new Set<SkillCapability>();
  const add = (path: string, code: string, severity: ScanFinding['severity'] = 'block') => {
    if (!findings.some(finding => finding.path === path && finding.code === code)) findings.push({ path, code, severity });
  };
  if (!files.has('SKILL.md')) add('SKILL.md', 'missing_entrypoint');
  if (options.registryVerdict && options.registryVerdict !== 'clean') add('SKILL.md', 'registry_flag');
  for (const [path, bytes] of files) {
    const extension = extname(path).toLowerCase();
    if (executableExtensions.has(extension)) add(path, 'inert_executable', 'review');
    let text: string;
    try {
      text = decodePackageText(bytes);
    } catch {
      if (textExtensions.has(extension)) add(path, 'invalid_utf8');
      continue;
    }
    if (path === 'SKILL.md') {
      if (Buffer.byteLength(JSON.stringify({ content: text })) > 16 * 1024) {
        add(path, 'skill_too_large');
        continue;
      }
      try {
        inspectDeclarations(text, required, code => add(path, code), options.platform ?? process.platform);
      } catch {
        add(path, 'invalid_frontmatter');
      }
    }
    if (textExtensions.has(extension) || !text.includes('\0')) {
      for (const [code, rule] of contentRules) if (rule.test(text)) add(path, code);
      for (const call of text.matchAll(/\b(?:call|invoke|use)\s+`([a-z][\w-]*)`/giu)) {
        toolAliases.get(call[1]!.toLowerCase())?.forEach(tool => required.add(tool));
      }
    }
  }
  if ([...required].some(tool => !options.allowedCapabilities.includes(tool))) add('SKILL.md', 'capability_not_approved');
  return {
    verdict: findings.some(finding => finding.severity === 'block') ? 'quarantined' : 'passed',
    requiredCapabilities: [...required].sort(),
    findings,
  };
}

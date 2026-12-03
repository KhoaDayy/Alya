import { isMap, isScalar, parseDocument } from 'yaml';
import { buildPackageManifest, decodePackageText, isPackageVersion, normalizePackagePath } from '../package-manifest.js';
import type { PackageFile, PackageProvenance, SkillPackage } from '../package-manifest.js';

export const noticeName = /^(?:licen[cs]e|copying|notice|copyright)(?:[._-][a-z\d.-]+)?$/i;
export const licenseName = /^(?:licen[cs]e|copying)(?:[._-][a-z\d.-]+)?$/i;

export function packSkill(provenance: PackageProvenance, files: readonly PackageFile[]): SkillPackage {
  const manifest = buildPackageManifest(provenance, files);
  const byPath = new Map(files.map(file => [normalizePackagePath(file.path), file.bytes]));
  return { manifest, files: manifest.files.map(({ path }) => ({ path, bytes: byPath.get(path)! })) };
}

export function declaredSkillMetadata(files: readonly PackageFile[]): {
  name: string | null;
  author: string | null;
  license: string | null;
  version: string | null;
} {
  const skill = files.find(file => file.path === 'SKILL.md');
  if (!skill) throw new Error('Missing SKILL.md');
  const text = decodePackageText(skill.bytes);
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  const doc = frontmatter && frontmatter.length <= 32_768 ? parseDocument(frontmatter) : null;
  const fields = doc && !doc.errors.length && !doc.warnings.length && isMap(doc.contents) ? doc.contents : null;
  const metadata = fields?.get('metadata', true);
  const get = (key: string): string | null => {
    const value = fields?.get(key, true) ?? (isMap(metadata) ? metadata.get(key, true) : undefined);
    if (!isScalar(value) || typeof value.value !== 'string') return null;
    const display = value.value.trim();
    return display && display.length <= 256 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(display) ? display : null;
  };

  const versionFile = files.find(file => file.path === 'VERSION');
  const versionText = versionFile && decodePackageText(versionFile.bytes).replace(/^\uFEFF/, '').trim();
  const pinnedVersion = versionText && isPackageVersion(versionText) ? versionText : null;
  const version = get('version');
  if (pinnedVersion && version && version !== pinnedVersion) throw new Error('Conflicting skill version declarations');
  return { name: get('name'), author: get('author'), license: get('license'), version: pinnedVersion ?? version };
}

export function detectLicense(bytes: Uint8Array): string | undefined {
  const text = decodePackageText(bytes);
  const spdx = /SPDX-License-Identifier:[ \t]*([A-Za-z\d.-]+)[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  if (spdx) return spdx;
  if (/permission is hereby granted, free of charge/i.test(text) && /the software is provided "as is"/i.test(text)) {
    return /the above copyright notice and this permission notice/i.test(text) ? 'MIT' : 'MIT-0';
  }
  if (/Apache License\s+Version 2\.0/.test(text)) return 'Apache-2.0';
  if (/permitted provided that the above copyright notice and this permission notice appear in all copies/i.test(text)) return 'ISC';
  if (/Redistribution and use in source and binary forms/i.test(text) && /Redistributions in binary form must reproduce/i.test(text)) {
    return /Neither the name of/i.test(text) ? 'BSD-3-Clause' : 'BSD-2-Clause';
  }
}

export function licenseId(value: string): string {
  return /^MIT(?: License)?$/i.test(value) ? 'MIT' : value;
}

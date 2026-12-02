import { crc32 } from 'node:zlib';
import { fromBufferPromise, getFileNameLowLevel, parseExtraFields } from 'yauzl';
import type { Entry, ExtraField } from 'yauzl';
import { decodePackageText, normalizePackagePath, PACKAGE_LIMITS } from '../package-manifest.js';
import type { PackageFile } from '../package-manifest.js';

export function isZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
}

function checkExtraFields(fields: readonly ExtraField[]): void {
  // Old Info-ZIP Unix, ASi Unix and PKWARE Unix fields can carry link/device data.
  if (fields.some(({ id }) => id === 0x000d || id === 0x5855 || id === 0x756e)) {
    throw new Error('Unsupported ZIP Unix metadata');
  }
}

function entryName(entry: Entry): string {
  // yauzl's decoded names replace invalid UTF-8, which would change package identity.
  if (entry.generalPurposeBitFlag & 0x800) decodePackageText(entry.fileNameRaw);
  for (const { id, data } of entry.extraFields) {
    if (id === 0x7075 && data.length >= 5) decodePackageText(data.subarray(5));
  }
  return getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, true);
}

export async function readSkillZip(bytes: Buffer): Promise<PackageFile[]> {
  if (!isZip(bytes) || bytes.length > PACKAGE_LIMITS.archiveBytes) throw new Error('Invalid skill ZIP archive');
  const archive = await fromBufferPromise(bytes, { lazyEntries: true, decodeStrings: false, autoClose: false });
  const files: PackageFile[] = [];
  const paths = new Map<string, { path: string; directory: boolean; explicit: boolean }>();
  const ranges: [number, number][] = [];
  let totalBytes = 0;
  try {
    if (archive.entryCount > PACKAGE_LIMITS.fileCount * 2) throw new Error('Too many skill ZIP entries');
    for await (const entry of archive.eachEntry()) {
      checkExtraFields(entry.extraFields);
      const name = entryName(entry);
      const directory = name.endsWith('/');
      const path = directory ? name.slice(0, -1) : name;
      normalizePackagePath(path);
      const parts = path.split('/');
      for (let depth = 1; depth <= parts.length; depth++) {
        const prefix = parts.slice(0, depth).join('/');
        const explicit = depth === parts.length;
        const folder = directory || !explicit;
        const key = prefix.normalize('NFKC').toUpperCase();
        const prior = paths.get(key);
        if (prior && (prior.path !== prefix || !prior.directory || !folder || (explicit && prior.explicit))) {
          throw new Error('Conflicting skill ZIP paths');
        }
        paths.set(key, { path: prefix, directory: folder, explicit: explicit || (prior?.explicit ?? false) });
      }

      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
      const dosFlags = entry.externalFileAttributes & 0xffff;
      if ((unixType !== 0 && unixType !== (directory ? 0o040000 : 0o100000)) ||
        (dosFlags & 0x448) !== 0 || (!directory && (dosFlags & 0x10) !== 0)) {
        throw new Error('Unsupported ZIP link or special entry');
      }
      if (!entry.canDecodeFileData() || (entry.generalPurposeBitFlag & ~0x080e) !== 0) {
        throw new Error('Unsupported ZIP entry encoding');
      }

      totalBytes += entry.uncompressedSize;
      if (entry.uncompressedSize > PACKAGE_LIMITS.fileBytes || totalBytes > PACKAGE_LIMITS.totalBytes ||
        entry.uncompressedSize > entry.compressedSize * PACKAGE_LIMITS.expansionRatio ||
        totalBytes > bytes.length * PACKAGE_LIMITS.expansionRatio) {
        throw new Error('Skill ZIP exceeds expansion limits');
      }
      const local = await archive.readLocalFileHeaderPromise(entry);
      checkExtraFields(parseExtraFields(local.extraField));
      if (!local.fileName.equals(entry.fileNameRaw) || local.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
        local.compressionMethod !== entry.compressionMethod) throw new Error('Conflicting ZIP headers');
      const end = local.fileDataStart + entry.compressedSize;
      if (end > bytes.length || ranges.some(([start, predecessorEnd]) =>
        entry.relativeOffsetOfLocalHeader < predecessorEnd && end > start)) throw new Error('Overlapping or incomplete ZIP entries');
      ranges.push([entry.relativeOffsetOfLocalHeader, end]);

      if (directory && entry.uncompressedSize !== 0) throw new Error('Invalid skill ZIP directory entry');
      if (!directory && files.length >= PACKAGE_LIMITS.fileCount) throw new Error('Too many skill ZIP files');
      const stream = await archive.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > entry.uncompressedSize) throw new Error('Skill ZIP entry exceeds declared size');
        chunks.push(chunk);
      }
      const content = Buffer.concat(chunks, size);
      if (size !== entry.uncompressedSize || crc32(content) !== entry.crc32) {
        throw new Error('Skill ZIP entry checksum mismatch');
      }
      if (content[0] === 0x4d && content[1] === 0x5a && content.includes(Buffer.from('PK\x03\x04'))) {
        throw new Error('Nested self-extracting ZIP is unsupported');
      }
      if (!directory) files.push({ path, bytes: content });
    }
    return files;
  } finally {
    archive.close();
  }
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  buildPackageManifest, decodePackageText, PACKAGE_LIMITS, sha256, verifyPackageFile, verifyPackageManifest,
} from '../dist/skills/package-manifest.js';
import { resolveSkillPackage } from '../dist/skills/sources/index.js';

const commit = 'a'.repeat(40);
const treeId = 'b'.repeat(40);
const skill = Buffer.from('\uFEFF---\r\nname: example\r\nauthor: Example Author\r\nversion: 1.0.0\r\n---\r\nBody\r\n');
const binary = Buffer.from([0, 255, 128, 13, 10]);
const license = Buffer.from('SPDX-License-Identifier: MIT\r\n');
const reference = Buffer.from('# Reference\r\n');
const packageFiles = [
  { path: 'SKILL.md', bytes: skill },
  { path: 'references/guide.md', bytes: reference },
  { path: 'assets/sample.bin', bytes: binary },
];
const owner = 'owner';
const slug = 'example';
const version = '1.0.0';
const clawId = { id: `clawhub:${owner}/${slug}`, version };
const repo = 'team/repository';
const directory = 'skills/text/example';
const gitId = { id: `skills-sh:${repo}/${slug}`, commit };
const wrapper = { path: '_meta.json', bytes: Buffer.from(JSON.stringify({ ownerId: 'publisher-id', slug, version })) };

function storedZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { path, bytes = Buffer.alloc(0), mode = 0, localPath = path, deflate = false, checksum = crc32(bytes) } of entries) {
    const compressed = deflate ? deflateRawSync(bytes) : bytes;
    const name = Buffer.from(path);
    const localName = Buffer.from(localPath);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(localName.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(0x314, 4);
    local.copy(record, 6, 4, 26);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE((mode << 16) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    locals.push(local, localName, compressed);
    central.push(record, name);
    offset += local.length + localName.length + compressed.length;
  }
  const directoryBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directoryBytes, end]);
}

function fileList(files) {
  return files.map(({ path, bytes }) => ({ path, size: bytes.byteLength, sha256: sha256(bytes) }));
}

function clawFixtures({
  artifact = storedZip([...packageFiles, wrapper]),
  publisher = owner,
  detailsSlug = slug,
  versionInfo = {},
  download = () => new Response(artifact),
  gitFetch,
} = {}) {
  const urls = [];
  return {
    urls,
    async fetch(url, init) {
      urls.push(url.href);
      if (url.hostname === 'api.github.com' && gitFetch) return gitFetch(url, init);
      assert.equal(url.hostname, 'clawhub.ai');
      assert.equal(url.searchParams.get('ownerHandle'), owner);
      assert.equal(init.redirect, 'manual');
      assert.equal(init.credentials, 'omit');
      assert.equal(new Headers(init.headers).has('authorization'), false);
      if (url.pathname === `/api/v1/skills/${slug}`) {
        return Response.json({ skill: { slug: detailsSlug }, owner: { handle: publisher, userId: 'publisher-id' } });
      }
      if (url.pathname === `/api/v1/skills/${slug}/versions/${version}`) {
        return versionInfo instanceof Response ? versionInfo : Response.json({
          skill: { slug },
          version: { version, license: 'MIT-0', files: fileList(packageFiles), security: { status: 'clean' }, ...versionInfo },
        });
      }
      assert.equal(url.pathname, '/api/v1/download');
      assert.equal(url.searchParams.get('slug'), slug);
      assert.equal(url.searchParams.get('version'), version);
      return download();
    },
  };
}

function gitFixtures({
  repoName = repo, folder = directory, files = packageFiles, truncated = false,
  extra = [], corruptBlob = false, returnedCommit = commit,
} = {}) {
  const blobs = new Map();
  const rows = new Map();
  const urls = [];
  function add(path, bytes, mode = '100644') {
    const parts = path.split('/');
    parts.pop();
    for (let i = 1; i <= parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      rows.set(parent, { path: parent, type: 'tree', mode: '040000', sha: treeId });
    }
    const sha = createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
    blobs.set(sha, bytes);
    rows.set(path, { path, sha, mode, type: 'blob', size: bytes.byteLength });
  }
  for (const file of files) add(folder === '.' ? file.path : `${folder}/${file.path}`, file.bytes, file.mode);
  add('LICENSE', license);
  if (folder !== '.') add('other/secret.md', Buffer.from('Outside the selected skill'));
  for (const file of extra) add(file.path, file.bytes, file.mode);

  return {
    urls,
    async fetch(url, init) {
      urls.push(url.href);
      assert.equal(url.hostname, 'api.github.com');
      assert.ok(url.pathname.startsWith(`/repos/${repoName}/git/`));
      assert.equal(init.credentials, 'omit');
      const endpoint = url.pathname.split('/').slice(-2).join('/');
      if (endpoint === `commits/${commit}`) return Response.json({ sha: returnedCommit, tree: { sha: treeId } });
      if (endpoint === `trees/${treeId}`) {
        assert.equal(url.searchParams.get('recursive'), '1');
        return Response.json({ sha: treeId, truncated, tree: [...rows.values()] });
      }
      assert.equal(new Headers(init.headers).get('accept'), 'application/vnd.github.raw+json');
      const bytes = blobs.get(endpoint.split('/').at(-1));
      assert.ok(bytes);
      assert.notEqual(bytes.toString(), 'Outside the selected skill');
      return new Response(corruptBlob ? Buffer.alloc(bytes.length) : bytes);
    },
  };
}

test('ClawHub verifies ZIP digest and exact file list while restoring original bytes', async () => {
  const artifact = storedZip([...packageFiles.map(file => ({ ...file, deflate: true })), wrapper, { path: 'assets/' }]);
  const fixtures = clawFixtures({ artifact, versionInfo: { zipSha256: sha256(artifact) } });
  const bundle = await resolveSkillPackage(clawId, fixtures);
  const { manifest, files } = bundle;
  assert.equal(manifest.canonicalId, clawId.id);
  assert.equal(manifest.resolvedVersion, version);
  assert.equal(manifest.checkedLicense, 'MIT-0');
  assert.equal(manifest.author, 'Example Author');
  assert.equal(manifest.artifactSha256, sha256(artifact));
  assert.equal(manifest.skillSha256, sha256(skill));
  assert.equal(manifest.registryVerdict, 'clean');
  assert.deepEqual(files.map(file => file.path), ['SKILL.md', 'assets/sample.bin', 'references/guide.md']);
  assert.deepEqual(Buffer.from(decodePackageText(files[0].bytes)), skill);
  assert.deepEqual(files[1].bytes, binary);
  const restored = files.toReversed().map(file => ({ path: file.path, bytes: Uint8Array.from(file.bytes) }));
  assert.deepEqual(verifyPackageManifest(JSON.parse(JSON.stringify(manifest)), restored), manifest);
  verifyPackageFile(manifest.files[2], reference);
  assert.throws(() => verifyPackageFile(manifest.files[2], Buffer.from('# Reference\n')), /checksum/);
  restored[0].bytes[0] = 0;
  assert.throws(() => verifyPackageManifest(manifest, restored), /checksum/);
});

test('manifest digest changes with path, BOM, line endings, binary data and notice bytes', () => {
  const provenance = {
    source: 'hermes', canonicalId: 'hermes:text/example', repo: 'NousResearch/hermes-agent', commit,
    subdir: 'skills/text/example', resolvedVersion: null, artifactSha256: null, author: null,
    checkedLicense: 'MIT', noticePaths: ['LICENSE'], registryVerdict: null,
  };
  const original = [...packageFiles, { path: 'LICENSE', bytes: license }];
  const digest = files => buildPackageManifest(provenance, files).rawManifestSha256;
  assert.equal(digest(original), digest(original.toReversed()));
  for (const [index, replacement] of [
    [0, { path: 'SKILL.md', bytes: skill.subarray(3) }],
    [0, { path: 'SKILL.md', bytes: Buffer.from(skill.toString().replaceAll('\r\n', '\n')) }],
    [1, { path: 'references/renamed.md', bytes: reference }],
    [2, { path: 'assets/sample.bin', bytes: Buffer.from([0, 254, 128, 13, 10]) }],
    [3, { path: 'LICENSE', bytes: Buffer.from('SPDX-License-Identifier: MIT\n') }],
  ]) {
    assert.notEqual(digest(original.with(index, replacement)), digest(original));
  }
  assert.throws(() => digest(original.with(0, { path: 'SKILL.md', bytes: Buffer.of(255) })), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
  assert.throws(() => digest(original.slice(0, -1)), /notice/);
});

for (const [name, options, error] of [
  ['wrong publisher', { publisher: 'same-slug-other-owner' }, /owner/],
  ['wrong slug for owner', { detailsSlug: 'redirected-skill' }, /canonical slug/],
  ['removed version', { versionInfo: new Response(null, { status: 410 }) }, { status: 410 }],
  ['mismatched version metadata', { versionInfo: { version: '1.0.1' } }, /version/],
  ['old ZIP for changed file metadata', { versionInfo: { files: fileList(packageFiles).with(0, { path: 'SKILL.md', size: skill.length, sha256: 'f'.repeat(64) }) } }, /checksum/],
  ['incorrect upstream archive digest', { versionInfo: { zipSha256: 'f'.repeat(64) } }, /artifact checksum/],
  ['incorrect upstream archive digest header', {
    download: () => new Response(storedZip(packageFiles), { headers: { 'X-ClawHub-Artifact-Sha256': 'f'.repeat(64) } }),
  }, /artifact checksum/],
  ['absent file manifest', { versionInfo: { files: undefined } }, /missing its file list/],
  ['incomplete archive', { artifact: storedZip([packageFiles[0]]) }, /file list/],
  ['409 without falling back to an unscoped slug', { download: () => new Response(null, { status: 409 }) }, { status: 409 }],
  ['redirect outside the source allowlist', { download: () => Response.redirect('https://example.net/archive.zip') }, /HTTPS host policy/],
  ['redirect to HTTP on an allowed host', { download: () => Response.redirect('http://clawhub.ai/archive.zip') }, /HTTPS host policy/],
]) {
  test(`ClawHub rejects ${name}`, async () => {
    await assert.rejects(resolveSkillPackage(clawId, clawFixtures(options)), error);
  });
}

test('ClawHub retries bounded 429 responses and follows only validated redirects', async () => {
  const fixtures = clawFixtures({ download: () => {
    if (fixtures.urls.filter(url => url.includes('/download?')).length === 1) {
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    return Response.redirect('https://clawhub.ai/public/pinned.zip');
  } });
  const fetch = async (url, init) => url.pathname === '/public/pinned.zip'
    ? new Response(storedZip(packageFiles))
    : fixtures.fetch(url, init);
  await resolveSkillPackage(clawId, { fetch });
  assert.equal(fixtures.urls.filter(url => url.includes('/download?')).length, 2);

  const waiting = clawFixtures({ download: () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }) });
  await assert.rejects(resolveSkillPackage(clawId, { ...waiting, timeoutMs: 1000 }), { status: 429, retryAfterMs: 60_000 });
  assert.equal(waiting.urls.length, 3);
  const capped = clawFixtures({ download: () => new Response(null, { status: 429, headers: { 'Retry-After': '0' } }) });
  await assert.rejects(resolveSkillPackage(clawId, capped), { status: 429 });
  assert.equal(capped.urls.filter(url => url.includes('/download?')).length, 3);
});

test('source deadline covers a stalled body and response streaming enforces its byte limit', async t => {
  const keepAlive = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(keepAlive));
  const stalled = clawFixtures({ download: () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })) });
  await assert.rejects(resolveSkillPackage(clawId, { ...stalled, timeoutMs: 30 }), { name: 'TimeoutError' });
  const oversized = clawFixtures({ download: () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(PACKAGE_LIMITS.archiveBytes + 1)); controller.close(); },
  })) });
  await assert.rejects(resolveSkillPackage(clawId, oversized), /byte limit/);
});

for (const [name, files, error] of [
  ['traversal', [{ path: '../escape.md' }], /Invalid skill package path/],
  ['absolute path', [{ path: '/outside.md' }], /Invalid skill package path/],
  ['drive path', [{ path: 'C:/outside.md' }], /Invalid skill package path/],
  ['reserved Windows name', [{ path: 'docs/COM\u00b9.txt' }], /Invalid skill package path/],
  ['case collision in directory prefixes', [{ path: 'Docs/a.md' }, { path: 'docs/b.md' }], /Conflicting skill ZIP paths/],
  ['Unicode normalization collision', [{ path: 'café.md' }, { path: 'cafe\u0301.md' }], /Conflicting skill ZIP paths/],
  ['symlink', [{ path: 'link.md', mode: 0o120777 }], /link or special/],
  ['special file', [{ path: 'pipe', mode: 0o010600 }], /link or special/],
  ['conflicting local and central names', [{ path: 'safe.md', localPath: '../bad.md' }], /Conflicting ZIP headers/],
  ['invalid CRC', [{ path: 'reference.md', bytes: reference, checksum: 7 }], /checksum/],
  ['excessive expansion', [{ path: 'reference.md', bytes: Buffer.alloc(250_000), deflate: true }], /expansion/],
  ['nested self-extracting ZIP', [{ path: 'nested.bin', bytes: Buffer.concat([Buffer.from('MZ'), storedZip([packageFiles[0]])]) }], /self-extracting/],
]) {
  test(`ClawHub ZIP rejects ${name}`, async () => {
    const archive = storedZip([packageFiles[0], ...files]);
    await assert.rejects(resolveSkillPackage(clawId, clawFixtures({ artifact: archive })), error);
  });
}

test('ClawHub rejects corrupted ZIP and mismatched generated version metadata', async () => {
  const archive = storedZip(packageFiles);
  await assert.rejects(resolveSkillPackage(clawId, clawFixtures({ artifact: archive.subarray(0, -4) })));
  const wrongMeta = { path: wrapper.path, bytes: Buffer.from(JSON.stringify({ ownerId: 'publisher-id', slug, version: '0.9.0' })) };
  await assert.rejects(resolveSkillPackage(clawId, clawFixtures({ artifact: storedZip([...packageFiles, wrongMeta]) })), /ZIP metadata/);
});

test('ClawHub rejects generated ZIP metadata from a different publisher with the same slug and version', async () => {
  const wrongMeta = { ...wrapper, bytes: Buffer.from(JSON.stringify({ ownerId: 'other-publisher-id', slug, version })) };
  const artifact = storedZip([...packageFiles, wrongMeta]);
  await assert.rejects(resolveSkillPackage(clawId, clawFixtures({ artifact })), /ZIP metadata.*owner/);
});

test('skills.sh link binds the pinned directory and keeps a selected repository license', async () => {
  const fixtures = gitFixtures();
  const bundle = await resolveSkillPackage({ id: `https://skills.sh/${repo}/${slug}`, commit }, fixtures);
  assert.equal(bundle.manifest.canonicalId, gitId.id);
  assert.equal(bundle.manifest.commit, commit);
  assert.equal(bundle.manifest.subdir, directory);
  assert.equal(bundle.manifest.checkedLicense, 'MIT');
  assert.equal(bundle.manifest.resolvedVersion, version);
  assert.deepEqual(bundle.manifest.noticePaths, ['LICENSE']);
  assert.deepEqual(bundle.files.map(file => file.path), ['LICENSE', 'SKILL.md', 'assets/sample.bin', 'references/guide.md']);
  assert.deepEqual(bundle.files[0].bytes, license);
  assert.deepEqual(bundle.files[2].bytes, binary);
  assert.equal(fixtures.urls.length, 6);
});

test('skills.sh resolves a root skill with the matching declared name', async () => {
  const bundle = await resolveSkillPackage(gitId, gitFixtures({ folder: '.' }));
  assert.equal(bundle.manifest.subdir, '.');
  await assert.rejects(resolveSkillPackage({ id: `skills-sh:${repo}/different`, commit }, gitFixtures({ folder: '.' })), /Root skill name/);
});

test('Hermes resolves its optional tier at the exact official repository and commit', async () => {
  const id = 'hermes:optional/communication/one-three-one-rule';
  const folder = 'optional-skills/communication/one-three-one-rule';
  const bundle = await resolveSkillPackage({ id, commit }, gitFixtures({ repoName: 'NousResearch/hermes-agent', folder }));
  assert.equal(bundle.manifest.canonicalId, id);
  assert.equal(bundle.manifest.subdir, folder);
  assert.equal(bundle.manifest.artifactSha256, null);
  assert.equal(bundle.manifest.commit, commit);
});

for (const [name, options, error] of [
  ['different returned commit', { returnedCommit: 'c'.repeat(40) }, /commit does not match/],
  ['truncated recursive tree', { truncated: true }, /Incomplete/],
  ['wrong Git blob bytes', { corruptBlob: true }, /blob checksum/],
  ['symlink', { extra: [{ path: `${directory}/link.md`, bytes: reference, mode: '120000' }] }, /link, submodule or special/],
  ['case collision', { extra: [{ path: `${directory}/References/other.md`, bytes: reference }] }, /Conflicting skill package paths/],
  ['ambiguous listing slug', { extra: [{ path: 'also/example/SKILL.md', bytes: skill }] }, /uniquely resolve/],
]) {
  test(`pinned Git source rejects ${name}`, async () => {
    await assert.rejects(resolveSkillPackage(gitId, gitFixtures(options)), error);
  });
}

test('Git and ClawHub inputs require explicit compatible pins before networking', async () => {
  const fetch = () => assert.fail('invalid input must not fetch');
  await assert.rejects(resolveSkillPackage({ ...gitId, commit: 'main' }, { fetch }), /full commit SHA/);
  await assert.rejects(resolveSkillPackage({ ...clawId, version: 'latest' }, { fetch }), /semantic version/);
  await assert.rejects(resolveSkillPackage({ id: 'https://skills.sh.example.net/team/repo/example', commit }, { fetch }), /Invalid skills.sh/);
});

test('ClawHub GitHub handoff verifies its archive URL, pinned folder and independent content hash', async () => {
  const contentHash = sha256(Buffer.from(packageFiles.toSorted((a, b) => a.path.localeCompare(b.path))
    .map(({ path, bytes }) => `${path}\0${bytes.byteLength}\0${sha256(bytes)}`).join('\n')));
  const descriptor = {
    sourceRef: 'public-github', repo, commit, path: directory, contentHash,
    archiveUrl: `https://api.github.com/repos/${repo}/zipball/${commit}`,
  };
  const resolve = fields => {
    const git = gitFixtures();
    const artifact = Buffer.from(JSON.stringify({ ...descriptor, ...fields }));
    return resolveSkillPackage(clawId, clawFixtures({
      artifact, versionInfo: { license: 'MIT', files: null }, gitFetch: git.fetch,
    }));
  };
  const bundle = await resolve({});
  assert.equal(bundle.manifest.source, 'clawhub');
  assert.equal(bundle.manifest.commit, commit);
  assert.equal(bundle.manifest.artifactSha256, sha256(Buffer.from(JSON.stringify(descriptor))));
  assert.deepEqual(bundle.manifest.noticePaths, ['LICENSE']);
  await assert.rejects(resolve({ contentHash: 'f'.repeat(64) }), /content checksum/);
  await assert.rejects(resolve({ archiveUrl: `https://example.net/${commit}.zip` }), /archive URL/);
  await assert.rejects(resolve({ path: '../other' }), /Invalid skill package path/);
});

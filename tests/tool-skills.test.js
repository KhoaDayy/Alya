import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MessageType } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute } from '../dist/budget/pricing.js';
import { openDatabase } from '../dist/db/database.js';
import { createChatResponder } from '../dist/discord/chat-response.js';
import { createTurnSkills } from '../dist/discord/turn-skills.js';
import { loadSkillCatalog, validateSkillFrontmatter } from '../dist/skills/catalog.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';

test('skill requirements combine all-of and any-of against the tools granted for a turn', t => {
  const fixtures = mkdtempSync(join(tmpdir(), 'alya-skill-requirements-'));
  t.after(() => rmSync(fixtures, { recursive: true, force: true }));
  for (const [name, requirements] of [
    ['all', ['metadata:', "  requires_all: '[web_search, web_extract]'"]],
    ['any', ['metadata:', "  requires_any: '[web_search, web_extract]'"]],
    ['both', ['metadata:', "  requires_all: '[weather_forecast]'", "  requires_any: '[web_search, web_extract]'"]],
    ['legacy', ['requires_tool: image_generate']],
    ['legacy-lists', ['requires_all: [web_search]', 'requires_any: [image_generate, web_extract]']],
    ['mixed', ['requires_tool: weather_forecast', 'metadata:', "  requires_any: '[web_extract, web_search]'"]],
    ['plain', []],
    ['precedence', ['requires_tool: web_extract', 'metadata:', '  requires_tool: image_generate']],
  ]) {
    writeSkill(fixtures, name, [`name: ${name}`, 'description: Skill mẫu.', ...requirements]);
  }
  const catalog = loadSkillCatalog(pathToFileURL(fixtures + sep));
  for (const [tools, expected] of [
    [[], ['plain']],
    [['web_extract'], ['any', 'plain']],
    [['web_search', 'web_extract'], ['all', 'any', 'legacy-lists', 'plain']],
    [['weather_forecast'], ['plain']],
    [['web_search', 'weather_forecast'], ['any', 'both', 'mixed', 'plain']],
    [['web_search', 'weather_forecast', 'image_generate'], ['any', 'both', 'legacy', 'legacy-lists', 'mixed', 'plain', 'precedence']],
  ]) {
    assert.deepEqual(indexNames(createTurnSkills(new Set(tools), catalog).index), expected);
  }
});

test('malformed skill metadata excludes only the offending file', async t => {
  const fixtures = mkdtempSync(join(tmpdir(), 'alya-skill-invalid-'));
  t.after(() => rmSync(fixtures, { recursive: true, force: true }));
  for (const [name, requirements] of [
    ['broken-list', ['requires_all: [web_search, web_extract']],
    ['empty-list', ['requires_any: []']],
    ['empty-entry', ['metadata:', "  requires_any: '[web_search, ]'"]],
    ['empty-legacy', ['requires_tool: ']],
    ['scalar-any', ['requires_any: web_extract']],
    ['duplicate-field', ['requires_all: [web_search]', 'requires_all: [web_extract]']],
    ['typo-field', ['require_any: [web_search]']],
    ['bad-tool', ['requires_any: [../web_search]']],
    ['array-in-metadata', ['metadata:', '  requires_any: [web_search]']],
    ['invalid-metadata-with-legacy', ['requires_tool: web_extract', 'metadata:', '  requires_tool: ../web_search']],
  ]) {
    writeSkill(fixtures, name, [`name: ${name}`, 'description: Skill mẫu.', ...requirements]);
  }
  writeSkill(fixtures, 'wrong-name', ['name: other-skill', 'description: Skill mẫu.']);
  writeSkill(fixtures, 'missing-description', ['name: missing-description']);
  writeSkill(fixtures, 'bad_folder', ['name: bad_folder', 'description: Skill mẫu.']);
  writeSkill(fixtures, 'valid', ['name: valid', 'description: Skill mẫu.', 'requires_tool: web_extract']);

  const catalog = loadSkillCatalog(pathToFileURL(fixtures + sep));
  assert.deepEqual([...catalog.keys()], ['valid']);
  assert.equal(createTurnSkills(new Set(), catalog), undefined);
  const { index, tool } = createTurnSkills(new Set(['web_extract', 'web_search']), catalog);
  assert.deepEqual(indexNames(index), ['valid']);
  assert.equal(JSON.parse(await tool.execute('{"name":"valid"}')).content, 'Nội dung mẫu.');
});

test('every repository skill has valid Agent Skills frontmatter', () => {
  const root = new URL('../skills/', import.meta.url);
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || entry.name !== 'SKILL.md') continue;
    const name = basename(entry.parentPath);
    const file = join(entry.parentPath, entry.name);
    assert.doesNotThrow(() => validateSkillFrontmatter(name, readFileSync(file, 'utf8')), file);
  }
});

test('the catalog preserves a legacy one-line description with a colon and still checks tool requirements', async t => {
  const fixtures = mkdtempSync(join(tmpdir(), 'alya-skill-legacy-description-'));
  t.after(() => rmSync(fixtures, { recursive: true, force: true }));
  const fields = [
    'name: legacy-pdf',
    'description: PDF: extract tables',
    'requires_tool: web_extract',
    'requires_any: [web_search, image_generate]',
  ];
  writeSkill(fixtures, 'legacy-pdf', fields);
  writeSkill(fixtures, 'mixed-pdf', [
    'name: mixed-pdf',
    'description: PDF: extract tables',
    'metadata: { requires_tool: image_generate }',
  ]);
  assert.throws(() => validateSkillFrontmatter('legacy-pdf', skillMarkdown(fields)));

  const catalog = loadSkillCatalog(pathToFileURL(fixtures + sep));
  assert.deepEqual([...catalog.keys()], ['legacy-pdf']);
  assert.equal(createTurnSkills(new Set(['web_extract']), catalog), undefined);
  const { index, tool } = createTurnSkills(new Set(['web_extract', 'web_search']), catalog);
  assert.match(index, /^- legacy-pdf: PDF: extract tables$/m);
  assert.equal(JSON.parse(await tool.execute('{"name":"legacy-pdf"}')).description, 'PDF: extract tables');
});

test('skill directories and declared names are compared in Unicode NFKC form', async t => {
  const fixtures = mkdtempSync(join(tmpdir(), 'alya-skill-normalized-name-'));
  t.after(() => rmSync(fixtures, { recursive: true, force: true }));
  for (const [directory, declared] of [
    ['cafe\u0301-guide', 'café-guide'],
    ['café-model', 'cafe\u0301-model'],
    ['ｃａｆｅ-tips', 'cafe-tips'],
  ]) {
    const fields = [`name: ${declared}`, 'description: Skill mẫu.'];
    writeSkill(fixtures, directory, fields);
  }

  const catalog = loadSkillCatalog(pathToFileURL(fixtures + sep));
  assert.deepEqual([...catalog.keys()].sort(), ['cafe-tips', 'café-guide', 'café-model']);
  const { tool } = createTurnSkills(new Set(), catalog);
  const view = JSON.parse(await tool.execute(JSON.stringify({ name: 'café-guide' })));
  assert.equal(view.name, 'café-guide');
  assert.equal(view.content, 'Nội dung mẫu.');
  validateSkillFrontmatter('cafe\u0301-guide', skillMarkdown(['name: café-guide', 'description: Skill mẫu.']));
  validateSkillFrontmatter('café-model', skillMarkdown(['name: cafe\u0301-model', 'description: Skill mẫu.']));
});

test('the frontmatter validator accepts standard YAML and optional fields', () => {
  const name = 'đọc-tài-liệu';
  const markdown = skillMarkdown([
    `name: ${name}`,
    'description: >-',
    '  Đọc tài liệu.',
    '  Dùng khi người dùng gửi PDF.',
    'license: LICENSE.txt',
    `compatibility: ${'x'.repeat(500)}`,
    'allowed-tools: Read Bash(git:*)',
    'metadata: { source_version: "1.0", "42": example }',
  ]);
  validateSkillFrontmatter(name, markdown.replaceAll('\n', '\r\n'));
  const longestName = 'a'.repeat(64);
  validateSkillFrontmatter(longestName, skillMarkdown([`name: ${longestName}`, `description: ${'📝'.repeat(1024)}`]));
});

test('the frontmatter validator rejects invalid names, fields, lengths and types', () => {
  const name = 'test-skill';
  const description = 'description: Đọc tài liệu. Dùng khi người dùng gửi PDF.';
  const valid = [`name: ${name}`, description];
  for (const fields of [
    [description],
    ['name: test-skill'],
    ['name: \'\'', description],
    ['name: other-skill', description],
    [...valid, 'name: test-skill'],
    [...valid, 'requires_tool: web_search'],
    [...valid, 'source: example'],
    [...valid, 'license: [MIT]'],
    [...valid, 'allowed-tools: [Read, Bash]'],
    [...valid, 'compatibility: ""'],
    [...valid, `compatibility: ${'x'.repeat(501)}`],
    [...valid, 'metadata: []'],
    [...valid, 'metadata: { 42: example }'],
    [...valid, 'metadata: { source_version: 1.0 }'],
    [...valid, 'metadata: { requires_any: [web_search] }'],
    [...valid, 'metadata: { source: first, source: second }'],
    [`name: ${name}`, 'description: " "'],
    [`name: ${name}`, `description: ${'📝'.repeat(1025)}`],
    [`name: ${name}`, 'description: true'],
  ]) {
    assert.throws(() => validateSkillFrontmatter(name, skillMarkdown(fields)), fields.map(field => field.slice(0, 60)).join('\n'));
  }
  for (const invalidName of ['Uppercase', '-start', 'end-', 'two--hyphens', 'with_underscore', 'a'.repeat(65)]) {
    assert.throws(() => validateSkillFrontmatter(invalidName, skillMarkdown([`name: ${invalidName}`, description])), invalidName);
  }
  assert.throws(() => validateSkillFrontmatter(name, 'Nội dung mẫu.'));
});

test('the seven repository skills retain their visibility for every combination of relevant tools', () => {
  const toolNames = ['web_extract', 'web_search', 'image_generate', 'weather_forecast', 'recent_history'];
  for (let mask = 0; mask < 2 ** toolNames.length; mask++) {
    const tools = new Set(toolNames.filter((_, index) => mask & (1 << index)));
    const expected = ['dich'];
    if (tools.has('web_extract')) expected.push('doc-link');
    if (tools.has('image_generate')) expected.push('tao-anh');
    if (tools.has('weather_forecast')) expected.push('thoi-tiet');
    if (tools.has('recent_history')) expected.push('tong-ket-kenh');
    if (tools.has('web_extract') || tools.has('web_search')) expected.push('tra-arxiv');
    if (tools.has('web_search')) expected.push('tra-tin-moi');
    assert.deepEqual(indexNames(createTurnSkills(tools).index), expected, [...tools].join(', '));
  }
});

test('arXiv is indexed for either web tool, and skill_view accepts only the indexed names', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const fetchOnly = createTurnSkills(new Set(['web_extract']));
  const searchOnly = createTurnSkills(new Set(['web_search']));
  const noTools = createTurnSkills(new Set());
  assert.deepEqual(indexNames(fetchOnly.index), ['dich', 'doc-link', 'tra-arxiv']);
  assert.deepEqual(indexNames(searchOnly.index), ['dich', 'tra-arxiv', 'tra-tin-moi']);
  assert.deepEqual(indexNames(noTools.index), ['dich']);
  const parameters = fetchOnly.tool.definition.function.parameters;
  assert.deepEqual(parameters.properties.name.enum, indexNames(fetchOnly.index));
  assert.doesNotMatch(fetchOnly.index, /site:arxiv\.org/);

  for (const name of ['tao-anh', 'tra-tin-moi', 'unknown', 'Tra-Arxiv', '../tra-arxiv', 'tra-arxiv/SKILL.md', 'C:\\skills\\tra-arxiv']) {
    assert.ok(JSON.parse(await fetchOnly.tool.execute(JSON.stringify({ name }))).error, name);
  }
  assert.ok(JSON.parse(await fetchOnly.tool.execute('{"name":"tra-arxiv","path":"SKILL.md"}')).error);
  const arxiv = JSON.parse(await fetchOnly.tool.execute('{"name":"tra-arxiv"}'));
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(arxiv.name, 'tra-arxiv');
  assert.equal(arxiv.content, installedSkillBody('tra-arxiv'));
});

test('a direct translation request reads the installed SKILL.md without contacting ClawHub', async t => {
  const instructions = installedSkillBody('dich');
  const chat = mockChat(t, request => ({
    content: JSON.parse(request.messages[1].content).loadedSkill?.content === instructions
      ? 'Hẹn gặp lại vào ngày mai.'
      : 'Xem skill dịch tại https://clawhub.ai/ivangdavila/skills/translate',
  }));

  const reply = await chat.send('<@alya> Dịch sang tiếng Việt: See you tomorrow.');
  assert.equal(reply.content, 'Hẹn gặp lại vào ngày mai.');
  assert.equal(chat.requests.length, 1);
  assert.deepEqual(chat.externalRequests, []);
  assert.deepEqual(JSON.parse(chat.requests[0].messages[1].content).loadedSkill, { name: 'dich', content: instructions });
});

test('clear requests preload only the matching skill when its required tools are available', t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const tools = new Set(['web_extract', 'web_search', 'image_generate', 'weather_forecast', 'recent_history']);
  const available = createTurnSkills(tools);
  for (const [request, name] of [
    ['Dịch giúp tớ đoạn này.', 'dich'],
    ['Đọc nội dung https://example.com/huong-dan', 'doc-link'],
    ['Vẽ một con mèo đang ngủ.', 'tao-anh'],
    ['Xem thời tiết Hà Nội hôm nay.', 'thoi-tiet'],
    ['Tóm tắt tin nhắn trong kênh hôm nay.', 'tong-ket-kenh'],
    ['Tìm bài trên arXiv về thị giác máy tính.', 'tra-arxiv'],
    ['Tra tin mới hôm nay.', 'tra-tin-moi'],
    ['Hãy dùng skill `tra-arxiv`.', 'tra-arxiv'],
  ]) {
    assert.deepEqual(available.loadFor(request), { name, content: installedSkillBody(name) }, request);
  }
  assert.equal(available.loadFor('Dịch vụ này dùng thế nào?'), undefined);
  assert.equal(available.loadFor('Dùng skill không-tồn-tại.'), undefined);
  const chat = createTurnSkills(new Set());
  assert.equal(chat.loadFor('Dùng skill tao-anh.'), undefined);
  assert.equal(chat.loadFor('Vẽ một con mèo đang ngủ.'), undefined);
  assert.equal(fetch.mock.callCount(), 0);
});

test('adapted skill instructions map to Alya tools and omit unsupported upstream workflows', async () => {
  const cases = [
    {
      name: 'tra-arxiv',
      tools: ['web_extract', 'web_search'],
      request: 'Tìm bài trên arXiv về speculative decoding.',
      required: [/`web_extract`.*`urls`/, /`web_search`.*`site:arxiv\.org\/abs`.*`query`/,
        /chỉ có `web_extract`.*hỏi người dùng gửi liên kết arXiv/, /ghi rõ khi tóm tắt từ abstract/i],
      unsupported: /\b(?:download|reading list|saved papers|mark paper|mongodb|arxiv_tool\.py)\b|tải\s+(?:tệp\s+)?PDF/i,
    },
    {
      name: 'dich',
      tools: [],
      request: 'Dịch sang tiếng Việt: See you tomorrow.',
      required: [/dùng nội dung của tin đó/i, /trả bản dịch trực tiếp trong chat/i],
      unsupported: /Clawic|\.md\b|\b(?:translation memory|state the two assumptions|file writes?)\b|(?:đã ghi|đọc|lưu vào) (?:tệp|file)/i,
    },
    {
      name: 'tao-anh',
      tools: ['image_generate'],
      request: 'Vẽ một con mèo đang ngủ.',
      required: [/`image_generate` với duy nhất tham số `prompt`/, /gọi `image_generate` một lần/i],
      unsupported: /\b(?:width|height|model|seed|pollinations|gemini|flux)\b/i,
    },
    {
      name: 'thoi-tiet',
      tools: ['weather_forecast'],
      request: 'Xem thời tiết Hà Nội hôm nay.',
      required: [/`weather_forecast` với tham số `location`/, /chỉ gửi địa danh công khai/i],
      unsupported: /\b(?:curl|wget|exec)\b|`https?:\/\//i,
    },
  ];
  for (const { name, tools, request, required, unsupported } of cases) {
    const turn = createTurnSkills(new Set(tools));
    const preloaded = turn.loadFor(request);
    assert.deepEqual(preloaded, { name, content: installedSkillBody(name) });
    const viewed = JSON.parse(await turn.tool.execute(JSON.stringify({ name })));
    assert.equal(viewed.content, preloaded.content, name);
    assert.match(preloaded.content, /^## Cách dùng trong Alya\r?\n/, name);
    for (const rule of required) assert.match(preloaded.content, rule, name);
    assert.doesNotMatch(preloaded.content, unsupported, name);
  }
});

test('skill_view loads the adapted translation instructions in full for an indirect request', async t => {
  const instructions = installedSkillBody('dich');
  const chat = mockChat(t, [
    { tool_calls: [{ id: 'translate', type: 'function', function: { name: 'skill_view', arguments: '{"name":"dich"}' } }] },
    { content: 'Hẹn gặp lại vào ngày mai.' },
  ]);
  const reply = await chat.send('<@alya> Trong tiếng Việt người ta nói “See you tomorrow” thế nào?');
  assert.equal(reply.content, 'Hẹn gặp lại vào ngày mai.');
  assert.equal(chat.requests.length, 2);
  const [first, second] = chat.requests;
  const system = first.messages.find(message => message.role === 'system').content;
  assert.ok(indexNames(system).includes('dich'));
  assert.equal(JSON.parse(first.messages[1].content).loadedSkill, undefined);
  const results = second.messages.filter(message => message.role === 'tool');
  assert.equal(results.length, 1);
  assert.equal(results[0].tool_call_id, 'translate');
  const opened = JSON.parse(results[0].content).data;
  assert.equal(opened.name, 'dich');
  assert.equal(opened.content, instructions);
  assert.deepEqual(chat.externalRequests, []);
});

test('a greeting receives a direct reply without any tool call', async t => {
  const chat = mockChat(t, [{ content: 'Chào cậu!' }]);
  const reply = await chat.send('<@alya> Chào cậu!');
  assert.equal(reply.content, 'Chào cậu!');
  assert.equal(chat.requests.length, 1);
  const [request] = chat.requests;
  assert.ok(request.tools.some(tool => tool.function.name === 'skill_view'));
  assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
  assert.equal(JSON.parse(request.messages[1].content).loadedSkill, undefined);
  assert.deepEqual(chat.externalRequests, []);
});

function writeSkill(root, directory, metadata) {
  const folder = join(root, directory);
  mkdirSync(folder);
  writeFileSync(join(folder, 'SKILL.md'), skillMarkdown(metadata));
}

function skillMarkdown(fields) {
  return ['---', ...fields, '---', '', 'Nội dung mẫu.'].join('\n');
}

function indexNames(index) {
  return [...index.matchAll(/^- ([a-z0-9-]+): /gm)].map(match => match[1]);
}

function installedSkillBody(name) {
  const file = new URL(`../skills/${name}/SKILL.md`, import.meta.url);
  return readFileSync(file, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
}

function mockChat(t, modelMessages) {
  const requests = [];
  const externalRequests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).origin !== 'http://127.0.0.1') {
      externalRequests.push(String(url));
      throw new Error('Unexpected network request');
    }
    const request = JSON.parse(options.body);
    requests.push(request);
    return Response.json({
      model: 'tencent/Hy4-flash',
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: typeof modelMessages === 'function' ? modelMessages(request) : modelMessages[requests.length - 1] }],
    });
  });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const respond = createChatResponder({
    ledger: createUsageLedger(db),
    captionCache: createCaptionCache(db),
    router: { baseURL: 'http://127.0.0.1/v1', apiKey: 'test-key', chatModel: deepInfraChatRoute, visionEnabled: false },
    soul: 'Cậu là Alya. Xưng “tớ”.',
  });
  return {
    requests,
    externalRequests,
    async send(content) {
      const replies = [];
      await respond({
        content, id: '30', guildId: 'server', channelId: 'channel', type: MessageType.Default,
        createdTimestamp: Date.parse('2026-11-30T17:05:00Z'), author: { id: 'linh', username: 'Linh' },
        attachments: new Map(), channel: { messages: { fetch: async () => new Map() } },
        reply: async data => { replies.push(data); },
      }, 'alya', undefined, () => true);
      assert.equal(replies.length, 1);
      return replies[0];
    },
  };
}

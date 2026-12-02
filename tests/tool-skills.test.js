import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MessageType } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute } from '../dist/budget/pricing.js';
import { openDatabase } from '../dist/db/database.js';
import { createChatResponder } from '../dist/discord/chat-response.js';
import { createTurnSkills } from '../dist/discord/turn-skills.js';
import { loadSkillCatalog } from '../dist/skills/catalog.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';

test('skill requirements combine all-of and any-of against the tools granted for a turn', t => {
  const fixtures = mkdtempSync(join(tmpdir(), 'alya-skill-requirements-'));
  t.after(() => rmSync(fixtures, { recursive: true, force: true }));
  for (const [name, requirements] of [
    ['all', ['requires_all: [web_search, web_extract]']],
    ['any', ['requires_any: [web_search, web_extract]']],
    ['both', ['requires_all: [weather_forecast]', 'requires_any: [web_search, web_extract]']],
    ['legacy', ['requires_tool: image_generate']],
    ['plain', []],
  ]) {
    writeSkill(fixtures, name, [`name: ${name}`, 'description: Skill mẫu.', ...requirements]);
  }
  const catalog = loadSkillCatalog(pathToFileURL(fixtures + sep));
  for (const [tools, expected] of [
    [[], ['plain']],
    [['web_extract'], ['any', 'plain']],
    [['web_search', 'web_extract'], ['all', 'any', 'plain']],
    [['weather_forecast'], ['plain']],
    [['web_search', 'weather_forecast', 'image_generate'], ['any', 'both', 'legacy', 'plain']],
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
    ['empty-entry', ['requires_any: [web_search, ]']],
    ['empty-legacy', ['requires_tool: ']],
    ['scalar-any', ['requires_any: web_extract']],
    ['duplicate-field', ['requires_all: [web_search]', 'requires_all: [web_extract]']],
    ['typo-field', ['require_any: [web_search]']],
    ['bad-tool', ['requires_any: [../web_search]']],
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

test('arXiv is indexed for either web tool, and skill_view accepts only the indexed names', async () => {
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
  assert.equal(arxiv.name, 'tra-arxiv');
  assert.match(arxiv.content, /có `web_extract`.*đọc đúng URL người dùng gửi/);
  assert.match(arxiv.content, /dùng `web_search` với `site:arxiv\.org\/abs` nếu công cụ có sẵn/);
  assert.match(arxiv.content, /chỉ có `web_extract` và tin hiện tại thiếu URL, hỏi người dùng gửi liên kết arXiv/);
});

test('a translation turn opens dich and receives only its instructions', async t => {
  const chat = mockChat(t, [
    { tool_calls: [{ id: 'translate', type: 'function', function: { name: 'skill_view', arguments: '{"name":"dich"}' } }] },
    { content: 'Hẹn gặp lại vào ngày mai.' },
  ]);
  const reply = await chat.send('<@alya> Dịch sang tiếng Việt: See you tomorrow.');
  assert.equal(reply.content, 'Hẹn gặp lại vào ngày mai.');
  assert.equal(chat.requests.length, 2);
  const [first, second] = chat.requests;
  const system = first.messages.find(message => message.role === 'system').content;
  assert.ok(indexNames(system).includes('dich'));
  const results = second.messages.filter(message => message.role === 'tool');
  assert.equal(results.length, 1);
  assert.equal(results[0].tool_call_id, 'translate');
  const opened = JSON.parse(results[0].content).data;
  assert.equal(opened.name, 'dich');
  assert.match(opened.content, /Giữ nghĩa, sắc thái/);
  assert.ok(!system.includes(opened.content));
});

test('a greeting receives a direct reply without any tool call', async t => {
  const chat = mockChat(t, [{ content: 'Chào cậu!' }]);
  const reply = await chat.send('<@alya> Chào cậu!');
  assert.equal(reply.content, 'Chào cậu!');
  assert.equal(chat.requests.length, 1);
  const [request] = chat.requests;
  assert.ok(request.tools.some(tool => tool.function.name === 'skill_view'));
  assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
});

function writeSkill(root, directory, metadata) {
  const folder = join(root, directory);
  mkdirSync(folder);
  writeFileSync(join(folder, 'SKILL.md'), ['---', ...metadata, '---', '', 'Nội dung mẫu.'].join('\n'));
}

function indexNames(index) {
  return [...index.matchAll(/^- ([a-z0-9-]+): /gm)].map(match => match[1]);
}

function mockChat(t, modelMessages) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({
      model: 'tencent/Hy4-flash',
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: modelMessages[requests.length - 1] }],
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

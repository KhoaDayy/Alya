import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Events } from 'discord.js';
import { registerChat } from '../dist/discord/chat.js';
import { createChatResponder } from '../dist/discord/chat-response.js';
import { skillChoices } from '../dist/discord/skill-command.js';
import { asksForRawOutput, renderStructuredReply } from '../dist/discord/structured-reply.js';
import { createTurnSkills } from '../dist/discord/turn-skills.js';
import { skillIndexDescription } from '../dist/skills/catalog.js';
import { openStoredSkills } from '../dist/skills/external-store.js';
import { isSkillVisible, skillConditions } from '../dist/skills/library.js';
import { buildPackageManifest } from '../dist/skills/package-manifest.js';
import { openSkillStore } from '../dist/skills/store.js';

const scope = { guildId: 'guild', channelId: 'channel', userId: 'user' };
const route = { status: 'ok', needsWeb: false, wantsImage: false, uncertain: false, canSearchHistory: true };
const call = (id, name, args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const tools = request => (request.tools ?? []).map(tool => tool.function.name).sort();
const result = (request, id) => JSON.parse(request.messages.find(message => message.tool_call_id === id).content);
const failure = 'Tớ chưa mở được skill hoặc chưa xác minh được kết quả công cụ cho yêu cầu này.';

function skill({ name, category = 'general', description = `Skill ${name}.`, frontmatter = '', body = `Làm theo ${name}.`, files = {}, digest }) {
  const markdown = `---\nname: ${name}\ndescription: ${description}\n${frontmatter}---\n${body}\n`;
  return {
    name, category, description, digest, files: Object.keys(files).sort(),
    read: path => path === 'SKILL.md' ? markdown : files[path],
  };
}
const library = (...skills) => ({ list: () => skills });

const summarize = skill({
  name: 'summarize', category: 'research', description: 'Tóm tắt đoạn văn hoặc URL công khai.',
  body: 'Đọc URL bằng web_extract rồi tóm tắt.', files: { 'references/style.md': '# Văn phong\nNgắn gọn.' }, digest: 'a'.repeat(64),
});
const translate = skill({
  name: 'translate-agent', category: 'translation', description: 'Dịch văn bản.',
  body: 'Trả JSON: {"status":"ok","action":"translate","result":{"translated_text":"..."}}',
});
const decide = skill({ name: 'one-three-one-rule', category: 'communication', description: 'Cân nhắc ba phương án.' });

function chat(t, skills, steps, fetchPage = () => assert.fail('unexpected web fetch')) {
  const router = { baseURL: 'https://router.invalid/v1', apiKey: 'fixture', chatModel: 'fixture', visionEnabled: false };
  const requests = [];
  const events = [];
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(String(input), `${router.baseURL}/chat/completions`);
    const request = JSON.parse(options.body);
    requests.push(request);
    const step = steps[requests.length - 1];
    assert.ok(step, 'unexpected model request');
    return Response.json({ choices: [{ message: typeof step === 'function' ? step(request) : step }] });
  });
  const respond = createChatResponder({
    ledger: { reserveChat: () => ({ status: 'reserved', id: 1 }), settleChat: () => 'settled' },
    router, soul: 'Alya', captionCache: {}, skills,
    trace: { record: (_, event) => events.push(event) },
    guard: { route: async () => route, screen: async () => 'safe' },
    routerTools: { canFetch: true, async fetch(link) { fetched.push(link); return fetchPage(link); } },
  });
  const author = { id: scope.userId, username: 'An' };
  const channel = { isThread: () => false, messages: { fetch: async () => new Map() } };
  return {
    requests, events, fetched,
    async send(text, request, parentText) {
      const replies = [];
      const base = id => ({ ...scope, id, author, channel, attachments: new Map(), createdTimestamp: Date.parse('2026-12-01T16:00:00Z') });
      await respond({
        ...base('30'), content: `<@alya> ${text}`,
        async reply(reply) { replies.push(reply); return {}; },
      }, 'alya', parentText ? { ...base('29'), content: parentText } : undefined, () => true, request);
      assert.equal(replies.length, 1);
      return replies[0].content;
    },
  };
}

test('the prompt lists every enabled skill by category without filtering by the request', async t => {
  const session = chat(t, library(summarize, translate, decide), [request => {
    const system = request.messages[0].content;
    assert.match(system, /<available_skills>\ncommunication:\n- one-three-one-rule: Cân nhắc ba phương án\.\nresearch:\n- summarize: /);
    assert.match(system, /translation:\n- translate-agent: Dịch văn bản\./);
    assert.match(system, /Có thể nạp nhiều skill trong một lượt/);
    assert.ok(tools(request).includes('skills_list') && tools(request).includes('skill_view'));
    return { content: 'Chào cậu!' };
  }]);
  assert.equal(await session.send('Chào Alya'), 'Chào cậu!');
});

test('an X link: opening a skill keeps web_extract callable and the answer is delivered', async t => {
  const link = 'https://x.com/alya/status/1234567890';
  let offered;
  const session = chat(t, library(summarize, translate), [
    request => {
      offered = tools(request);
      assert.ok(offered.includes('web_extract'));
      return { tool_calls: [call('open', 'skill_view', { name: 'summarize' })] };
    },
    request => {
      assert.deepEqual(tools(request), offered, 'loading a skill must not change the offered tools');
      const opened = result(request, 'open');
      assert.equal(opened.status, 'ok');
      assert.match(opened.data.content, /Đọc URL bằng web_extract/);
      assert.deepEqual(opened.data.linked_files, { references: ['references/style.md'] });
      return { tool_calls: [call('read', 'web_extract', { urls: [link] })] };
    },
    request => {
      assert.equal(result(request, 'read').status, 'ok');
      return { content: 'Bài viết nói Alya vừa ra bản mới [S1].' };
    },
  ], url => ({ status: 'ok', value: { url, title: 'Bài trên X', content: 'Alya vừa ra bản mới.' } }));
  const reply = await session.send(`đọc bài này giúp tôi ${link}`);
  assert.equal(reply, `Bài viết nói Alya vừa ra bản mới [Bài trên X](${link}).`);
  assert.notEqual(reply, failure);
  assert.deepEqual(session.fetched, [link]);
  assert.deepEqual(session.events.filter(event => event.toolName === 'skill_view').map(event => event.skillDigest), ['a'.repeat(64)]);
});

test('a failed read after opening a skill delivers the model explanation instead of the skill gate', async t => {
  const link = 'https://x.com/alya/status/1234567890';
  const answer = 'Tớ chưa đọc được bài trên X. Cậu dán nội dung bài giúp tớ nhé.';
  const session = chat(t, library(summarize), [
    { tool_calls: [call('open', 'skill_view', { name: 'summarize' }), call('read', 'web_extract', { urls: [link] })] },
    request => {
      assert.equal(result(request, 'open').status, 'ok');
      assert.equal(result(request, 'read').status, 'error');
      return { content: answer };
    },
  ], () => { throw new Error('blocked'); });
  const reply = await session.send(`đọc bài này giúp tôi ${link}`);
  assert.notEqual(reply, failure);
  assert.equal(reply, answer);
});

test('a failed read in a skill turn can still ask the user for the source text', async t => {
  const link = 'https://example.org/video';
  const question = 'Trang trả 403. Cậu có thể dán phần nội dung cần tóm tắt không?';
  const session = chat(t, library(summarize), [
    { tool_calls: [call('open', 'skill_view', { name: 'summarize' })] },
    { tool_calls: [call('read', 'web_extract', { urls: [link] })] },
    request => {
      assert.equal(result(request, 'read').status, 'error');
      return { tool_calls: [call('ask', 'clarify', { question })] };
    },
  ], () => ({ status: 'unavailable', failure: { code: 'unavailable', message: 'HTTP 403' } }));
  assert.equal(await session.send(`Tóm tắt lời thoại ${link}`), question);
  assert.deepEqual(session.fetched, [link]);
});

test('index descriptions count Vietnamese combining marks and never split a grapheme', () => {
  const cluster = 'ạ́';
  assert.equal(skillIndexDescription(cluster.repeat(30)), `${cluster.repeat(19)}…`);
  assert.equal(skillIndexDescription(`${'a'.repeat(55)} chữ sau`), `${'a'.repeat(55)} chữ…`);
  assert.equal(skillIndexDescription(['Ghi chú', '`đã duyệt`'].join(String.fromCharCode(10))), 'Ghi chú đã duyệt');
  assert.equal(skillIndexDescription(`${'b'.repeat(150)} cuối câu dài`, 160), `${'b'.repeat(150)} cuối câu…`);
});

test('several skills load in one turn and skill_view reads a linked file', async t => {
  const session = chat(t, library(summarize, decide), [
    { tool_calls: [call('a', 'skill_view', { name: 'summarize' }), call('b', 'skill_view', { name: 'one-three-one-rule' })] },
    request => {
      assert.equal(result(request, 'a').status, 'ok');
      assert.equal(result(request, 'b').data.name, 'one-three-one-rule');
      return { tool_calls: [
        call('ref', 'skill_view', { name: 'summarize', file_path: 'references/style.md' }),
        call('bad', 'skill_view', { name: 'summarize', file_path: '../secret.md' }),
      ] };
    },
    request => {
      assert.deepEqual(result(request, 'ref').data, { name: 'summarize', file_path: 'references/style.md', content: '# Văn phong\nNgắn gọn.' });
      assert.equal(result(request, 'bad').code, 'invalid_args');
      return { content: 'Xong.' };
    },
  ]);
  assert.equal(await session.send('Tóm tắt rồi cân nhắc giúp tớ'), 'Xong.');
});

const translatePayload = '{"status":"ok","action":"translate","source_lang":"en","target_lang":"vi",' +
  '"result":{"translated_text":"Xin chào cả nhà!\\nHôm nay trời đẹp.\\n\\n- Mục một\\n- Mục hai"},' +
  '"meta":{"skill":"translate-agent","version":"1.0.0","chars":42}}';

test('a translate-agent JSON contract reaches Discord as the translated text', async t => {
  const session = chat(t, library(translate), [
    { tool_calls: [call('open', 'skill_view', { name: 'translate-agent' })] },
    { content: translatePayload },
  ]);
  assert.equal(await session.send('Dịch sang tiếng Việt: Hello everyone!\nThe weather is nice today.'),
    'Xin chào cả nhà!\nHôm nay trời đẹp.\n\n- Mục một\n- Mục hai');
});

test('a structured translation keeps requested fields beside the answer', async t => {
  const session = chat(t, library(translate), [
    { tool_calls: [call('open', 'skill_view', { name: 'translate-agent' })] },
    { content: JSON.stringify({ status: 'ok', result: {
      translated_text: 'Xin chào!', alternatives: ['Chào bạn!'], debug: 'internal detail',
    }, explanation: 'Lời chào thân mật.', meta: { usage: 42 } }) },
  ]);
  const reply = await session.send('Dịch “Hello!” kèm một cách nói khác và giải thích.');
  assert.match(reply, /^Xin chào!\n/);
  assert.match(reply, /alternatives:[\s\S]*Chào bạn!/);
  assert.match(reply, /explanation: Lời chào thân mật\./);
  assert.doesNotMatch(reply, /translated text|internal detail|status|usage/);
});

test('a user who asks for JSON keeps the raw reply', async t => {
  const session = chat(t, library(translate), [
    { tool_calls: [call('open', 'skill_view', { name: 'translate-agent' })] },
    { content: translatePayload },
  ]);
  assert.equal(await session.send('Dịch câu này và trả về JSON: Hello'), translatePayload);
});

test('a turn without a loaded skill keeps a JSON-only reply as written', async t => {
  const example = ['```json', '{"content":"Xin chào","embeds":[{"title":"Ví dụ"}]}', '```'].join(String.fromCharCode(10));
  const session = chat(t, library(translate), [{ content: example }]);
  assert.equal(await session.send('cho tớ ví dụ body webhook Discord'), example);
});

test('a link in the replied message can be read in a skill turn', async t => {
  const link = 'https://example.org/article';
  const parent = `Bài viết về thời gian tải: ${link}`;
  const session = chat(t, library(summarize), [
    request => {
      assert.deepEqual(JSON.parse(request.messages[1].content).replyChain, ['29']);
      return { tool_calls: [call('open', 'skill_view', { name: 'summarize' })] };
    },
    { tool_calls: [call('read', 'web_extract', { urls: [link, 'https://example.net/unverified'] })] },
    request => {
      const read = result(request, 'read');
      assert.equal(read.status, 'partial');
      assert.equal(read.issues[0].code, 'denied');
      return { content: 'Bản thử nghiệm giảm thời gian tải [S1].' };
    },
  ], url => ({ status: 'ok', value: { url, title: 'Đo thời gian tải', content: 'Thời gian tải giảm.' } }));
  assert.equal(await session.send('Tóm tắt', undefined, parent), `Bản thử nghiệm giảm thời gian tải [Đo thời gian tải](${link}).`);
  assert.deepEqual(session.fetched, [link]);
});

test('a linked file that cannot be read as text returns unavailable', async () => {
  const base = skill({ name: 'binary-files' });
  const binary = { ...base, files: ['assets/logo.png'], read: path => path === 'SKILL.md' ? base.read('SKILL.md') : undefined };
  const turn = createTurnSkills({ library: library(binary), toolAvailable: () => true, platform: 'linux' });
  const view = turn.tools.find(tool => tool.definition.function.name === 'skill_view');
  assert.equal(JSON.parse(await view.execute(JSON.stringify({ name: 'binary-files', file_path: 'assets/logo.png' }))).code, 'unavailable');
  assert.deepEqual(turn.loaded(), new Set());
});

test('structured replies render as chat text and other replies stay unchanged', () => {
  assert.equal(renderStructuredReply('```json\n{"status":"ok","result":{"summary":"Ngắn gọn."}}\n```'), 'Ngắn gọn.');
  assert.equal(renderStructuredReply('{"status":"error","error":{"code":"bad_input","message":"Thiếu đoạn gốc."}}'), 'Thiếu đoạn gốc.');
  assert.equal(renderStructuredReply('{"status":"ok","items":["Một","Hai"],"owner":"An"}'), '- items:\n  - Một\n  - Hai\n- owner: An');
  for (const text of ['Chào {cậu}', '[1, 2]', 'Kết quả: {"a":1}', '{not json}']) assert.equal(renderStructuredReply(text), text);
  assert.ok(asksForRawOutput('cho tớ bản raw'));
  assert.ok(asksForRawOutput('trả dữ liệu thô'));
  assert.ok(!asksForRawOutput('dịch nguyên văn giúp tớ'));
});

test('/skill preloads the named skill as a completed skill_view before the model starts', async t => {
  const session = chat(t, library(summarize, translate), [request => {
    const [, , assistant, tool] = request.messages;
    assert.equal(assistant.role, 'assistant');
    assert.deepEqual(assistant.tool_calls.map(item => [item.function.name, JSON.parse(item.function.arguments)]),
      [['skill_view', { name: 'translate-agent' }]]);
    assert.equal(tool.tool_call_id, assistant.tool_calls[0].id);
    assert.match(JSON.parse(tool.content).data.content, /translated_text/);
    return { content: 'Bản dịch: Xin chào.' };
  }]);
  assert.equal(await session.send('Hello', { skills: ['translate-agent'] }), 'Bản dịch: Xin chào.');
});

test('/skill reports an unavailable selection before calling the model', async t => {
  const needsTerminal = skill({ name: 'shell', frontmatter: 'metadata:\n  hermes:\n    requires_toolsets: [terminal]\n' });
  const session = chat(t, library(summarize, needsTerminal), []);
  const missing = await session.send('Chạy lệnh.', { skills: ['shell'] });
  assert.match(missing, /Skill đã chọn không dùng được/);
  assert.deepEqual(session.requests, []);
});

test('Hermes conditions hide skills by platform, required tools and fallback tools', async () => {
  const available = new Set(['web_search', 'web_extract', 'clarify']);
  const has = name => available.has(name);
  const visible = frontmatter => isSkillVisible(skillConditions(`---\nname: x\ndescription: y\n${frontmatter}---\nBody\n`), has, 'linux');
  assert.ok(visible(''));
  assert.ok(visible('platforms: [linux, macos]\n'));
  assert.ok(!visible('platforms: [macos]\n'));
  assert.ok(visible('metadata:\n  hermes:\n    requires_toolsets: [web]\n'));
  assert.ok(!visible('metadata:\n  hermes:\n    requires_toolsets: [terminal]\n'));
  assert.ok(visible('metadata:\n  hermes:\n    requires_tools: [web_extract]\n'));
  assert.ok(!visible('metadata:\n  hermes:\n    requires_tools: [image_generate]\n'));
  assert.ok(!visible('metadata:\n  hermes:\n    fallback_for_toolsets: [web]\n'));
  assert.ok(visible('metadata:\n  hermes:\n    fallback_for_toolsets: [browser]\n'));
  assert.ok(!visible('metadata:\n  hermes:\n    requires_toolsets: [constructor]\n'));
  assert.ok(visible('metadata:\n  hermes:\n    fallback_for_toolsets: [__proto__, toString]\n'));
  assert.ok(!visible('metadata:\n  hermes:\n    fallback_for_tools: [web_search]\n'));

  const fallback = skill({ name: 'curl-search', frontmatter: 'metadata:\n  hermes:\n    fallback_for_tools: [web_search]\n' });
  const turn = createTurnSkills({ library: library(summarize, fallback), toolAvailable: has, platform: 'linux' });
  assert.deepEqual(turn.names, ['summarize']);
  const list = await turn.tools.find(tool => tool.definition.function.name === 'skills_list').execute('{}');
  assert.deepEqual(JSON.parse(list).data.skills.map(entry => entry.name), ['summarize']);
  assert.equal(createTurnSkills({ library: library(fallback), toolAvailable: has, platform: 'linux' }), undefined);
});

test('/skill autocomplete ranks name prefixes before description matches', () => {
  const skills = library(summarize, translate, decide);
  assert.deepEqual(skillChoices(skills, 'tr').map(choice => choice.value), ['translate-agent']);
  assert.deepEqual(skillChoices(skills, 'phương án').map(choice => choice.value), ['one-three-one-rule']);
  assert.equal(skillChoices(skills, '').length, 3);
  assert.ok(skillChoices(skills, '').every(choice => choice.name.length <= 100));
  assert.deepEqual(skillChoices(undefined, 'x'), []);
});

test('/skill keeps raw options private and validates fallback eligibility in the turn', async t => {
  const fallback = skill({ name: 'image-fallback', frontmatter: 'metadata:\n  hermes:\n    fallback_for_tools: [image_generate]\n' });
  for (const [status, name] of [['blocked', summarize.name], ['ok', fallback.name], ['ok', 'Raw invalid skill fixture']]) {
    await t.test(name, async t => {
      const client = new EventEmitter();
      client.user = { id: 'alya' };
      const request = 'Private slash request fixture';
      const published = [];
      const screened = [];
      const blocked = [];
      const available = status === 'ok' && name === fallback.name;
      const fetch = t.mock.method(globalThis, 'fetch', async (_, options) => {
        assert.match(options.body, /Private slash request fixture/);
        const modelRequest = JSON.parse(options.body);
        assert.ok(!tools(modelRequest).includes('image_generate'));
        assert.equal(result(modelRequest, 'skill-preload-1').data.name, fallback.name);
        return Response.json({ choices: [{ message: { content: 'Safe skill answer' } }] });
      });
      const stop = registerChat(client, {
        allowedGuildIds: new Set([scope.guildId]), channels: { has: () => true },
        ledger: { reserveChat: () => ({ status: 'reserved', id: 1 }), settleChat: () => 'settled' },
        router: { baseURL: 'https://router.invalid/v1', apiKey: 'fixture', chatModel: 'fixture', visionEnabled: false },
        captionCache: {}, soul: 'Alya', skills: library(summarize, fallback), onBlocked: event => blocked.push(event.stage),
        routerTools: { canGenerate: true },
        guard: { route: async ({ message }) => { screened.push(message); return { ...route, status }; }, screen: async () => 'safe' },
      });
      t.after(stop);
      const inGuild = () => true;
      if (available) {
        const choices = [];
        await client.listeners(Events.InteractionCreate)[0]({
          ...scope, inGuild, commandName: 'skill', isAutocomplete: () => true,
          options: { getFocused: () => fallback.name },
          async respond(entries) { choices.push(...entries); },
        });
        assert.deepEqual(choices.map(choice => choice.value), [fallback.name]);
      }
      const anchor = {
        ...scope, id: '31', inGuild, createdTimestamp: Date.now(), attachments: new Map(),
        guild: { members: { fetch: async () => ({ displayName: 'An' }) } },
        channel: { isThread: () => false, messages: { fetch: async () => new Map() } },
        async reply(payload) { published.push(payload.content); return {}; },
      };
      await client.listeners(Events.InteractionCreate)[0]({
        ...scope, id: '30', inGuild, commandName: 'skill', user: { id: scope.userId, username: 'An' },
        isAutocomplete: () => false, isChatInputCommand: () => true,
        options: { getString: field => field === 'name' ? name : request },
        async deferReply() {},
        async editReply(payload) { published.push(payload.content); return anchor; },
      });
      await stop();
      assert.deepEqual(screened, [request]);
      assert.equal(published[0], '/skill');
      assert.equal(published.length, 2);
      assert.ok(published.every(content => !content.includes(request)));
      assert.deepEqual(blocked, status === 'blocked' ? ['input'] : []);
      assert.equal(fetch.mock.callCount(), available ? 1 : 0);
      if (available) assert.equal(published[1], 'Safe skill answer');
      if (status === 'ok' && !available) assert.equal(published[1], 'Skill đã chọn không dùng được trong lượt này.');
    });
  }
});

test('Hermes platform aliases agree on Windows and macOS', () => {
  for (const aliases of [['windows', 'win32'], ['macos', 'darwin', 'mac']]) {
    for (const declared of aliases) {
      const entry = skill({ name: 'fixture', frontmatter: `platforms: [${declared}]\n` }).read('SKILL.md');
      const conditions = skillConditions(entry);
      for (const host of aliases) assert.ok(isSkillVisible(conditions, () => true, host), `${declared} on ${host}`);
      assert.equal(isSkillVisible(conditions, () => true, 'linux'), false);
    }
  }
});

test('installed aliases keep packages with the same upstream name independently addressable', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'alya-skill-library-'));
  const path = join(directory, 'skills.sqlite');
  const store = openSkillStore(path);
  let skills;
  t.after(() => {
    skills?.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const [name, category, description] of [
    ['alpha', 'research', 'So sánh kết quả từ nhiều bài nghiên cứu.'],
    ['beta', 'translation', 'Dịch thư tiếng Anh sang tiếng Việt.'],
  ]) {
    const files = [
      { path: 'SKILL.md', bytes: Buffer.from(`---\nname: shared\ndescription: ${description}\n---\nBody ${name}\n`) },
      { path: 'references/notes.md', bytes: Buffer.from('Ghi chú') },
    ];
    const manifest = buildPackageManifest({
      source: 'clawhub', canonicalId: `clawhub:${name}/shared`, resolvedVersion: '1.0.0', repo: null, commit: null,
      subdir: null, artifactSha256: '1'.repeat(64), author: 'Fixture', checkedLicense: 'MIT', noticePaths: [], registryVerdict: 'clean',
    }, files);
    const operator = { alias: name, category, intentProfile: `profile-${name}`, allowedCapabilities: [] };
    const change = store.beginChange('install', manifest.canonicalId);
    assert.equal(store.stage(change, { manifest, files }, operator).status, 'staged');
    store.activate('install', manifest.canonicalId, manifest.resolvedVersion, manifest.rawManifestSha256, operator);
  }
  skills = await openStoredSkills({ path });
  const listed = skills.list();
  assert.deepEqual(listed.map(({ name, category, description, files }) => ({ name, category, description, files })), [
    { name: 'alpha', category: 'research', description: 'So sánh kết quả từ nhiều bài nghiên cứu.', files: ['references/notes.md'] },
    { name: 'beta', category: 'translation', description: 'Dịch thư tiếng Anh sang tiếng Việt.', files: ['references/notes.md'] },
  ]);
  assert.equal(listed[0].read('references/notes.md'), 'Ghi chú');
  assert.match(listed[1].read('SKILL.md'), /Body beta/);
  assert.deepEqual(skillChoices(skills, '').map(choice => choice.value), ['alpha', 'beta']);
  const turn = createTurnSkills({ library: skills, toolAvailable: () => true });
  const view = turn.tools.find(tool => tool.definition.function.name === 'skill_view');
  for (const name of ['alpha', 'beta']) {
    const result = JSON.parse(await view.execute(JSON.stringify({ name })));
    assert.match(result.data.content, new RegExp(`Body ${name}`));
  }
  const discovery = chat(t, skills, [
    request => {
      assert.match(request.messages[0].content, /skills_list với include_descriptions=true/);
      assert.doesNotMatch(request.messages[0].content, /So sánh kết quả/);
      return { tool_calls: [call('discover', 'skills_list', { category: 'research', include_descriptions: true })] };
    },
    request => {
      assert.deepEqual(result(request, 'discover').data.skills, [
        { name: 'alpha', category: 'research', description: 'So sánh kết quả từ nhiều bài nghiên cứu.' },
      ]);
      return { content: 'Skill alpha phù hợp.' };
    },
  ]);
  assert.equal(await discovery.send('Có skill nào đối chiếu kết quả giữa nhiều bài báo khoa học không?'), 'Skill alpha phù hợp.');
  store.remove('clawhub:alpha/shared', false);
  store.remove('clawhub:beta/shared', true);
  assert.equal(listed[0].read('references/notes.md'), undefined);
  assert.equal(listed[1].read('SKILL.md'), undefined);
  assert.equal(await openStoredSkills({ path: join(directory, 'missing.sqlite') }), undefined);
});

test('a corrupt skill store warns and leaves skills off', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'alya-skill-corrupt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'skills.sqlite');
  writeFileSync(path, 'not a database');
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  assert.equal(await openStoredSkills({ path }), undefined);
  assert.deepEqual(warnings, ['Không mở được kho skill ở chế độ chỉ đọc.']);
});

test('only disclosed hub descriptions, bodies and linked files taint a turn', async () => {
  const hub = { ...skill({ name: 'hub-skill' }), source: 'hub' };
  const bundled = { ...skill({ name: 'bundled-skill', category: 'bundled' }), source: 'bundled' };
  const turn = () => createTurnSkills({ library: library(hub, bundled, { ...summarize, source: 'hub' }), toolAvailable: () => true });
  const current = turn();
  const tool = name => current.tools.find(entry => entry.definition.function.name === name);
  const listed = JSON.parse(await tool('skills_list').execute('{}')).data.skills;
  assert.equal(listed.find(skill => skill.name === bundled.name).description, bundled.description);
  assert.match(current.index, /bundled-skill: Skill bundled-skill\./);
  await tool('skills_list').execute(JSON.stringify({ category: bundled.category, include_descriptions: true }));
  await tool('skill_view').execute(JSON.stringify({ name: 'bundled-skill' }));
  assert.equal(current.tainted(), false);
  await tool('skill_view').execute(JSON.stringify({ name: 'summarize', file_path: 'references/style.md' }));
  assert.equal(current.tainted(), true);
  const preloaded = turn();
  preloaded.preload(['hub-skill']);
  assert.equal(preloaded.tainted(), true);
  const discovery = turn();
  await discovery.tools.find(entry => entry.definition.function.name === 'skills_list').execute('{"include_descriptions":true}');
  assert.equal(discovery.tainted(), true);
  assert.equal(discovery.loaded().size, 0);
});

test('/skill choices keep conditional fallbacks while filtering unmet requirements and guaranteed fallbacks', () => {
  const fallback = skill({ name: 'curl-search', frontmatter: 'metadata:\n  hermes:\n    fallback_for_tools: [web_search]\n' });
  const needsImages = skill({ name: 'draw', frontmatter: 'metadata:\n  hermes:\n    requires_tools: [image_generate]\n' });
  const alwaysHidden = skill({ name: 'calendar-fallback', frontmatter: 'metadata:\n  hermes:\n    fallback_for_tools: [get_calendar_date]\n' });
  let reads = 0;
  const counted = { list: () => { reads++; return [summarize, fallback, needsImages, alwaysHidden]; } };
  const withWeb = name => name === 'web_search';
  assert.deepEqual(skillChoices(counted, '', { toolAvailable: withWeb, now: () => 0 }).map(choice => choice.value), ['curl-search', 'summarize']);
  skillChoices(counted, 'su', { toolAvailable: withWeb, now: () => 1_000 });
  assert.equal(reads, 1, 'keystrokes within 30 s reuse the snapshot');
  const later = skillChoices(counted, '', { toolAvailable: () => false, now: () => 31_000 }).map(choice => choice.value);
  assert.equal(reads, 2);
  assert.deepEqual(later, ['curl-search', 'summarize']);
});

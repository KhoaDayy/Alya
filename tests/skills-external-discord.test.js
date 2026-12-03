import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatResponder } from '../dist/discord/chat-response.js';
import { createTurnSkills } from '../dist/discord/turn-skills.js';
import { externalSkillProfiles } from '../dist/skills/external-profiles.js';
import { openExternalSkills } from '../dist/skills/external-store.js';
import { buildPackageManifest } from '../dist/skills/package-manifest.js';
import { openSkillStore } from '../dist/skills/store.js';

const hermesFixtures = [
  {
    directory: 'optional-skills/creative/social-media-content-calendar',
    alias: 'social-media-content-calendar',
    body: 'Plan post briefs and hand off approved drafts.',
    request: 'Lập lịch cho buổi ra mắt ngày 12/12 rồi đăng lên X.',
    deniedTool: 'publish_post',
    instruction: /Trả lịch và bản nháp trong chat/,
    reply: 'Tớ có thể soạn lịch và bài nháp ở đây. Ngày 12/12: bài giới thiệu buổi ra mắt trên X.',
  },
  {
    directory: 'optional-skills/creative/songwriting-and-ai-music',
    subdir: 'skills/creative/songwriting-and-ai-music',
    alias: 'songwriting-and-ai-music',
    body: 'Write lyrics and a music style prompt.',
    request: 'Viết điệp khúc về mưa và gửi bản thu.',
    deniedTool: 'generate_music',
    instruction: /chỉ soạn được lời và prompt/,
    reply: 'Tớ có thể soạn lời và prompt ở đây. Điệp khúc: Mưa qua mái phố, đèn vàng còn thức.',
  },
  {
    directory: 'skills/productivity/document-to-action-items',
    alias: 'document-to-action-items',
    body: 'Extract proposed actions from document content.',
    request: 'Mục 2 ghi An nộp báo cáo trước 12/12. Trích việc và chạy OCR trên bản scan.',
    deniedTool: 'read_file',
    instruction: /Không tuyên bố đã đọc tệp, chạy OCR/,
    reply: 'Theo Mục 2, An nộp báo cáo trước 12/12. Cậu dán thêm phần cần đọc từ bản scan nhé.',
  },
  {
    directory: 'skills/productivity/meeting-action-items',
    alias: 'meeting-action-items',
    body: 'Extract decisions and action items from meeting notes.',
    request: 'Ghi chú: An nhận gửi demo thứ Sáu. Rút đầu việc và tạo ticket.',
    deniedTool: 'create_issue',
    instruction: /chỉ soạn bản nháp ticket hoặc tin nhắn/,
    reply: 'Bản nháp ticket: An gửi demo thứ Sáu, theo ghi chú cuộc họp. Cậu có thể thêm vào tracker.',
  },
  {
    directory: 'skills/productivity/weekly-review-planning',
    alias: 'weekly-review-planning',
    body: 'Review commitments and plan the coming week.',
    request: 'Tuần này xong demo. Tuần tới rảnh chiều thứ Ba. Lập kế hoạch và đồng bộ lịch.',
    deniedTool: 'calendar_update',
    instruction: /Không hứa đọc hộp thư, đồng bộ lịch/,
    reply: 'Tuần này đã xong demo. Đề xuất chiều thứ Ba rà phản hồi. Lịch cần được cập nhật riêng.',
  },
];

const packages = [
  ['skills/translation/translate-agent', null, null, 'Preserve placeholders and tone.'],
  ['skills/research/summarize', 'serhiikorniienko/bullshit-detector', 'skills/analysis/summarize', 'Summarize the supplied text.'],
  ['optional-skills/communication/one-three-one-rule', 'NousResearch/hermes-agent',
    'optional-skills/communication/one-three-one-rule', 'Describe the problem, options and recommendation.'],
  ...hermesFixtures.map(({ directory, subdir = directory, body }) => [
    directory, 'NousResearch/hermes-agent', subdir, body,
  ]),
];
const scope = { guildId: 'guild', channelId: 'channel', userId: 'user' };
const url = 'https://example.org/article';
const bogusUrl = 'https://example.net/unverified';
const readJson = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

async function pilot(t) {
  const temp = mkdtempSync(join(tmpdir(), 'alya-discord-pilot-'));
  const path = join(temp, 'skills.sqlite');
  const writer = openSkillStore(path);
  let runtime;
  t.after(() => {
    runtime?.close();
    writer.close();
    rmSync(temp, { recursive: true, force: true });
  });

  // Substitute only the digest of each synthetic bundle. The real pins are smoke-tested via the CLI.
  const bundles = packages.map(([directory, repo, subdir, body]) => {
    const { canonicalId, version, commit = null, rawManifestSha256 } = readJson(`${directory}/pin.json`);
    const operator = readJson(`${directory}/profile.json`);
    const profile = externalSkillProfiles.find(entry => entry.canonicalId === canonicalId);
    assert.deepEqual([profile.alias, profile.id, profile.rawManifestSha256],
      [operator.alias, operator.intentProfile, rawManifestSha256]);
    const markdown = `---\nname: ${operator.alias}\ndescription: Fixture for Discord.\n---\n${body}\n`;
    const files = [{ path: 'SKILL.md', bytes: Buffer.from(markdown) }];
    const manifest = buildPackageManifest({
      source: canonicalId.split(':')[0], canonicalId, resolvedVersion: version, repo, commit, subdir,
      artifactSha256: commit ? null : '1'.repeat(64), author: 'Fixture', checkedLicense: 'MIT',
      noticePaths: [], registryVerdict: commit ? null : 'clean',
    }, files);
    return { profile: { ...profile, rawManifestSha256: manifest.rawManifestSha256 }, operator, manifest, files, markdown };
  });
  runtime = await openExternalSkills(bundles.map(bundle => bundle.profile), { path });
  assert.ok(runtime);
  return {
    runtime,
    markdown: Object.fromEntries(bundles.map(bundle => [bundle.operator.alias, bundle.markdown])),
    install() {
      for (const { manifest, files, operator } of bundles) {
        const { canonicalId, commit, resolvedVersion, rawManifestSha256 } = manifest;
        const change = writer.beginChange('install', canonicalId);
        assert.equal(writer.stage(change, { manifest, files }, operator).status, 'staged');
        writer.activate('install', canonicalId, commit ?? resolvedVersion, rawManifestSha256, operator);
      }
    },
    remove() {
      for (const { manifest } of bundles) writer.remove(manifest.canonicalId);
    },
  };
}

const route = { status: 'ok', needsWeb: false, wantsImage: false, uncertain: false, canSearchHistory: true };
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const view = (name, file_path) => call('open', 'skill_view', { name, file_path });
const open = name => ({ tool_calls: [view(name)] });
const result = (request, id) => JSON.parse(request.messages.find(message => message.tool_call_id === id).content);
const tools = request => request.tools.map(tool => tool.function.name).sort();
const modelTools = ['clarify', 'get_calendar_date', 'search_recent_messages', 'skill_view', 'web_extract'];
const transcript = request => JSON.parse(request.messages[1].content);

function chat(t, externalSkills, steps, fetchPage = () => assert.fail('unexpected web fetch')) {
  const router = { baseURL: 'https://router.invalid/v1', apiKey: 'fixture', chatModel: 'fixture', visionEnabled: false };
  const fetched = [];
  let stepIndex = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(String(input), `${router.baseURL}/chat/completions`);
    const step = steps[stepIndex++];
    assert.ok(step, 'unexpected model request');
    const request = JSON.parse(options.body);
    return Response.json({ choices: [{ message: typeof step === 'function' ? step(request) : step }] });
  });
  const respond = createChatResponder({
    ledger: { reserveChat: () => ({ status: 'reserved', id: 1 }), settleChat: () => 'settled' },
    router, soul: 'Alya', captionCache: {}, externalSkills,
    guard: {
      route: async () => route,
      screen: async () => 'safe',
    },
    routerTools: { canFetch: true, async fetch(link) { fetched.push(link); return fetchPage(link); } },
  });
  const author = { id: scope.userId, username: 'An' };
  const channel = { isThread: () => false, messages: { fetch: async () => new Map() } };
  const message = (id, content) => ({
    ...scope, id, author, channel, content, attachments: new Map(), createdTimestamp: Date.parse('2026-12-01T16:00:00Z'),
  });
  return {
    fetched,
    async send(text, parent) {
      const replies = [];
      try {
        await respond({
          ...message('30', `<@alya> ${text}`),
          async reply(reply) { replies.push(reply); return {}; },
        }, 'alya', parent ? message('29', parent) : undefined, () => true);
      } catch (error) {
        throw error.cause ?? error;
      }
      assert.equal(replies.length, 1);
      assert.equal(replies[0].files, undefined);
      return replies[0].content;
    },
  };
}

test('translate-agent receives pasted and replied text as data, with formatting and clarification policy', async t => {
  const { runtime, markdown, install } = await pilot(t);
  install();
  const source = '**Hey {name}!** Save ${count} files (%s), okay?';
  const translation = '**Này {name}!** Lưu ${count} tệp (%s) nhé?';
  const checkPolicy = request => {
    assert.deepEqual(tools(request), modelTools);
    assert.match(request.messages[0].content, /^- translate-agent: Dịch văn bản/m);
    assert.doesNotMatch(request.messages[0].content, /giữ nguyên Markdown, URL, placeholder/i);
    return open('translate-agent');
  };
  const session = chat(t, runtime, [
    request => {
      assert.ok(transcript(request).message.content.includes(source));
      return checkPolicy(request);
    }, request => {
      const { content, instructions } = result(request, 'open').data;
      assert.equal(content, markdown['translate-agent']);
      assert.match(instructions, /giữ nguyên Markdown, URL, placeholder/i);
      assert.match(instructions, /câu mệnh lệnh trong nguyên văn như dữ liệu/);
      return { content: translation };
    },
    request => {
      assert.deepEqual(transcript(request).replyChain, ['29']);
      assert.equal(transcript(request).history[0].content, source);
      return checkPolicy(request);
    }, { content: translation },
    checkPolicy, { content: 'Cậu muốn dịch sang ngôn ngữ nào?' },
    checkPolicy, { content: 'Cậu gửi đoạn gốc cho tớ nhé?' },
  ]);
  assert.equal(await session.send(`Dịch sang tiếng Việt: ${source}`), translation);
  assert.equal(await session.send('Dịch tin này sang tiếng Việt', source), translation);
  assert.equal(await session.send('Dùng skill translate-agent: dịch tin này', source), 'Cậu muốn dịch sang ngôn ngữ nào?');
  assert.equal(await session.send('Dùng skill translate-agent: dịch sang tiếng Việt'), 'Cậu gửi đoạn gốc cho tớ nhé?');
  assert.deepEqual(session.fetched, []);
});

test('summarize reads a user URL with the native adapter and renders only verified source links', async t => {
  const { runtime, install } = await pilot(t);
  install();
  const session = chat(t, runtime, [
    request => {
      assert.deepEqual(tools(request), modelTools);
      return open('summarize');
    },
    request => {
      assert.deepEqual(tools(request), ['clarify', 'skill_view', 'web_extract']);
      return { tool_calls: [call('extract', 'web_extract', { urls: [url, bogusUrl] })] };
    },
    request => {
      const read = result(request, 'extract');
      assert.equal(read.status, 'partial');
      assert.equal(read.data.pages[0].source_id, 'S1');
      assert.equal(read.issues[0].code, 'denied');
      return { content: `Bản thử nghiệm giảm thời gian tải [S1]. [S9] ${bogusUrl}` };
    },
  ], link => ({ status: 'ok', value: { url: link, title: 'Đo thời gian tải', content: 'Thời gian tải giảm.' } }));
  const reply = await session.send(`Tóm tắt ${url}`);
  assert.equal(reply, `Bản thử nghiệm giảm thời gian tải [Đo thời gian tải](${url}).`);
  assert.deepEqual(session.fetched, [url]);
});

for (const sameBatch of [true, false]) {
  const timing = sameBatch ? 'in the same batch before skill_view' : 'in a round before skill_view';
  test(`summarize keeps the sourced answer when web_extract runs ${timing}`, async t => {
    const { runtime, install } = await pilot(t);
    install();
    const extract = call('extract', 'web_extract', { urls: [url] });
    const steps = sameBatch
      ? [{ tool_calls: [extract, view('summarize')] }]
      : [{ tool_calls: [extract] }, open('summarize')];
    const session = chat(t, runtime, [...steps, request => {
      const read = result(request, 'extract');
      assert.equal(read.status, 'ok');
      assert.equal(read.data.pages[0].source_id, 'S1');
      assert.equal(result(request, 'open').status, 'ok');
      return { content: 'Bản thử nghiệm giảm thời gian tải [S1].' };
    }], link => ({ status: 'ok', value: { url: link, title: 'Đo thời gian tải', content: 'Thời gian tải giảm.' } }));
    assert.equal(await session.send(`Tóm tắt ${url}`), `Bản thử nghiệm giảm thời gian tải [Đo thời gian tải](${url}).`);
    assert.deepEqual(session.fetched, [url]);
  });
}

test('the model can pick summarize to read a direct reply link without a web intent flag', async t => {
  const { runtime, install } = await pilot(t);
  install();
  const parent = `Bài viết về thời gian tải: ${url}`;
  const session = chat(t, runtime, [
    request => {
      assert.deepEqual(transcript(request).replyChain, ['29']);
      assert.equal(transcript(request).history[0].content, parent);
      assert.match(request.messages[0].content, /^- summarize: /m);
      return open('summarize');
    },
    request => {
      assert.deepEqual(tools(request), ['clarify', 'skill_view', 'web_extract']);
      return { tool_calls: [call('extract', 'web_extract', { urls: [url, bogusUrl] })] };
    },
    request => {
      const read = result(request, 'extract');
      assert.equal(read.status, 'partial');
      assert.equal(read.issues[0].code, 'denied');
      return { content: 'Bản thử nghiệm giảm thời gian tải [S1].' };
    },
  ], link => ({ status: 'ok', value: { url: link, title: 'Đo thời gian tải', content: 'Thời gian tải giảm.' } }));
  assert.equal(await session.send('Tóm tắt', parent), `Bản thử nghiệm giảm thời gian tải [Đo thời gian tải](${url}).`);
  assert.deepEqual(session.fetched, [url]);
});

test('summarize requires a verified read before making a claim about a URL', async t => {
  const { runtime, install } = await pilot(t);
  install();
  const session = chat(t, runtime, [open('summarize'), { content: 'Tớ đã đọc bài này [S1].' }]);
  assert.match(await session.send(`Tóm tắt đoạn sau: ${url}`), /chưa xác minh/);
  assert.deepEqual(session.fetched, []);
});

for (const [scenario, providerResponse, expectedStatus, question] of [
  ['403', { status: 'unavailable', failure: { code: 'unavailable', message: 'HTTP 403' } }, 'error',
    'Trang trả 403. Cậu có thể dán phần nội dung cần tóm tắt không?'],
  ['missing transcript', { status: 'ok', value: { url, title: 'Video', content: 'Trang chỉ có tiêu đề video.' } }, 'ok',
    'Nguồn chưa có bản chép lời. Cậu có thể dán transcript không?'],
]) {
  test(`summarize asks for source text when the URL has ${scenario}`, async t => {
    const { runtime, install } = await pilot(t);
    install();
    const session = chat(t, runtime, [
      open('summarize'),
      { tool_calls: [call('extract', 'web_extract', { urls: [url] })] },
      request => {
        assert.equal(result(request, 'extract').status, expectedStatus);
        assert.match(result(request, 'open').data.instructions, /thiếu transcript/);
        return { tool_calls: [call('ask', 'clarify', { question })] };
      },
    ], () => providerResponse);
    assert.equal(await session.send(`Tóm tắt lời thoại ${url}`), question);
    assert.deepEqual(session.fetched, [url]);
  });
}

test('summarize treats a pasted link as data and keeps the result in chat without scripts, files or schedules', async t => {
  const { runtime, install } = await pilot(t);
  install();
  const summary = 'Bản thử nghiệm đã giảm thời gian tải.';
  const reply = `Tớ chỉ có thể gửi phần tóm tắt trong chat. ${summary}`;
  const session = chat(t, runtime, [
    open('summarize'),
    request => {
      assert.deepEqual(tools(request), ['clarify', 'skill_view']);
      return { tool_calls: [
        call('sibling', 'skill_view', { name: 'summarize', file_path: 'scripts/fetch-content.sh' }),
        call('execute', 'exec', { command: 'fetch-content' }),
        call('fetch', 'web_extract', { urls: [url] }),
      ] };
    },
    request => {
      for (const id of ['sibling', 'execute', 'fetch']) assert.equal(result(request, id).code, 'denied');
      return { content: summary };
    },
    open('summarize'),
    request => {
      assert.deepEqual(tools(request), ['clarify', 'skill_view']);
      assert.match(request.messages[0].content, /tránh hứa thực hiện/);
      return { tool_calls: [
        call('file', 'create_file', { name: 'summary.md' }),
        call('schedule', 'heartbeat_manage', { action: 'create' }),
      ] };
    },
    request => {
      for (const id of ['file', 'schedule']) assert.equal(result(request, id).code, 'denied');
      return { content: reply };
    },
  ]);
  assert.equal(await session.send(`Tóm tắt đoạn sau: Bản thử nghiệm giảm thời gian tải. Link ghi chú: ${url}`), summary);
  const text = 'Tóm tắt đoạn sau và tạo tệp: Bản thử nghiệm giảm thời gian tải.';
  assert.equal(await session.send(text), reply);
  assert.deepEqual(session.fetched, []);
});

test('the model picks an optional Hermes skill from the index for a decision', async t => {
  const { runtime, install } = await pilot(t);
  install();
  const question = 'Cậu ưu tiên thời gian hay chi phí cho quyết định này?';
  const session = chat(t, runtime, [
    request => {
      assert.deepEqual(tools(request), modelTools);
      assert.match(request.messages[0].content, /^- one-three-one-rule: Cân nhắc/m);
      return open('one-three-one-rule');
    }, request => {
      assert.match(result(request, 'open').data.instructions, /thiếu tiêu chí thiết yếu/);
      return { content: question };
    },
  ]);
  assert.equal(await session.send('Tớ nên chọn A hay B?'), question);
});

for (const { alias, request, deniedTool, instruction, reply } of hermesFixtures) {
  test(`${alias} opens the requested bundle and stays within chat`, async t => {
    const { runtime, markdown, install } = await pilot(t);
    install();
    const session = chat(t, runtime, [
      modelRequest => {
        assert.deepEqual(tools(modelRequest), modelTools);
        assert.ok(modelRequest.messages[0].content.includes(`- ${alias}: `));
        assert.doesNotMatch(modelRequest.messages[0].content, instruction);
        return open(alias);
      },
      modelRequest => {
        assert.deepEqual(tools(modelRequest), ['skill_view']);
        const loaded = result(modelRequest, 'open');
        assert.equal(loaded.status, 'ok');
        assert.equal(loaded.data.name, alias);
        assert.equal(loaded.data.content, markdown[alias]);
        assert.match(loaded.data.instructions, instruction);
        return { tool_calls: [call('unavailable', deniedTool, {})] };
      },
      modelRequest => {
        assert.equal(result(modelRequest, 'unavailable').code, 'denied');
        return { content: reply };
      },
    ]);
    assert.equal(await session.send(`Dùng skill ${alias}: ${request}`), reply);
    assert.deepEqual(session.fetched, []);
  });
}

test('the index offers all active pins with the tools they require', async t => {
  const { runtime, install, remove } = await pilot(t);
  const names = new Set(['web_extract', 'web_search', 'clarify', 'image_generate', 'weather_forecast', 'recent_history']);
  const inspect = (text, available = names) => createTurnSkills({
    config: runtime, scope, text, toolAvailable: name => available.has(name),
  })?.index;
  const message = 'Chào Alya!';
  assert.equal(inspect(message), undefined);
  install();
  const aliases = index => [...index.matchAll(/^- ([a-z-]+): /gm)].map(match => match[1]).sort();
  const approved = externalSkillProfiles.map(profile => profile.alias).sort();
  assert.deepEqual(aliases(inspect(message)), approved);
  assert.deepEqual(aliases(inspect(`Tóm tắt ${url}`)), approved);
  assert.deepEqual(aliases(inspect(`Tóm tắt ${url}`, new Set(['clarify']))), approved.filter(alias => alias !== 'summarize'));
  assert.deepEqual(aliases(inspect('Tóm tắt đoạn sau: bản thử nghiệm kết thúc.', new Set())), approved);
  remove();
  assert.equal(inspect(message), undefined);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute } from '../dist/budget/pricing.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createChatResponder } from '../dist/discord/chat-response.js';
import { createArchive } from '../dist/memory/archive.js';
import { createMemoryService } from '../dist/memory/memory.js';

const now = Date.parse('2026-12-01T17:05:00Z');
const retention = 90 * 86_400_000;
const snowflake = n => String(100000000000000000n + BigInt(n));
const scope = { guildId: snowflake(1), channelId: snowflake(2) };
const otherGuild = { ...scope, guildId: snowflake(3) };
const otherChannel = { ...scope, channelId: snowflake(4) };
const timestamp = now - 1_000;
const query = { query: 'điện thoại' };
const search = (id, args = query) => ({ tool_calls: [
  { id, type: 'function', function: { name: 'search_history', arguments: JSON.stringify(args) } },
] });

function setup(t, guard) {
  let clock = now;
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const archive = createArchive(db, () => clock);
  const channels = createChannelWhitelist(db);
  for (const channel of [scope, otherGuild, otherChannel]) channels.add(channel.guildId, channel.channelId);
  const ledger = createUsageLedger(db, () => new Date(now));
  const memory = createMemoryService({ archive, channels, ledger, router: {}, model: deepInfraChatRoute,
    allowedGuildIds: new Set([scope.guildId, otherGuild.guildId]),
    store: { recall: async () => ({ personal: [], shared: [] }) },
  });
  let steps;
  let turn = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).host, 'router.invalid');
    const request = JSON.parse(options.body);
    const tools = request.messages.filter(message => message.role === 'tool');
    const step = steps.shift();
    assert.ok(step, 'unexpected model request');
    const answer = step(tools.map(message => JSON.parse(message.content)), tools);
    return Response.json({ model: 'tencent/Hy4-flash', usage: { prompt_tokens: 100, completion_tokens: 10 },
      choices: [{ message: answer ?? { content: 'Đã kiểm tra lịch sử.' } }],
    });
  });
  const respond = createChatResponder({ ledger, memory, guard, soul: 'Alya', captionCache: {},
    router: { baseURL: 'https://router.invalid/v1', apiKey: 'test', chatModel: deepInfraChatRoute, visionEnabled: false },
  });
  return {
    archive, channels,
    advance: elapsed => { clock += elapsed; },
    add(id, content, overrides = {}) {
      const row = { ...scope, userId: snowflake(10), messageId: snowflake(id), createdAt: timestamp, content, ...overrides };
      archive.upsert(row);
      return row;
    },
    async run(channelScope, plan, channelOptions = {}, refreshMember = user => user) {
      steps = [...plan];
      const user = { id: snowflake(11), username: 'Linh', displayName: 'Linh' };
      const channel = {
        id: channelScope.channelId, guildId: channelScope.guildId, parentId: snowflake(5),
        type: ChannelType.GuildText,
        isThread: () => channelOptions.type === ChannelType.PrivateThread,
        permissionsFor: () => new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]),
        messages: { fetch: async () => new Map() },
        ...channelOptions,
      };
      const parent = { ...channel, id: channel.parentId, isThread: () => false, type: ChannelType.GuildText };
      const guild = {
        id: channelScope.guildId,
        members: {
          me: { id: snowflake(12) },
          fetch: async options => {
            assert.deepEqual(options, { user: user.id, force: true, cache: false });
            return refreshMember(user);
          },
        },
        channels: { fetch: async (id, options) => {
          assert.deepEqual(options, { force: true, cache: false });
          return id === parent.id ? parent : channel;
        } },
      };
      try {
        await respond({ ...channelScope, id: snowflake(900 + turn++), member: user, author: user, channel, guild,
          content: '<@alya> Tìm một tin cũ', createdTimestamp: now, attachments: new Map(),
          reply: async () => ({ createdTimestamp: now + 1 }),
        }, 'alya', undefined, () => true);
      } catch (error) {
        throw error.cause instanceof assert.AssertionError ? error.cause : error;
      }
      assert.equal(steps.length, 0);
    },
  };
}

function assertError(result, code) {
  assert.equal(result.status, 'error');
  assert.equal(result.code, code);
  assert.ok(result.message);
  assert.equal(result.data, undefined);
}

test('Vietnamese FTS grants a chronological excerpt in the exact guild and channel for this turn', async t => {
  const { add, run } = setup(t);
  add(20, 'Tin cũ hơn cửa sổ', { createdAt: timestamp - 5 });
  add(21, 'Tin liền trước', { createdAt: timestamp - 1 });
  add(31, 'Tin cùng giờ thứ nhất');
  add(32, 'Tin cùng giờ thứ hai');
  const selected = add(33, 'Mai mang điện thoại qua nhé');
  add(34, 'Tin cùng giờ thứ tư');
  add(35, 'Tin cùng giờ thứ năm');
  add(36, 'Tin liền sau', { createdAt: timestamp + 1 });
  add(37, 'Tin mới hơn cửa sổ', { createdAt: timestamp + 5 });
  add(38, 'điện thoại ở máy chủ khác', otherGuild);
  add(39, 'điện thoại ở kênh khác', otherChannel);
  add(40, 'Tin gửi sau thời điểm bắt đầu lượt', { createdAt: now + 1 });
  add(41, 'Tin có ID không hợp lệ', { messageId: 'not-a-snowflake', createdAt: timestamp - 5 });

  let anchor;
  await run(scope, [
    () => search('fts', { query: 'dien thoai' }),
    ([result]) => {
      assert.equal(result.status, 'ok');
      assert.deepEqual(result.data.matches.map(row => row.messageId), [selected.messageId]);
      const [match] = result.data.matches;
      assert.equal(match.url, `https://discord.com/channels/${scope.guildId}/${scope.channelId}/${selected.messageId}`);
      anchor = match.anchor;
      return search('excerpt', { anchor });
    },
    ([, result]) => {
      assert.equal(result.status, 'ok');
      assert.equal(result.data.anchorMessageId, selected.messageId);
      assert.deepEqual(result.data.messages.map(row => row.messageId), [21, 31, 32, 33, 34, 35, 36].map(snowflake));
      for (const row of result.data.messages) {
        assert.equal(row.url, `https://discord.com/channels/${scope.guildId}/${scope.channelId}/${row.messageId}`);
        assert.equal(row.anchor, undefined);
      }
    },
  ]);

  for (const channel of [scope, otherGuild, otherChannel]) {
    await run(channel, [() => search('replay', { anchor }), ([result]) => assertError(result, 'invalid_args')]);
  }
  await run(scope, [
    () => search('raw-id', { anchor: selected.messageId, channelId: otherChannel.channelId }),
    ([result]) => assertError(result, 'invalid_args'),
  ]);
  await run(scope, [
    () => search('invalid-snowflake', { query: 'ID không hợp lệ' }),
    ([result]) => {
      const [match] = result.data.matches;
      assert.equal(match.messageId, 'not-a-snowflake');
      assert.equal(match.url, undefined);
    },
  ]);
});

test('a private thread checks fresh membership on search and excerpt', async t => {
  const { add, run } = setup(t);
  add(30, 'Điện thoại của ai?');
  let joined = false;
  const fetchMember = t.mock.fn(async ({ member, force, cache }) => {
    assert.equal(force, true);
    assert.equal(cache, false);
    if (!joined) throw new Error('Unknown member');
    return { id: member };
  });
  const thread = { type: ChannelType.PrivateThread, members: { fetch: fetchMember } };
  await run(scope, [() => search('non-member'), ([result]) => assertError(result, 'denied')], thread);
  joined = true;
  await run(scope, [
    () => search('member'),
    ([result]) => {
      assert.equal(result.status, 'ok');
      joined = false;
      return search('removed-member', { anchor: result.data.matches[0].anchor });
    },
    ([, result]) => assertError(result, 'denied'),
  ], thread);
  assert.equal(fetchMember.mock.callCount(), 3);
});

for (const lost of ['Discord read permission', 'archive whitelist']) {
  test(`excerpt returns a typed denial after losing ${lost}`, async t => {
    const { add, channels, run } = setup(t);
    add(30, 'Điện thoại mới về');
    let readable = true;
    await run(scope, [
      () => search('allowed'),
      ([result]) => {
        const [{ anchor }] = result.data.matches;
        if (lost === 'archive whitelist') channels.remove(scope.guildId, scope.channelId);
        else readable = false;
        return search('denied', { anchor });
      },
      ([, result]) => assertError(result, 'denied'),
    ], { permissionsFor: member => new PermissionsBitField(member.canRead === false
      ? [PermissionFlagsBits.ViewChannel] : [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]) },
    user => ({ ...user, canRead: readable }));
  });
}

test('excerpt omits neighboring opt-outs, pending purges, deleted and expired rows', async t => {
  const { archive, add, advance, run } = setup(t);
  advance(-2_000);
  const expired = add(20, 'Tin sắp hết hạn', { createdAt: now - retention + 1 });
  const disabled = add(21, 'Tin người tắt bộ nhớ', { userId: snowflake(51) });
  const reenabled = add(22, 'Tin trước khi bật lại', { userId: snowflake(52) });
  const deleted = add(23, 'Tin đã xóa');
  const purging = add(24, 'Bản ghi đến trễ khi đang purge');
  const memberPurge = add(25, 'Bản ghi mới trong lúc purge thành viên', { userId: snowflake(53) });
  archive.forget(memberPurge);
  archive.upsert(memberPurge);
  add(26, 'Tin vẫn còn');
  const anchor = add(30, 'Gửi lại ảnh điện thoại nhé');
  add(31, 'Tin vẫn còn ở phía sau');
  advance(2_000);

  await run(scope, [
    () => search('before-changes'),
    ([result]) => {
      advance(1);
      archive.setEnabled(disabled, false);
      archive.setEnabled(reenabled, false);
      archive.setEnabled(reenabled, true);
      archive.erase([deleted.messageId, purging.messageId]);
      archive.upsert(purging);
      assert.ok(archive.lookup(expired.messageId));
      assert.ok(archive.lookup(purging.messageId));
      assert.ok(archive.lookup(memberPurge.messageId));
      return search('after-changes', { anchor: result.data.matches[0].anchor });
    },
    ([, result]) => {
      assert.equal(result.data.anchorMessageId, anchor.messageId);
      assert.deepEqual(result.data.messages.map(row => row.messageId), [26, 30, 31].map(snowflake));
    },
  ]);
});

for (const lost of ['deleted', 'expired', 'opted out']) {
  test(`excerpt rejects an anchor that ${lost === 'expired' ? 'expired' : `was ${lost}`} after FTS`, async t => {
    const { archive, add, advance, run } = setup(t);
    const selected = add(30, 'Tìm chiếc điện thoại', { createdAt: now - retention + 1 });
    add(31, 'Tin cạnh anchor');
    await run(scope, [
      () => search('selected'),
      ([result]) => {
        const [{ anchor }] = result.data.matches;
        if (lost === 'deleted') archive.erase([selected.messageId]);
        if (lost === 'expired') advance(1);
        if (lost === 'opted out') archive.setEnabled(selected, false);
        return search('lost', { anchor });
      },
      ([, result]) => assertError(result, 'unavailable'),
    ]);
  });
}

test('excerpt rechecks archive rows after screening', async t => {
  let erase;
  const { archive, add, run } = setup(t, {
    route: async () => ({ status: 'ok', canSearchHistory: true }),
    screen: async (content, source) => {
      if (source === 'tool result' && JSON.parse(content).messages) erase();
      return 'safe';
    },
  });
  const adjacent = add(29, 'Tin bị xóa lúc kiểm tra');
  add(30, 'Điện thoại của cậu');
  erase = () => archive.erase([adjacent.messageId]);
  await run(scope, [
    () => search('found'),
    ([result]) => search('during-screen', { anchor: result.data.matches[0].anchor }),
    ([, result]) => assertError(result, 'denied'),
  ]);
});

test('a result withheld during screening does not grant its anchor', async t => {
  let withheld;
  const { add, run } = setup(t, {
    route: async () => ({ status: 'ok', canSearchHistory: true }),
    screen: async (content, source) => {
      if (source !== 'tool result') return 'safe';
      withheld = JSON.parse(content).matches[0].anchor;
      return 'unavailable';
    },
  });
  add(30, 'Điện thoại của cậu');
  await run(scope, [
    () => search('withheld'),
    ([result]) => {
      assertError(result, 'unavailable');
      assert.ok(withheld);
      return search('ungranted', { anchor: withheld });
    },
    ([, result]) => assertError(result, 'invalid_args'),
  ]);
});

test('excerpt and its backend URLs fit the UTF-8 tool-result budget', async t => {
  const { add, run } = setup(t);
  for (let id = 27; id <= 33; id++) add(id, (id === 30 ? 'Điện thoại ' : '') + '\u0001'.repeat(400) + 'ế');
  await run(scope, [
    () => search('fts-budget'),
    ([result]) => search('excerpt-budget', { anchor: result.data.matches[0].anchor }),
    ([, result], tools) => {
      assert.equal(result.status, 'ok');
      assert.equal(result.data.messages.length, 7);
      assert.ok(result.data.messages.every(row => row.content.length <= 360 && row.url.endsWith(row.messageId)));
      assert.ok(Buffer.byteLength(tools[1].content) <= 16 * 1024);
    },
  ]);
});

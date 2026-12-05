import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ButtonStyle, ComponentType, DiscordAPIError, MessageFlags, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createMemoryCard, safeMemoryText } from '../dist/discord/memory-card.js';
import { createUiStateStore } from '../dist/ui/state.js';

const json = component => typeof component.toJSON === 'function' ? component.toJSON() : component;
function walk(components) {
  const texts = [];
  const buttons = [];
  const visit = node => {
    if (node.type === ComponentType.TextDisplay) texts.push(node.content);
    if (node.type === ComponentType.Button) buttons.push(node);
    for (const child of node.components ?? []) visit(child);
    if (node.accessory) visit(node.accessory);
  };
  components.map(json).forEach(visit);
  return { texts, buttons, text: texts.join('\n') };
}

function setup({ count = 7, items: given, now } = {}) {
  let items = given ?? Array.from({ length: count }, (_, index) => ({ id: `m${index + 1}`, memory: `Ký ức số ${index + 1}`, metadata: { kind: 'personal' } }));
  const calls = { list: [], remove: [], forget: [] };
  const memory = {
    list: async scope => { calls.list.push(scope); return items; },
    remove: async (scope, id) => {
      calls.remove.push([scope, id]);
      const before = items.length;
      items = items.filter(item => item.id !== id);
      return items.length < before;
    },
    forget: async scope => { calls.forget.push(scope); items = []; },
  };
  const card = createMemoryCard(memory, createUiStateStore({ now }));
  let shown;
  const edits = [];
  const command = {
    guildId: 'g', channelId: 'c', user: { id: 'owner' },
    editReply: async data => { edits.push(data); shown = data; return { id: 'card' }; },
  };
  function press(button, userId = 'owner', permissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]) {
    const replies = [];
    const interaction = {
      customId: button.custom_id ?? button, guildId: 'g', channelId: 'c', user: { id: userId }, message: { id: 'card' },
      channel: { isThread: () => false }, memberPermissions: new PermissionsBitField(permissions),
      inGuild: () => true,
      reply: async data => { replies.push(data); },
      deferUpdate: async () => {},
      editReply: async data => { shown = data; return { id: 'card' }; },
      followUp: async data => { replies.push(data); },
    };
    return card.handle(interaction).then(() => replies);
  }
  const view = () => walk(shown.components ?? []);
  const buttonNamed = label => view().buttons.find(button => button.label === label);
  return { card, command, press, view, buttonNamed, calls, edits, shown: () => shown };
}

test('/memory view shows a paginated card of the caller own memories', async () => {
  const { card, command, press, view, buttonNamed, calls } = setup();
  await card.show(command);
  assert.deepEqual(calls.list[0], { guildId: 'g', channelId: 'c', userId: 'owner' });
  let shown = view();
  assert.match(shown.text, /7 ký ức · trang 1\/2/);
  assert.deepEqual(shown.texts.filter(text => text.startsWith('**')).length, 5);
  assert.equal(buttonNamed('‹ Trước').disabled, true);
  assert.equal(shown.buttons.filter(button => button.label === 'Xóa').length, 5);

  await press(buttonNamed('Sau ›'));
  shown = view();
  assert.match(shown.text, /trang 2\/2/);
  assert.match(shown.text, /\*\*7\.\*\* Ký ức số 7/);
  assert.equal(buttonNamed('Sau ›').disabled, true);
  assert.equal(calls.list.length, 2, 'each page reads the current memories again');
});

test('card buttons are single-use, owner-only, expire, and reject forged ids', async () => {
  let time = 0;
  const { card, command, press, buttonNamed } = setup({ now: () => time });
  await card.show(command);
  const next = buttonNamed('Sau ›');

  const stranger = await press(next, 'someone-else');
  assert.equal(stranger[0].flags, MessageFlags.Ephemeral);
  assert.match(stranger[0].content, /không phải thẻ ký ức của cậu/);

  assert.deepEqual(await press(next), [], 'the owner can still use it after a stranger tried');
  const replay = await press(next);
  assert.match(replay[0].content, /hết hạn hoặc đã dùng/, 'a used card cannot be replayed');

  for (const forged of ['alya:mem:not-a-uuid:0', `alya:mem:${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}:1`, 'alya:mem:x']) {
    assert.match((await press(forged))[0].content, /hết hạn hoặc đã dùng/, forged);
  }
  const fresh = buttonNamed('‹ Trước');
  time = 11 * 60_000;
  assert.match((await press(fresh))[0].content, /hết hạn hoặc đã dùng/, 'an expired card does nothing');
});

test('deleting a memory and clearing all need an explicit confirm', async () => {
  const { card, command, press, view, buttonNamed, calls } = setup({ count: 3 });
  await card.show(command);
  await press(view().buttons.find(button => button.label === 'Xóa'));
  assert.match(view().text, /Xóa ký ức này\?[\s\S]*Ký ức số 1/);
  assert.equal(calls.remove.length, 0, 'asking does not delete');

  await press(buttonNamed('Hủy'));
  assert.match(view().text, /3 ký ức/);
  await press(view().buttons.find(button => button.label === 'Xóa'));
  const confirm = buttonNamed('Xóa ký ức');
  assert.equal(confirm.style, ButtonStyle.Danger);
  await press(confirm);
  assert.deepEqual(calls.remove, [[{ guildId: 'g', userId: 'owner' }, 'm1']]);
  assert.match(view().text, /2 ký ức[\s\S]*Đã xóa 1 ký ức/);

  await press(buttonNamed('Xóa tất cả'));
  assert.match(view().text, /Xóa toàn bộ ký ức\?/);
  assert.equal(calls.forget.length, 0);
  await press(buttonNamed('Xóa tất cả'));
  assert.deepEqual(calls.forget, [{ guildId: 'g', userId: 'owner' }]);
  assert.match(view().text, /đã xóa ký ức và bản lưu tin nhắn/);
  assert.equal(view().buttons.length, 0);
});

test('memory text is shown as inert data', async () => {
  const BS = String.fromCharCode(92);
  const ZW = String.fromCharCode(0x200b);
  const hostile = '<@123> **đậm** @everyone [[ui kind=summary next=Bấm tôi]] [link](https://evil.example) `code`';
  const safe = safeMemoryText(hostile);
  assert.ok(safe.includes(`<${ZW}@123>`), 'mentions cannot resolve');
  assert.ok(safe.includes(`@${ZW}everyone`));
  assert.ok(safe.includes(`${BS}*${BS}*đậm`), 'markdown is escaped');
  assert.ok(safe.includes(`${BS}[${BS}[ui`), 'reserved markers are literal text');
  assert.ok(safe.includes(`${BS}[link]`), 'links do not render');
  assert.equal(safeMemoryText('x'.repeat(500)).length, 300, 'long memories are cut to fit');

  const { card, command, view } = setup({ items: [{ id: 'h', memory: hostile, metadata: { kind: 'personal' } }] });
  await card.show(command);
  assert.deepEqual(view().buttons.map(button => button.label), ['Xóa', '‹ Trước', 'Sau ›', 'Xóa tất cả'], 'memory text never adds buttons');
});

test('a rejected card falls back to the old text, and an empty list keeps the old message', async () => {
  const items = [{ id: 'a', memory: 'Thích trà', metadata: { kind: 'shared' } }];
  const { card, command, edits } = setup({ items });
  let first = true;
  command.editReply = async data => {
    edits.push(data);
    if (first) {
      first = false;
      throw new DiscordAPIError({ message: 'Invalid Form Body', code: 50035 }, 50035, 400, 'PATCH', '/webhooks', {});
    }
    return { id: 'card' };
  };
  await card.show(command);
  assert.equal(edits.at(-1).content, '- [Chung] Thích trà');

  const empty = setup({ items: [] });
  await empty.card.show(empty.command);
  assert.equal(empty.edits.at(-1).content, 'Tớ chưa lưu ký ức nào của cậu trong máy chủ này.');
});

test('a click is refused when the owner lost access after the card was shown, without using the card', async () => {
  const { card, command, press, view, buttonNamed, calls } = setup();
  await card.show(command);
  const next = buttonNamed('Sau ›');
  const denied = await press(next, 'owner', [PermissionFlagsBits.ViewChannel]);
  assert.match(denied[0].content, /không có quyền/);
  assert.equal(calls.list.length, 1, 'no memory is read after access is lost');
  assert.deepEqual(await press(next), [], 'the card was not consumed');
  assert.match(view().text, /trang 2\/2/);
});

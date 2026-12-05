import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ButtonStyle, ComponentType, DiscordAPIError, MessageFlags } from 'discord.js';
import { sendComposedCard } from '../dist/discord/ui-interactions.js';
import { composedLabels, composedSegments, extractComposed, parseComposed, renderComposed, validateComposed } from '../dist/ui/composed.js';
import { createUiStateStore } from '../dist/ui/state.js';

const NL = String.fromCharCode(10);
const lines = (...items) => items.join(NL);
const fence = '```';
const block = (...items) => lines(`${fence}alya-ui`, ...items, fence);
const json = component => typeof component.toJSON === 'function' ? component.toJSON() : component;
const sources = new Map([
  ['S1', { url: 'https://a.example/tin', title: 'Bài A' }],
  ['S2', { url: 'https://b.example/anh', title: 'Bài B', image: 'https://b.example/anh.jpg' }],
]);

test('only the last complete alya-ui block outside other code is extracted', () => {
  assert.deepEqual(extractComposed(lines('Mở đầu', block('text: Một'), 'Kết')), { before: 'Mở đầu', block: 'text: Một', after: 'Kết' });
  assert.equal(extractComposed(lines('Chỉ chữ thôi.')), undefined);
  assert.equal(extractComposed(lines(`${fence}alya-ui`, 'text: chưa đóng')), undefined, 'an unclosed block is not read');
  assert.equal(extractComposed(lines(`${fence}md`, `${fence}alya-ui`, 'text: x', fence, fence)), undefined, 'quoted inside another fence');
  assert.equal(extractComposed(lines('~~~', `${fence}alya-ui`, 'text: x', fence, '~~~')), undefined, 'quoted inside a tilde fence');
  assert.equal(extractComposed(lines(block('text: Một'), block('text: Hai'))).block, 'text: Hai', 'the last block wins');
});

test('the line language: every keyword, continuation, and what is dropped', () => {
  const cases = [
    ['card with accent', lines('card green', 'text: A'), { accent: 'green', nodes: [{ t: 'text', md: 'A' }], dropped: [] }],
    ['card without accent', lines('card', 'text: A'), { accent: 'gray', nodes: [{ t: 'text', md: 'A' }], dropped: [] }],
    ['bad accent', lines('card pink', 'text: A'), { nodes: [{ t: 'text', md: 'A' }], dropped: ['bad_accent'] }],
    ['card not first', lines('text: A', 'card blue'), { nodes: [{ t: 'text', md: 'A' }], dropped: ['card_not_first'] }],
    ['section with link', 'section link=s1: **Go**', { nodes: [{ t: 'section', md: '**Go**', link: 'S1' }], dropped: [] }],
    ['separator, gallery and next', lines('---', 'gallery: S2, S1', 'next: So sánh giá'),
      { nodes: [{ t: 'sep' }, { t: 'gallery', src: ['S2', 'S1'] }, { t: 'next', label: 'So sánh giá' }], dropped: [] }],
    ['untagged lines continue the text', lines('text: Dòng một', 'Dòng hai'), { nodes: [{ t: 'text', md: `Dòng một${NL}Dòng hai` }], dropped: [] }],
    // Run 2: a closing sentence written after a separator is text, not an error.
    ['untagged line after a separator', lines('---', '**Kết luận**: chọn Python.'),
      { nodes: [{ t: 'sep' }, { t: 'text', md: '**Kết luận**: chọn Python.' }], dropped: [] }],
    // 'open' was never used in the measurements and is not in the catalog.
    ['open is not supported', 'open S1: Đọc bài', { nodes: [], dropped: ['unsupported_open'] }],
  ];
  for (const [name, input, expected] of cases) assert.deepEqual(parseComposed(input), expected, name);
});

test('validation keeps what renders and drops only the bad parts, with a reason', () => {
  const run = text => validateComposed(parseComposed(text), sources);
  const cases = [
    // Run 2: the model copied the example's S1/S2 although the turn had no sources.
    ['links without sources', lines('section link=S1: A', 'section link=S2: B'), new Map(),
      { nodes: [{ t: 'text', md: `A${NL}B` }], dropped: ['unknown_source', 'unknown_source'] }],
    // Run 2: a source ID that does not exist in this turn.
    ['nonexistent source', 'section link=S3: C', sources, { nodes: [{ t: 'text', md: 'C' }], dropped: ['unknown_source'] }],
    // Run 1: one text: per bullet merges into one text display.
    ['text per bullet', lines('text: • Một', 'text: • Hai', 'text: • Ba'), sources, { nodes: [{ t: 'text', md: `• Một${NL}• Hai${NL}• Ba` }], dropped: [] }],
    ['gallery only with images', 'gallery: S1 S2 S9', sources,
      { nodes: [{ t: 'gallery', src: ['S2'] }], dropped: ['source_without_image', 'unknown_source'] }],
    ['separators only between content', lines('---', 'text: A', '---', '---', 'text: B', '---'), sources,
      { nodes: [{ t: 'text', md: 'A' }, { t: 'sep' }, { t: 'text', md: 'B' }], dropped: [] }],
    // Run 1 (JSON variant): follow-ups that ask the user back are not something the user would tap.
    ['labels: voice, length, brackets, duplicates, count', lines('text: A', 'next: Cậu dùng máy gì?', `next: ${'x'.repeat(81)}`,
      'next: Xem [S1]', 'next: "So sánh giá"', 'next: so sánh giá', 'next: Một', 'next: Hai', 'next: Ba'), sources,
    { nodes: [{ t: 'text', md: 'A' }, { t: 'next', label: 'So sánh giá' }, { t: 'next', label: 'Một' }, { t: 'next', label: 'Hai' }],
      dropped: ['bad_label', 'bad_label', 'bad_label', 'bad_label', 'too_many_followups'] }],
  ];
  for (const [name, input, known, expected] of cases) assert.deepEqual(validateComposed(parseComposed(input), known), expected, name);

  const long = run(lines(`text: ${'a'.repeat(3_000)}`, '---', `text: ${'b'.repeat(2_000)}`, 'next: Thêm'));
  assert.deepEqual(long.nodes.map(node => node.t), ['text', 'next'], 'over the text limit, content goes from the end and follow-ups stay');
  assert.ok(long.dropped.includes('over_limits'));
  const many = run(Array.from({ length: 20 }, (_, index) => `section link=S1: Mục ${index}`).join(NL));
  assert.ok(many.nodes.length < 20 && many.dropped.includes('over_limits'), 'the component budget is respected');
});

test('rendering maps the catalog to Components V2 with backend-owned links, images and buttons', () => {
  const composed = validateComposed(parseComposed(lines('card blue', 'text: ## Hai lựa chọn', 'section link=S1: **A**: nhẹ',
    'section link=S2: **B**: bền', '---', 'gallery: S2', 'next: So sánh giá')), sources);
  const segments = composedSegments(composed);
  assert.deepEqual(segments, ['## Hai lựa chọn', '**A**: nhẹ', '**B**: bền']);
  const reply = renderComposed(composed, segments, '-# Nguồn: (1) a.example', sources, '123e4567-e89b-42d3-a456-426614174000');
  assert.equal(reply.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(reply.allowedMentions, { parse: [] });
  const [container] = reply.components.map(json);
  assert.equal(container.type, ComponentType.Container);
  assert.equal(container.accent_color, 0x5865f2);
  const [title, linked, pictured, divider, gallery, footer, row] = container.components;
  assert.equal(title.content, '## Hai lựa chọn');
  assert.equal(linked.accessory.style, ButtonStyle.Link);
  assert.equal(linked.accessory.url, 'https://a.example/tin', 'the link comes from the source, not the model');
  assert.equal(pictured.accessory.type, ComponentType.Thumbnail, 'a source with an image shows it as a thumbnail');
  assert.match(pictured.components[0].content, /\[Bài B\]\(https:\/\/b\.example\/anh\)/, 'and its link moves into the text');
  assert.equal(divider.type, ComponentType.Separator);
  assert.equal(gallery.items[0].media.url, 'https://b.example/anh.jpg');
  assert.equal(footer.content, '-# Nguồn: (1) a.example');
  assert.deepEqual(row.components.map(button => [button.label, button.custom_id]),
    [['So sánh giá', 'alya:ui:123e4567-e89b-42d3-a456-426614174000:0']]);
  assert.throws(() => renderComposed(composed, segments, undefined, sources), /interaction state/);

  const plain = validateComposed(parseComposed('text: Không có card'), sources);
  assert.equal(renderComposed(plain, composedSegments(plain), undefined, sources).components[0].toJSON().type, ComponentType.TextDisplay,
    'without a card line, components are top-level');
});

test('a composed card Discord refuses is sent as the plain reply, and follow-ups get single-use state', async () => {
  const store = createUiStateStore();
  const composed = validateComposed(parseComposed(lines('text: Nội dung đủ dài', 'next: Thêm ví dụ')), sources);
  const render = id => renderComposed(composed, composedSegments(composed), undefined, sources, id);
  const binding = { guildId: 'g', channelId: 'c', userId: 'u' };
  const sent = [];
  const card = await sendComposedCard(store, render, composedLabels(composed), binding, 'untrusted', 'Nội dung đủ dài', async body => {
    sent.push(body);
    return { id: 'card' };
  });
  assert.equal(card.id, 'card');
  const id = json(sent[0].components.at(-1)).components[0].custom_id.split(':')[2];
  assert.deepEqual(store.claim(id, 0, { ...binding, messageId: 'card' }),
    { status: 'ok', action: { kind: 'reply', text: 'Thêm ví dụ' }, trust: 'untrusted', cardMessageId: 'card' },
    'a follow-up keeps the turn taint');

  const rejected = [];
  await sendComposedCard(store, render, composedLabels(composed), binding, 'user', 'Nội dung đủ dài', async body => {
    rejected.push(body);
    if (body.flags === MessageFlags.IsComponentsV2) {
      throw new DiscordAPIError({ message: 'Invalid Form Body', code: 50035 }, 50035, 400, 'POST', '/messages', {});
    }
    return { id: 'text' };
  });
  assert.deepEqual(rejected[1], { content: 'Nội dung đủ dài' });
});

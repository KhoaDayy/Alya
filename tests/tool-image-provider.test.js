import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComponentType, MessageFlags } from 'discord.js';
import sharp from 'sharp';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { picosPerUsd } from '../dist/budget/pricing.js';
import { imageModel } from '../dist/budget/tool-pricing.js';
import { readToolConfig } from '../dist/config.js';
import { openDatabase } from '../dist/db/database.js';
import { buildDiscordReply } from '../dist/discord/reply-presentation.js';
import { createResearchTools } from '../dist/discord/research-tools.js';
import { createTurnSkills } from '../dist/discord/turn-skills.js';
import { dispatchTool, identityToolFormatter } from '../dist/llm/tool-dispatch.js';
import { createRouterTools } from '../dist/providers/9router/tools.js';
import { createToolRegistry } from '../dist/tools/registry.js';

const name = 'image_generate';
const prompt = 'a small red apple on a white table';
const price = 0.015 * picosPerUsd;
const scope = { guildId: 'guild', userId: 'author', isAllowed: () => true };
const caption = 'Một quả táo đỏ nhỏ trên bàn trắng.';
const pixel = { height: 1, width: 1, channels: 3, background: 'red' };
const png = await sharp({ create: pixel }).png().toBuffer();
const output = (buffer = png) => Response.json({ data: [{ b64_json: buffer.toString('base64') }] });

function setup(t, { send = async () => output(), config = {}, vision = {} } = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const requests = t.mock.fn(send);
  const router = createRouterTools({ baseURL: 'http://127.0.0.1:20128/v1', apiKey: 'test-key', imageModel, ...config }, ledger, requests);
  const screen = t.mock.fn(async () => ({ images: [{ caption }] }));
  const onBlocked = t.mock.fn();
  const research = createResearchTools(router, {
    screenImagePrompt: async () => 'safe', screen: async () => 'safe',
  }, { enabled: true, prepare: screen, ...vision }, scope, prompt, { wantsImage: true }, onBlocked);
  const registry = createToolRegistry('discord', research.candidates);
  const offered = registry.names();
  const invokedEffects = new Set();
  const dispatch = (description = prompt, signal) => dispatchTool({
    registry, offered, name, invokedEffects, args: JSON.stringify({ prompt: description }),
    timeoutMs: 5_000, isAllowed: scope.isAllowed, signal,
  });
  return { ledger, requests, screen, onBlocked, research, registry, offered, dispatch };
}

test('the default FLUX route can be disabled and tao-anh requires a priced route and vision', async t => {
  assert.equal(readToolConfig({}).imageModel, 'cf/@cf/black-forest-labs/flux-2-klein-9b');
  assert.equal(readToolConfig({ AI_IMAGE_MODEL: '' }).imageModel, undefined);
  for (const [config, vision, reason] of [
    [{ imageModel: undefined }, {}, 'provider_not_configured'],
    [{ imageModel: 'unpriced' }, {}, 'provider_not_configured'],
    [{}, { enabled: false }, 'vision_disabled'],
  ]) {
    const { offered, registry, dispatch, requests } = setup(t, { config, vision });
    assert.equal(registry.entry(name).metadata.availability.reason, reason);
    assert.doesNotMatch(createTurnSkills(offered)?.index ?? '', /tao-anh/);
    assert.equal((await dispatch()).result.code, 'unavailable');
    assert.equal(requests.mock.callCount(), 0);
  }
});

test('FLUX 1024x1024 settles USD 0.015 and sends screened bytes in one V2 gallery item', async t => {
  const { dispatch, ledger, research, requests, offered, screen } = setup(t);
  assert.match(createTurnSkills(offered).index, /tao-anh/);
  const { result } = await dispatch();
  assert.deepEqual(result, { status: 'ok', data: { generated: true, filename: 'alya.png' } });
  const [url, request] = requests.mock.calls[0].arguments;
  assert.equal(url.pathname, '/v1/images/generations');
  assert.equal(request.method, 'POST');
  assert.deepEqual(JSON.parse(request.body), { model: imageModel, prompt, n: 1, size: '1024x1024', response_format: 'b64_json' });
  const [, [{ input }], , includePrimary, moderate] = screen.mock.calls[0].arguments;
  assert.equal(input.url, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(includePrimary, false);
  assert.equal(moderate, true);
  assert.equal(ledger.summary().spent, price);
  assert.equal(ledger.summary().reserved, 0);

  const reply = buildDiscordReply('Ảnh của cậu đây.', research.image());
  assert.equal(reply.flags, MessageFlags.IsComponentsV2);
  assert.equal(reply.content, undefined);
  assert.deepEqual(reply.files, [{ attachment: png, name: 'alya.png' }]);
  const [text, gallery] = reply.components.map(component => component.toJSON());
  assert.equal(text.type, ComponentType.TextDisplay);
  assert.equal(gallery.type, ComponentType.MediaGallery);
  assert.equal(gallery.items.length, 1);
  assert.equal(gallery.items[0].media.url, 'attachment://alya.png');
  assert.equal(gallery.items[0].description, caption);
});

test('a valid JPEG passes the same vision and attachment gate', async t => {
  const jpeg = await sharp({ create: pixel }).jpeg().toBuffer();
  const { dispatch, research, screen } = setup(t, { send: async () => output(jpeg) });
  assert.equal((await dispatch()).result.status, 'ok');
  const [, [{ input }]] = screen.mock.calls[0].arguments;
  assert.equal(input.url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
  assert.equal(research.image().name, 'alya.jpg');
  assert.deepEqual(research.image().buffer, jpeg);
});

for (const [status, code] of [[401, 'denied'], [403, 'denied'], [429, 'rate_limited']]) {
  test(`HTTP ${status} returns ${code} and releases the billed amount`, async t => {
    const { dispatch, ledger, requests, research } = setup(t, {
      send: async () => Response.json({ error: { message: 'private upstream quota 123' } }, { status }),
    });
    const { result, attempts } = await dispatch();
    assert.equal(result.code, code);
    assert.equal(attempts, 1);
    assert.doesNotMatch(identityToolFormatter({ result }).content, /private|quota|123/i);
    assert.equal(requests.mock.callCount(), 1);
    assert.equal(ledger.summary().reserved, 0);
    assert.equal(ledger.summary().spent, 0);
    assert.equal(research.image(), undefined);
  });
}

for (const [code, error] of [
  ['timeout', new DOMException('timeout', 'TimeoutError')],
  ['execution_unknown', new TypeError('connection closed after POST')],
]) {
  test(`${code} retains the reservation and never replays the generation`, async t => {
    const { dispatch, ledger, requests, research } = setup(t, { send: async () => { throw error; } });
    const { result, attempts } = await dispatch();
    assert.equal(result.code, code);
    assert.equal(attempts, 1);
    assert.equal((await dispatch('A different apple')).result.code, 'denied');
    assert.equal(requests.mock.callCount(), 1);
    assert.equal(ledger.summary().reserved, price);
    assert.equal(ledger.summary().spent, 0);
    assert.equal(research.image(), undefined);
  });
}

test('generation can settle after turn cancellation without screening or attaching an image', async t => {
  const started = Promise.withResolvers();
  const provider = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const stop = new AbortController();
  const { dispatch, ledger, requests, screen, research } = setup(t, {
    send: async (_url, request) => {
      started.resolve(request.signal);
      return provider.promise;
    },
  });
  const settleTool = ledger.settleTool;
  t.mock.method(ledger, 'settleTool', (id, cost) => {
    const result = settleTool(id, cost);
    settled.resolve();
    return result;
  });

  const pending = dispatch(prompt, stop.signal);
  const providerSignal = await started.promise;
  stop.abort();
  assert.equal((await pending).result.code, 'execution_unknown');
  assert.equal(providerSignal.aborted, false);
  provider.resolve(output());
  await settled.promise;
  assert.equal(ledger.summary().spent, price);
  assert.equal(ledger.summary().reserved, 0);
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(screen.mock.callCount(), 0);
  assert.equal(research.image(), undefined);
});

test('reaching the local image quota never discloses usage or calls the provider', async t => {
  const { dispatch, ledger, requests } = setup(t);
  for (let used = 0; used < 5; used++) {
    const hold = ledger.reserveTool(scope.guildId, scope.userId, 'image', imageModel);
    assert.equal(hold.status, 'reserved');
    ledger.settleTool(hold.id, price);
  }
  const { result } = await dispatch();
  assert.equal(result.code, 'rate_limited');
  assert.doesNotMatch(identityToolFormatter({ result }).content, /quota|hạn mức|USD|0\.015/i);
  assert.equal(requests.mock.callCount(), 0);
});

test('rejects corrupt images, oversized PNG/JPEG and image buffers over 6 MiB before vision', async t => {
  const wide = sharp({ create: { ...pixel, width: 1025 } });
  const damaged = png.subarray(0, png.length - 19);
  for (const image of [damaged, await wide.clone().png().toBuffer(), await wide.jpeg().toBuffer(), Buffer.alloc(6 * 1024 ** 2 + 1)]) {
    const { dispatch, ledger, research, screen } = setup(t, { send: async () => output(image) });
    assert.equal((await dispatch()).result.code, 'execution_failed');
    assert.equal(screen.mock.callCount(), 0);
    assert.equal(research.image(), undefined);
    assert.equal(ledger.summary().spent, price);
    assert.equal(ledger.summary().reserved, 0);
  }
});

test('refuses URLs and multiple outputs without fetching anything else', async t => {
  for (const data of [
    [{ url: 'https://example.org/image.png' }],
    Array(2).fill({ b64_json: png.toString('base64') }),
  ]) {
    const { dispatch, ledger, requests, screen } = setup(t, { send: async () => Response.json({ data }) });
    assert.equal((await dispatch()).result.code, 'execution_failed');
    assert.equal(requests.mock.callCount(), 1);
    assert.equal(screen.mock.callCount(), 0);
    assert.equal(ledger.summary().reserved, price);
  }
});

test('vision must approve the returned image before it can become an attachment', async t => {
  const cases = [
    [{ blocked: true, images: [{ caption }] }, 'blocked', 1],
    [{ images: [] }, 'unavailable', 0],
  ];
  for (const [verdict, code, blockCount] of cases) {
    const { dispatch, ledger, research, onBlocked } = setup(t, { vision: { prepare: async () => verdict } });
    assert.equal((await dispatch()).result.code, code);
    assert.equal(onBlocked.mock.callCount(), blockCount);
    assert.equal(research.image(), undefined);
    assert.equal(ledger.summary().spent, price);
  }
});

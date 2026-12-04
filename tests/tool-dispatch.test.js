import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { runChatTurn } from '../dist/llm/agent-turn.js';
import { defineClarifyTool } from '../dist/tools/clarify.js';
import { defineTool } from '../dist/tools/definition.js';
import { defineHeartbeatManageTool } from '../dist/tools/heartbeat-manage.js';
import { createToolRegistry } from '../dist/tools/registry.js';
import { formatToolResult, TOOL_RESULT_RESERVE_BYTES } from '../dist/tools/result-budget.js';
import { defineHistoryTool } from '../dist/tools/search-history.js';

const call = (id, name, args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });
const tool = (name, handler, metadata = {}, schema = z.strictObject({})) =>
  defineTool(name, 'Test tool.', schema, {
    turns: ['discord', 'heartbeat'], permissions: [], effects: ['read'], resultLimitBytes: 1_024, ...metadata,
  }, handler);
const failed = (code, message, retryable) => ({ status: 'error', code, message, retryable });

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function heartbeatCreateTool(fetch, create) {
  const channelId = '111111111111111111';
  const member = { id: 'user' };
  const guild = { channels: { fetch }, members: { me: member, fetch: async () => member } };
  return defineHeartbeatManageTool({ create }, { has: () => true }, () => true, {
    guild, guildId: 'guild', channelId, member, author: member, id: 'message',
    content: 'Cứ hai phút tóm tắt kênh này giúp tớ.',
  });
}

function setup(registry, respond) {
  const requests = [];
  const events = [];
  let reserved = 0;
  const settled = [];
  const ledger = {
    reserveChat: () => ({ status: 'reserved', id: ++reserved }),
    settleChat: id => { settled.push(id); return 'settled'; },
    settleChatEstimate: id => { settled.push(id); },
  };
  const router = { chat: { completions: { async create(request, options) {
    requests.push({ ...request, signal: options.signal });
    const message = await respond(requests.length, request, options.signal);
    return { choices: [{ message }] };
  } } } };
  return {
    requests, events, settled, reserved: () => reserved,
    run: ({ isAllowed = () => true, screen, signal, options, userReply = false } = {}) => runChatTurn(router, ledger, {
      model: 'test-model', messages: [{ role: 'user', content: 'Tin hiện tại.' }],
      guildId: 'guild', userId: 'user', signal, userReply,
    }, registry, isAllowed, screen, undefined, { onDispatch: event => events.push(event), ...options }),
  };
}

const readResults = request => request.messages.filter(message => message.role === 'tool')
  .map(message => [message.tool_call_id, JSON.parse(message.content)]);
const status = event => [event.toolName, event.status === 'error' ? event.code : event.status, event.attempts];

test('dispatch validates before invoking and pairs every admitted call with a short result', async () => {
  const registry = createToolRegistry('discord', [
    tool('read', () => assert.fail('invalid arguments reached the handler')),
    tool('throwing', () => { throw new Error('private provider payload'); }),
  ]);
  const calls = [
    call('json', 'read', '{private argument'), call('schema', 'read', '{"extra":1}'),
    call('unknown', 'secret_tool_name'), call('throws', 'throwing'),
  ];
  const turn = setup(registry, round => round === 1 ? { tool_calls: calls } : { content: 'Xong.' });

  assert.equal((await turn.run()).content, 'Xong.');
  const results = readResults(turn.requests[1]);
  assert.deepEqual(results.map(([id, value]) => [id, value.code]), [
    ['json', 'invalid_args'], ['schema', 'invalid_args'], ['unknown', 'denied'], ['throws', 'execution_failed'],
  ]);
  assert.deepEqual(turn.events.map(status), [
    ['read', 'invalid_args', 0], ['read', 'invalid_args', 0], [undefined, 'denied', 0], ['throwing', 'execution_failed', 1],
  ]);
  assert.doesNotMatch(JSON.stringify(results), /private|secret/);
  assert.doesNotMatch(JSON.stringify(turn.events), /private|secret|throws/);
  assert.deepEqual(turn.events.map(event => event.callIndex), [1, 2, 3, 4]);
  assert.equal(new Set(turn.events.map(event => event.turnId)).size, 1);
  assert.equal(new Set(turn.events.map(event => event.callId)).size, 4);
});

test('schema errors and legacy argument checks keep a short correction for the model', async () => {
  const registry = createToolRegistry('discord', [
    heartbeatCreateTool(() => assert.fail('invalid cron reached Discord'), () => assert.fail('invalid cron was saved')),
    defineHistoryTool(() => assert.fail('invalid range reached the archive')),
    tool('legacy_validation', () => ({ error: 'Cần nhập mã vùng.', code: 'invalid_args' })),
    tool('provider', () => ({ error: 'Ngày bắt đầu cần sớm hơn hoặc bằng ngày kết thúc.' })),
  ], new Set(['manage_heartbeat', 'read_archive']));
  const turn = setup(registry, round => round === 1 ? { tool_calls: [
    call('schema', 'heartbeat_manage', '{"action":"create","cron":3,"private-key":"private value"}'),
    call('cron', 'heartbeat_manage', '{"action":"create","cron":"bad cron","instruction":"Tóm tắt"}'),
    call('range', 'search_history', '{"query":"hẹn","after":"2026-12-09","before":"2026-12-01"}'),
    call('legacy-validation', 'legacy_validation'),
    call('legacy-provider', 'provider'),
  ] } : { content: 'Đã hiểu.' });

  await turn.run({ options: { limits: { toolCalls: 5 } } });
  const results = readResults(turn.requests[1]);
  assert.equal(results[0][1].code, 'invalid_args');
  assert.match(results[0][1].message, /cron/);
  assert.doesNotMatch(results[0][1].message, /private/);
  assert.deepEqual(results.slice(1), [
    ['cron', { status: 'error', code: 'invalid_args', message: 'Cần cron 5 trường hợp lệ, cách ít nhất 15 phút giữa các lượt.' }],
    ['range', { status: 'error', code: 'invalid_args', message: 'Ngày bắt đầu cần sớm hơn hoặc bằng ngày kết thúc.' }],
    ['legacy-validation', { status: 'error', code: 'invalid_args', message: 'Cần nhập mã vùng.' }],
    ['legacy-provider', { status: 'error', code: 'execution_failed', message: 'Công cụ không lấy được kết quả.' }],
  ]);
});

test('direct execute preserves the cancellation signal captured by a legacy adapter', async () => {
  const controller = new AbortController();
  const scoped = tool('scoped', (_, execution) => ({
    cancelled: (execution?.signal ?? controller.signal).aborted,
  }));
  controller.abort();
  assert.deepEqual(JSON.parse(await scoped.execute('{}')), { cancelled: true });
});

test('malformed and repeated IDs never enter the transcript or consume the call budget', async () => {
  let calls = 0;
  const registry = createToolRegistry('discord', [tool('read', () => ({ value: ++calls }))]);
  const turn = setup(registry, round => {
    if (round === 1) return { tool_calls: [
      null, call(' ', 'read'), call(4, 'read'), call('bad-args', 'read', []),
      call('one', 'read'), call('one', 'read'), call('two', 'read'),
    ] };
    if (round === 2) return { tool_calls: [call('one', 'read'), call('three', 'read')] };
    return { content: 'Xong.' };
  });
  await turn.run();
  const transcript = turn.requests[2].messages;
  assert.deepEqual(transcript.filter(item => item.role === 'assistant').flatMap(item => item.tool_calls.map(call => call.id)),
    ['one', 'two', 'three']);
  assert.deepEqual(readResults(turn.requests[2]), ['one', 'two', 'three'].map((id, index) =>
    [id, { status: 'ok', data: { value: index + 1 } }]));
  assert.equal(calls, 3);
});

test('heartbeat rejects Discord tools and rechecks withdrawn grants and provider availability within a batch', async () => {
  const permissions = new Set(['read_archive']);
  const unavailable = tool('provider', () => assert.fail('provider was withdrawn'));
  const registry = createToolRegistry('heartbeat', [
    tool('first', () => {
      permissions.delete('read_archive');
      unavailable.metadata.availability = { status: 'unavailable', reason: 'provider_not_configured' };
      return { checked: true };
    }),
    tool('archive', () => assert.fail('archive access was withdrawn'), { permissions: ['read_archive'] }),
    unavailable,
    tool('discord_only', () => assert.fail('wrong turn'), { turns: ['discord'] }),
  ], permissions);
  const turn = setup(registry, round => round === 1
    ? { tool_calls: ['first', 'archive', 'provider', 'discord_only'].map(name => call(name, name)) } : { content: 'Báo cáo.' });
  await turn.run();
  assert.deepEqual(turn.requests[0].tools.map(item => item.function.name), ['first', 'archive', 'provider']);
  assert.deepEqual(turn.events.map(status), [
    ['first', 'ok', 1], ['archive', 'denied', 0], ['provider', 'unavailable', 0], ['discord_only', 'denied', 0],
  ]);
  assert.ok(turn.events.every(event => event.turnKind === 'heartbeat'));
});

test('a forged call to an unavailable provider is denied a handler even in a turn with no tools offered', async () => {
  const registry = createToolRegistry('discord', [tool('provider', () => assert.fail('provider is disabled'), {
    availability: { status: 'unavailable', reason: 'provider_not_configured' },
  })]);
  const turn = setup(registry, round => round === 1 ? { tool_calls: [call('p', 'provider')] } : { content: 'Chưa có dữ liệu.' });
  await turn.run();
  assert.equal(turn.requests[0].tools, undefined);
  assert.deepEqual(turn.events.map(status), [['provider', 'unavailable', 0]]);
});

test('the model and call limits independently reserve one last synthesis request without tools', async () => {
  const registry = createToolRegistry('discord', [tool('read', () => ({ value: true }))]);
  const answer = round => ({ content: 'Tổng hợp.', tool_calls: [call(`call-${round}`, 'read')] });
  const defaultTurn = setup(registry, answer);
  assert.equal((await defaultTurn.run()).content, 'Tổng hợp.');
  assert.equal(defaultTurn.requests.length, 5);
  assert.equal(defaultTurn.requests[4].tools, undefined);
  assert.equal(readResults(defaultTurn.requests[4]).length, 4);
  assert.deepEqual(defaultTurn.settled, [1, 2, 3, 4, 5]);

  const shorterTurn = setup(registry, answer);
  await shorterTurn.run({ options: { limits: { modelRequests: 2 } } });
  assert.equal(shorterTurn.requests.length, 2);
  assert.equal(shorterTurn.requests[1].tools, undefined);
  assert.equal(readResults(shorterTurn.requests[1]).length, 1);
});

test('user chat admits twelve regular calls across rounds without charging skill tools', async () => {
  const registry = createToolRegistry('discord', [
    tool('read', () => ({ value: true })),
    tool('skills_list', () => ({ skills: [] })),
    tool('skill_view', () => ({ text: 'Skill instructions.' })),
  ]);
  const turn = setup(registry, (round, request) => {
    if (round === 1) return { tool_calls: [call('list', 'skills_list')] };
    if (round <= 13) return { tool_calls: [call(`read-${round}`, 'read')] };
    assert.ok(request.tools.every(item => item.function.name !== 'read'));
    if (round === 14) return { tool_calls: [call('beyond-cap', 'read'), call('view', 'skill_view')] };
    return { content: 'Xong.' };
  });
  assert.equal((await turn.run({ userReply: true })).content, 'Xong.');
  assert.equal(turn.requests.length, 15);
  assert.deepEqual(turn.events.map(event => event.toolName), ['skills_list', ...Array(12).fill('read'), 'skill_view']);
  const results = turn.requests.at(-1).messages.filter(message => message.role === 'tool');
  assert.equal(results.length, 14);
  assert.ok(results.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0) <= 64 * 1024);
});

test('channel revocation discards in-flight data and cancels later calls and synthesis', async () => {
  let allowed = true;
  const registry = createToolRegistry('discord', [
    tool('first', () => { allowed = false; return { value: 'private history' }; }),
    tool('second', () => assert.fail('handler called after permission loss')),
  ]);
  const turn = setup(registry, () => ({ tool_calls: [call('a', 'first'), call('b', 'second')] }));
  const result = await turn.run({ isAllowed: () => allowed, screen: () => assert.fail('screened revoked data') });
  assert.equal(result.status, 'cancelled');
  assert.equal(turn.requests.length, 1);
  assert.deepEqual(turn.events.map(status), [['first', 'cancelled', 1], ['second', 'cancelled', 0]]);
});

test('clarify captures the direct reply and stops the rest of the batch and the model', async () => {
  let question;
  const registry = createToolRegistry('discord', [
    defineClarifyTool(value => { question = value; }),
    tool('write', () => assert.fail('write called after clarify'), { effects: ['write'] }),
  ]);
  const turn = setup(registry, () => ({ tool_calls: [
    call('question', 'clarify', '{"question":"Cậu muốn tra ở đâu?"}'), call('write', 'write'),
  ] }));
  assert.equal((await turn.run()).status, 'clarified');
  assert.equal(question, 'Cậu muốn tra ở đâu?');
  assert.equal(turn.requests.length, 1);
  assert.deepEqual(turn.events.map(status), [['clarify', 'ok', 1], ['write', 'cancelled', 0]]);
});

test('only pure reads retry a confirmed pre-execution failure, and reissued writes do not replay', async () => {
  const retrySignals = [];
  let writes = 0;
  let bills = 0;
  const registry = createToolRegistry('discord', [
    tool('pure_read', (_, { signal }) => {
      retrySignals.push(signal);
      return failed('unavailable', 'Thử lại sau.', true);
    }),
    tool('write', () => { writes++; throw new Error('write acknowledgement lost'); }, { effects: ['write'] }),
    tool('paid_read', () => { bills++; return failed('rate_limited', 'quota: 123', true); }, { effects: ['read', 'billable'] }),
  ]);
  const turn = setup(registry, round => {
    if (round === 1) return { tool_calls: [call('a', 'pure_read'), call('b', 'write'), call('c', 'paid_read')] };
    if (round === 2) return { tool_calls: [call('b-again', 'write', ' { } ')] };
    return { content: 'Xong.' };
  });
  await turn.run();
  assert.equal(retrySignals.length, 2);
  assert.equal(retrySignals[0], retrySignals[1]);
  assert.equal(writes, 1);
  assert.equal(bills, 1);
  assert.deepEqual(turn.events.map(status), [
    ['pure_read', 'unavailable', 2], ['write', 'execution_failed', 1], ['paid_read', 'rate_limited', 1], ['write', 'denied', 0],
  ]);
  assert.doesNotMatch(JSON.stringify(readResults(turn.requests[2])), /quota|123|acknowledgement/);
});

test('validated arguments narrow the effects for retry and replay protection', async () => {
  const classified = [];
  const invoked = [];
  const schema = z.strictObject({ action: z.string().trim().pipe(z.enum(['list', 'update'])) });
  const registry = createToolRegistry('discord', [tool('heartbeat_manage', ({ action }) => {
    invoked.push(action);
    if (action === 'list' && invoked.length === 2) return { schedules: [] };
    return { ...failed('unavailable', 'Chưa thực hiện được.', true), error: 'Chưa thực hiện được.' };
  }, {
    effects: ['read', 'write'],
    effectsForArgs: ({ action }) => {
      classified.push(action);
      return action === 'list' ? ['read'] : ['read', 'write'];
    },
  }, schema)]);
  const turn = setup(registry, round => round === 1 ? { tool_calls: [
    call('invalid', 'heartbeat_manage', '{"action":"invalid"}'),
    call('list', 'heartbeat_manage', '{"action":" list "}'),
    call('update', 'heartbeat_manage', '{"action":"update"}'),
    call('repeat', 'heartbeat_manage', '{"action":" update "}'),
  ] } : { content: 'Xong.' });

  await turn.run();
  assert.deepEqual(classified, ['list', 'update', 'update']);
  assert.deepEqual(invoked, ['list', 'list', 'update']);
  assert.deepEqual(turn.events.map(({ status, code, attempts }) => [code ?? status, attempts]),
    [['invalid_args', 0], ['ok', 2], ['unavailable', 1], ['denied', 0]]);
  assert.deepEqual(readResults(turn.requests[1])[1], ['list', { status: 'ok', data: { schedules: [] } }]);
});

test('a timed-out billable handler aborts once and skips shared-state work before synthesis', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const started = deferred();
  const pending = deferred();
  const registry = createToolRegistry('discord', [
    tool('image_generate', (_, context) => { started.resolve(context); return pending.promise; }, { effects: ['write', 'billable'] }),
    tool('second', () => assert.fail('shared state accessed after timeout')),
  ]);
  const turn = setup(registry, round => round === 1
    ? { tool_calls: [call('image', 'image_generate'), call('second', 'second')] } : { content: 'Chưa tạo được ảnh.' });
  const result = turn.run({ options: { now: Date.now, limits: { toolTimeoutMs: 100, turnTimeoutMs: 500 } } });
  const execution = await started.promise;
  t.mock.timers.tick(100);
  assert.equal((await result).content, 'Chưa tạo được ảnh.');
  assert.equal(execution.signal.aborted, true);
  assert.equal(execution.isAllowed(), false);
  assert.equal(turn.requests[1].tools, undefined);
  assert.deepEqual(turn.events.map(status), [['image_generate', 'execution_unknown', 1], ['second', 'cancelled', 0]]);
  assert.equal(turn.events[0].durationMs, 100);
  assert.deepEqual(readResults(turn.requests[1]).map(([id, data]) => [id, data.code]),
    [['image', 'execution_unknown'], ['second', 'cancelled']]);
  pending.resolve({ generated: true });
});

test('deadline reports uncertain heartbeat writes and prevents replay if Discord resolves late', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const requested = deferred();
  const pendingChannel = deferred();
  const channel = { isSendable: () => true, isThread: () => false, permissionsFor: () => ({ has: () => true }) };
  let fetches = 0;
  let writes = 0;
  const heartbeat = heartbeatCreateTool(() => {
    fetches++;
    requested.resolve();
    return pendingChannel.promise;
  }, schedule => {
    writes++;
    return { ...schedule, id: 1, nextAt: Date.now() };
  });
  const registry = createToolRegistry('discord', [heartbeat], new Set(['manage_heartbeat']));
  const createArgs = '{"action":"create","cron":"*/15 * * * *","instruction":"Tóm tắt"}';
  const turn = setup(registry, round => round === 1 ? { tool_calls: [
    call('original', 'heartbeat_manage', createArgs), call('batch-replay', 'heartbeat_manage', createArgs),
  ] } : { content: 'Cần kiểm tra lại lịch.', tool_calls: [call('model-replay', 'heartbeat_manage', createArgs)] });

  const running = turn.run({ options: { now: Date.now, limits: { toolTimeoutMs: 100, turnTimeoutMs: 500 } } });
  await requested.promise;
  t.mock.timers.tick(100);
  assert.equal((await running).content, 'Cần kiểm tra lại lịch.');
  assert.equal(writes, 0);
  assert.equal(turn.requests[1].tools, undefined);
  pendingChannel.resolve(channel);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(fetches, 1);
  assert.equal(writes, 0);
  assert.deepEqual(turn.events.map(status),
    [['heartbeat_manage', 'execution_unknown', 1], ['heartbeat_manage', 'cancelled', 0]]);
  const results = readResults(turn.requests[1]);
  assert.deepEqual(results.map(([id, data]) => [id, data.code]),
    [['original', 'execution_unknown'], ['batch-replay', 'cancelled']]);
  assert.match(results[0][1].message, /chưa xác định/i);
});

test('retry shares the first attempt deadline and can exhaust the whole turn deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const first = deferred();
  const second = deferred();
  let attempts = 0;
  const registry = createToolRegistry('discord', [tool('read', async () => {
    if (++attempts === 1) {
      await new Promise(resolve => setTimeout(resolve, 70));
      return failed('timeout', 'Chưa chạy.', true);
    }
    second.resolve();
    return first.promise;
  })]);
  const turn = setup(registry, () => ({ tool_calls: [call('first', 'read')] }));
  const result = turn.run({ options: { now: Date.now, limits: { toolTimeoutMs: 100, turnTimeoutMs: 100 } } });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(70);
  await second.promise;
  t.mock.timers.tick(30);
  assert.equal((await result).status, 'timeout');
  assert.deepEqual(turn.events.map(status), [['read', 'timeout', 2]]);
  assert.equal(turn.requests.length, 1);
  first.resolve({ value: true });
});

test('the default handler deadline covers generation, vision and moderation in the image route', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const started = deferred();
  const registry = createToolRegistry('discord', [tool('image_generate', async (_, execution) => {
    started.resolve(execution.signal);
    await new Promise(resolve => setTimeout(resolve, 124_000));
    return { generated: true };
  }, { effects: ['write', 'billable'] })]);
  const turn = setup(registry, round => round === 1
    ? { tool_calls: [call('image', 'image_generate')] } : { content: 'Ảnh của cậu.' });
  const result = turn.run({ options: { now: Date.now } });
  const signal = await started.promise;
  t.mock.timers.tick(124_000);
  assert.equal((await result).content, 'Ảnh của cậu.');
  assert.equal(signal.aborted, false);
  assert.deepEqual(turn.events.map(status), [['image_generate', 'ok', 1]]);
});

test('an external abort stops a pending model request and leaves ambiguous usage reserved', async () => {
  const started = deferred();
  const pending = deferred();
  const turn = setup(createToolRegistry('discord', []), (_round, _request, signal) => {
    started.resolve(signal);
    return pending.promise;
  });
  const parent = new AbortController();
  const result = turn.run({ signal: parent.signal });
  const modelSignal = await started.promise;
  parent.abort();
  assert.equal((await result).status, 'cancelled');
  assert.equal(modelSignal.aborted, true);
  assert.equal(turn.requests.length, 1);
  assert.equal(turn.reserved(), 1);
  assert.deepEqual(turn.settled, []);
  pending.resolve({ content: 'Kết quả đến muộn.' });
});

test('formatter receives screened partial data, byte allowance and safe errors, and emits only trace metadata', async t => {
  const registry = createToolRegistry('discord', [
    tool('partial', () => ({ status: 'partial', data: { page: 'đã duyệt' }, issues: [
      { code: 'execution_failed', message: 'provider private response' },
    ] })),
    tool('blocked', () => ({ body: 'raw rejected output' })),
  ]);
  const turn = setup(registry, round => round === 1
    ? { tool_calls: [call('p', 'partial'), call('b', 'blocked')] } : { content: 'Xong.' });
  const input = [];
  const screened = [];
  const log = t.mock.method(console, 'warn', () => {});
  const result = await turn.run({
    screen: async (name, raw) => {
      screened.push([name, raw]);
      return name === 'blocked' ? { code: 'blocked', message: 'Nội dung đã chặn.' } : raw;
    },
    options: {
      limits: { resultLimitBytes: 300, modelRequests: 2 },
      formatToolResult(args) {
        input.push(args);
        return formatToolResult(args);
      },
      onDispatch(event) {
        turn.events.push(event);
        if (event.callIndex === 1) throw new Error('trace store unavailable');
      },
    },
  });
  assert.equal(result.content, 'Xong.');
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(screened.map(([name]) => name), ['partial', 'blocked']);
  assert.equal(input[0].remainingTurnBytes, 300 - TOOL_RESULT_RESERVE_BYTES);
  assert.equal(input[1].remainingTurnBytes, 300 - Buffer.byteLength(JSON.stringify(input[0].result)));
  assert.equal(input[0].resultLimitBytes, 1_024);
  assert.equal(input[0].result.data.page, 'đã duyệt');
  assert.equal(input[1].result.code, 'blocked');
  assert.doesNotMatch(JSON.stringify(input), /raw rejected|provider private/);
  assert.deepEqual(turn.events.map(status), [['partial', 'partial', 1], ['blocked', 'blocked', 1]]);
  assert.deepEqual(turn.events.map(event => event.truncated), [false, false]);
  assert.doesNotMatch(JSON.stringify(turn.events), /đã duyệt|raw rejected|provider private/);
});

test('the runtime budgets UTF-8 across rounds and reserves results for pending calls', async () => {
  const limit = 500;
  const registry = createToolRegistry('discord', [
    tool('history', () => ({ text: 'Tin đã duyệt 🌦️' })),
    tool('long', () => ({ content: 'Nguồn dữ liệu 🌦️'.repeat(400) })),
  ]);
  const turn = setup(registry, round => {
    if (round === 1) return { tool_calls: [call('history', 'history')] };
    if (round === 2) return { tool_calls: [call('long', 'long'), call('bad-1', 'other'), call('bad-2', 'other')] };
    return { content: 'Xong.' };
  });
  await turn.run({ options: { limits: { resultLimitBytes: limit } } });
  const messages = turn.requests[2].messages.filter(message => message.role === 'tool');
  assert.deepEqual(messages.map(message => message.tool_call_id), ['history', 'long', 'bad-1', 'bad-2']);
  const [historyBytes, longBytes] = messages.map(message => Buffer.byteLength(message.content));
  assert.ok(longBytes <= limit - historyBytes - 2 * TOOL_RESULT_RESERVE_BYTES);
  assert.ok(messages.reduce((total, message) => total + Buffer.byteLength(message.content), 0) <= limit);
  assert.deepEqual(readResults(turn.requests[2]).map(([, value]) => value.code ?? value.status),
    ['ok', 'ok', 'denied', 'denied']);
  assert.deepEqual(turn.events.map(event => event.truncated), [false, true, true, true]);
});

test('a failed custom formatter uses the same budget and exhaustion forces synthesis', async () => {
  const registry = createToolRegistry('discord', [tool('read', () => ({ text: 'Không lọt vào transcript' }))]);
  const turn = setup(registry, round => round === 1
    ? { tool_calls: [call('first', 'read'), call('excess', 'read')] } : { content: 'Xong.' });
  await turn.run({ options: {
    limits: { resultLimitBytes: 1 },
    formatToolResult() { throw new Error('Private formatter error'); },
  } });
  assert.deepEqual(readResults(turn.requests[1]), [['first', 0]]);
  assert.equal(turn.requests[1].tools, undefined);
  assert.deepEqual(turn.events.map(status), [['read', 'execution_failed', 1]]);
  assert.equal(turn.events[0].truncated, true);
});

test('a first result near 64 KiB leaves room for every successful call in this and later batches', async () => {
  const turnLimit = 64 * 1024;
  const smallerToolLimit = 64;
  const registry = createToolRegistry('discord', [
    tool('large', () => ({ content: 'ế'.repeat(turnLimit) }), { resultLimitBytes: turnLimit }),
    tool('short', () => ({ value: 7 })),
    tool('capped', () => ({ content: 'ế'.repeat(500) }), { resultLimitBytes: smallerToolLimit }),
  ]);
  const turn = setup(registry, round => {
    if (round === 1) return { tool_calls: [call('large', 'large'), call('same-batch', 'short')] };
    if (round === 2) return { tool_calls: [call('next-batch', 'capped'), call('last', 'short')] };
    return { content: 'Xong.' };
  });

  assert.equal((await turn.run()).content, 'Xong.');
  const messages = turn.requests[2].messages.filter(message => message.role === 'tool');
  assert.deepEqual(messages.map(message => message.tool_call_id), ['large', 'same-batch', 'next-batch', 'last']);
  assert.deepEqual(messages.map(message => JSON.parse(message.content).status), ['ok', 'ok', 'ok', 'ok']);
  const sizes = messages.map(message => Buffer.byteLength(message.content));
  assert.ok(sizes[0] <= turnLimit - 3 * TOOL_RESULT_RESERVE_BYTES);
  assert.ok(sizes[2] <= smallerToolLimit);
  assert.ok(sizes.reduce((total, size) => total + size, 0) <= turnLimit);
  assert.deepEqual(turn.events.map(status), [['large', 'ok', 1], ['short', 'ok', 1], ['capped', 'ok', 1], ['short', 'ok', 1]]);
  assert.deepEqual(turn.events.map(event => event.truncated), [true, false, true, false]);
});

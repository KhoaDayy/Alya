import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { openDatabase } from '../dist/db/database.js';
import { createResearchTools } from '../dist/discord/research-tools.js';
import { createTurnSkills } from '../dist/discord/turn-skills.js';
import { runChatTurn } from '../dist/llm/agent-turn.js';
import { defineCalendarDateTool } from '../dist/tools/get-calendar-date.js';
import { defineLocalTimeTool } from '../dist/tools/get-local-time.js';
import { defineHeartbeatActivityTool } from '../dist/tools/heartbeat-activity.js';
import { defineReportRecentHistoryTool } from '../dist/tools/recent-history.js';
import { defineRememberTool } from '../dist/tools/remember.js';
import { defineHistoryTool } from '../dist/tools/search-history.js';
import { createToolRegistry } from '../dist/tools/registry.js';

test('each turn advertises only its registered tools, in order, and resolves their handlers by name', async () => {
  const timestamp = Date.parse('2026-12-02T11:00:00+07:00');
  const calendar = defineCalendarDateTool(timestamp);
  const localTime = defineLocalTimeTool(timestamp);
  const registry = createToolRegistry('discord', [calendar, localTime]);
  assert.deepEqual(registry.definitions, [calendar.definition, localTime.definition]);
  assert.equal(registry.get('get_local_time'), localTime);
  assert.equal(registry.get('get_calendar_date').schema.safeParse({ day_offset: 1 }).success, true);
  assert.equal(registry.get('get_calendar_date').schema.safeParse({ day_offset: '1' }).success, false);
  assert.ok(calendar.metadata.resultLimitBytes > 0);
  assert.deepEqual(calendar.metadata.effects, ['read']);
  assert.deepEqual(calendar.metadata.availability, { status: 'available' });
  assert.equal('metadata' in registry.definitions[0], false);
  assert.deepEqual(JSON.parse(await registry.get('get_calendar_date').execute('{}')),
    JSON.parse(await calendar.execute('{}')));
  assert.equal(createToolRegistry('discord', [calendar]).get('get_local_time'), undefined);
  assert.throws(() => createToolRegistry('discord', [calendar, calendar]), /get_calendar_date/);
});

test('Discord grants access to archived history and explicit remember separately', () => {
  const history = defineHistoryTool(() => ({ matches: [] }));
  const remember = defineRememberTool(() => ({ saved: true }));
  const registry = createToolRegistry('discord', [history, remember], new Set(['read_archive']));
  assert.deepEqual([...registry.names()], ['search_history']);
  assert.equal(registry.entry('remember').status, 'denied');
  assert.equal(registry.get('remember'), undefined);

  const explicit = createToolRegistry('discord', [history, remember], new Set(['read_archive', 'remember_current_message']));
  assert.deepEqual([...explicit.names()], ['search_history', 'remember']);
});

test('provider availability filters research tools and the skill index for that turn', async () => {
  const router = { canSearch: false, canFetch: true, canGenerate: true };
  const scope = { guildId: 'guild', userId: 'user', isAllowed: () => true };
  const route = { needsWeb: true, wantsImage: true, uncertain: false, canSearchHistory: false };
  const research = createResearchTools(router, {}, { enabled: false }, scope, 'Tìm nguồn và vẽ ảnh', route, () => {});
  const registry = createToolRegistry('discord', research.candidates);
  assert.deepEqual([...registry.names()], ['weather_forecast', 'web_extract', 'clarify']);
  assert.equal(registry.get('web_search'), undefined);
  assert.equal(registry.entry('web_search').metadata.availability.reason, 'provider_not_configured');
  assert.equal(registry.get('image_generate'), undefined);
  assert.equal(registry.entry('image_generate').metadata.availability.reason, 'vision_disabled');
  assert.equal(registry.entry('image_generate').status, 'unavailable');
  const image = research.candidates.find(tool => tool.definition.function.name === 'image_generate');
  assert.throws(() => registry.register(image), /image_generate/);

  const skills = createTurnSkills(registry.names());
  registry.register(skills.tool);
  assert.match(skills.index, /- doc-link:/);
  assert.doesNotMatch(skills.index, /- tao-anh:/);
  assert.ok(JSON.parse(await registry.get('skill_view').execute('{"name":"tao-anh"}')).error);
  assert.equal(JSON.parse(await registry.get('skill_view').execute('{"name":"doc-link"}')).name, 'doc-link');
});

test('image intent with no configured provider keeps both image generation and clarify out of the turn', () => {
  const router = { canSearch: false, canFetch: false, canGenerate: false };
  const scope = { guildId: 'guild', userId: 'user', isAllowed: () => true };
  const route = { needsWeb: false, wantsImage: true, uncertain: false, canSearchHistory: false };
  const research = createResearchTools(router, {}, { enabled: true }, scope, 'Vẽ ảnh', route, () => {});
  const registry = createToolRegistry('discord', research.candidates);
  assert.deepEqual(registry.definitions, []);
  assert.equal(registry.entry('image_generate').status, 'unavailable');
  assert.equal(registry.entry('clarify'), undefined);
});

test('heartbeat only advertises and dispatches report reads', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let writes = 0;
  const remember = defineRememberTool(() => { writes++; return { saved: true }; });
  const history = defineHistoryTool(() => ({ matches: [] }));
  const recent = defineReportRecentHistoryTool(() => ({ messages: [] }), () => 0);
  const activity = defineHeartbeatActivityTool(() => true, () => 0, () => ({ heartbeatErrors: 0 }));
  // A tool marked as eligible for heartbeat still has to pass the preset's effects check.
  const wrongEffect = { ...remember, metadata: { ...remember.metadata, turns: ['heartbeat'] } };
  const permissions = new Set(['read_archive', 'read_heartbeat_activity', 'remember_current_message']);
  const registry = createToolRegistry('heartbeat', [history, recent, activity, wrongEffect], permissions);
  assert.deepEqual([...registry.names()], ['search_history', 'recent_history', 'heartbeat_activity']);
  assert.equal(registry.entry('remember').status, 'wrong_turn');
  assert.equal(registry.get('remember'), undefined);

  const requests = [];
  const router = { chat: { completions: { async create(request) {
    requests.push(request);
    const toolCalls = [{ id: 'call-1', type: 'function', function: { name: 'remember', arguments: '{}' } }];
    const message = requests.length === 1 ? { tool_calls: toolCalls } : { content: 'Báo cáo.' };
    return { model: 'tencent/Hy4-flash', usage: { prompt_tokens: 15, completion_tokens: 10 }, choices: [{ message }] };
  } } } };
  const events = [];
  const result = await runChatTurn(router, createUsageLedger(db), {
    model: 'deepinfra/tencent/Hy4-flash', messages: [], guildId: 'guild', userId: 'user',
  }, registry, () => true, undefined, event => events.push(event));
  assert.equal(result.content, 'Báo cáo.');
  assert.deepEqual(requests[0].tools, registry.definitions);
  const denied = requests[1].messages.find(message => message.role === 'tool');
  assert.equal(denied.tool_call_id, 'call-1');
  assert.equal(JSON.parse(denied.content).code, 'denied');
  assert.deepEqual(events.map(event => event.outcome), ['denied']);
  assert.equal(writes, 0);
});

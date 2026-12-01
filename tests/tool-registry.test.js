import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineCalendarDateTool } from '../dist/tools/get-calendar-date.js';
import { defineLocalTimeTool } from '../dist/tools/get-local-time.js';
import { createToolRegistry } from '../dist/tools/registry.js';

test('each turn advertises only its registered tools, in order, and resolves their handlers by name', async () => {
  const timestamp = Date.parse('2026-12-02T11:00:00+07:00');
  const calendar = defineCalendarDateTool(timestamp);
  const localTime = defineLocalTimeTool(timestamp);
  const registry = createToolRegistry([calendar, localTime]);
  assert.deepEqual(registry.definitions, [calendar.definition, localTime.definition]);
  assert.equal(registry.get('get_local_time'), localTime);
  assert.deepEqual(JSON.parse(await registry.get('get_calendar_date').execute('{}')),
    JSON.parse(await calendar.execute('{}')));
  assert.equal(createToolRegistry([calendar]).get('get_local_time'), undefined);
  assert.throws(() => createToolRegistry([calendar, calendar]), /get_calendar_date/);
});

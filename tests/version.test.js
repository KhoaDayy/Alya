import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { MessageFlags } from 'discord.js';
import alyaCommand from '../dist/commands/entries/alya.command.js';
import { runningVersion, readBuildStamp } from '../dist/version.js';

test('build stamps the full commit and ISO date', () => {
  const { commit, builtAt } = readBuildStamp();
  const expected = process.env.ALYA_BUILD_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(commit, expected);
  assert.equal(new Date(builtAt).toISOString(), builtAt);
});

test('version labels the same build for production and staging', () => {
  const build = readBuildStamp();
  assert.deepEqual(runningVersion({}, build), {
    ...build, environment: 'production', status: `production · ${build.commit.slice(0, 7)}`,
  });
  assert.deepEqual(runningVersion({ ALYA_ENV: 'staging', DISCORD_APPLICATION_ID: '123456789012345678' }, build), {
    ...build, environment: 'staging', status: `staging · ${build.commit.slice(0, 7)}`,
  });
  assert.throws(() => runningVersion({ ALYA_ENV: 'staging' }), /DISCORD_APPLICATION_ID/);
  assert.throws(() => runningVersion({ ALYA_ENV: 'stage' }), /ALYA_ENV/);
});

test('legacy builds without a stamp still report the configured environment', () => {
  const stamp = readBuildStamp(new URL('./missing-build-stamp.json', import.meta.url));
  assert.deepEqual(runningVersion({}, stamp), {
    commit: null, builtAt: null, environment: 'production', status: 'production · không rõ',
  });
});

test('/alya version returns the full running SHA and timestamp privately', async () => {
  const { commit, builtAt } = readBuildStamp();
  const replies = [];
  await alyaCommand.execute({
    options: { getSubcommand: () => 'version', getSubcommandGroup: () => null },
    reply: async payload => replies.push(payload),
  }, {});
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  assert.ok(replies[0].content.includes(commit));
  assert.ok(replies[0].content.includes(builtAt));
});

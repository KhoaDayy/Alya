import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { deepInfraChatRoute, internalChatOutputTokens, picosPerUsd } from '../budget/pricing.js';
import { createRouterClient } from '../providers/9router/client.js';
import { loadChatGuidance } from './chat-guidance.js';
import { loadFixtureSuite } from './fixtures.js';
import { optimizeHarness } from './optimize.js';
import type { OptimizeHarnessOptions, OptimizeStageModel, OptimizeStageRequest } from './optimize.js';
import { harnessRunId, hashHarnessData, openHarnessRun } from './run-store.js';
import { fakeStageModel } from './stages.js';

const project = fileURLToPath(new URL('../../', import.meta.url));
const suiteName = 'pilot-v1';
const usage = `Usage: pnpm run harness:lab <command>
  run [--suite pilot-v1] [--max-usd 1] [--live] [--store <directory>]
  resume <run-id> [--live] [--store <directory>]
  report <run-id> [--store <directory>]

The default store is data/harness-lab. Replays use scripted fixtures.
Omit --max-usd to run without a dollar cap.
--live enables 9router for the editor, composer and reflector and requires
HARNESS_9ROUTER_API_KEY. HARNESS_9ROUTER_BASE_URL defaults to http://127.0.0.1:20128/v1.
`;

const flags = {
  suite: { type: 'string' }, 'max-usd': { type: 'string' }, live: { type: 'boolean' },
  store: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} as const;
const allowedFlags = {
  run: ['suite', 'max-usd', 'live', 'store'], resume: ['live', 'store'], report: ['store'],
};
class UsageError extends Error {}

function parseLimit(value: string | undefined) {
  if (value === undefined) return null;
  const match = /^(\d{1,4})(?:\.(\d{1,12}))?(?![\s\S])/.exec(value);
  if (!match) throw new UsageError('--max-usd requires a positive decimal amount with up to 12 fractional digits');
  const picos = Number(match[1]) * picosPerUsd + Number((match[2] ?? '').padEnd(12, '0'));
  if (!Number.isSafeInteger(picos) || picos <= 0) throw new UsageError('--max-usd is out of range');
  return picos;
}

function parseCommand(args: readonly string[]) {
  const invalid = new UsageError('Invalid harness arguments. Use --help for usage.');
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: flags, allowPositionals: true, tokens: true });
  } catch {
    throw invalid;
  }
  const { values, positionals, tokens } = parsed;
  if (args.length === 0 || (values.help && args.length === 1)) return { command: 'help' } as const;
  const [command, runId] = positionals;
  if (command !== 'run' && command !== 'resume' && command !== 'report') throw invalid;
  const options = tokens.flatMap(token => token.kind === 'option' ? [token.name] : []);
  if (new Set(options).size !== options.length || options.some(name => !allowedFlags[command].includes(name)) ||
      values.store?.trim() === '') throw invalid;
  const store = resolve(values.store ?? join(project, 'data', 'harness-lab'));
  if (command === 'run') {
    if (positionals.length !== 1 || (values.suite !== undefined && values.suite !== suiteName)) throw invalid;
    return { command, store, limitPicos: parseLimit(values['max-usd']), live: values.live === true } as const;
  }
  if (positionals.length !== 2 || !harnessRunId.safeParse(runId).success) throw invalid;
  return { command, runId: runId!, store, live: values.live === true } as const;
}

function offlineRouter(env: NodeJS.ProcessEnv) {
  const apiKey = env.HARNESS_9ROUTER_API_KEY?.trim();
  if (!apiKey) throw new UsageError('--live requires HARNESS_9ROUTER_API_KEY');
  const baseURL = URL.parse(env.HARNESS_9ROUTER_BASE_URL ?? 'http://127.0.0.1:20128/v1');
  if (!baseURL || baseURL.username || baseURL.password || baseURL.search || baseURL.hash ||
      (baseURL.protocol !== 'https:' && !(baseURL.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(baseURL.hostname)))) {
    throw new UsageError('HARNESS_9ROUTER_BASE_URL must be HTTPS or loopback HTTP');
  }
  return { apiKey, baseURL: baseURL.href.replace(/\/+$/, '') };
}

function runtimeStamp() {
  const hash = createHash('sha256');
  const compiled = fileURLToPath(new URL('../', import.meta.url));
  for (const file of readdirSync(compiled, { recursive: true, encoding: 'utf8' }).sort()) {
    if (file.endsWith('.js')) hash.update(JSON.stringify([file.replaceAll('\\', '/'), hashHarnessData(readFileSync(join(compiled, file)))]));
  }
  hash.update(readFileSync(join(project, 'pnpm-lock.yaml')));
  let codeSha: string | null;
  try {
    codeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    codeSha = null;
  }
  return { codeSha, policy: hash.digest('hex') };
}

async function loadInputs() {
  const directory = join(project, 'tests', 'fixtures', 'harness', suiteName);
  const manifests = () => ({
    tune: hashHarnessData(readFileSync(join(directory, 'tune.json'))),
    holdout: hashHarnessData(readFileSync(join(directory, 'holdout.json'))),
  });
  const fixtureManifests = manifests();
  const suite = await loadFixtureSuite(directory);
  if (!isDeepStrictEqual(fixtureManifests, manifests())) throw new Error('Fixture manifests changed while loading');
  const { codeSha, policy } = runtimeStamp();
  return { suite, codeSha, digests: { fixtureSuite: suite.digest, fixtureManifests, policy } };
}

type Run = ReturnType<typeof openHarnessRun>;
type StopReason = NonNullable<Parameters<Run['finish']>[1]>;

function normalizeStageEvidence(request: OptimizeStageRequest): OptimizeStageRequest {
  const [system, user] = request.messages;
  const payload = JSON.parse(user.content, (key: string, value: unknown) => {
    if (key !== 'toolResults' || !Array.isArray(value)) return value;
    // History replay generates fresh source anchors. The stage has no use for these opaque IDs.
    return value.map(result => typeof result === 'string'
      ? result.replace(/"anchor":"[a-f0-9-]{1,36}("|$)/g, '"anchor":"fixture-anchor$1')
      : result);
  });
  return { ...request, messages: [system, { ...user, content: JSON.stringify(payload) }] };
}

async function executeRun(run: Run, suite: Awaited<ReturnType<typeof loadFixtureSuite>>, router: ReturnType<typeof createRouterClient> | undefined,
  signal: AbortSignal, replay: OptimizeHarnessOptions['replay']) {
  let stopReason: StopReason | undefined;
  function stop(reason: StopReason): never {
    stopReason = reason;
    throw new Error(reason);
  }

  const model: OptimizeStageModel = async (stageRequest) => {
    signal.throwIfAborted();
    const request = normalizeStageEvidence(stageRequest);
    try {
      const saved = run.checkpoint(request);
      if (saved) return saved;
    } catch {
      stop('checkpoint-invalid');
    }
    if (!router) {
      const completion = await fakeStageModel(request, signal);
      run.saveMockCompletion(request, completion);
      return completion;
    }

    const reservation = run.reserve();
    if (reservation.status !== 'reserved') return stop(reservation.status);
    let response;
    try {
      response = await router.chat.completions.create({
        model: deepInfraChatRoute, messages: request.messages, max_tokens: internalChatOutputTokens,
        reasoning_effort: 'none', response_format: { type: 'json_object' }, stream: false,
      }, { signal });
    } catch {
      return stop('router-request-failed');
    }
    const choice = response?.choices?.[0];
    const content = choice?.finish_reason === 'stop' && typeof choice.message?.content === 'string' ? choice.message.content : '';
    const accounting = run.saveLiveCompletion(request, reservation.id, { model: response?.model, usage: response?.usage, content });
    if (accounting.status !== 'settled') return stop(accounting.status);
    return accounting.completion;
  };

  try {
    const result = await optimizeHarness({ baseline: run.baseline, suite, model, signal, replay });
    return run.finish(result, stopReason);
  } catch (error) {
    if (!signal.aborted) throw error;
    return run.finish(undefined, 'interrupted');
  }
}

type CliDependencies = {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  replay?: OptimizeHarnessOptions['replay'];
};

export async function runHarnessCli(args: readonly string[], dependencies: CliDependencies = {}): Promise<number> {
  const out = dependencies.stdout ?? (text => process.stdout.write(text));
  const err = dependencies.stderr ?? (text => process.stderr.write(text));
  let run: Run | undefined;
  try {
    const command = parseCommand(args);
    if (command.command === 'help') {
      out(usage);
      return 0;
    }
    if (command.command === 'report') {
      run = openHarnessRun(command.store, { runId: command.runId });
      out(`${JSON.stringify(run.report(), null, 2)}\n`);
      return 0;
    }

    const mode = command.live ? 'live' : 'mock';
    if (command.command === 'resume') {
      run = openHarnessRun(command.store, { runId: command.runId });
      const saved = run.savedReport();
      if (saved && saved.status !== 'interrupted') throw new UsageError('Run is final. Use report to inspect it.');
      if (run.metadata.mode !== mode) throw new UsageError('Resume must use the original model mode. A live run requires --live.');
    }
    const config = command.live ? offlineRouter(dependencies.env ?? process.env) : undefined;
    const { suite, codeSha, digests } = await loadInputs();
    const routerDigest = config ? hashHarnessData(config.baseURL) : null;
    if (command.command === 'run') {
      const baseline = loadChatGuidance();
      run = openHarnessRun(command.store, {
        baseline,
        inputs: { suite: suiteName, mode, limitPicos: command.limitPicos, codeSha,
          digests: { ...digests, baseline: baseline.digest, router: routerDigest } },
      });
    } else if (run && (!isDeepStrictEqual(run.metadata.digests, { ...digests, baseline: run.baseline.digest, router: routerDigest }) ||
        run.metadata.codeSha !== codeSha)) {
      throw new Error('Saved run code, fixtures or router endpoint differ from the current inputs');
    }
    if (!run) throw new Error('Harness run could not be opened');

    err(`Harness run ${run.metadata.runId}\n`);
    const timeout = AbortSignal.timeout(5 * 60_000);
    const signal = dependencies.signal ? AbortSignal.any([timeout, dependencies.signal]) : timeout;
    const report = await executeRun(run, suite, config && createRouterClient(config), signal, dependencies.replay);
    out(`${JSON.stringify(report, null, 2)}\n`);
    return report.status === 'failed' || report.status === 'interrupted' ? 1 : 0;
  } catch (error) {
    err(`${error instanceof Error ? error.message : 'Harness operation failed'}\n`);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    run?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    process.exitCode = await runHarnessCli(process.argv.slice(2), { signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import type { CompletionUsage } from 'openai/resources/completions';
import { z } from 'zod';
import { createHarnessUsageLedger } from '../budget/ledger.js';
import { deepInfraChatRoute } from '../budget/pricing.js';
import { loadChatGuidance } from './chat-guidance.js';
import type { OptimizeHarnessResult, OptimizeStageModel, OptimizeStageRequest } from './optimize.js';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const harnessRunId = z.uuidv4();
const inputsSchema = z.strictObject({
  suite: z.literal('pilot-v1'),
  mode: z.enum(['mock', 'live']),
  limitPicos: z.int().positive().nullable(),
  codeSha: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  digests: z.strictObject({
    baseline: sha256,
    fixtureSuite: sha256,
    fixtureManifests: z.strictObject({ tune: sha256, holdout: sha256 }),
    policy: sha256,
    router: sha256.nullable(),
  }),
});
const metadataSchema = inputsSchema.extend({
  schemaVersion: z.literal(1), runId: harnessRunId, createdAt: z.iso.datetime(),
});
const stopReasons = z.enum(['limit', 'unpriced', 'missing-usage', 'router-request-failed', 'interrupted', 'checkpoint-invalid']);
const reportSchema = metadataSchema.extend({
  status: z.enum(['interrupted', 'failed', 'baseline', 'proposal']),
  digests: inputsSchema.shape.digests.extend({ candidate: sha256.nullable() }),
  stopReason: stopReasons.optional(),
}).loose();
const completionSchema = z.strictObject({
  content: z.string(),
  usage: z.strictObject({ promptTokens: z.int().nonnegative(), completionTokens: z.int().nonnegative() }).optional(),
});

export type HarnessRunInputs = z.infer<typeof inputsSchema>;
type Bundle = ReturnType<typeof loadChatGuidance>;
type StageCompletion = Awaited<ReturnType<OptimizeStageModel>>;
type StopReason = z.infer<typeof stopReasons>;

export function hashHarnessData(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

function json(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function writeAtomic(path: string, data: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { flag: 'wx', flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** The run directory is private to the lab. A separate SQLite write lock is released even on process death. */
export function openHarnessRun(root: string, run: { inputs: HarnessRunInputs; baseline: Bundle } | { runId: string }) {
  const runId = 'runId' in run ? harnessRunId.parse(run.runId) : randomUUID();
  const directory = join(root, 'runs', runId);
  const metadataPath = join(directory, 'run.json');
  const reportPath = join(directory, 'report.json');
  const bundlePath = (digest: string) => join(directory, 'bundles', `${digest}.json`);

  if ('inputs' in run) {
    mkdirSync(join(root, 'runs'), { recursive: true });
    mkdirSync(directory);
  } else if (readOptional(metadataPath) === undefined) {
    throw new Error(`Harness run ${runId} does not exist`);
  }

  const lock = new Database(join(directory, 'lock.sqlite'), { timeout: 0 });
  let db: Database.Database | undefined;
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new Error(`Harness run ${runId} is already in use`);
      throw error;
    }
    const metadata = metadataSchema.parse('inputs' in run ? {
      ...run.inputs, schemaVersion: 1, runId, createdAt: new Date().toISOString(),
    } : JSON.parse(readFileSync(metadataPath, 'utf8')));
    if (metadata.runId !== runId) throw new Error('Saved harness run ID mismatch');

    const state = db = new Database(join(directory, 'run.sqlite'), { fileMustExist: !('inputs' in run) });
    const ledger = createHarnessUsageLedger(state, metadata.limitPicos);
    state.exec(`CREATE TABLE IF NOT EXISTS stage_completions (
      stage TEXT PRIMARY KEY,
      request_digest TEXT NOT NULL,
      response TEXT NOT NULL,
      response_digest TEXT NOT NULL
    )`);
    const getStage = state.prepare<[string], { request_digest: string; response: string; response_digest: string }>(
      'SELECT request_digest, response, response_digest FROM stage_completions WHERE stage = ?',
    );
    const listStages = state.prepare<[], { stage: string }>('SELECT stage FROM stage_completions ORDER BY rowid');
    const saveStage = state.prepare('INSERT INTO stage_completions VALUES (?, ?, ?, ?)');

    function saveBundle(bundle: Bundle) {
      const path = bundlePath(sha256.parse(bundle.digest));
      if (readOptional(path) === undefined) writeAtomic(path, json(bundle.guidance));
      return loadChatGuidance(path, bundle.digest);
    }

    if ('inputs' in run) {
      mkdirSync(join(directory, 'bundles'));
      saveBundle(run.baseline);
      writeAtomic(metadataPath, json(metadata));
    }
    const baseline = loadChatGuidance(bundlePath(metadata.digests.baseline), metadata.digests.baseline);

    function writeStage(request: OptimizeStageRequest, value: StageCompletion) {
      const response = JSON.stringify(completionSchema.parse(value));
      saveStage.run(request.stage, hashHarnessData(JSON.stringify(request)), response, hashHarnessData(response));
    }

    function snapshot(status: 'interrupted' | 'failed' | 'baseline' | 'proposal', candidate: string | null) {
      return {
        ...metadata, status, digests: { ...metadata.digests, candidate },
        route: metadata.mode === 'live' ? deepInfraChatRoute : 'mock',
        replayModel: 'fixture-scripted',
        repeats: 1,
        budget: ledger.summary(),
        completedStages: listStages.all().map(row => row.stage),
      };
    }

    function savedReport() {
      const data = readOptional(reportPath);
      if (data === undefined) return;
      const report = reportSchema.parse(JSON.parse(data));
      const { candidate, ...digests } = report.digests;
      if (report.runId !== runId || !isDeepStrictEqual(digests, metadata.digests) ||
          report.mode !== metadata.mode || report.limitPicos !== metadata.limitPicos || report.codeSha !== metadata.codeSha) {
        throw new Error('Saved report identity mismatch');
      }
      if (report.status === 'proposal') {
        const expected = sha256.parse(candidate);
        loadChatGuidance(bundlePath(expected), expected);
      }
      return report.status === 'interrupted' ? { ...report, ...snapshot('interrupted', candidate) } : report;
    }

    return {
      metadata, baseline, directory,
      reserve: () => ledger.reserveChat(deepInfraChatRoute),
      checkpoint: (request: OptimizeStageRequest) => {
        const row = getStage.get(request.stage);
        if (!row) return;
        if (row.request_digest !== hashHarnessData(JSON.stringify(request)) ||
            row.response_digest !== hashHarnessData(row.response)) throw new Error('Saved stage checkpoint digest mismatch');
        return completionSchema.parse(JSON.parse(row.response));
      },
      saveMockCompletion: writeStage,
      saveLiveCompletion: state.transaction((request: OptimizeStageRequest, id: number | bigint, response: {
        model: string | undefined; usage: CompletionUsage | undefined; content: string;
      }) => {
        const { model, usage, content } = response;
        const status = ledger.settleChat(id, model, usage);
        if (status !== 'settled') return { status };
        if (!usage) throw new Error('Settled harness completion is missing usage');
        const completion = { content, usage: { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens } };
        writeStage(request, completion);
        return { status, completion };
      }).immediate,
      savedReport,
      report: () => savedReport() ?? snapshot('interrupted', null),
      finish(result?: OptimizeHarnessResult, stopReason?: StopReason) {
        if (result && (result.baseline.digest !== baseline.digest || result.report.suiteDigest !== metadata.digests.fixtureSuite)) {
          throw new Error('Harness result does not match the pinned inputs');
        }
        const candidate = result?.report.lockedDigest ?? (result?.status === 'proposal' ? result.proposal.digest : null);
        const canReview = result?.status === 'proposal' && !stopReason;
        if (canReview) {
          const proposed = saveBundle(result.proposal);
          if (candidate !== proposed.digest) throw new Error('Proposal digest does not match the evaluated candidate');
          const diff = result.diff.flatMap(change => [
            `@@ ${change.key} @@`, `-${JSON.stringify(change.previous)}`, `+${JSON.stringify(change.replacement)}`,
          ]);
          writeAtomic(join(directory, 'proposal.diff'), [`--- ${baseline.digest}`, `+++ ${proposed.digest}`, ...diff, ''].join('\n'));
        }
        if (result?.lessons.length && !stopReason) {
          const lessons = result.lessons.map(lesson => JSON.stringify({
            ...lesson, schemaVersion: 1, runId, bundleDigest: result.proposal.digest, status: 'pending-approval',
          }));
          writeAtomic(join(directory, 'experience.jsonl'), `${lessons.join('\n')}\n`);
        }
        const errored = result?.status === 'baseline' && ['invalid-suite', 'model-failed', 'replay-failed'].includes(result.reason.code);
        const status = stopReason === 'interrupted' || stopReason === 'router-request-failed' ? 'interrupted'
          : stopReason || errored ? 'failed' : result?.status ?? 'interrupted';
        const report = {
          ...snapshot(status, candidate), stopReason,
          evaluation: result?.report,
          ...(result?.status === 'baseline' && { reason: result.reason }),
          ...(canReview && { review: result.review, changes: result.diff, proposal: 'proposal.diff' }),
        };
        // A report is the commit marker for reviewable outputs.
        writeAtomic(reportPath, json(report));
        return report;
      },
      close() {
        try { state.close(); } finally { lock.close(); }
      },
    };
  } catch (error) {
    try { db?.close(); } finally { lock.close(); }
    throw error;
  }
}

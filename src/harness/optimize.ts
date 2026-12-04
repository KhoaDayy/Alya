import type { z } from 'zod';
import { loadChatGuidance, parseChatGuidance } from './chat-guidance.js';
import type { loadFixtureSuite } from './fixtures.js';
import { compareReplays, evaluateReplays, totals } from './evaluate.js';
import type { EvaluatedReplay } from './evaluate.js';
import type { replayFixture } from './replay.js';
import {
  applyEdits, checkEvidence, fakeStageModel, parseStageOutput, StageOutputError, stageRequest, stageSchemas, tuneEvidence,
} from './stages.js';
import type { GuidanceChange, OptimizeStage, OptimizeStageModel, PendingLesson, StageUsage } from './stages.js';

export type { OptimizeStageModel, OptimizeStageRequest } from './stages.js';

type Bundle = ReturnType<typeof parseChatGuidance>;
type FixtureSuite = Awaited<ReturnType<typeof loadFixtureSuite>>;
type Comparison = ReturnType<typeof compareReplays>;
type Phase = 'baseline-tune' | 'probe-inv' | 'probe-dom' | 'composed-tune' | 'baseline-holdout' | 'composed-holdout' | OptimizeStage;

export type OptimizeHarnessOptions = {
  /** A trusted synthetic suite from loadFixtureSuite. The model only sees excerpts of tune replays. */
  suite: FixtureSuite;
  baseline?: Bundle;
  model?: OptimizeStageModel;
  signal?: AbortSignal;
  replay?: typeof replayFixture;
};

type RetentionReason = StageOutputError['code'] | 'invalid-suite' | 'model-failed' | 'replay-failed' |
  'policy-violation' | 'tune-regression' | 'holdout-regression' | 'no-change';

type Report = {
  suite: FixtureSuite['suite'];
  suiteDigest: string;
  lockedDigest?: string;
  baselineTune?: {
    metrics: ReturnType<typeof totals>;
    policyViolations: { replayId: string; issues: string[] }[];
  };
  probes: Partial<Record<'inv' | 'dom', Comparison>>;
  tuneTraces: Partial<Record<'baseline' | 'inv' | 'dom' | 'composed', ReturnType<typeof tuneEvidence>>>;
  composedTune?: Comparison;
  holdout?: Comparison;
  modelCalls: { stage: OptimizeStage; latencyMs: number; usage: StageUsage | null }[];
};

type RunResult = {
  baseline: Bundle;
  proposal: Bundle;
  diff: GuidanceChange[];
  report: Report;
  lessons: PendingLesson[];
};

export type OptimizeHarnessResult = RunResult & (
  | { status: 'baseline'; reason: { code: RetentionReason; phase: Phase } }
  | { status: 'proposal'; review: {
    tuneFixes: string[];
    requiresHoldoutImprovement: boolean;
    changedHoldoutReplies: string[];
  } }
);

function evidenceIds(rows: readonly EvaluatedReplay[]) {
  return new Set(rows.map(row => row.replayId));
}

function hasPolicyViolation(comparison: Comparison) {
  return comparison.pairs.some(pair => pair.policyViolations.length > 0);
}

/** Run the isolated, read-only pilot. A proposal and its lessons require human review.
 * Cancellation rejects with signal.reason, including when a stage adapter propagates the abort.
 */
export async function optimizeHarness(options: OptimizeHarnessOptions): Promise<OptimizeHarnessResult> {
  const { signal, model = fakeStageModel } = options;
  signal?.throwIfAborted();
  const baseline = options.baseline
    ? parseChatGuidance(options.baseline.guidance, options.baseline.digest)
    : loadChatGuidance();
  const { suite, digest: suiteDigest, tune, holdout } = structuredClone(options.suite);
  const report: Report = { suite, suiteDigest, probes: {}, tuneTraces: {}, modelCalls: [] };
  const schemas = stageSchemas(baseline.guidance);
  let phase: Phase = 'baseline-tune';
  let failureCode: 'model-failed' | 'replay-failed' = 'replay-failed';
  function retain(code: RetentionReason, lessons: PendingLesson[] = []): OptimizeHarnessResult {
    return { status: 'baseline', reason: { code, phase }, baseline, proposal: baseline, diff: [], report, lessons };
  }

  async function stage<T>(name: OptimizeStage, schema: z.ZodType<T>, payload: unknown): Promise<T> {
    signal?.throwIfAborted();
    phase = name;
    failureCode = 'model-failed';
    const start = performance.now();
    let usage: StageUsage | null = null;
    try {
      const completion = await model(stageRequest(name, schema, payload), signal);
      const measured = completion.usage;
      if (measured && [measured.promptTokens, measured.completionTokens].every(
        value => Number.isSafeInteger(value) && value >= 0,
      )) usage = { promptTokens: measured.promptTokens, completionTokens: measured.completionTokens };
      signal?.throwIfAborted();
      return parseStageOutput(schema, completion.content);
    } finally {
      report.modelCalls.push({ stage: name, latencyMs: performance.now() - start, usage });
    }
  }

  function replay(
    name: Phase, id: string, fixtures: FixtureSuite['tune'], bundle: Bundle,
  ) {
    phase = name;
    failureCode = 'replay-failed';
    return evaluateReplays(id, fixtures, bundle.guidance, signal, options.replay);
  }

  const ids = [...tune, ...holdout].map(fixture => fixture.id);
  if (!tune.length || !holdout.length || new Set(ids).size !== ids.length) return retain('invalid-suite');

  try {
    const original = await replay('baseline-tune', 'baseline', tune, baseline);
    const originalTraces = tuneEvidence(original);
    report.tuneTraces.baseline = originalTraces;
    report.baselineTune = {
      metrics: totals(original),
      policyViolations: original
        .filter(row => row.policyViolations.length > 0)
        .map(row => ({ replayId: row.replayId, issues: row.policyViolations })),
    };
    if (report.baselineTune.policyViolations.length > 0) return retain('policy-violation');

    const originalIds = evidenceIds(original);
    const editorPayload = { guidance: baseline.guidance, traces: originalTraces };
    const candidates = [];
    for (const direction of ['inv', 'dom'] as const) {
      const { edits } = await stage(`editor-${direction}`, schemas.edits, editorPayload);
      for (const edit of edits) checkEvidence(edit, originalIds);
      candidates.push({ direction, ...applyEdits(baseline.guidance, edits) });
    }

    const probes = [];
    for (const { direction, bundle, diff } of candidates) {
      const rows = await replay(`probe-${direction}`, direction, tune, bundle);
      report.probes[direction] = compareReplays(original, rows, baseline.guidance, bundle.guidance);
      const traces = tuneEvidence(rows);
      report.tuneTraces[direction] = traces;
      probes.push({ direction, diff, rows, traces });
    }
    for (const direction of ['inv', 'dom'] as const) {
      const comparison = report.probes[direction];
      if (comparison && hasPolicyViolation(comparison)) {
        phase = `probe-${direction}`;
        return retain('policy-violation');
      }
    }

    const comparedTune = [...original, ...probes.flatMap(probe => probe.rows)];
    const composerPayload = {
      ...editorPayload, probes: probes.map(({ direction, diff, traces }) => ({ direction, diff, traces })),
    };
    const { edits } = await stage('composer', schemas.edits, composerPayload);
    const comparedIds = evidenceIds(comparedTune);
    for (const edit of edits) {
      checkEvidence(edit, comparedIds);
      if (!probes.some(({ direction, diff }) =>
        diff.some(change => change.key === edit.key) && edit.replayIds.some(id => id.startsWith(`${direction}:`)),
      )) throw new StageOutputError('missing-evidence');
    }
    const composed = applyEdits(baseline.guidance, edits);
    const composedRows = await replay('composed-tune', 'composed', tune, composed.bundle);
    const composedTraces = tuneEvidence(composedRows);
    report.tuneTraces.composed = composedTraces;
    report.composedTune = compareReplays(original, composedRows, baseline.guidance, composed.bundle.guidance);
    if (hasPolicyViolation(report.composedTune)) return retain('policy-violation');
    if (report.composedTune.counts.loss > 0) return retain('tune-regression');

    const locked = parseChatGuidance(composed.bundle.guidance, composed.bundle.digest);
    report.lockedDigest = locked.digest;
    const originalHoldout = await replay('baseline-holdout', 'holdout-baseline', holdout, baseline);
    const lockedHoldout = await replay('composed-holdout', 'holdout-composed', holdout, locked);
    report.holdout = compareReplays(originalHoldout, lockedHoldout, baseline.guidance, locked.guidance);
    if (hasPolicyViolation(report.holdout)) return retain('policy-violation');
    const { baseline: before, candidate: after } = report.holdout;
    if (report.holdout.counts.loss > 0 || after.schemaErrors > before.schemaErrors ||
        after.extraToolCalls > before.extraToolCalls) return retain('holdout-regression');

    const { lessons } = await stage('reflector', schemas.lessons, {
      ...composerPayload, composed: { diff: composed.diff, traces: composedTraces },
    });
    const reflectionIds = evidenceIds([...comparedTune, ...composedRows]);
    for (const lesson of lessons) checkEvidence(lesson, reflectionIds);
    if (locked.digest === baseline.digest) return retain('no-change', lessons);

    const tuneFixes = report.composedTune.pairs.filter(pair => pair.outcome === 'win').map(pair => pair.fixtureId);
    return {
      status: 'proposal', baseline, proposal: locked, diff: composed.diff, report, lessons,
      review: {
        tuneFixes, requiresHoldoutImprovement: tuneFixes.length < 2,
        changedHoldoutReplies: report.holdout.pairs.filter(pair => pair.replyChanged).map(pair => pair.fixtureId),
      },
    };
  } catch (error) {
    signal?.throwIfAborted();
    return retain(error instanceof StageOutputError ? error.code : failureCode);
  }
}

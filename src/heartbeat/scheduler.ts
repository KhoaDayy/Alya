import { errorSummary } from '../logging.js';
import type { Report } from './report.js';
import type { Heartbeat, HeartbeatRun, HeartbeatStore, RunFailure, RunOutcome } from './store.js';
import { runInBackground } from '../llm/request-slots.js';

type Delivery = {
  isAllowed?: () => boolean;
  send: (content: string, nonce: string) => Promise<unknown>;
};
type RunResult = { status: RunOutcome; failure?: RunFailure };

export function createHeartbeatScheduler(options: {
  store: HeartbeatStore;
  canUse: (heartbeat: Heartbeat) => boolean;
  resolve: (heartbeat: Heartbeat) => Promise<Delivery | undefined>;
  report: (run: HeartbeatRun, isAllowed: () => boolean, verifyAccess: () => Promise<boolean>) => Promise<Report>;
  split: (content: string) => string[];
}) {
  const { store, canUse, resolve, report, split } = options;
  let closed = false;
  let active: Promise<void> | undefined;

  async function execute(run: HeartbeatRun): Promise<RunResult> {
    const { heartbeat } = run;
    const isAllowed = () => !closed && canUse(heartbeat) && store.isCurrent(run);
    const resolveAuthorized = async () => {
      if (!isAllowed()) return;
      const delivery = await resolve(heartbeat);
      if (delivery && isAllowed() && delivery.isAllowed?.() !== false) return delivery;
    };
    const source = await resolveAuthorized();
    if (!source) return { status: 'cancelled' };
    const canReport = () => isAllowed() && (source.isAllowed?.() ?? true);
    const outcome = await runInBackground(() => report(run, canReport, async () => Boolean(await resolveAuthorized())));
    if (!canReport()) return { status: 'cancelled' };
    if (outcome.status === 'failed') return { status: 'failed', failure: 'report_failed' };
    if (outcome.status !== 'ready') return outcome;
    for (const [index, chunk] of split(outcome.content).entries()) {
      const delivery = await resolveAuthorized();
      if (!delivery) return { status: 'cancelled' };
      try {
        await delivery.send(chunk, `hb-${run.id}-${index}`);
      } catch (error) {
        console.warn('Lỗi gửi heartbeat:', errorSummary(error));
        return { status: 'failed', failure: 'delivery_failed' };
      }
    }
    return { status: 'sent' };
  }

  async function processDue() {
    if (closed) return;
    const run = store.claim();
    if (!run) return;
    let result: RunResult = { status: 'failed', failure: 'report_failed' };
    try {
      result = await execute(run);
    } catch (error) {
      console.warn('Lỗi chạy heartbeat:', errorSummary(error));
    } finally {
      store.finish(run.id, result.status, result.failure);
    }
  }

  return {
    tick() {
      if (!closed) active ??= processDue().finally(() => { active = undefined; });
      return active;
    },
    async close() {
      closed = true;
      await active;
    },
  };
}

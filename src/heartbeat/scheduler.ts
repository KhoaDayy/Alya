import { errorSummary } from '../logging.js';
import type { Report } from './report.js';
import type { Heartbeat, HeartbeatRun, HeartbeatStore, RunOutcome } from './store.js';

type Delivery = {
  isAllowed?: () => boolean;
  send: (content: string, nonce: string) => Promise<unknown>;
};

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

  async function execute(run: HeartbeatRun): Promise<RunOutcome> {
    const { heartbeat } = run;
    const isAllowed = () => !closed && canUse(heartbeat) && store.isCurrent(run);
    const resolveAuthorized = async () => {
      if (!isAllowed()) return;
      const delivery = await resolve(heartbeat);
      if (delivery && isAllowed() && delivery.isAllowed?.() !== false) return delivery;
    };
    const source = await resolveAuthorized();
    if (!source) return 'cancelled';
    const canReport = () => isAllowed() && (source.isAllowed?.() ?? true);
    const outcome = await report(run, canReport, async () => Boolean(await resolveAuthorized()));
    if (!canReport()) return 'cancelled';
    if (outcome.status !== 'ready') return outcome.status;
    for (const [index, chunk] of split(outcome.content).entries()) {
      const delivery = await resolveAuthorized();
      if (!delivery) return 'cancelled';
      await delivery.send(chunk, `hb-${run.id}-${index}`);
    }
    return 'sent';
  }

  async function processDue() {
    if (closed) return;
    const run = store.claim();
    if (!run) return;
    let status: RunOutcome = 'failed';
    try {
      status = await execute(run);
    } catch (error) {
      console.warn('Lỗi chạy heartbeat:', errorSummary(error));
    } finally {
      store.finish(run.id, status);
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

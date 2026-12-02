import { firstCronOccurrence, minimumGapMs, minimumMinutes, nextOccurrence } from './cron.js';

const minuteMs = 60_000;
export const maximumIntervalMinutes = 365 * 24 * 60;

export type Schedule =
  | { kind: 'cron'; cron: string }
  | { kind: 'once'; at: number }
  | { kind: 'interval'; minutes: number };

export class InvalidScheduleError extends Error {}

export function parseOnce(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?(Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)?$/.exec(value);
  if (!match) return NaN;
  const [, date, time, seconds = '00', offset = '+07:00'] = match;
  const local = `${date}T${time}:${seconds}`;
  const wallTime = new Date(`${local}Z`);
  if (!Number.isFinite(wallTime.getTime()) || !wallTime.toISOString().startsWith(`${local}.`)) return NaN;
  return Date.parse(`${local}${offset}`);
}

export function firstOccurrence(schedule: Schedule, now: number): number {
  switch (schedule.kind) {
    case 'cron': return firstCronOccurrence(schedule.cron, now);
    case 'once':
      if (!Number.isSafeInteger(schedule.at) || schedule.at <= now) throw new InvalidScheduleError('Lịch một lần cần mốc thời gian trong tương lai.');
      return schedule.at;
    case 'interval': {
      const interval = schedule.minutes * minuteMs;
      if (!Number.isSafeInteger(schedule.minutes) || interval < minimumGapMs || schedule.minutes > maximumIntervalMinutes) {
        throw new Error(`Khoảng lặp cần từ ${minimumMinutes} đến ${maximumIntervalMinutes} phút.`);
      }
      return now + interval;
    }
  }
}

export function nextRepeatedOccurrence(schedule: Exclude<Schedule, { kind: 'once' }>, scheduledAt: number, now: number): number {
  if (schedule.kind === 'cron') return nextOccurrence(schedule.cron, now);
  const interval = schedule.minutes * minuteMs;
  return scheduledAt + (Math.floor((now - scheduledAt) / interval) + 1) * interval;
}

import { CronExpressionParser } from 'cron-parser';

const timeZone = 'Asia/Ho_Chi_Minh';
export const minimumMinutes = 15;
export const minimumGapMs = minimumMinutes * 60_000;

function parseCron(cron: string, from: number) {
  if (cron.trim().split(/\s+/).length !== 5) throw new Error('Cron cần đúng 5 trường.');
  return CronExpressionParser.parse(cron, { currentDate: new Date(from), tz: timeZone, hashSeed: cron });
}

export function nextOccurrence(cron: string, from: number): number {
  return parseCron(cron, from).next().getTime();
}

export function firstCronOccurrence(cron: string, from: number): number {
  const parsed = parseCron(cron, from);
  const minutes = parsed.fields.hour.values.flatMap(hour => parsed.fields.minute.values.map(minute => hour * 60 + minute));
  if (minutes.some((minute, index) => (minutes[index + 1] ?? Infinity) - minute < minimumMinutes)) {
    throw new Error(`Cron cần cách ít nhất ${minimumMinutes} phút giữa các lượt trong ngày.`);
  }
  // The store also checks actual start times, including gaps across midnight and runs started manually.
  return parsed.next().getTime();
}

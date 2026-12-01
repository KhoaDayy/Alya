import { CronExpressionParser } from 'cron-parser';

const timeZone = 'Asia/Ho_Chi_Minh';

export function nextOccurrence(cron: string, from: number): number {
  if (cron.trim().split(/\s+/).length !== 5) throw new Error('Cron cần đúng 5 trường.');
  return CronExpressionParser.parse(cron, { currentDate: new Date(from), tz: timeZone, hashSeed: cron }).next().getTime();
}

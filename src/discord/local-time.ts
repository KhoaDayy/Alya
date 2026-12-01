const timeZone = 'Asia/Ho_Chi_Minh';

const localTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone,
  dateStyle: 'full',
  timeStyle: 'short',
  hourCycle: 'h23',
});
const localDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const weekdayFormat = new Intl.DateTimeFormat('vi-VN', { timeZone: 'UTC', weekday: 'long' });
const clock = new Intl.DateTimeFormat('vi-VN', { timeZone, timeStyle: 'medium', hourCycle: 'h23' });

export function formatMessageTime(timestamp: number): string {
  return localTime.format(timestamp);
}

export function calendarDate(timestamp: number, dayOffset = 0, date?: string) {
  const day = new Date(`${date ?? localDate.format(timestamp)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + dayOffset);
  return { date: day.toISOString().split('T')[0], weekday: weekdayFormat.format(day), timeZone };
}

export function localTimeFacts(timestamp: number) {
  return { ...calendarDate(timestamp), time: clock.format(timestamp) };
}

export function asksForCurrentTime(text: string): boolean {
  return /mấy giờ|giờ hiện tại|thứ mấy|ngày mấy|ngày bao nhiêu|what time|what day/iu.test(text);
}

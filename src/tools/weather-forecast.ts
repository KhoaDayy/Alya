import { z } from 'zod';
import { lookupWeather } from '../providers/weather.js';
import { defineTool } from './definition.js';
import { researchUnavailable as unavailable } from './research-context.js';
import type { ResearchContext } from './research-context.js';

const weatherArgs = z.strictObject({
  location: z.string().trim().min(2).max(100)
    .regex(/^[\p{L}\p{M}\d][\p{L}\p{M}\d .,'’()-]*$/u)
    .describe('Tên thành phố hoặc khu vực, kèm tỉnh hay quốc gia nếu cần phân biệt.'),
});

export function defineWeatherForecastTool({ guard, scope, evidence }: ResearchContext) {
  let weatherAttempted = false;
  return defineTool('weather_forecast', 'Lấy thời tiết hiện tại và dự báo ba ngày cho một địa điểm. Dùng cho câu hỏi dự báo hoặc số đo thời tiết.', weatherArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read', 'billable'],
    resultLimitBytes: 4 * 1024,
  },
  async ({ location }) => {
    if (weatherAttempted) return { error: 'Lượt này đã tra thời tiết.' };
    weatherAttempted = true;
    const forecast = await lookupWeather(location, fetch, scope.isAllowed);
    if (!forecast) return { error: 'Chưa lấy được dữ liệu thời tiết cho địa điểm này.' };
    const { source, ...data } = forecast;
    if (await guard.screen(JSON.stringify(data), 'tool result', scope) !== 'safe' || !scope.isAllowed()) return { error: unavailable };
    evidence.markAttempted();
    return { ...data, source: evidence.add(source) };
  });
}

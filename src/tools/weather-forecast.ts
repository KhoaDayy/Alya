import { z } from 'zod';
import { lookupWeather } from '../providers/weather.js';
import { defineTool } from './definition.js';
import { researchError, scopeForResearch, screenResearch } from './research-context.js';
import type { ResearchContext, ResearchExecution } from './research-context.js';

const weatherArgs = z.strictObject({
  location: z.string().trim().min(2).max(100)
    .regex(/^[\p{L}\p{M}\d][\p{L}\p{M}\d .,'’()-]*$/u)
    .describe('Tên thành phố hoặc khu vực, kèm tỉnh hay quốc gia nếu cần phân biệt.'),
});

export function defineWeatherForecastTool(context: ResearchContext, clarify: (question: string) => void) {
  const { evidence } = context;
  let weatherAttempted = false;
  return defineTool('weather_forecast', 'Lấy thời tiết hiện tại và dự báo tối đa ba ngày theo giờ địa phương. Dùng ngày và số liệu có trong kết quả. Xác suất mưa và xác suất giáng thủy là hai số liệu riêng.', weatherArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read', 'billable'],
    resultLimitBytes: 4 * 1024,
  },
  async ({ location }, execution?: ResearchExecution) => {
    const scope = scopeForResearch(context.scope, execution);
    if (weatherAttempted) return researchError({ code: 'denied', message: 'Lượt này đã tra thời tiết.' });
    weatherAttempted = true;
    const forecast = await lookupWeather(location, fetch, scope.isAllowed, scope.signal);
    if (forecast.status === 'error') return researchError(forecast);
    if (forecast.status === 'clarify') {
      const failure = await screenResearch(forecast.options, { ...context, scope });
      if (failure) return researchError(failure);
      const options = forecast.options.map((option, index) => `${index + 1}. ${option}`);
      clarify(['Cậu muốn xem thời tiết ở địa điểm nào?', ...options].join('\n'));
      return researchError({ code: 'invalid_args', message: 'Có nhiều địa danh phù hợp. Đã hỏi người dùng chọn địa điểm.' });
    }
    const failure = await screenResearch(forecast.data, { ...context, scope });
    if (failure) return researchError(failure);
    evidence.markAttempted();
    return { ...forecast, data: { ...forecast.data, source: evidence.add(forecast.data.source) } };
  });
}

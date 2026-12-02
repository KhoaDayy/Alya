import { z } from 'zod';
import { defineTool } from './definition.js';
import { localTimeFacts } from '../discord/local-time.js';

export function defineLocalTimeTool(timestamp: number) {
  return defineTool('get_local_time', 'Lấy giờ, ngày, thứ và múi giờ Việt Nam tại lúc tin được gửi.', z.strictObject({}), {
    turns: ['discord'],
    permissions: [],
    effects: ['read'],
    resultLimitBytes: 1024,
  },
    () => localTimeFacts(timestamp));
}

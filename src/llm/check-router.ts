import { createUsageLedger } from '../budget/ledger.js';
import { readDatabasePath, readRouterConfig } from '../config.js';
import { openDatabase } from '../db/database.js';
import { errorSummary } from '../logging.js';
import { createRouterClient } from '../providers/9router/client.js';
import { completeChat } from './completion.js';

// 96x96 PNG with a yellow left half and a blue right half.
const visionSample = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAAAsUlEQVR4nO3QQQ2EAAAEMRzwQdxJxwMOeJ2MnYQmVdDjva+U8/ekHPMRQYIECQqZjwgSJEhQiCBBggQJEiRIkKCI+YggQYIEhQgSJEiQIEGCBAmKmI8IEiRIUIggQYIECRIkSJCgiPmIIEGCBIUIEiRIkCBBggQJipiPCBIkSFCIIEGCBAkSJEiQoIj5iCBBggSFCBIkSJAgQYIECYqYjwgSJEhQiCBBggQJEiRI0FeD/ott81hvYTmyAAAAAElFTkSuQmCC';

async function checkRouter(): Promise<void> {
  const { chatModel, visionModel, ...connection } = readRouterConfig();
  const checkVision = process.argv.includes('--vision');
  const model = checkVision ? visionModel : chatModel;
  const apiBase = `${connection.baseURL.replace(/\/+$/, '')}/`;
  const healthURL = new URL('../api/health', apiBase);
  const health = await fetch(healthURL, { signal: AbortSignal.timeout(5_000) });
  if (!health.ok || (await health.json())?.ok !== true) {
    console.error(`9router chưa sẵn sàng (HTTP ${health.status}).`);
    process.exitCode = 1;
    return;
  }

  const client = createRouterClient(connection);
  const db = openDatabase(readDatabasePath());
  try {
    const result = await completeChat(client, createUsageLedger(db), {
      model,
      messages: [{
        role: 'user',
        content: checkVision ? [
          { type: 'text', text: 'Identify the left and right colors of this image in order. Reply with only the English color names.' },
          { type: 'image_url', image_url: { url: visionSample } },
        ] : 'Reply with OK.',
      }],
      guildId: null,
      userId: null,
      probe: true,
    });
    if (result.status === 'limit') {
      console.error('Ngân sách tháng không đủ để gọi thử 9router.');
      process.exitCode = 1;
    } else if (result.status === 'unpriced') {
      console.error('Kiểm tra model và bảng giá trong cấu hình 9router.');
      process.exitCode = 1;
    } else if (result.status !== 'ok' || !result.content) {
      console.error(`9router không trả về nội dung cho model ${model}.`);
      process.exitCode = 1;
    } else if (checkVision && !/\byellow\b[\s\S]*\bblue\b/i.test(result.content)) {
      console.error(`Route ${model} chưa đọc đúng ảnh thử. Kiểm tra khả năng Vision của model trong 9router.`);
      process.exitCode = 1;
    } else {
      console.info(checkVision
        ? `9router đã chuyển ảnh và ${model} đọc đúng hai màu.`
        : `9router đã trả lời qua model ${model}.`);
    }
  } finally {
    db.close();
  }
}

await checkRouter().catch((error: unknown) => {
  console.error('Kiểm tra 9router thất bại:', errorSummary(error));
  process.exitCode = 1;
});

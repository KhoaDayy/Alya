import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Guard } from '../llm/guard.js';
import { publicWebUrl } from '../llm/router-tools.js';
import type { GeneratedImage, RouterTools, WebSource } from '../llm/router-tools.js';
import type { createVision } from '../vision/vision.js';
import { defineTool } from '../tools/definition.js';
import type { ChatTool } from '../tools/definition.js';
import { sourceLink, sourceListIntro } from './reply-presentation.js';
import { lookupWeather, weatherArgs } from './weather.js';

const searchArgs = z.strictObject({
  query: z.string().trim().min(2).max(300).describe('Cụm từ tìm kiếm. Không đưa dữ liệu riêng tư vào truy vấn.'),
  time_range: z.enum(['day', 'week', 'month']).optional().describe('Chọn day khi cần tìm tin hôm nay hoặc mới nhất.'),
});
const extractArgs = z.strictObject({ urls: z.array(z.string().max(2_048)).min(1).max(3) });
const imageArgs = z.strictObject({ prompt: z.string().trim().min(3).max(1_200) });
const clarifyArgs = z.strictObject({
  question: z.string().trim().min(3).max(300),
  options: z.array(z.string().trim().min(1).max(100)).min(2).max(4).optional(),
});

const unavailable = 'Tớ chưa thực hiện được yêu cầu này.';
const clarifyTool = (save: (question: string) => void) => defineTool(
  'clarify', 'Hỏi một câu khi thiếu dữ kiện thiết yếu để thực hiện yêu cầu. Có thể kèm 2 đến 4 lựa chọn. Sau đó chờ người dùng trả lời.',
  clarifyArgs, ({ question, options }) => {
    save([question, ...((options ?? []).map((opt, index) => `${index + 1}. ${opt}`))].join('\n'));
    return { asked: true };
  },
);

type Turn = Parameters<RouterTools['search']>[1];
type Evidence = WebSource & { source_id: string };

export function createResearchTools(
  router: RouterTools,
  guard: Guard,
  vision: ReturnType<typeof createVision>,
  scope: Turn,
  text: string,
  route: { needsWeb: boolean; wantsImage: boolean; uncertain: boolean; canSearchHistory: boolean },
  onBlocked: () => void,
) {
  const inputUrls = new Set((text.match(/https?:\/\/[^\s<>"`]+/gi) ?? [])
    .flatMap(value => publicWebUrl(value.replace(/[.,;!?)\]]+$/, '')) ?? []));
  const usesWeb = route.needsWeb || route.uncertain || inputUrls.size > 0;
  const imageRequested = route.wantsImage || (route.uncertain && /vẽ|tạo (?:một )?ảnh|generate (?:an )?image|draw/iu.test(text));
  const tools: ChatTool[] = [];
  const sources = new Map<string, Evidence>();
  let citedSources: WebSource[] = [];
  let webAttempted = false;
  let weatherAttempted = false;
  let image: GeneratedImage | undefined;
  let imageAttempted = false;
  let question: string | undefined;
  function register<T extends WebSource>(source: T) {
    const source_id = sources.get(source.url)?.source_id ?? `S${sources.size + 1}`;
    const evidence = { ...source, source_id };
    sources.set(source.url, evidence);
    return evidence;
  }

  if (route.needsWeb || route.uncertain) {
    tools.push(defineTool('weather_forecast', 'Lấy thời tiết hiện tại và dự báo ba ngày cho một địa điểm. Dùng cho câu hỏi dự báo hoặc số đo thời tiết.', weatherArgs,
      async ({ location }) => {
        if (weatherAttempted) return { error: 'Lượt này đã tra thời tiết.' };
        weatherAttempted = true;
        const forecast = await lookupWeather(location, fetch, scope.isAllowed);
        if (!forecast) return { error: 'Chưa lấy được dữ liệu thời tiết cho địa điểm này.' };
        const { source, ...data } = forecast;
        if (await guard.screen(JSON.stringify(data), 'tool result', scope) !== 'safe' || !scope.isAllowed()) return { error: unavailable };
        webAttempted = true;
        return { ...data, source: register(source) };
      }));
  }

  if (usesWeb && router.canSearch) {
    tools.push(defineTool('web_search', 'Tìm nguồn trên web. Trả về tiêu đề, URL, đoạn trích và ngày đăng nếu có.', searchArgs,
      async ({ query, time_range }) => {
        webAttempted = true;
        const result = await router.search(query, scope, time_range);
        if (result.status !== 'ok') return { error: unavailable };
        if (await guard.screen(JSON.stringify(result.value), 'tool result', scope) !== 'safe') return { error: unavailable };
        return { results: result.value.map(register) };
      }));
  }
  if (usesWeb && router.canFetch) {
    tools.push(defineTool('web_extract', 'Đọc tối đa ba URL từ tin hiện tại hoặc do web_search trả về. Trả nội dung trang theo Markdown.', extractArgs,
      async ({ urls }) => {
        webAttempted = true;
        const distinct = [...new Set(urls.map(publicWebUrl))];
        const results = await Promise.all(distinct.map(async url => {
          if (!url || (!inputUrls.has(url) && !sources.has(url))) return { error: 'URL chưa xuất hiện trong tin hiện tại hoặc kết quả tìm web.' };
          const result = await router.fetch(url, scope);
          if (result.status !== 'ok') return { url, error: unavailable };
          if (await guard.screen(JSON.stringify(result.value), 'tool result', scope) !== 'safe') return { url, error: unavailable };
          return result.value;
        }));
        const pages = results.map(item => 'content' in item && item.content !== undefined ? register(item) : item);
        return pages.every(item => 'error' in item) ? { error: unavailable, pages } : { pages };
      }));
  }
  if (imageRequested && router.canGenerate && vision.enabled) {
    tools.push(defineTool('image_generate', 'Tạo một ảnh từ mô tả người gửi yêu cầu. Alya sẽ đính kèm ảnh khi công cụ báo thành công.', imageArgs,
      async ({ prompt }) => {
        if (imageAttempted) return { error: 'Lượt này đã thử tạo ảnh.' };
        imageAttempted = true;
        const verdict = await guard.screenImagePrompt(prompt, scope);
        if (verdict === 'blocked') onBlocked();
        if (verdict !== 'safe') return { error: unavailable };
        const result = await router.generate(prompt, scope);
        if (result.status !== 'ok') return { error: unavailable };
        const { buffer, mime, name } = result.value;
        const input = { key: createHash('sha256').update(buffer).digest('hex'), url: `data:${mime};base64,${buffer.toString('base64')}` };
        const checked = await vision.prepare('generated', [{ input, name }], scope, false, true);
        if (checked.blocked) onBlocked();
        const caption = checked.images[0]?.caption;
        if (!caption) return { error: unavailable };
        const captionVerdict = await guard.screen(caption, 'tool result', scope);
        if (captionVerdict === 'blocked') onBlocked();
        if (captionVerdict !== 'safe' || !scope.isAllowed()) return { error: unavailable };
        image = { ...result.value, altText: caption };
        return { generated: true, filename: name };
      }));
  }
  if (tools.length || route.canSearchHistory) tools.push(clarifyTool(value => { question = value; }));

  return {
    tools,
    image: () => image,
    question: () => question,
    citations: () => citedSources,
    renderAnswer(content: string): string {
      if (question || !webAttempted) return content;
      if (!sources.size) return 'Tớ chưa lấy được nguồn để xác minh câu này.';
      const byId = new Map([...sources.values()].map(source => [source.source_id, source]));
      const markerForUrl = (url: string) => {
        const source = sources.get(publicWebUrl(url) ?? '');
        return source ? `[${source.source_id}]` : '';
      };
      const text = content
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label: string, url: string) => markerForUrl(url) || label)
        .replace(/<?https?:\/\/[^\s<>\])]+>?/gi, url => markerForUrl(url.replace(/^<|>$/g, '')));
      const used = new Map<string, Evidence>();
      const rendered = text.replace(/\[(S\d+)\]/gi, (_, id: string) => {
        const source = byId.get(id.toUpperCase());
        if (!source) return '';
        used.set(source.url, source);
        return sourceLink(source);
      }).trim();
      citedSources = used.size ? [...used.values()] : [...sources.values()].slice(0, 3);
      if (used.size) return rendered;
      const links = citedSources.map(source => `- ${sourceLink(source)}`);
      return `${sourceListIntro}\n${links.join('\n')}`;
    },
  };
}

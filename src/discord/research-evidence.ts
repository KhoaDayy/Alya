import { publicWebUrl } from '../providers/9router/tools.js';
import type { WebSource } from '../providers/9router/tools.js';
import { isSourceList, sourceLink, sourceListIntro, webUrlToken } from './reply-presentation.js';
export { webUrlToken } from './reply-presentation.js';

type Evidence = WebSource & { source_id: string };

// Match literals and complete links before bare URLs or citation IDs.
const fencedCode = String.raw`^ {0,3}(?<fence>(?<fenceChar>[\x60~])\k<fenceChar>{2,})[^\r\n]*(?:\r?\n|$)[\s\S]*?(?:^ {0,3}\k<fence>\k<fenceChar>*[ \t]*(?=\r?$)|(?![\s\S]))`;
const inlineCode = String.raw`(?<!\x60)(?<ticks>\x60+)(?!\x60)[^\r\n]+?(?<!\x60)\k<ticks>(?!\x60)`;
const quoted = String.raw`"(?:\\[^\r\n]|[^"\\\r\n])*"|“[^”\r\n]*”|‘[^’\r\n]*’|(?<![\p{L}\p{N}])'(?:\\[^\r\n]|[^'\\\r\n])*'(?![\p{L}\p{N}])`;
const blockQuote = String.raw`^ {0,3}(?:>>>[ \t][\s\S]*|>[ \t][^\r\n]*)`;
const linkLabel = String.raw`(?:\\[^\r\n]|[^\[\]\\\r\n]|\[[^\[\]\r\n]*\])*`;
const linkTitle = String.raw`(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?`;
const markdownLink = String.raw`\[(?<label>${linkLabel})\]\(<?(?<destination>${webUrlToken})>?${linkTitle}\)`;
const bareUrl = String.raw`<?(?<url>${webUrlToken})>?`;
const citation = String.raw`(?<gap>[ \t](?=\[S\d+\](?=[\s.,!?;:…]|$)))?\[(?<id>S\d+)\]`;
const replyTokens = new RegExp([fencedCode, inlineCode, quoted, blockQuote, markdownLink, bareUrl, citation].join('|'), 'gimu');
const noSources = 'Tớ chưa lấy được nguồn để xác minh câu này.';

function rewriteReplyTokens(
  content: string, rewrite: (token: string, groups: Record<string, string | undefined>) => string,
): string {
  let result = '';
  let end = 0;
  for (const match of content.matchAll(replyTokens)) {
    result += content.slice(end, match.index) + rewrite(match[0], match.groups ?? {});
    end = match.index + match[0].length;
  }
  return result + content.slice(end);
}

export function stripUnresolvedCitations(content: string): string {
  return rewriteReplyTokens(content, (token, { id }) => id ? '' : token);
}

const sourceHeading = /^[ \t]*(?:#{1,3}[ \t]+)?(?:\*\*|__)?(?:nguồn(?: tham khảo)?|tham khảo|sources?|references?)(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*$/iu;
const emptyItem = /^[ \t]*(?:[-*•][ \t]*|\d+[.)][ \t]*)?(?:\(\d+\)[ \t]*)*$/u;
const englishLabels: Record<string, string> = {
  'tl;dr': 'Tóm tắt', tldr: 'Tóm tắt', summary: 'Tóm tắt', 'key points': 'Ý chính', 'key takeaways': 'Ý chính',
  sources: 'Nguồn', source: 'Nguồn', references: 'Nguồn',
};
const englishLabel = /^([ \t]*(?:#{1,3}[ \t]+)?(?:[-*][ \t]+)?(?:\*\*|__)?)(tl;?dr|summary|key points|key takeaways|sources?|references)(?=(?:\*\*|__)?[ \t]*(?::|$))/gimu;
const vietnamese = /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/iu;
const shortTitle = (title: string) => title.length > 80 ? `${title.slice(0, 79).trimEnd()}…` : title;
const host = (url: string) => URL.parse(url)?.hostname.replace(/^www\./u, '') ?? url;

/** Marks a line where a source link was replaced, so only those lines are tidied. */
const replacedLink = '\u0000';

/**
 * Shows each cited source once. With one source, its inline links are removed; with several, each becomes a short
 * `(n)` marker. Every source then follows once in a quiet footer, so a summary never repeats the same link per bullet.
 * Links in code, quotes and block quotes are literal text and stay as written. A source section the reply wrote itself
 * is dropped once its links are gone. For a Vietnamese question, common English section labels are written in
 * Vietnamese. The footer is returned apart so a long reply can keep room for it.
 */
export function presentSourceParts(content: string, sources: readonly WebSource[], question = ''): { body: string; footer?: string } {
  if (!sources.length || isSourceList(content)) return { body: content };
  // Any link to a cited source counts, whatever its label: rendered citations and kept [S1](url) links alike.
  const address = (url: string) => publicWebUrl(url.replace(/%28/giu, '(').replace(/%29/giu, ')')) ?? url;
  const indexes = new Map(sources.map((source, index) => [address(source.url), index]));
  const rewritten = rewriteReplyTokens(content, (token, { destination }) => {
    const index = destination === undefined ? undefined : indexes.get(address(destination));
    return index === undefined ? token : `${replacedLink}${sources.length === 1 ? '' : `(${index + 1})`}`;
  });
  const lines = rewritten.split('\n').flatMap(line => {
    if (!line.includes(replacedLink)) return [line];
    const shown = line.replaceAll(replacedLink, '').replace(/(\(\d+\))(?:[ \t]*\1)+/gu, '$1')
      .replace(/[ \t]+([.,;:!?…])/gu, '$1').replace(/[ \t]{2,}/gu, ' ').trimEnd();
    return emptyItem.test(shown) ? [] : [shown];
  });
  while (lines.length && (!lines.at(-1)!.trim() || sourceHeading.test(lines.at(-1)!))) lines.pop();
  let body = lines.join('\n');
  if (vietnamese.test(question)) body = body.replace(englishLabel, (_, prefix: string, label: string) => prefix + englishLabels[label.toLowerCase()]);
  const listed = sources.length === 1
    ? sourceLink({ ...sources[0]!, title: shortTitle(sources[0]!.title) })
    : sources.map((source, index) => `(${index + 1}) ${sourceLink({ ...source, title: host(source.url) })}`).join(' · ');
  return { body, footer: `-# Nguồn: ${listed}` };
}

export function presentSources(content: string, sources: readonly WebSource[], question = ''): string {
  const { body, footer } = presentSourceParts(content, sources, question);
  return footer ? `${body}\n\n${footer}` : body;
}

export function createResearchEvidence() {
  const sources = new Map<string, Evidence>();
  const searchUrls = new Set<string>();
  let citedSources: WebSource[] = [];
  let webAttempted = false;
  let linkReadFailure: { host: string; message: string } | undefined;

  function add<T extends WebSource>(source: T) {
    const source_id = sources.get(source.url)?.source_id ?? `S${sources.size + 1}`;
    const evidence = { ...source, source_id };
    sources.set(source.url, evidence);
    return evidence;
  }

  return {
    add,
    addSearchHit<T extends WebSource>(source: T) {
      searchUrls.add(source.url);
      return add(source);
    },
    hasSearchUrl: (url: string) => searchUrls.has(url),
    markAttempted: () => { webAttempted = true; },
    markLinkReadFailed(url: string, message: string) {
      linkReadFailure ??= { host: new URL(url).hostname, message };
    },
    failedLinkReply: () => linkReadFailure &&
      `Tớ chưa đọc được link trên ${linkReadFailure.host}. ${linkReadFailure.message} Cậu có thể dán nội dung vào đây để tớ giúp nhé.`,
    citations: () => citedSources,
    /** This turn's sources by citation ID, for composed cards that link to them. */
    sourcesById: () => new Map([...sources.values()].map(source => [source.source_id, { url: source.url, title: source.title }])),
    renderAnswer(content: string): string {
      if (!webAttempted) return content;
      if (!sources.size && !linkReadFailure) return noSources;
      const byId = new Map([...sources.values()].map(source => [source.source_id, source]));
      const used = new Map<string, Evidence>();
      const cite = (source: Evidence | undefined) => {
        if (!source) return '';
        used.set(source.url, source);
        return sourceLink(source);
      };
      const citeUrl = (url: string) => cite(sources.get(publicWebUrl(url) ?? ''));
      const rendered = rewriteReplyTokens(content, (token, { id, gap, label, destination, url }) => {
        if (destination) {
          const link = citeUrl(destination);
          // Keep an explicit citation-shaped label once its destination is verified.
          if (link && label && /^S\d+$/i.test(label)) return token;
          return link || label || '';
        }
        if (url) {
          const address = url.replace(/[.,;!?]+$/, '');
          return citeUrl(url) || citeUrl(address) + url.slice(address.length);
        }
        if (!id) return token;
        const link = cite(byId.get(id.toUpperCase()));
        return link ? (gap ?? '') + link : '';
      }).trim();
      citedSources = used.size ? [...used.values()] : [...sources.values()].slice(0, 3);
      if (!sources.size) return rendered || noSources;
      if (used.size) return rendered;
      const links = citedSources.map(source => `- ${sourceLink(source)}`);
      return `${sourceListIntro}\n${links.join('\n')}`;
    },
  };
}

export type ResearchEvidence = ReturnType<typeof createResearchEvidence>;

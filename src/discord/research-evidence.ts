import { publicWebUrl } from '../providers/9router/tools.js';
import type { WebSource } from '../providers/9router/tools.js';
import { sourceLink, sourceListIntro, webUrlToken } from './reply-presentation.js';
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

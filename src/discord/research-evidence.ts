import { publicWebUrl } from '../providers/9router/tools.js';
import type { WebSource } from '../providers/9router/tools.js';
import { sourceLink, sourceListIntro } from './reply-presentation.js';

type Evidence = WebSource & { source_id: string };

export const webUrlToken = String.raw`https?:\/\/(?:[^\s<>"\x60()\[\]]|\([^\s<>"\x60()]*\)|\[[^\s<>"\x60\[\]]*\])+`;
const markdownLink = new RegExp(String.raw`\[([^\]\n]+)\]\(<?(${webUrlToken})>?\)`, 'gi');
const bareUrl = new RegExp(`<?(${webUrlToken})>?`, 'gi');

export function createResearchEvidence() {
  const sources = new Map<string, Evidence>();
  const searchUrls = new Set<string>();
  let citedSources: WebSource[] = [];
  let webAttempted = false;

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
    citations: () => citedSources,
    renderAnswer(content: string): string {
      if (!webAttempted) return content;
      if (!sources.size) return 'Tớ chưa lấy được nguồn để xác minh câu này.';
      const byId = new Map([...sources.values()].map(source => [source.source_id, source]));
      const markerForUrl = (url: string) => {
        const source = sources.get(publicWebUrl(url) ?? '');
        return source ? `[${source.source_id}]` : '';
      };
      const text = content
        .replace(markdownLink, (_, label: string, url: string) => markerForUrl(url) || label)
        .replace(bareUrl, (_, url: string) => {
          const address = url.replace(/[.,;!?]+$/, '');
          return markerForUrl(url) || markerForUrl(address) + url.slice(address.length);
        });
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

export type ResearchEvidence = ReturnType<typeof createResearchEvidence>;

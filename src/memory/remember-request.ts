const requestPrefix = /^(?:alya[\s,!:]+)?(?:hãy\s+)?(?:ghi\s+nhớ|lưu\s+lại|nhớ|remember)(?:\s+(?:giúp\s+(?:tớ|mình|tôi|tao)|cho\s+(?:(?:cả\s+)?(?:server|máy\s+chủ))|rằng|là|nha|nhé|that))*[\s,:-]+/iu;
const sharedRequest = /cho\s+(?:cả\s+)?(?:server|máy\s+chủ)/iu;

export function rememberRequest(content: string) {
  const normalized = content.trim().normalize('NFC');
  const prefix = normalized.match(requestPrefix)?.[0];
  if (!prefix || /[?？]$/.test(normalized) || /^(?:ra|lại|về|hồi|hôm|lúc|có|không)\b/iu.test(normalized.slice(prefix.length))) return;
  const quote = normalized.slice(prefix.length).trim();
  if (quote.length < 8) return;
  return { quote, scope: sharedRequest.test(prefix) ? 'shared' as const : 'personal' as const };
}

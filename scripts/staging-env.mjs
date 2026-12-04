import { parseEnv } from 'node:util';

export const providerKeys = ['AI_API_KEY', 'JEV_API_KEY'];

const importKeys = [
  ...providerKeys, 'AI_CHAT_MODEL', 'AI_IMAGE_MODEL', 'AI_VISION_ENABLED', 'AI_VISION_MODEL',
  'AI_WEB_FETCH_MODEL', 'AI_WEB_SEARCH_MODEL', 'JEV_BASE_URL',
];

export function applyProviderEnv(template, imported) {
  const assignments = new Map();
  for (const key of importKeys) {
    const value = imported[key];
    if (!value) continue;
    const delimiter = ['"', "'", '`'].find(character => !value.includes(character));
    const assignment = `${key}=${delimiter}${value}${delimiter}`;
    if (!delimiter || parseEnv(assignment)[key] !== value) throw new Error(`Hay nhap ${key} thu cong.`);
    assignments.set(key, assignment);
  }

  const content = template.replace(/^(AI_API_KEY|JEV_API_KEY)=$/gm, (line, key) => {
    const assignment = assignments.get(key);
    assignments.delete(key);
    return assignment ?? line;
  });
  if (!assignments.size) return content;
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  return `${content}${content.endsWith('\n') ? '' : newline}${[...assignments.values()].join(newline)}${newline}`;
}

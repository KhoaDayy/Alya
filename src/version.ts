import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { readDeploymentConfig } from './config.js';

const stampSchema = z.object({ commit: z.string().regex(/^[a-f0-9]{40}$/).nullable(), builtAt: z.iso.datetime() });

export function readBuildStamp(file = new URL('./build-version.json', import.meta.url)) {
  try {
    return stampSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return { commit: null, builtAt: null };
  }
}

const stamp = readBuildStamp();

export function runningVersion(env = process.env, build = stamp) {
  const { environment } = readDeploymentConfig(env);
  return {
    ...build,
    environment,
    status: `${environment} · ${build.commit?.slice(0, 7) ?? 'không rõ'}`,
  };
}

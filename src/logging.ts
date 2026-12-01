import { ConfigurationError } from './config.js';

export function errorSummary(error: unknown): string {
  if (error instanceof ConfigurationError) return error.message;
  if (!(error instanceof Error)) return 'Lỗi không xác định';
  if ('status' in error && typeof error.status === 'number') {
    return `${error.name} (HTTP ${error.status})`;
  }
  if ('code' in error && typeof error.code === 'string' && /^\w{1,40}$/.test(error.code)) {
    return `${error.name} (${error.code})`;
  }
  return error.name;
}

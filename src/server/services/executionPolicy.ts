import type { ProjectSettingsT } from '../routes/schemas.js';
import { ValidationError } from './references.js';

const matches = (host: string, pattern: string) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern);
/** Whether a host is on the list. Names are compared without regard to case or a final dot. */
export const hostAllowed = (host: string, hosts: string[]): boolean => { const h = host.toLowerCase().replace(/\.$/, ''); return hosts.some((p) => matches(h, p.toLowerCase())); };

/** The hosts the browser may reach, or null when the project does not limit them. */
export function allowedHosts(settings: Pick<ProjectSettingsT, 'network'>, baseUrl: string): string[] | null {
  if (settings.network.mode !== 'allowlist') return null;
  return [...new Set([new URL(baseUrl).hostname, ...settings.network.allowedHosts])];
}

/** The request that resets the application's data. It obeys the network policy, and takes header values from variables. */
export function testDataRequest(settings: Pick<ProjectSettingsT, 'network' | 'testData'>, baseUrl: string, env: Record<string, string>) {
  if (!settings.testData) return undefined;
  const { path, method, headers } = settings.testData;
  const url = new URL(path, `${baseUrl}/`);
  const hosts = allowedHosts(settings, baseUrl);
  if (hosts && !hostAllowed(url.hostname, hosts)) throw new ValidationError(`the test data address is on ${url.hostname}, which the network policy does not allow`);
  return { url: url.href, method, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_all, name: string) => env[name] ?? '')])) };
}

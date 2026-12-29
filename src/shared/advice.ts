/** What to do about a failure. Fixed rules over the error's text: the same error always gives the same advice, and an unknown one gives none. */

export type ConnectionKind = 'certificate' | 'unknown_host' | 'refused';
export interface FailureAdvice {
  code: ConnectionKind | 'tls' | 'blocked' | 'proxy' | 'load_timeout' | 'selector' | 'signed_out' | 'time_limit' | 'no_page';
  /** What it means and what to do next. */
  text: string;
  /** Where in the project to do it. */
  where?: 'settings' | 'access' | 'scenario';
}

/** The browser could not reach an address at all, and why. Null for anything that may be the fault of a single page. */
export function connectionProblem(error: string | null | undefined): { kind: ConnectionKind; url: string } | null {
  const m = /net::(ERR_[A-Z_]+) at (\S+)/.exec(error ?? '');
  if (!m || error!.includes('network policy')) return null;
  const kind = m[1].startsWith('ERR_CERT_') ? 'certificate' : m[1] === 'ERR_NAME_NOT_RESOLVED' ? 'unknown_host' : m[1] === 'ERR_CONNECTION_REFUSED' ? 'refused' : null;
  return kind && { kind, url: m[2] };
}

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const LOCAL = /^(localhost|127(\.\d+){3}|\[::1\])(:|$)/i;

export function adviceFor(error: string | null | undefined): FailureAdvice | null {
  if (!error) return null;
  const c = connectionProblem(error);
  if (c) {
    const host = hostOf(c.url);
    if (c.kind === 'certificate') {
      return { code: 'certificate', where: 'settings', text: `The certificate of ${host} is not trusted, for example because it is self-signed. If you trust this site and its network, tick “Ignore certificate errors” for the environment.` };
    }
    if (c.kind === 'unknown_host') {
      return { code: 'unknown_host', where: 'settings', text: `No computer named ${host} was found. Check the address for typing errors, and that the server running the tests can look up this name.` };
    }
    return { code: 'refused', where: 'settings', text: LOCAL.test(host)
      ? `Nothing answers at ${host}. This address means the machine or container that runs the tests, not yours. In Docker, use the network address of the machine that has the site.`
      : `Nothing answers at ${host}. Check that the site is running, and that the port is right.` };
  }
  if (error.includes('network policy')) return { code: 'blocked', where: 'settings', text: 'The project limits which hosts scenarios may reach, and this one is not on the list. Add it to the network list if it belongs to the test.' };
  if (/net::ERR_SSL_/.test(error)) return { code: 'tls', where: 'settings', text: 'The site did not answer with HTTPS. If it uses plain HTTP, start its address with http://.' };
  if (/net::ERR_(TUNNEL|PROXY)_CONNECTION_FAILED/.test(error)) return { code: 'proxy', text: 'The site could not be reached through the proxy. Check that it is running, and that its host is allowed.' };
  if (/session check failed|signed out/.test(error)) return { code: 'signed_out', where: 'access', text: 'The scenario is not signed in. If the profile uses pasted cookies, they have probably expired: paste a fresh cURL command. Otherwise use “Check sign-in” on the profile.' };
  if (/Navigation timeout of/.test(error)) return { code: 'load_timeout', text: 'The page did not load in time. Check that the site answers from the server running the tests, and whether it was slow at that moment.' };
  if (/Waiting for selector|waiting for selector|Timed out after waiting|No element found for selector/.test(error)) {
    return { code: 'selector', where: 'scenario', text: 'An element the scenario expects did not appear. Look at the picture of the page: either the page is not the expected one, or the selector no longer matches. “Check selectors” in the debugger tests them all.' };
  }
  if (/cannot capture .*no page is open/.test(error)) return { code: 'no_page', where: 'scenario', text: 'The scenario takes a picture before it opens a page. Put a “Navigate to URL” step first.' };
  if (/^scenario exceeded \d+ ms/.test(error)) return { code: 'time_limit', where: 'settings', text: 'The scenario used up its time. Look at the last step it reached; if the scenario is simply long, raise the time limit or split it.' };
  return null;
}

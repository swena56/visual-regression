/**
 * The page a target opens: a path is added to the environment's base URL, exactly as a "Navigate to URL" step does
 * in a run (so a base URL with its own path, such as https://host/app, keeps it). A full URL is used as given.
 */
export function openUrl(baseUrl: string, target: string): URL {
  const base = baseUrl.replace(/\/+$/, '');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return new URL(target);
  return new URL(`${base}${target.startsWith('/') ? '' : '/'}${target}`);
}

/** The inverse, for recording: the path a step should hold to open `url` again, or the full URL when it lies outside the base. */
export function stepUrl(baseUrl: string, url: URL): string {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  if (url.origin !== base.origin || !(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) return url.href;
  return `${url.pathname.slice(prefix.length) || '/'}${url.search}${url.hash}`;
}

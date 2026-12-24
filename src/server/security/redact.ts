/** Names of parameters and fields whose value is a credential, whatever it looks like. */
const NAME = String.raw`(?:[\w.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|signature|credential|authorization|session[_-]?id)[\w-]*|auth|sig|sid|jwt|otp|code|key)`;

const RULES: [RegExp, string][] = [
  // https://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, '$1[redacted]@'],
  // ?token=…, &code=…, and #access_token=…
  [new RegExp(String.raw`([?&#;]${NAME}=)[^&#\s"'<>]+`, 'gi'), '$1[redacted]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  // A JSON Web Token on its own.
  [/\beyJ[\w-]{5,}\.[\w-]+\.[\w-]*/g, '[redacted]'],
  // "password": "…", api_key=…
  [/(["']?\b[\w-]*(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&}"']+)/gi, '$1[redacted]'],
];

/**
 * Takes credentials out of text a page or script produced: console messages, addresses of requests, error messages.
 * Recognises them by their form, so it also covers those the server has never been told about.
 */
export function scrubText(text: string): string {
  return RULES.reduce((t, [pattern, by]) => t.replace(pattern, by), text);
}

/** Replaces known secret values in text that is stored or shown. Very short values would blank out ordinary text. */
export function redactor(secrets: string[]): (s: string) => string {
  const values = secrets.flatMap((v) => [v, encodeURIComponent(v)]).filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  return (s) => values.reduce((text, v) => text.replaceAll(v, '[secret]'), s);
}

/** Applies `change` to every string inside a value. Works on the strings themselves, so quotes in a secret do not hide it. */
export function mapStrings<T>(value: T, change: (s: string) => string): T {
  if (typeof value === 'string') return change(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, change)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, change)])) as T;
  return value;
}

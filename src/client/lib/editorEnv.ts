/**
 * Project environment variable names offered after `env.` in scripts. Kept apart from the Monaco setup so
 * pages can set them without pulling the editor into their bundle.
 */
let envNames: string[] = [];

export function setEnvNames(names: string[]): void {
  envNames = names;
}

export function getEnvNames(): string[] {
  return envNames;
}

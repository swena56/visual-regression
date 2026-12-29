/** What the server says about itself for the command that starts runs from another machine. */
export interface AfterDeploy {
  /** The address the administrator gave the server; null when it has none. */
  url: string | null;
  /** Its certificate vouches for itself, so other machines refuse it until they are given a copy. */
  certificate: boolean;
}

export interface CommandOptions { url: string; project: string; environment: string; tag?: string; certificate: boolean }

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The command to put in a deploy script, for the folder with the two downloads. */
export function deployCommand(o: CommandOptions): string {
  return ['node vr-ci.mjs', `--url ${quote(o.url)}`, `--project ${quote(o.project)}`, `--env ${quote(o.environment)}`,
    ...(o.tag ? [`--tags ${quote(o.tag)}`] : []), '--git', ...(o.certificate ? ['--ca vr-certificate.pem'] : [])].join(' ');
}

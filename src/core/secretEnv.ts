/** Environment variables that hold credentials. Programs get them only when they need them. */
export const SECRET_ENV =
  /^(GITHUB_TOKEN|GH_TOKEN|SONAR_TOKEN|.*_API_KEY|TIRION_CREDENTIALS_JSON|OMEGA_STORE_KEY)$/i;
const GIT_SIGN_IN = /^(GITHUB_TOKEN|GH_TOKEN)$/i;
const TALKS_TO_REMOTE = new Set(['push', 'fetch', 'pull', 'clone', 'ls-remote']);

/** The git command after options such as `-c name=value`. */
function subcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '-C') i++;
    else if (!args[i]?.startsWith('-')) return args[i];
  }
  return undefined;
}

/**
 * The environment for git, which runs hooks and filters of the target repository: no credentials, except the
 * GitHub token when git talks to the remote, because a credential helper (`gh auth git-credential`) may read it.
 */
export function gitEnv(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const remote = TALKS_TO_REMOTE.has(subcommand(args) ?? '');
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !SECRET_ENV.test(k) || (remote && GIT_SIGN_IN.test(k))),
  );
}

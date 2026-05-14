/**
 * Build the environment passed to spawned child processes.
 *
 * Children do NOT inherit the runtime's full `process.env` — that would leak
 * RUNTIME_TOKEN, DB_PATH and anything else the operator set. Only an explicit
 * allowlist is forwarded, plus any per-call extras (e.g. session-scoped vars).
 */
const ALLOWED_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "SHELL",
  "USER",
  "LOGNAME",
] as const;

export function buildChildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // Sensible fallbacks so a barebones container still behaves.
  env.PATH ??= "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  env.HOME ??= "/home/sandbox";
  for (const [key, value] of Object.entries(extra)) {
    env[key] = value;
  }
  return env;
}

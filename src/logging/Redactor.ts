export const SECRET_ENV_KEYS = [
  'GITHUB_TOKEN',
  'SONAR_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OMEGA_STORE_KEY',
  'TIRION_CREDENTIALS_JSON',
] as const;

/** Not in the middle of a word: `sk-` is also in `disk-usage-…` and `task-…`. */
export const SECRET_REGEX_SOURCES: readonly string[] = [
  '(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}',
  'github_pat_[A-Za-z0-9_]{20,}',
  '(?<![A-Za-z0-9])sq[pua]_[A-Za-z0-9]{20,}',
  '(?<![A-Za-z0-9])sk-[A-Za-z0-9-_]{20,}',
  'Bearer\\s+\\S+',
];

export const REDACTED_MARKER = '[REDACTED]';

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class Redactor {
  private readonly explicitSecrets = new Set<string>();
  private readonly envSource: Record<string, string | undefined>;
  private readonly extraKeys: string[];

  constructor(opts?: {
    env?: Record<string, string | undefined>;
    extraSecrets?: string[];
    extraEnvKeys?: string[];
  }) {
    this.envSource = opts?.env ?? process.env;
    this.extraKeys = opts?.extraEnvKeys ?? [];
    if (opts?.extraSecrets) {
      for (const s of opts.extraSecrets) {
        this.addSecret(s);
      }
    }
  }

  addSecret(secret: string | undefined): void {
    if (secret && secret.trim().length >= 4) {
      this.explicitSecrets.add(secret);
    }
  }

  private collectExactSecrets(): string[] {
    const secrets = new Set<string>(this.explicitSecrets);
    const keys = [...SECRET_ENV_KEYS, ...this.extraKeys];
    for (const key of keys) {
      const val = this.envSource[key];
      if (val && val.trim().length >= 4) {
        secrets.add(val);
      }
    }
    // Sort longest first so longer tokens are redacted before substrings
    return Array.from(secrets).sort((a, b) => b.length - a.length);
  }

  redactWithCount(text: string): { text: string; count: number } {
    let result = text;
    let count = 0;

    for (const secret of this.collectExactSecrets()) {
      const pattern = new RegExp(escapeRegExp(secret), 'g');
      result = result.replace(pattern, () => {
        count += 1;
        return REDACTED_MARKER;
      });
    }

    for (const source of SECRET_REGEX_SOURCES) {
      const pattern = new RegExp(source, 'g');
      result = result.replace(pattern, () => {
        count += 1;
        return REDACTED_MARKER;
      });
    }

    return { text: result, count };
  }

  redact(text: string): string {
    return this.redactWithCount(text).text;
  }

  hasSecretPattern(text: string): boolean {
    for (const source of SECRET_REGEX_SOURCES) {
      if (new RegExp(source).test(text)) {
        return true;
      }
    }
    return false;
  }

  redactObject<T>(value: T, seen = new WeakSet<object>()): T {
    if (typeof value === 'string') {
      return this.redact(value) as T;
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (seen.has(value as object)) {
      return '[Circular]' as T;
    }
    seen.add(value as object);

    if (Array.isArray(value)) {
      return value.map((item) => this.redactObject(item, seen)) as T;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = this.redactObject(v, seen);
    }
    return out as T;
  }
}

export const defaultRedactor = new Redactor();

export function redact(text: string): string {
  return defaultRedactor.redact(text);
}

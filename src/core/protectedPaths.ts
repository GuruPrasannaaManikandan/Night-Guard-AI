/** Paths NightGuard must never modify (matrix §16 rule 5), shared by risk assessment and change detection. */

/** Applied on top of `repository.protectedPaths`; configuration can add to this list, never shorten it. */
export const ALWAYS_PROTECTED: readonly string[] = [
  '.github/**',
  '**/.env*',
  '**/*.lock',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
];

/** Globs: `**` any depth, `*` within a segment, `?` one character. Case-insensitive, as on Windows/macOS. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 2;
    } else if (g.startsWith('**', i)) {
      out += '.*';
      i += 1;
    } else if (g[i] === '*') out += '[^/]*';
    else if (g[i] === '?') out += '[^/]';
    else out += (g[i] as string).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

export function protectedMatcher(extra: readonly string[] = []): (path: string) => string | undefined {
  const rules = [...ALWAYS_PROTECTED, ...extra].map((glob) => ({ glob, re: globToRegExp(glob) }));
  return (path) => rules.find((r) => r.re.test(path.replace(/\\/g, '/')))?.glob;
}

/** A repository-relative path with no way out of the repository. */
export function isSafeRelativePath(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  return (
    p !== '' && !p.startsWith('/') && !/^[a-z]:/i.test(p) && !p.split('/').includes('..') && !p.includes('\0')
  );
}

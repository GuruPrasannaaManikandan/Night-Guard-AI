/**
 * F49: what Tirion changed, and whether it was allowed to (doc 02 §3.6, matrix §16 rule 5).
 * The diff is taken through a temporary index, so new files are included and the worktree's own index is
 * left alone. Renames are reported as delete + add, so both paths are checked.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import type { ChangeSet, Workspace } from '../contracts/repair.js';
import { isSafeRelativePath, protectedMatcher } from '../core/protectedPaths.js';
import { gitEnv } from '../core/secretEnv.js';

const MAX_RELATED = 3;

export interface DetectInput {
  ws: Workspace;
  /** plan.files */
  files: readonly string[];
  patchPath: string;
}
export interface Detection {
  changeSet: ChangeSet;
  /** Empty when everything is in scope. */
  violations: string[];
}

export class ChangeDetector {
  private readonly protectedBy: (path: string) => string | undefined;
  constructor(
    private readonly o: {
      protectedPaths?: readonly string[];
      /** Extra files a repair may touch: at most 3, in the directory of a planned file. Default none. */
      allowedRelated?: readonly string[];
      redactor: { redact(text: string): string };
    },
  ) {
    this.protectedBy = protectedMatcher(o.protectedPaths);
  }

  /** Throws when git itself fails: an unreadable worktree must not look unchanged. */
  async detect({ ws, files, patchPath }: DetectInput): Promise<Detection> {
    const violations: string[] = [];
    const branch = (await git(ws.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (branch !== ws.branch) violations.push(`branch changed from ${ws.branch} to ${branch}`);
    const commits = Number((await git(ws.path, ['rev-list', '--count', `${ws.baseSha}..HEAD`])).trim());
    const head = (await git(ws.path, ['rev-parse', 'HEAD'])).trim();
    if (commits > 0) violations.push(`${commits} commit(s) were created`);
    else if (head !== (await git(ws.path, ['rev-parse', `${ws.baseSha}^{commit}`])).trim()) {
      violations.push('HEAD was moved');
    }

    const tmp = await mkdtemp(join(tmpdir(), 'ng-index-'));
    try {
      const env = { GIT_INDEX_FILE: join(tmp, 'index') };
      await git(ws.path, ['read-tree', ws.baseSha], env);
      await git(ws.path, ['add', '-A'], env);
      const diff = (args: string[]) =>
        git(
          ws.path,
          ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', ...args, ws.baseSha],
          env,
        );
      const changed = parseRaw(await diff(['--raw', '-z']));

      const planned = new Set(files);
      const dirs = new Set(files.map((f) => posix.dirname(f)));
      const related = new Set(
        (this.o.allowedRelated ?? []).filter((f) => dirs.has(posix.dirname(f))).slice(0, MAX_RELATED),
      );
      for (const c of changed) {
        const glob = this.protectedBy(c.path);
        if (glob) violations.push(`${c.path} matches protected path ${glob}`);
        else if (!isSafeRelativePath(c.path) || !(planned.has(c.path) || related.has(c.path))) {
          violations.push(`${c.path} is outside the plan`);
        } else if (c.status === 'D') violations.push(`${c.path} was deleted`);
        else if (c.mode === '120000' || c.mode === '160000') {
          violations.push(`${c.path} became a link`);
        }
      }
      // `add -A` skips ignored files. They cannot reach a commit, but a protected one (`.env`) can change what
      // the build and the tests see. The worktree is reset before each run, so it comes from this repair.
      // Whole ignored directories (`node_modules/`) are listed by name only.
      const list = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'];
      const ignored = await git(ws.path, list);
      for (const path of ignored.split('\0').filter(Boolean)) {
        const glob = this.protectedBy(path);
        if (glob) violations.push(`${path} (ignored by git) matches protected path ${glob}`);
      }
      await mkdir(dirname(patchPath), { recursive: true });
      await writeFile(patchPath, this.o.redactor.redact(await diff(['--binary'])));
      return {
        changeSet: {
          files: changed.map(({ path, status }) => ({ path, status })),
          diffStat: (await diff(['--shortstat'])).trim(),
          patchPath,
        },
        violations,
      };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}

/** `:oldmode newmode oldsha newsha STATUS\0path\0` */
function parseRaw(raw: string): { path: string; status: 'M' | 'A' | 'D'; mode: string }[] {
  const t = raw.split('\0');
  const out: { path: string; status: 'M' | 'A' | 'D'; mode: string }[] = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const meta = (t[i] as string).split(' ');
    const s = meta[4]?.[0];
    out.push({ path: t[i + 1] as string, status: s === 'A' || s === 'D' ? s : 'M', mode: meta[1] ?? '' });
  }
  return out;
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  // Repository configuration must not run programs on NightGuard's behalf.
  const safe = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false'];
  return new Promise((done, reject) => {
    execFile(
      'git',
      [...safe, ...args],
      {
        cwd,
        env: { ...gitEnv(args), ...env },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
        windowsHide: true,
      },
      (err, stdout, stderr) =>
        err ? reject(new Error(`git ${args[0]} failed: ${stderr.trim() || err.message}`)) : done(stdout),
    );
  });
}

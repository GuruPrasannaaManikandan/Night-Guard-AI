import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { RepositoryContext, Result } from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';
import { defaultGit } from './git.js';
import type { Git } from './git.js';

export interface RepositoryAdapter {
  connect(path: string): Promise<Result<RepositoryContext>>;
  getContext(): RepositoryContext;
}

function normalizeOriginUrl(url: string): string {
  return url
    .trim()
    .replace(/\.git$/i, '')
    .replace(/^git@github\.com:/i, 'https://github.com/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function canonicalPath(p: string): string {
  const resolved = resolve(p);
  try {
    return realpathSync.native ? realpathSync.native(resolved) : realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function computeRepositoryId(remotes: { name: string; url: string }[], rootPath: string): string {
  const origin = remotes.find((r) => r.name === 'origin');
  const seed = origin
    ? normalizeOriginUrl(origin.url)
    : canonicalPath(rootPath).replace(/\\/g, '/').toLowerCase();
  return createHash('sha256').update(seed).digest('hex').slice(0, 12);
}

export class LocalRepositoryAdapter implements RepositoryAdapter {
  private readonly git: Git;
  private context: RepositoryContext | null = null;

  constructor(git: Git = defaultGit) {
    this.git = git;
  }

  async connect(repoPath: string): Promise<Result<RepositoryContext>> {
    const resolvedInput = resolve(repoPath);

    if (!existsSync(resolvedInput)) {
      return fail(
        makeError(
          'REPO_NOT_FOUND',
          `Repository path does not exist: ${resolvedInput}`,
          'repository/RepositoryAdapter',
          'connect',
          { details: { path: resolvedInput } },
        ),
      );
    }

    const stat = statSync(resolvedInput);
    if (!stat.isDirectory()) {
      return fail(
        makeError(
          'REPO_NOT_FOUND',
          `Repository path is not a directory: ${resolvedInput}`,
          'repository/RepositoryAdapter',
          'connect',
          { details: { path: resolvedInput } },
        ),
      );
    }

    // Read-only git command: git -C <path> rev-parse --show-toplevel --git-dir
    const revParse = await this.git.run(resolvedInput, [
      '-C',
      resolvedInput,
      'rev-parse',
      '--show-toplevel',
      '--git-dir',
    ]);

    if (revParse.exitCode !== 0) {
      return fail(
        makeError(
          'REPO_NOT_GIT',
          `Path is not a valid Git repository: ${resolvedInput}`,
          'repository/RepositoryAdapter',
          'connect',
          {
            details: {
              path: resolvedInput,
              exitCode: revParse.exitCode,
              stderr: revParse.stderr.trim(),
            },
          },
        ),
      );
    }

    const lines = revParse.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const rawTopLevel = lines[0];
    const rawGitDir = lines[1];
    if (!rawTopLevel || !rawGitDir) {
      return fail(
        makeError(
          'REPO_NOT_GIT',
          `Could not resolve Git root for path: ${resolvedInput}`,
          'repository/RepositoryAdapter',
          'connect',
          { details: { path: resolvedInput } },
        ),
      );
    }

    const rootPath = resolve(rawTopLevel);
    const gitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(resolvedInput, rawGitDir);
    const remotes = await this.git.listRemotes(rootPath);
    const repositoryId = computeRepositoryId(remotes, rootPath);

    const ctx: RepositoryContext = {
      repositoryId,
      rootPath,
      gitDir,
      remotes,
      connectedAt: new Date().toISOString(),
    };

    this.context = ctx;
    return ok(ctx);
  }

  getContext(): RepositoryContext {
    if (!this.context) {
      throw new Error('RepositoryAdapter has not connected to a repository yet. Call connect() first.');
    }
    return this.context;
  }
}

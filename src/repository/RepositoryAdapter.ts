import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { err, makeError, ok, type RepositoryContext, type Result } from '../contracts/index.js';
import { defaultGit, type Git } from './git.js';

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
      return err(
        makeError({
          code: 'REPO_NOT_FOUND',
          category: 'not_found',
          message: `Repository path does not exist: ${resolvedInput}`,
          component: 'repository/RepositoryAdapter',
          operation: 'connect',
          retryable: false,
          details: { path: resolvedInput },
        }),
      );
    }

    const stat = statSync(resolvedInput);
    if (!stat.isDirectory()) {
      return err(
        makeError({
          code: 'REPO_NOT_FOUND',
          category: 'invalid_input',
          message: `Repository path is not a directory: ${resolvedInput}`,
          component: 'repository/RepositoryAdapter',
          operation: 'connect',
          retryable: false,
          details: { path: resolvedInput },
        }),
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
      return err(
        makeError({
          code: 'REPO_NOT_GIT',
          category: 'invalid_input',
          message: `Path is not a valid Git repository: ${resolvedInput}`,
          component: 'repository/RepositoryAdapter',
          operation: 'connect',
          retryable: false,
          details: {
            path: resolvedInput,
            exitCode: revParse.exitCode,
            stderr: revParse.stderr.trim(),
          },
        }),
      );
    }

    const lines = revParse.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const rawTopLevel = lines[0];
    const rawGitDir = lines[1];
    if (!rawTopLevel || !rawGitDir) {
      return err(
        makeError({
          code: 'REPO_NOT_GIT',
          category: 'invalid_input',
          message: `Could not resolve Git root for path: ${resolvedInput}`,
          component: 'repository/RepositoryAdapter',
          operation: 'connect',
          retryable: false,
          details: { path: resolvedInput },
        }),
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

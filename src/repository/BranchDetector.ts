import type { BranchInfo, GitHubRepository, RepositoryContext, Result } from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';
import { defaultGit, type Git } from './git.js';

export interface BranchDetectOptions {
  github?: GitHubRepository;
  defaultBranchOverride?: string;
  extraProtectedBranches?: string[];
}

export interface BranchDetector {
  detect(ctx: RepositoryContext, opts?: BranchDetectOptions): Promise<Result<BranchInfo>>;
}

export class DefaultBranchDetector implements BranchDetector {
  private readonly git: Git;

  constructor(git: Git = defaultGit) {
    this.git = git;
  }

  async detect(ctx: RepositoryContext, opts?: BranchDetectOptions): Promise<Result<BranchInfo>> {
    const current = await this.git.currentBranch(ctx.rootPath);
    const detached = current === null;

    const headRes = await this.git.revParse(ctx.rootPath, ['HEAD']);
    const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : '';

    const localBranches = await this.git.listBranches(ctx.rootPath);
    const repairBranches = localBranches.filter((b) => /^nightguard\//.test(b));

    // Determine default branch: GitHub metadata > origin/HEAD > defaultBranchOverride > BRANCH_UNKNOWN
    let defaultBranch: string | null = null;
    let source: BranchInfo['source'] | null = null;

    const ghDefault = opts?.github?.defaultBranch ?? ctx.github?.defaultBranch;
    if (ghDefault && ghDefault.trim().length > 0) {
      defaultBranch = ghDefault.trim();
      source = 'github';
    }

    if (!defaultBranch) {
      const originHead = await this.git.symbolicRef(ctx.rootPath, 'refs/remotes/origin/HEAD');
      if (originHead) {
        const stripped = originHead.replace(/^refs\/remotes\/origin\//, '');
        if (stripped.length > 0) {
          defaultBranch = stripped;
          source = 'origin_head';
        }
      }
    }

    if (!defaultBranch && opts?.defaultBranchOverride && opts.defaultBranchOverride.trim().length > 0) {
      defaultBranch = opts.defaultBranchOverride.trim();
      source = 'config';
    }

    if (!defaultBranch || !source) {
      return fail(
        makeError(
          'BRANCH_UNKNOWN',
          'Could not determine the repository default branch from GitHub metadata, origin/HEAD, or repository.defaultBranchOverride.',
          'repository/BranchDetector',
          'detect',
          { details: { rootPath: ctx.rootPath, localBranches } },
        ),
      );
    }

    // Resolve defaultBranchSha (prefer remote tracking ref, fallback to local branch)
    let defaultBranchSha = '';
    const remoteRefRes = await this.git.revParse(ctx.rootPath, [`refs/remotes/origin/${defaultBranch}`]);
    if (remoteRefRes.exitCode === 0) {
      defaultBranchSha = remoteRefRes.stdout.trim();
    } else {
      const localRefRes = await this.git.revParse(ctx.rootPath, [`refs/heads/${defaultBranch}`]);
      if (localRefRes.exitCode === 0) {
        defaultBranchSha = localRefRes.stdout.trim();
      }
    }
    if (!defaultBranchSha) {
      // Repairs start from this commit: whatever is checked out is not a substitute for it.
      return fail(
        makeError(
          'BRANCH_UNKNOWN',
          `The default branch "${defaultBranch}" has no local or origin ref in ${ctx.rootPath}. Run "git fetch origin".`,
          'repository/BranchDetector',
          'detect',
          { details: { rootPath: ctx.rootPath, defaultBranch } },
        ),
      );
    }

    const protectedSet = new Set<string>([defaultBranch, ...(opts?.extraProtectedBranches ?? [])]);

    return ok({
      current,
      detached,
      headSha,
      defaultBranch,
      defaultBranchSha,
      protectedBranches: Array.from(protectedSet),
      localBranches,
      repairBranches,
      source,
    });
  }
}
